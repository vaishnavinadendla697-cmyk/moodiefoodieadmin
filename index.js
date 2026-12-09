// MoodieFoodie server for Vercel (also runs locally with `npm start`).
//   /            the app (public/index.html)      /admin   the admin page (needs ADMIN_PASSWORD)
//   /track/ping  sign-up + heartbeat from the app  /verify  payment claims   /status  payment status
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Local convenience: read settings.env if it exists (on Vercel use Environment Variables instead).
["settings.env", ".env"].forEach(f => {
  try {
    fs.readFileSync(path.join(__dirname, "..", f), "utf8").split(/\r?\n/).forEach(l => {
      const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
      if (m && m[2] && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    });
  } catch (e) { /* not present: fine */ }
});

const store = require("../lib/store");
const LIB = path.join(__dirname, "..", "lib");
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "10kb" }));
app.use((req, res, next) => {   // CORS for public endpoints only; admin is same-origin
  if (req.path.startsWith("/admin")) return next();
  res.set("Access-Control-Allow-Origin", "*"); res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const AMOUNT = 59, DAY = 864e5, ONLINE_MS = 90 * 1000;
const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
// light in-memory rate limit (per server instance) for the public endpoints
const hits = new Map();
const limited = (ip, bucket, max, ms) => { const k = bucket + ip, n = Date.now(), a = (hits.get(k) || []).filter(t => n - t < ms); a.push(n); hits.set(k, a); return a.length > max; };

const validKey = k => typeof k === "string" && /^[ep]\S{3,120}$/.test(k);
async function upsertUser(u, extra = {}) {
  if (!u || !validKey(u.key)) return null;
  const set = { ...extra };
  if (u.name) set.name = clip(u.name, 80);
  if (u.disp) set.id = clip(u.disp, 120);
  const soi = { key: u.key, joined: Date.now(), premiumUntil: 0, revoked: false };
  if (!("name" in set)) soi.name = "";
  if (!("id" in set)) soi.id = "";
  if (!("lastSeen" in set)) soi.lastSeen = 0;
  return store.users.update(u.key, set, soi);
}
async function grant(key, days, name) {
  const u = await upsertUser({ key, name }); if (!u) return null;
  return store.users.update(key, { premiumUntil: Math.max(Date.now(), u.premiumUntil || 0) + days * DAY, revoked: false });
}
const subOf = u => {
  if (!u) return { status: "none" };
  if (u.revoked) return { status: "revoked" };
  if (u.premiumUntil > Date.now()) return { status: "approved", until: u.premiumUntil };
  return { status: "none" };
};

// ---------- the app ----------
app.get(["/", "/index.html"], (req, res) => { res.set("Cache-Control", "no-cache"); res.sendFile(path.join(__dirname, "..", "public", "index.html")); });
app.get("/healthz", (req, res) => res.send("ok"));

// ---------- public: tracking ----------
app.post("/track/ping", async (req, res) => {
  if (limited(req.ip, "ping", 60, 60e3)) return res.sendStatus(429);
  const { dev, standalone, installed, user } = req.body || {};
  if (typeof dev !== "string" || !/^[\w-]{6,64}$/.test(dev)) return res.sendStatus(400);
  const now = Date.now();
  const dset = { last: now, ua: clip(req.get("user-agent"), 120) };
  if (standalone) dset.standalone = true;
  if (installed) dset.installed = true;
  const u = await upsertUser(user, { lastSeen: now });
  if (u) dset.user = u.key;
  const soi = { dev, first: now };
  if (!("installed" in dset)) soi.installed = false;
  if (!("standalone" in dset)) soi.standalone = false;
  await store.devices.update(dev, dset, soi);
  res.json({ ok: true, sub: subOf(u) });
});

// ---------- public: payments ----------
app.post("/webhook", async (req, res) => {
  const s = process.env.WEBHOOK_SECRET;
  if (!s) return res.status(403).send("Webhook disabled: set WEBHOOK_SECRET");
  const given = Buffer.from(String(req.get("x-webhook-secret") || "")), want = Buffer.from(s);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.sendStatus(401);
  const { utr, amount, order, paidAt } = req.body || {};
  const U = clip(utr, 40);
  await store.payments.set(U, { utr: U, amount: Number(amount), order, paidAt: Number(paidAt) || Date.now(), claimedBy: null });
  res.sendStatus(200);
});

app.post("/verify", async (req, res) => {
  if (limited(req.ip, "verify", 20, 10 * 60e3)) return res.status(429).json({ verified: false, reason: "Too many attempts. Please wait a few minutes." });
  const { utr, order, amount, startedAt, user } = req.body || {};
  const no = reason => res.json({ verified: false, reason });
  const U = String(utr || "");
  if (!/^\d{12}$/.test(U)) return no("Enter a valid 12-digit UTR.");
  const usr = typeof user === "string" ? await upsertUser({ key: user }) : null;
  if (!usr) return no("Please log in again and retry.");
  const c = await store.claims.get(U), p = await store.payments.get(U);
  if (c && c.user !== user) return no("This UTR has already been used.");
  if (c && c.status === "approved") return res.json({ verified: true, until: c.until });
  if (c && c.status === "rejected") return no("This payment reference was rejected. Please contact support.");
  if (!p) {
    if (!c) await store.claims.set(U, { utr: U, user, name: usr.name, uid: usr.id, order: clip(order, 40), amount: AMOUNT, at: Date.now(), status: "pending" });
    return res.json({ verified: false, pending: true });
  }
  if (p.claimedBy) return no("This UTR has already been used.");
  if (p.order !== order) return no("This UTR belongs to a different payment.");
  if (p.amount !== AMOUNT || Number(amount) !== AMOUNT) return no("Payment amount does not match.");
  if (p.paidAt < Number(startedAt) - 60 * 1000) return no("This payment was made before this checkout started.");
  await store.payments.update(U, { claimedBy: user });
  const u = await grant(user, 30);
  await store.claims.set(U, { utr: U, user, name: u.name, uid: u.id, order: clip(order, 40), amount: AMOUNT, at: Date.now(), status: "approved", until: u.premiumUntil, by: "auto", decidedAt: Date.now() });
  res.json({ verified: true, until: u.premiumUntil });
});

app.get("/status", async (req, res) => {
  const key = String(req.query.user || ""), s = subOf(await store.users.get(key));
  if (s.status === "approved") return res.json(s);
  const mine = (await store.claims.find("user", key)).sort((a, b) => b.at - a.at)[0];
  res.json({ status: mine ? mine.status : "none" });
});

// ---------- admin ----------
const ADMIN_PW = process.env.ADMIN_PASSWORD || "";
const SECRET = crypto.createHash("sha256").update("mf-session:" + ADMIN_PW).digest();
const sig = v => crypto.createHmac("sha256", SECRET).update(v).digest("base64url");
const sha = s => crypto.createHash("sha256").update(String(s)).digest();
const cookieOf = req => (req.get("cookie") || "").split(/;\s*/).map(c => c.split("=")).find(p => p[0] === "mf_admin");
function authed(req) {
  if (!ADMIN_PW) return false;
  const c = cookieOf(req); if (!c) return false;
  const [exp, s] = String(c[1] || "").split("."); if (!exp || !s || Number(exp) < Date.now()) return false;
  const a = Buffer.from(s), b = Buffer.from(sig(exp)); return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const noCache = res => res.set({ "Cache-Control": "no-store", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
app.get("/admin", (req, res) => { noCache(res); res.set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'"); res.sendFile(path.join(LIB, "admin.html")); });
app.get("/admin/admin.js", (req, res) => { noCache(res); res.sendFile(path.join(LIB, "admin.js")); });

app.post("/admin/login", async (req, res) => {
  noCache(res);
  if (!ADMIN_PW) return res.status(500).json({ error: "ADMIN_PASSWORD is not set on the server (Vercel > Settings > Environment Variables)." });
  const id = "login" + req.ip, lim = await store.limits.get(id);
  const recent = ((lim && lim.t) || []).filter(t => Date.now() - t < 10 * 60e3);
  if (recent.length >= 8) return res.status(429).json({ error: "Too many wrong attempts. Try again in 10 minutes." });
  if (!crypto.timingSafeEqual(sha(req.body && req.body.password), sha(ADMIN_PW))) { recent.push(Date.now()); await store.limits.set(id, { t: recent }); return res.status(401).json({ error: "Wrong password." }); }
  if (recent.length) await store.limits.set(id, { t: [] });
  const exp = String(Date.now() + 8 * 3600e3);
  res.set("Set-Cookie", `mf_admin=${exp}.${sig(exp)}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=28800${req.secure ? "; Secure" : ""}`);
  res.json({ ok: true });
});
app.use("/admin/api", (req, res, next) => {
  noCache(res);
  if (!authed(req)) return res.status(401).json({ error: "Not logged in." });
  if (req.method !== "GET" && req.get("x-admin") !== "1") return res.status(403).json({ error: "Bad request." });
  next();
});
app.post("/admin/api/logout", (req, res) => { res.set("Set-Cookie", "mf_admin=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0"); res.json({ ok: true }); });

app.get("/admin/api/summary", async (req, res) => {
  const now = Date.now(), [U, D, C] = await Promise.all([store.users.all(), store.devices.all(), store.claims.all()]);
  const paid = C.filter(c => c.status === "approved");
  res.json({
    now, registered: U.length, premiumActive: U.filter(u => !u.revoked && u.premiumUntil > now).length,
    pending: C.filter(c => c.status === "pending").length, paidCount: paid.length, revenue: paid.reduce((s, c) => s + (c.amount || 0), 0),
    onlineDevices: D.filter(d => now - d.last < ONLINE_MS).length, onlineUsers: U.filter(u => now - u.lastSeen < ONLINE_MS).length,
    active24h: D.filter(d => now - d.last < DAY).length, devices: D.length, installed: D.filter(d => d.installed || d.standalone).length
  });
});
app.get("/admin/api/payments", async (req, res) => {
  const items = (await store.claims.all()).sort((a, b) => (a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1) || b.at - a.at);
  res.json({ now: Date.now(), items });
});
app.get("/admin/api/users", async (req, res) => {
  const now = Date.now(), devs = {};
  (await store.devices.all()).forEach(d => { if (d.user) devs[d.user] = (devs[d.user] || 0) + 1; });
  const items = (await store.users.all()).map(u => ({ ...u, online: now - u.lastSeen < ONLINE_MS, devices: devs[u.key] || 0 })).sort((a, b) => b.lastSeen - a.lastSeen);
  res.json({ now, items });
});
const daysOf = v => Math.min(366, Math.max(1, Math.floor(Number(v) || 30)));
app.post("/admin/api/claims/:utr/approve", async (req, res) => {
  const c = await store.claims.get(req.params.utr); if (!c) return res.status(404).json({ error: "No such payment." });
  const u = await grant(c.user, daysOf(req.body && req.body.days), c.name);
  await store.claims.set(c.utr, { ...c, status: "approved", until: u.premiumUntil, by: "admin", decidedAt: Date.now() }); res.json({ ok: true });
});
app.post("/admin/api/claims/:utr/reject", async (req, res) => {
  const c = await store.claims.get(req.params.utr); if (!c) return res.status(404).json({ error: "No such payment." });
  await store.claims.set(c.utr, { ...c, status: "rejected", by: "admin", decidedAt: Date.now() }); res.json({ ok: true });
});
app.post("/admin/api/users/grant", async (req, res) => {
  const { key, days, utr } = req.body || {};
  if (!(await store.users.get(key))) return res.status(404).json({ error: "No such user." });
  if (utr && !/^\d{12}$/.test(String(utr))) return res.status(400).json({ error: "UTR must be 12 digits." });
  const old = utr ? await store.claims.get(String(utr)) : null;
  if (old && old.user !== key) return res.status(409).json({ error: "That UTR belongs to another user." });
  const u = await grant(key, daysOf(days));
  if (utr) await store.claims.set(String(utr), { ...(old || { utr: String(utr), user: key, name: u.name, uid: u.id, order: "manual", amount: AMOUNT, at: Date.now() }), status: "approved", until: u.premiumUntil, by: "admin", decidedAt: Date.now() });
  res.json({ ok: true });
});
app.post("/admin/api/users/revoke", async (req, res) => {
  const key = (req.body || {}).key;
  if (!(await store.users.get(key))) return res.status(404).json({ error: "No such user." });
  await store.users.update(key, { premiumUntil: 0, revoked: true }); res.json({ ok: true });
});

app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: "Server error. Check MONGODB_URI and the Vercel logs." }); });

module.exports = app;
if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, () => console.log("MoodieFoodie running -> http://localhost:" + PORT + "   admin -> http://localhost:" + PORT + "/admin"));
}
