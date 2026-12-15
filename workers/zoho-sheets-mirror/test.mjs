// offline check: node:sqlite stands in for D1, fetch is mocked (no Zoho, no Google)
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
const mk = (sql) => { const db = new DatabaseSync(":memory:"); db.exec(sql); return db; };
const d1 = (db) => ({
  prepare(sql) { let a = []; const st = db.prepare(sql); const o = {
    bind(...x) { a = x; return o; }, async run() { const r = st.run(...a); return { meta: { changes: Number(r.changes), rows_written: Number(r.changes) } }; },
    async first() { return st.get(...a) ?? null; }, async all() { const rows = st.all(...a); return { results: rows, meta: { rows_written: /^\s*(insert|update|delete)/i.test(sql) ? rows.length : 0 } }; }, _run() { return st.run(...a); } }; return o; },
  async batch(list) { return Promise.all(list.map((s) => s.run())); },
});
const QS = "CREATE TABLE zoho_inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe_key TEXT UNIQUE, received_at TEXT, payload TEXT, batch_id TEXT, claimed_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT);";
const db = mk(readFileSync("schema.sql", "utf8")), qs = mk(QS), qi = mk(QS);
const env = { DB: d1(db), Q_STAGE: d1(qs), Q_IRR: d1(qi) };
db.exec(`INSERT INTO auth VALUES ('admin_key','A',datetime('now')),('lsq_key','K',datetime('now')),('refresh_token','r',datetime('now')),('client_id','c',datetime('now')),('client_secret','s',datetime('now'));
INSERT INTO state (k,v) VALUES ('config','{"stage":{"resource":"RS","main":"Sheet1"},"irrelevant":{"resource":"RI","main":"Combined Data"}}'),
 ('lsq_sheets','{"uzair":{"resource":"RU","main":"Combined Data"},"elite":{"resource":"RE","main":"Sheet1","kind":"elite","keep_days":60},"hp":{"resource":"RH","main":"Sheet1","kind":"hp","log":"Log","owner":"amit ray"}}'),('started','true');`);
const adds = []; let fail = 0;
globalThis.fetch = async (url, o) => {
  if (String(url).includes("accounts.zoho")) return new Response(JSON.stringify({ access_token: "T", expires_in: 3600 }));
  if (String(url).includes("docs.google")) return new Response("Caller Name,Team Name,Vertical\nAsha,Elite,V1\n");
  const p = Object.fromEntries(new URLSearchParams(o.body));
  if (p.method === "worksheet.records.fetch") return new Response(JSON.stringify(p.worksheet_name === "Teamlist" ? { records: [{ "Caller Name": "Asha", "Team Name": "Elite", Vertical: "V1" }] } : { records_count: 0, records: [] }));
  if (p.method === "worksheet.records.add") { if (fail-- > 0) return new Response('{"error_message":"too many people"}', { status: 500 }); adds.push([String(url).split("/").pop(), p.worksheet_name, JSON.parse(p.json_data)]); return new Response('{"status":"success"}'); }
  return new Response("{}");
};
const W = (await import("./src/index.js")).default;
const pay = (pid, stage) => JSON.stringify({ Before: { ProspectStage: "Follow Up" }, After: { ProspectID: pid, FirstName: "A", LastName: "B", ModifiedByName: "Asha", ProspectStage: stage, ModifiedOn: "2026-12-09 08:00:00", Phone: "+91-99" } });
qs.exec(`INSERT INTO zoho_inbox (dedupe_key, received_at, payload) VALUES ('a','x','${pay("P1", "Roadmap Done")}'),('b','x','${pay("P1", "Roadmap Done")}')`);
qi.exec(`INSERT INTO zoho_inbox (dedupe_key, received_at, payload) VALUES ('c','x','${pay("P2", "Not Interested")}')`);
const call = (path, init = {}) => W.fetch(new Request("https://w" + path, init), env, { waitUntil() {} });
console.log("stage", await (await call("/x?action=run&slot=stage", { headers: { "x-zs-token": "A" } })).json());
console.log("irr", await (await call("/x?action=run&slot=irrelevant", { headers: { "x-zs-token": "A" } })).json());
console.log("lsq webhook", (await call("/lsq/uzair/K", { method: "POST", body: pay("P3", "Discovery Call Done") })).status,
  (await call("/lsq/uzair/bad", { method: "POST", body: "{}" })).status, (await call("/lsq/uzair/K")).status);
const hpPay = (owner) => JSON.stringify({ Before: { OwnerIdName: "System" }, After: { ProspectID: "H1", FirstName: "C", Phone: "+91-9876543210", OwnerIdName: owner, ProspectStage: "New Lead" } });
await call("/lsq/hp/K", { method: "POST", body: hpPay("Amit  Ray") }); await call("/lsq/hp/K", { method: "POST", body: hpPay("Someone") });
await call("/lsq/elite/K", { method: "POST", body: JSON.stringify({ Before: { ProspectStage: "Re-enquired Lead" }, After: { ProspectID: "E1", Phone: "+91-9050149380", ModifiedByName: "System", Owner_FullName: "Piyush Singh", ProspectStage: "Follow Up For Closure", mx_Followup_comments: "call back" } }) });
fail = 1;
console.log("lsq", await (await call("/x?action=run&slot=lsq", { headers: { "x-zs-token": "A" } })).json());
console.log("adds", JSON.stringify(adds.map(([r, w, d]) => [r, w, d.length, d[0]["Team"] ?? d[0]["Team Name"] ?? d[0]["Phone Number"] ?? (d[0]["Stage Changed By"] && [d[0]["Stage Changed By"], d[0]["Phone"], d[0]["Phone call counter"], d[0]["Comment"]].join("|")) ?? d.map((x) => x.Status).join("/")])));
console.log("queues left", qs.prepare("select count(*) n from zoho_inbox").get().n, qi.prepare("select count(*) n from zoho_inbox").get().n,
  "inbox", db.prepare("select count(*) n from inbox").get().n, "pending", db.prepare("select count(*) n from pending").get().n);
console.log("health", await (await call("/health")).json());
