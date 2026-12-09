// Data storage. With MONGODB_URI set, every record is its own MongoDB document, so many
// serverless instances can write at the same time without overwriting each other.
// Without it, data is kept in memory only (for quick local testing: lost on restart).
const NAMES = ["users", "devices", "claims", "payments", "limits"];
const clean = d => { if (!d) return null; const { _id, ...r } = d; return r; };
const has = o => o && Object.keys(o).length > 0;

function memoryStore() {
  console.warn("MONGODB_URI is not set: using temporary in-memory data (lost on restart).");
  const out = {};
  NAMES.forEach(n => {
    const m = new Map();
    out[n] = {
      async get(id) { const d = m.get(id); return d ? { ...d } : null; },
      async set(id, doc) { m.set(id, { ...doc }); },
      async update(id, set, setOnInsert) { const cur = m.get(id); const next = cur ? { ...cur, ...set } : { ...setOnInsert, ...set }; m.set(id, next); return { ...next }; },
      async all() { return [...m.values()].map(d => ({ ...d })); },
      async find(field, value) { return [...m.values()].filter(d => d[field] === value).map(d => ({ ...d })); }
    };
  });
  return out;
}

function mongoStore(uri) {
  let dbP = null;
  const getDb = () => {
    if (!dbP) {
      const { MongoClient } = require("mongodb");
      dbP = new MongoClient(uri, { maxPoolSize: 5 }).connect()
        .then(c => c.db(process.env.MONGODB_DB || "moodiefoodie"))
        .catch(e => { dbP = null; throw e; });
    }
    return dbP;
  };
  const col = async n => (await getDb()).collection(n);
  const out = {};
  NAMES.forEach(n => {
    out[n] = {
      async get(id) { return clean(await (await col(n)).findOne({ _id: id })); },
      async set(id, doc) { await (await col(n)).replaceOne({ _id: id }, { ...doc }, { upsert: true }); },
      async update(id, set, setOnInsert) {
        const upd = {}; if (has(set)) upd.$set = set; if (has(setOnInsert)) upd.$setOnInsert = setOnInsert;
        return clean(await (await col(n)).findOneAndUpdate({ _id: id }, upd, { upsert: true, returnDocument: "after" }));
      },
      async all() { return (await (await col(n)).find({}).toArray()).map(clean); },
      async find(field, value) { return (await (await col(n)).find({ [field]: value }).toArray()).map(clean); }
    };
  });
  return out;
}

module.exports = process.env.MONGODB_URI ? mongoStore(process.env.MONGODB_URI) : memoryStore();
