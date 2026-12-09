(function () {
  "use strict";
  const $ = s => document.querySelector(s);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  // Names/ids are stored HTML-escaped by the app; decode them safely (DOMParser never runs scripts) and show via textContent only.
  const dec = s => new DOMParser().parseFromString(String(s || ""), "text/html").documentElement.textContent;
  const when = t => t ? new Date(t).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "-";
  const ago = (t, now) => { if (!t) return "never"; const s = Math.max(0, Math.round((now - t) / 1000)); return s < 90 ? "just now" : s < 3600 ? Math.round(s / 60) + " min ago" : s < 86400 ? Math.round(s / 3600) + " h ago" : Math.round(s / 86400) + " d ago"; };

  let tab = "pay", sum = null, pays = null, users = null, timer = null;

  async function api(method, url, body) {
    const r = await fetch(url, { method, credentials: "same-origin", headers: method === "GET" ? {} : { "Content-Type": "application/json", "X-Admin": "1" }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401 && url !== "/admin/login") { showLogin(); throw new Error("login"); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || "Request failed");
    return d;
  }
  function showLogin() { clearInterval(timer); $("#app").hidden = true; $("#login").hidden = false; $("#pw").focus(); }
  function showApp() { $("#login").hidden = true; $("#app").hidden = false; load(); clearInterval(timer); timer = setInterval(load, 10000); }

  $("#lf").addEventListener("submit", async e => {
    e.preventDefault(); $("#lerr").textContent = "";
    try { await api("POST", "/admin/login", { password: $("#pw").value }); $("#pw").value = ""; showApp(); }
    catch (err) { $("#lerr").textContent = err.message; }
  });
  $("#logout").onclick = async () => { try { await api("POST", "/admin/api/logout"); } catch (e) {} showLogin(); };
  $("#refresh").onclick = load;
  document.querySelectorAll("[data-tab]").forEach(b => b.onclick = () => { tab = b.dataset.tab; $("#q").value = ""; draw(); });
  $("#q").oninput = drawTable; $("#flt").onchange = drawTable;

  async function load() {
    try { [sum, pays, users] = await Promise.all([api("GET", "/admin/api/summary"), api("GET", "/admin/api/payments"), api("GET", "/admin/api/users")]); }
    catch (e) { return; }
    $("#upd").textContent = "Updated " + new Date().toLocaleTimeString("en-IN");
    draw();
  }

  function drawStats() {
    const S = sum, box = $("#stats"); box.replaceChildren();
    [["Pending payments", S.pending, "waiting for your approval", S.pending > 0], ["Online now", S.onlineDevices, S.onlineUsers + " logged-in user(s)"], ["Active last 24h", S.active24h, "devices"],
     ["Registered users", S.registered, "accounts"], ["Premium active", S.premiumActive, "users"], ["Paid", S.paidCount, "₹" + S.revenue + " total"],
     ["Devices using app", S.devices, "unique browsers/phones"], ["Installed", S.installed, "added to home screen / app mode"]]
      .forEach(([l, n, sub, hot]) => { const c = el("div", "stat" + (hot ? " hot" : "")); c.append(el("b", "", n), el("span", "", l), el("small", "", sub)); box.append(c); });
    document.title = (S.pending ? "(" + S.pending + ") " : "") + "MoodieFoodie Admin";
  }

  function draw() {
    drawStats();
    document.querySelectorAll("[data-tab]").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));
    const f = $("#flt"), opts = tab === "pay" ? [["all", "All payments"], ["pending", "Pending"], ["approved", "Approved"], ["rejected", "Rejected"]] : [["all", "All users"], ["premium", "Premium"], ["online", "Online now"], ["free", "Free plan"]];
    const keep = f.value; f.replaceChildren(...opts.map(([v, t]) => { const o = el("option", "", t); o.value = v; return o; })); if (opts.some(o => o[0] === keep)) f.value = keep;
    drawTable();
  }

  function cell(tr, content) { const td = el("td"); if (content instanceof Node) td.append(content); else td.textContent = content; tr.append(td); return td; }
  function tag(text, cls) { return el("span", "tag " + cls, text); }

  function drawTable() {
    const q = $("#q").value.trim().toLowerCase(), flt = $("#flt").value, th = $("#th"), tb = $("#tb"), now = sum.now; tb.replaceChildren(); th.replaceChildren();
    const head = cols => { const tr = el("tr"); cols.forEach(c => tr.append(el("th", "", c))); th.append(tr); };
    let rows = 0;
    if (tab === "pay") {
      head(["Time", "Name", "Email / phone", "UTR", "Amount", "Status", "Action"]);
      pays.items.filter(c => (flt === "all" || c.status === flt) && (!q || (dec(c.name) + " " + dec(c.uid) + " " + c.utr + " " + c.user).toLowerCase().includes(q))).forEach(c => {
        rows++; const tr = el("tr");
        cell(tr, when(c.at)); cell(tr, dec(c.name) || "-"); cell(tr, dec(c.uid) || c.user); cell(tr, el("span", "mono", c.utr)); cell(tr, "₹" + c.amount);
        const st = cell(tr, tag(c.status === "pending" ? "Pending" : c.status === "approved" ? "Approved" : "Rejected", c.status === "pending" ? "warn" : c.status === "approved" ? "ok" : "bad"));
        if (c.status === "approved") st.append(el("div", "mute", (c.by === "auto" ? "auto-verified" : "by admin") + " · until " + when(c.until)));
        const a = el("div", "act");
        if (c.status !== "approved") { const b = el("button", "btn ok sm", c.status === "rejected" ? "Approve anyway" : "Approve"); b.onclick = () => approve(c); a.append(b); }
        if (c.status === "pending") { const b = el("button", "btn bad sm", "Reject"); b.onclick = () => reject(c); a.append(b); }
        cell(tr, a); tb.append(tr);
      });
    } else {
      head(["User", "Email / phone", "Joined", "Last seen", "Devices", "Plan", "Action"]);
      users.items.filter(u => (flt === "all" || (flt === "premium" && !u.revoked && u.premiumUntil > now) || (flt === "online" && u.online) || (flt === "free" && !(u.premiumUntil > now))) && (!q || (dec(u.name) + " " + dec(u.id) + " " + u.key).toLowerCase().includes(q))).forEach(u => {
        rows++; const tr = el("tr"), prem = !u.revoked && u.premiumUntil > now;
        const n = el("span"); n.append(el("span", "dot" + (u.online ? " on" : "")), document.createTextNode(dec(u.name) || "-")); cell(tr, n);
        cell(tr, dec(u.id) || u.key); cell(tr, when(u.joined)); cell(tr, u.online ? "online now" : ago(u.lastSeen, now)); cell(tr, u.devices);
        const p = cell(tr, tag(prem ? "Premium" : "Free", prem ? "ok" : "mute")); if (prem) p.append(el("div", "mute", "until " + when(u.premiumUntil)));
        const a = el("div", "act"), g = el("button", "btn sm", prem ? "Extend" : "Grant Premium"); g.onclick = () => grantUser(u); a.append(g);
        if (prem) { const r = el("button", "btn sec sm", "Revoke"); r.onclick = () => revoke(u); a.append(r); }
        cell(tr, a); tb.append(tr);
      });
    }
    const e = $("#empty"); e.hidden = rows > 0; e.textContent = tab === "pay" ? "No payments here yet. When a user submits a UTR it appears here." : "No users match.";
  }

  // ----- dialog helper -----
  function ask({ title, desc, days, utr, ok, cls, utrVal, reveal }) {
    return new Promise(res => {
      const d = $("#dlg"); $("#dt").textContent = title; $("#dd").textContent = desc; $("#derr").textContent = ""; $("#dres").hidden = !reveal; $("#dres").textContent = reveal || "";
      $("#dday").previousElementSibling.hidden = $("#dday").hidden = !days; $("#dutrw").hidden = !utr; $("#dutr").value = utrVal || "";
      const b = $("#dok"); b.textContent = ok; b.className = "btn " + cls;
      const done = v => { d.close(); $("#df").onsubmit = null; $("#dcancel").onclick = null; res(v); };
      $("#df").onsubmit = e => { e.preventDefault(); const u = $("#dutr").value.trim(); if (utr && u && !/^\d{12}$/.test(u)) { $("#derr").textContent = "UTR must be exactly 12 digits."; return; } done({ days: Number($("#dday").value) || 30, utr: u }); };
      $("#dcancel").onclick = () => done(null); d.oncancel = () => res(null);
      d.showModal();
    });
  }
  async function act(fn) { try { await fn(); await load(); } catch (e) { if (e.message !== "login") alert(e.message); } }

  const approve = c => ask({ title: "Approve payment", desc: dec(c.name) + " · UTR " + c.utr + " · ₹" + c.amount + ". Premium switches on in their app within about 15 seconds.", days: true, ok: "Approve", cls: "ok" })
    .then(v => v && act(() => api("POST", "/admin/api/claims/" + encodeURIComponent(c.utr) + "/approve", { days: v.days })));
  const reject = c => ask({ title: "Reject payment?", desc: "UTR " + c.utr + " from " + dec(c.name) + ". The user is told it could not be confirmed.", ok: "Reject", cls: "bad" })
    .then(v => v && act(() => api("POST", "/admin/api/claims/" + encodeURIComponent(c.utr) + "/reject")));
  const grantUser = u => ask({ title: "Give Premium to " + (dec(u.name) || dec(u.id)), desc: "Use this when a user paid but has no pending payment in the list.", days: true, utr: true, ok: "Give Premium", cls: "ok" })
    .then(v => v && act(() => api("POST", "/admin/api/users/grant", { key: u.key, days: v.days, utr: v.utr || undefined })));
  const revoke = u => ask({ title: "Revoke Premium?", desc: (dec(u.name) || dec(u.id)) + " goes back to the free plan the next time their app checks in.", ok: "Revoke", cls: "bad" })
    .then(v => v && act(() => api("POST", "/admin/api/users/revoke", { key: u.key })));

  const resetPw = u => { const who = dec(u.name) || dec(u.id); return ask({ title: "Reset password?", desc: "Creates a one-time temporary password for " + who + ". They log in once with it and it becomes their new password. It expires in 24 hours.", ok: "Create temporary password", cls: "ok" })
    .then(v => v && act(async () => { const r = await api("POST", "/admin/api/users/reset-password", { key: u.key });
      await ask({ title: "Temporary password ready", desc: "Send this to " + who + " now. It is shown only once.", reveal: r.temp, ok: "Done", cls: "ok" }); })); };

  // start: if the session cookie is valid the summary call works, otherwise show the login form
  api("GET", "/admin/api/summary").then(showApp).catch(() => {});
})();