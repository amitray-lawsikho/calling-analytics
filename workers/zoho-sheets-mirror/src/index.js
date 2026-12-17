// zoho-sheets-mirror (Cloudflare Worker + D1 zoho_mirror; Amit, 9 Dec 2026). Moved from the Supabase edge function zoho-sheets:
// writes the same rows the Google Apps Scripts write into the Zoho copies of the LSQ live sheets. Google is never touched.
//
//   Stage Changed (Version 2)   <- queue zoho_inbox in D1 lsq_inbox_2 (filled by Worker lsq-webhook-buffer-2), 17 columns
//   Irrelevant/NI/Invalid       <- queue zoho_inbox in D1 lsq_inbox   (filled by Worker lsq-webhook-buffer),   13 columns + 3 tabs
//   5 Followup / Discovery / Roadmap Created sheets <- POST /lsq/<team>/<key> (LeadSquared's 2nd webhook), queue `inbox` here
//   High priority Live Lead Transfers (Elite)     <- POST /lsq/hp/<key>, same queue; kind "hp" in state lsq_sheets (Sheet1 + Log)
//   Elite Live Follow Up Sheet                    <- POST /lsq/elite/<key>, same queue; kind "elite" (14 columns; keep_days 0: its Apps Script's deleteOldRows has no trigger, Google keeps every row)
//
// One cron (every minute) works one queue per minute in turn (stage, irrelevant, lsq), so each run stays small for the free
// plan (10 ms CPU, 50 D1 queries, 50 sub-requests per run). Nightly 02:40 IST: rows older than the Apps Scripts keep.
// Zoho can refuse an add ("too many people are working on this spreadsheet") and still apply it minutes later, so a refused
// add is never resent at once: it waits in `pending` and is checked after 5 minutes.
// Keys (Zoho refresh token, client id / secret, lsq_key, admin key) live only in the D1 table `auth`, never in this repo.

const SHEET_API = "https://sheet.zoho.in/api/v2/";
const ACCOUNTS = "https://accounts.zoho.in/oauth/v2/token";
const TEAM_CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vRT73ztvPNZSvIu5WLxo-3WQ76JMAnt4P9dITd4EAbjSvuDytfgvdfri1WPXotCjm_Etnb80_Q7S-wf/pub?gid=0&single=true&output=csv";
const TEAMLIST = { resource: "ngu72b10445755b4949b39df7a88b5a2ff99d", worksheet: "Teamlist" };   // Zoho team_members_data_amit
const TZ = "Asia/Kolkata";
const BATCH = 60;              // events per queue per run
const DEDUPE_MS = 6 * 3600_000;

const STAGE_HEADERS = ["Timestamp", "ProspectID", "FirstName", "EmailAddress", "Phone", "Alternate_Phone_Number", "Source",
  "Old_Contact_Stage", "New_Contact_Stage", "Phone call counter", "Last Called Date", "Stage Changed By", "Stage_Changed_On",
  "Comments", "Team Name", "Vertical Name", "Date"];
const IRR_HEADERS = ["Timestamp", "Date", "Prospect ID", "Name", "Phone Number", "Email-ID", "Owner", "Contact Stage Old",
  "Contact Stage New", "Team", "Vertical", "Comments", "Dedupe Key"];
const LSQ_HEADERS = IRR_HEADERS.slice(0, 12);
const STAGE_SHEET_MAP = { "not interested": "Not Interested", "irrelevant": "Irrelevant", "invalid": "Invalid" };

const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

// ---------------------------------------------------------------- helpers (same as the Apps Scripts)
const norm = (v) => v === null || v === undefined ? "" : String(v).replace(/[ ​-‍﻿]/g, " ").replace(/\s+/g, " ").trim();
const val = (v) => { const s = norm(v); return !s || ["null", "undefined"].includes(s.toLowerCase()) ? "" : s; };
const phoneVal = (v) => { const s = val(v); return s.includes("-") ? s.substring(s.lastIndexOf("-") + 1).trim() : s; };
function parts(d) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(d);
  const g = (t) => f.find((p) => p.type === t).value;
  return { y: g("year"), m: g("month"), d: g("day"), H: g("hour") === "24" ? "00" : g("hour"), M: g("minute"), S: g("second") };
}
const stamp = (d) => { const p = parts(d); return `${p.d}/${p.m}/${p.y} ${p.H}:${p.M}:${p.S}`; };
const ddmmyyyy = (d) => { const p = parts(d); return `${p.d}/${p.m}/${p.y}`; };
async function sha1(s) {
  const b = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s)));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function payloadOf(raw) {
  if (raw && typeof raw === "object") return raw;
  let p = JSON.parse(String(raw)); if (typeof p === "string") p = JSON.parse(p); return p;
}

// ---------------------------------------------------------------- exact write count (for the daily budget)
// Every D1 answer says how many rows it wrote (meta.rows_written, the number Cloudflare bills against the 100,000 a day);
// the wrappers add them up, so the budget is measured, not estimated.
let WRITES = 0;
const addMeta = (r) => { WRITES += Number(r?.meta?.rows_written || 0); return r; };
function stmt(st) {
  return { _raw: st, bind: (...a) => stmt(st.bind(...a)), run: async () => addMeta(await st.run()), all: async () => addMeta(await st.all()),
    first: (...a) => st.first(...a) };
}
const counted = (db) => db && { prepare: (sql) => stmt(db.prepare(sql)),
  batch: async (list) => { const r = await db.batch(list.map((x) => x._raw)); r.forEach(addMeta); return r; } };
const countedEnv = (env) => ({ ...env, DB: counted(env.DB), Q_STAGE: counted(env.Q_STAGE), Q_IRR: counted(env.Q_IRR) });

// ---------------------------------------------------------------- D1 state
const getAuth = async (env, k) => (await env.DB.prepare("SELECT v FROM auth WHERE k = ?").bind(k).first())?.v || "";
const setAuth = (env, k, v) => env.DB.prepare(
  "INSERT INTO auth (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = datetime('now')").bind(k, v);
async function getState(env, k) {
  const r = await env.DB.prepare("SELECT v, updated_at FROM state WHERE k = ?").bind(k).first();
  return r ? { v: JSON.parse(r.v), at: Date.parse(r.updated_at + "Z") } : null;
}
const setState = (env, k, v) => env.DB.prepare(
  "INSERT INTO state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = datetime('now')").bind(k, JSON.stringify(v));
const log = (env, sheet, received, written, error) =>
  env.DB.prepare("INSERT INTO log (sheet, received, written, error) VALUES (?, ?, ?, ?)").bind(sheet, received ?? null, written ?? null, error ?? null).run();

// ---------------------------------------------------------------- team maps (1 h cache in D1)
function parseCsv(t) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true; else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && t[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
async function csvTeamMap(env) {   // the Google roster the two Apps Scripts read
  const st = await getState(env, "team_csv");
  if (st && Date.now() - st.at < 3600_000) return st.v;
  const map = {};
  try {
    const r = await fetch(TEAM_CSV_URL);
    if (r.ok) {
      const rows = parseCsv(await r.text());
      const h = (rows[0] || []).map((x) => norm(x).toLowerCase());
      const find = (c) => { for (const x of c) { const i = h.indexOf(x); if (i !== -1) return i; } return -1; };
      const ci = find(["caller name", "caller", "name"]), ti = find(["team name", "team"]), vi = find(["vertical", "vertical name"]);
      if (ci !== -1) for (const r2 of rows.slice(1)) {
        const caller = norm(r2[ci]); if (!caller) continue;
        map[caller.toLowerCase()] = { team: ti !== -1 ? norm(r2[ti]) : "", vertical: vi !== -1 ? norm(r2[vi]) : "" };
      }
    }
  } catch (_) { /* rows still land, just without team, like the Apps Script */ }
  if (Object.keys(map).length) { await setState(env, "team_csv", map).run(); return map; }
  return st?.v || {};
}
// The Zoho team_members_data_amit > Teamlist: every live sheet's team / vertical (Amit, 15 Dec 2026). Its Teamlist tab is filled
// by Zoho's own "Connect URLs" import of the published Google CSV. The last good list is kept in D1: a fetch that fails, comes
// back empty, or has under 80% of the last good list's callers (an import gone wrong, the Google link closed) is not used.
async function zohoTeamMap(env) {
  const st = await getState(env, "teamlist");
  if (st && Date.now() - st.at < 3600_000) return st.v;
  const map = {};
  try {
    const j = await zohoCall(env, TEAMLIST.resource, { method: "worksheet.records.fetch", worksheet_name: TEAMLIST.worksheet,
      header_row: "1", column_names: "Caller Name,Team Name,Vertical" });
    for (const r of j.records || []) {
      const caller = norm(r["Caller Name"]); if (!caller) continue;
      map[caller.toLowerCase()] = { team: norm(r["Team Name"]), vertical: norm(r["Vertical"]) };
    }
  } catch (_) { /* keep the last good list */ }
  const n = Object.keys(map).length, last = st?.v || {}, lastN = Object.keys(last).length;
  if (n && n >= 0.8 * lastN) { await setState(env, "teamlist", map).run(); return map; }
  if (n) await log(env, "teamlist", n, lastN, `Zoho Teamlist has ${n} callers, last good list ${lastN}: kept the last good list`);
  if (st) await setState(env, "teamlist", last).run();   // check again in an hour, not every run
  return last;
}
// Stage Changed (V2) and Irrelevant: state team_source = "zoho" (the Zoho Teamlist) or the Google CSV (until switched).
async function bufferTeamMap(env) {
  return (await getState(env, "team_source"))?.v === "zoho" ? zohoTeamMap(env) : csvTeamMap(env);
}

// ---------------------------------------------------------------- rows (ported 1:1 from the Apps Scripts)
function stageRow(raw, om, now) {
  let p;
  try { p = payloadOf(raw); } catch (_) {
    const bad = new Array(17).fill(""); bad[0] = stamp(now); bad[1] = "PARSE_FAIL"; bad[13] = String(raw).slice(0, 45000); bad[16] = ddmmyyyy(now);
    return { row: bad, key: "parsefail-" + now.getTime() + "-" + Math.random() };
  }
  const before = p.Before || {}, after = p.After || {};
  const prospectId = val(after.ProspectID), oldStage = val(before.ProspectStage), newStage = val(after.ProspectStage);
  let changedBy = val(after.ModifiedByName);
  if (!changedBy || changedBy.toLowerCase() === "system") changedBy = val(after.Owner_FullName);
  const stageChangedOn = val(after.ModifiedOn);
  const counterRaw = val(after.mx_Phone_call_counter);
  let comment = val(after.mx_Conversation_Summary); if (!comment) comment = val(after.mx_Bot_Call_Comments);
  const info = om[changedBy.toLowerCase()] || { team: "", vertical: "" };
  return { row: [stamp(now), prospectId, val(after.FirstName), val(after.EmailAddress), phoneVal(after.Phone), phoneVal(after.Mobile),
    val(after.Source), oldStage, newStage, counterRaw === "" ? 0 : counterRaw, val(after.mx_Last_Call_new), changedBy, stageChangedOn,
    comment, info.team, info.vertical, ddmmyyyy(now)], key: "d2_" + [prospectId, oldStage, newStage, changedBy, stageChangedOn].join("|") };
}
function resolveStageSheet(stage) {
  const key = norm(stage).toLowerCase(); if (!key) return "";
  if (STAGE_SHEET_MAP[key]) return STAGE_SHEET_MAP[key];
  for (const k of Object.keys(STAGE_SHEET_MAP)) if (key.indexOf(k) === 0) return STAGE_SHEET_MAP[k];
  return "";
}
function irrRow(raw, om, now) {
  let p;
  try { p = payloadOf(raw); } catch (_) {
    const row = [stamp(now), ddmmyyyy(now), "PARSE_FAIL", "", "", "", "", "", "", "", "", String(raw).slice(0, 45000), "parsefail-" + now.getTime()];
    return { row, key: "dk_" + row[12] };
  }
  const before = p.Before || {}, after = p.After || p || {};
  const prospectId = val(after.ProspectID);
  const firstName = val(after.FirstName), lastName = val(after.LastName);
  let owner = val(after.ModifiedByName); if (!owner || owner.toLowerCase() === "system") owner = val(after.Owner_FullName);
  const oldStage = val(before.ProspectStage), newStage = val(after.ProspectStage);
  const info = om[owner.toLowerCase()] || { team: "", vertical: "" };
  const dedupeKey = [prospectId, val(after.ModifiedOn) || val(after.ProspectStageModifiedOn) || "", newStage].join("|");
  return { row: [stamp(now), ddmmyyyy(now), prospectId, lastName ? (firstName + " " + lastName).trim() : firstName, phoneVal(after.Phone),
    val(after.EmailAddress), owner, oldStage, newStage, info.team, info.vertical, val(after.mx_Conversation_Summary), dedupeKey],
    key: "dk_" + dedupeKey, target: resolveStageSheet(newStage) };
}
function lsqRow(raw, at, om) {   // the 4 Followup / Discovery / Roadmap Apps Scripts (doPost); time = when the webhook reached us
  let p;
  try { p = payloadOf(raw); } catch (_) { return [stamp(at), "PARSE_FAIL", "", "", "", "", "", "", "", "", "", String(raw).slice(0, 45000)]; }
  const before = p.Before || {}, after = p.After || {};
  const firstName = val(after.FirstName), lastName = val(after.LastName);
  let owner = val(after.ModifiedByName); if (!owner || owner.toLowerCase() === "system") owner = val(after.Owner_FullName);
  const info = owner ? (om[owner.toLowerCase().trim()] || { team: "", vertical: "" }) : { team: "", vertical: "" };
  return [stamp(at), ddmmyyyy(at), val(after.ProspectID), lastName ? (firstName + " " + lastName).trim() : firstName,
    phoneVal(after.Phone), val(after.EmailAddress), owner, val(before.ProspectStage), val(after.ProspectStage),
    info.team, info.vertical, val(after.mx_Conversation_Summary)];
}

// High priority Live Lead Transfers (Elite Counsellors), its Apps Script (doPost): a lead goes to Sheet1 only when the
// owner before or after is OWNER; every call is written to Log as INSERTED / IGNORED / ERROR with the raw payload.
const HP_HEADERS = ["Timestamp", "Prospect ID", "First Name", "Email Address", "Phone Number", "Alternate Number (if any)",
  "Campaign Name", "Enquired Course", "Source", "Contact Stage", "Lead Assigned to"];
const HP_LOG_HEADERS = ["Time", "Status", "Raw Payload"];
const norm_ = (v) => (v || "").toString().trim().replace(/\s+/g, " ").toLowerCase();
function cleanPhone(n) {
  if (!n) return ""; n = n.toString().trim();
  if (n.includes("-")) n = n.split("-").pop();
  n = n.replace(/\D/g, ""); return n.length > 10 ? n.slice(-10) : n;
}
function hpRow(raw, at, owner) {   // -> { row | null, log }
  const rawText = String(raw || ""), t = stamp(at), logRow = (st) => [t, st, rawText.slice(0, 32000)];   // a Zoho cell holds 32,767 characters
  if (!rawText.trim()) return { row: null, log: logRow("EMPTY") };
  let data;
  try { data = JSON.parse(rawText); } catch (e) { return { row: null, log: logRow("ERROR: " + e.message) }; }
  const before = data.Before || {}, after = data.After || data || {};
  if (!(norm_(after.OwnerIdName) === owner || norm_(before.OwnerIdName) === owner)) return { row: null, log: logRow("IGNORED") };
  return { row: [t, after.ProspectID || "", after.FirstName || "", after.EmailAddress || "", cleanPhone(after.Phone), cleanPhone(after.Mobile),
    after.mx_Campaign_Name || "", after.mx_Enquired_Course || "", after.Source || "", after.ProspectStage || "", after.OwnerIdName || ""],
    log: logRow("INSERTED") };
}

// Elite Live Follow Up Sheet, its Apps Script (doPost): 14 columns into the first tab; blank fields trimmed only.
const ELITE_HEADERS = ["Timestamp", "Prospect ID", "Name", "EmailAddress", "Phone", "Alternate_Phone_Number", "Source",
  "Previous Contact Stage", "Current Contact Stage", "Phone call counter", "Last Called Date", "Stage Changed By", "Stage_Changed_On", "Comment"];
function eliteRow(raw, at) {
  const v = (x) => { if (x === null || x === undefined) return ""; const t = String(x).trim(); return t === "" || t.toLowerCase() === "null" ? "" : t; };
  const ph = (x) => { const t = v(x); return t && t.includes("-") ? t.substring(t.lastIndexOf("-") + 1).trim() : t; };
  let p;
  try { p = JSON.parse(String(raw)); if (typeof p === "string") p = JSON.parse(p); }
  catch (_) { return [stamp(at), "PARSE_FAIL", "", "", "", "", "", "", "", "", "", "", "", String(raw).slice(0, 32000)]; }
  const before = p.Before || {}, after = p.After || {};
  const counter = v(after.mx_Phone_call_counter);
  let changedBy = v(after.ModifiedByName);
  if (!changedBy || ["system", "admin"].includes(changedBy.toLowerCase())) changedBy = v(after.Owner_FullName);
  let comment = v(after.mx_Followup_comments); if (!comment) comment = v(after.mx_Bot_Call_Comments);
  return [stamp(at), v(after.ProspectID), v(after.FirstName), v(after.EmailAddress), ph(after.Phone), ph(after.Mobile), v(after.Source),
    v(before.ProspectStage), v(after.ProspectStage), counter === "" ? 0 : counter, v(after.mx_Last_Call_new), changedBy,
    v(after.ModifiedOn), comment];
}

// A read key is good when its SHA-256 is in state read_keys, or when it is a service key of one of our Supabase projects
// (state read_projects): the dashboards' jobs already hold that key as a secret, so no new secret is needed anywhere.
// Supabase itself checks the key (its admin API answers only to a service key); a good one is remembered by its hash.
async function readKeyOk(env, k, h) {
  const st = (await getState(env, "read_keys"))?.v || [];
  if (st.includes(h)) return true;
  for (const base of (await getState(env, "read_projects"))?.v || []) {
    const r = await fetch(`${base}/auth/v1/admin/users?per_page=1`, { headers: { apikey: k, Authorization: "Bearer " + k } });
    await r.body?.cancel();
    if (r.ok) { await setState(env, "read_keys", [...st, h].slice(-20)).run(); return true; }
  }
  return false;
}

// ---------------------------------------------------------------- Zoho
async function accessToken(env) {
  const exp = Number(await getAuth(env, "access_expires") || 0), tok = await getAuth(env, "access_token");
  if (tok && Date.now() < exp - 120_000) return tok;
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: await getAuth(env, "refresh_token"),
    client_id: await getAuth(env, "client_id"), client_secret: await getAuth(env, "client_secret") });
  const j = await (await fetch(ACCOUNTS, { method: "POST", body })).json();
  if (!j.access_token) throw new Error("Zoho sign-in failed: " + (j.error || "no token"));
  await env.DB.batch([setAuth(env, "access_token", j.access_token), setAuth(env, "access_expires", String(Date.now() + (j.expires_in || 3600) * 1000))]);
  return j.access_token;
}
async function zohoCall(env, resource, params, tries = 3) {
  let last = "";
  for (let i = 0; i < tries; i++) {
    const r = await fetch(SHEET_API + resource, { method: "POST", headers: { Authorization: "Zoho-oauthtoken " + await accessToken(env) },
      body: new URLSearchParams(params) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.status !== "failure") return j;
    last = `${r.status} ${JSON.stringify(j).slice(0, 150)}`;
    if (r.status === 429 || r.status >= 500) { if (i < tries - 1) await new Promise((s) => setTimeout(s, 3000 * (i + 1))); continue; }
    throw new Error(`Zoho ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  }
  throw new Error(`Zoho busy after ${tries} tries: ` + last);
}
async function countWhere(env, resource, worksheet, col, v) {
  const j = await zohoCall(env, resource, { method: "worksheet.records.fetch", worksheet_name: worksheet, header_row: "1",
    criteria: `"${col}"="${String(v).replace(/"/g, '\\"')}"`, column_names: col });
  return Number(j.records_count || (j.records || []).length || 0);
}
const addOnce = (env, resource, worksheet, data) =>
  zohoCall(env, resource, { method: "worksheet.records.add", worksheet_name: worksheet, header_row: "1", json_data: JSON.stringify(data) }, 1);
async function appendRows(env, resource, worksheet, headers, rows, probeCol) {
  const pi = headers.indexOf(probeCol);
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const data = chunk.map((r) => Object.fromEntries(headers.map((h, k) => [h, r[k] ?? ""])));
    const probe = String(chunk[chunk.length - 1][pi] ?? "");
    const before = probe ? await countWhere(env, resource, worksheet, probeCol, probe) : 0;
    try { await addOnce(env, resource, worksheet, data); }
    catch (e) {
      await env.DB.prepare("INSERT INTO pending (at, resource, worksheet, probe_col, probe, before, data, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(Date.now(), resource, worksheet, probeCol, probe, before, JSON.stringify(data), String(e.message).slice(0, 300)).run();
    }
  }
}
async function settlePending(env, resource) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM pending WHERE resource = ? AND tries < 99 AND at < ? ORDER BY id LIMIT 3").bind(resource, Date.now() - 300_000).all();
  for (const p of results || []) {
    if (p.probe && await countWhere(env, resource, p.worksheet, p.probe_col, p.probe) > p.before) {
      await env.DB.prepare("DELETE FROM pending WHERE id = ?").bind(p.id).run();   // it landed
    } else if (p.tries >= 3) {
      await env.DB.prepare("UPDATE pending SET tries = 99, error = 'gave up after 3 sends: ' || coalesce(error, '') WHERE id = ?").bind(p.id).run();
    } else {
      try { await addOnce(env, resource, p.worksheet, JSON.parse(p.data)); } catch (_) { /* checked again in 5 minutes */ }
      await env.DB.prepare("UPDATE pending SET at = ?, tries = tries + 1 WHERE id = ?").bind(Date.now(), p.id).run();
    }
  }
}

// ---------------------------------------------------------------- repeats (6 h, like the Apps Scripts' CacheService)
async function freshOnly(env, built) {
  const keys = await Promise.all(built.map((b) => sha1(b.key)));
  const { results } = await env.DB.prepare("SELECT key FROM seen WHERE key IN (SELECT value FROM json_each(?)) AND at > ?")
    .bind(JSON.stringify(keys), Date.now() - DEDUPE_MS).all();
  const seen = new Set((results || []).map((r) => r.key)), used = new Set(), fresh = [], freshKeys = [];
  built.forEach((b, i) => { const k = keys[i]; if (seen.has(k) || used.has(k)) return; used.add(k); fresh.push(b); freshKeys.push(k); });
  return { fresh, freshKeys };
}
async function markSeen(env, keys) {
  if (!keys.length) return;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO seen (key, at) SELECT value, ? FROM json_each(?) WHERE true ON CONFLICT(key) DO UPDATE SET at = excluded.at")
      .bind(Date.now(), JSON.stringify(keys)),
    env.DB.prepare("DELETE FROM seen WHERE at < ?").bind(Date.now() - DEDUPE_MS),
  ]);
}

// ---------------------------------------------------------------- the two Cloudflare buffer queues (stage, irrelevant)
async function drainBuffer(env, sheet) {
  const q = sheet === "stage" ? env.Q_STAGE : env.Q_IRR;
  const cfg = (await getState(env, "config"))?.v?.[sheet];
  if (!cfg?.resource) return { sheet, skipped: "not configured" };
  await settlePending(env, cfg.resource);
  const batchId = crypto.randomUUID(), now = Date.now();
  await q.batch([   // a run that died mid-way leaves rows claimed: give them back after 10 minutes
    q.prepare("UPDATE zoho_inbox SET batch_id = NULL WHERE batch_id IS NOT NULL AND claimed_at < ?").bind(new Date(now - 600_000).toISOString()),
    q.prepare(`UPDATE zoho_inbox SET batch_id = ?, claimed_at = ? WHERE id IN
      (SELECT id FROM zoho_inbox WHERE batch_id IS NULL AND attempts < 20 ORDER BY id LIMIT ?)`).bind(batchId, new Date(now).toISOString(), BATCH),
  ]);
  const { results } = await q.prepare("SELECT payload FROM zoho_inbox WHERE batch_id = ? ORDER BY id").bind(batchId).all();
  if (!results?.length) return { sheet, sent: 0 };
  try {
    const om = await bufferTeamMap(env), at = new Date();
    const built = results.map((r) => sheet === "stage" ? stageRow(r.payload, om, at) : irrRow(r.payload, om, at));
    const groups = {};
    if (sheet === "stage") groups[cfg.main] = built;
    else for (const b of built) { (groups[cfg.main] ||= []).push(b); if (b.target) (groups[b.target] ||= []).push(b); }
    let written = 0;
    for (const [ws, list] of Object.entries(groups)) {   // repeats tracked per tab, marked as soon as the tab is written
      const { fresh, freshKeys } = await freshOnly(env, ws === cfg.main ? list : list.map((b) => ({ ...b, key: b.key + "|" + ws })));
      if (!fresh.length) continue;
      await appendRows(env, cfg.resource, ws, sheet === "stage" ? STAGE_HEADERS : IRR_HEADERS, fresh.map((b) => b.row),
        sheet === "stage" ? "ProspectID" : "Dedupe Key");
      await markSeen(env, freshKeys);
      if (ws === cfg.main) written = fresh.length;
    }
    await q.prepare("DELETE FROM zoho_inbox WHERE batch_id = ?").bind(batchId).run();
    await log(env, sheet, results.length, written);
    return { sheet, sent: results.length, written };
  } catch (e) {
    await q.prepare("UPDATE zoho_inbox SET batch_id = NULL, attempts = attempts + 1, last_error = ? WHERE batch_id = ?")
      .bind(String(e.message).slice(0, 300), batchId).run();
    await log(env, sheet, results.length, 0, String(e.message).slice(0, 300));
    return { sheet, error: e.message };
  }
}

// ---------------------------------------------------------------- the 4 Followup / Discovery / Roadmap sheets (own queue)
async function drainLsq(env) {
  const sheets = (await getState(env, "lsq_sheets"))?.v || {};
  const res = {};
  let om = null;
  for (const [team, c] of Object.entries(sheets)) {
    await settlePending(env, c.resource);
    const batchId = crypto.randomUUID(), now = Date.now();
    await env.DB.batch([
      env.DB.prepare("UPDATE inbox SET batch_id = NULL WHERE team = ? AND batch_id IS NOT NULL AND claimed_at < ?").bind(team, now - 600_000),
      env.DB.prepare("UPDATE inbox SET batch_id = ?, claimed_at = ? WHERE id IN (SELECT id FROM inbox WHERE team = ? AND batch_id IS NULL ORDER BY id LIMIT ?)")
        .bind(batchId, now, team, BATCH),
    ]);
    const { results } = await env.DB.prepare("SELECT at, body FROM inbox WHERE batch_id = ? ORDER BY id").bind(batchId).all();
    if (!results?.length) { res[team] = 0; continue; }
    try {
      if (c.kind === "hp") {
        const built = results.map((r) => hpRow(r.body, new Date(r.at), norm_(c.owner || "amit ray")));
        await appendRows(env, c.resource, c.main, HP_HEADERS, built.filter((b) => b.row).map((b) => b.row), "Prospect ID");
        await appendRows(env, c.resource, c.log || "Log", HP_LOG_HEADERS, built.map((b) => b.log), "Time");
      } else if (c.kind === "elite") {
        await appendRows(env, c.resource, c.main, ELITE_HEADERS, results.map((r) => eliteRow(r.body, new Date(r.at))), "Prospect ID");
      } else {
        om ||= await zohoTeamMap(env);
        await appendRows(env, c.resource, c.main, LSQ_HEADERS, results.map((r) => lsqRow(r.body, new Date(r.at), om)), "Prospect ID");
      }
      await env.DB.prepare("DELETE FROM inbox WHERE batch_id = ?").bind(batchId).run();
      await log(env, "lsq:" + team, results.length, results.length);
      res[team] = results.length;
    } catch (e) {
      await env.DB.prepare("UPDATE inbox SET batch_id = NULL WHERE batch_id = ?").bind(batchId).run();
      await log(env, "lsq:" + team, results.length, 0, String(e.message).slice(0, 300));
      res[team] = e.message;
    }
  }
  return res;
}

// removeDuplicateProspects: one row per Prospect ID, the latest kept (rows are written in time order, so the last one)
async function hpDedupe(env, c) {
  const j = await zohoCall(env, c.resource, { method: "worksheet.records.fetch", worksheet_name: c.main, header_row: "1",
    column_names: "Prospect ID" });
  const last = {}, drop = [];
  for (const r of j.records || []) {
    const id = String(r["Prospect ID"] || "").trim(); if (!id) continue;
    if (last[id]) drop.push(last[id]);
    last[id] = r.row_index;
  }
  drop.sort((a, b) => b - a);   // bottom-up, so the row numbers still to delete do not move
  for (let i = 0; i < drop.length; i += 100) {
    await zohoCall(env, c.resource, { method: "worksheet.records.delete", worksheet_name: c.main, header_row: "1", delete_rows: "true",
      row_array: "[" + drop.slice(i, i + 100).join(",") + "]" });
  }
  return drop.length;
}

// ---------------------------------------------------------------- nightly: rows older than the Apps Scripts keep
async function retention(env) {
  const res = {};
  const del = async (name, resource, ws, days) => {
    const p = parts(new Date(Date.now() - days * 86400_000));
    try {
      res[`${name}:${ws}`] = (await zohoCall(env, resource, { method: "worksheet.records.delete", worksheet_name: ws, header_row: "1",
        criteria: `"Timestamp"<"${p.y}-${p.m}-${p.d}"`, delete_rows: "true" })).no_of_rows_deleted ?? "ok";
    } catch (e) { res[`${name}:${ws}`] = String(e.message).slice(0, 150); }
  };
  const cfg = (await getState(env, "config"))?.v || {};
  if (cfg.stage?.resource) await del("stage", cfg.stage.resource, cfg.stage.main, 60);
  if (cfg.irrelevant?.resource) for (const ws of [cfg.irrelevant.main, "Not Interested", "Irrelevant", "Invalid"]) await del("irrelevant", cfg.irrelevant.resource, ws, 90);
  for (const [team, c] of Object.entries((await getState(env, "lsq_sheets"))?.v || {})) {
    if (c.keep_days !== 0) await del("lsq:" + team, c.resource, c.main, c.keep_days || 90);   // 0 = keep everything
    if (c.kind === "hp") {
      await del("lsq:" + team, c.resource, c.log || "Log", 7);   // trimLog
      try { res[`lsq:${team}:dupes`] = await hpDedupe(env, c); } catch (e) { res[`lsq:${team}:dupes`] = String(e.message).slice(0, 150); }
    }
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM log WHERE at < datetime('now', '-14 days')"),
    env.DB.prepare("DELETE FROM pending WHERE tries >= 99 AND at < ?").bind(Date.now() - 14 * 86400_000),
  ]);
  await log(env, "retention", null, null, JSON.stringify(res).slice(0, 300));
  return res;
}

// ---------------------------------------------------------------- handlers
export default {
  async fetch(req, rawEnv, ctx) {
    const env = countedEnv(rawEnv);
    const u = new URL(req.url);
    const seg = u.pathname.split("/").filter(Boolean);
    try {
      // Zoho read gateway (Amit, 17 Dec 2026: the dashboards move from Google to Zoho): GET /read/<name>.csv[?k=<key>] returns
      // one Zoho tab as CSV, as the tab shows it (like Google's published CSV). Names and tabs are in D1 state read_sources
      // ({name: {resource, worksheet, public}}); a tab with customer data needs a key (?k= or header x-read-key): see readKeyOk.
      // Zoho's file is passed straight through (no parsing here), so a big tab costs the Worker almost no CPU time.
      if (seg[0] === "read" && req.method === "GET") {
        const name = String(seg[1] || "").replace(/\.csv$/i, "");
        const src = ((await getState(env, "read_sources"))?.v || {})[name];
        if (!src) return json({ error: "unknown sheet" }, 404);
        if (!src.public) {
          const k = u.searchParams.get("k") || req.headers.get("x-read-key") || "";
          const h = k ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(k)))]
            .map((b) => b.toString(16).padStart(2, "0")).join("") : "";
          if (!h || !(await readKeyOk(env, k, h))) return json({ error: "unauthorized" }, 401);
        }
        const q = new URLSearchParams({ method: "workbook.download", format: "csv", worksheet_name: src.worksheet });
        for (let a = 1; a <= 3; a++) {
          const r = await fetch(`${SHEET_API}download/${src.resource}?${q}`, { method: "POST",
            headers: { Authorization: "Zoho-oauthtoken " + await accessToken(env) } });
          const ct = r.headers.get("content-type") || "";
          if (r.ok && !/json/i.test(ct)) return new Response(r.body, { headers: { "content-type": "text/csv; charset=utf-8",
            "cache-control": "no-store", "x-zoho-sheet": name } });
          const t = await r.text();
          if (a === 3 || !(r.status === 429 || r.status >= 500)) return json({ error: `Zoho ${r.status}: ${t.slice(0, 200)}` }, 502);
          await new Promise((s) => setTimeout(s, 1500 * a));
        }
      }
      // LeadSquared's 2nd webhook: /lsq/<team>/<key>. LSQ drops any ?query, so the key is in the path; LSQ probes with GET first.
      if (seg[0] === "lsq") {
        if (req.method !== "POST") return json({ ok: true, service: "zoho-sheets-mirror lsq" });
        const team = seg[1] || "", key = seg[2] || "";
        const lsqKey = await getAuth(env, "lsq_key");
        if (!lsqKey || key !== lsqKey) return json({ error: "unauthorized" }, 401);
        if (!((await getState(env, "lsq_sheets"))?.v || {})[team]) return json({ error: "unknown team" }, 404);
        const body = await req.text();
        if (!body.trim()) return json({ ok: true, probe: true });
        await env.DB.prepare("INSERT INTO inbox (at, team, body) VALUES (?, ?, ?)").bind(new Date().toISOString(), team, body).run();
        return json({ ok: true });   // a 500 (D1 down) makes LSQ retry
      }
      if (seg[0] === "health") {
        const c = await env.DB.prepare(`SELECT (SELECT count(*) FROM inbox) inbox, (SELECT count(*) FROM pending WHERE tries < 99) pending,
          (SELECT count(*) FROM pending WHERE tries >= 99) gave_up, (SELECT max(at) FROM log) last_run`).first();
        const qs = await Promise.all([env.Q_STAGE, env.Q_IRR].map((q) => q.prepare("SELECT count(*) n FROM zoho_inbox").first()));
        const errs = await env.DB.prepare("SELECT at, sheet, error FROM log WHERE error IS NOT NULL AND sheet <> 'retention' ORDER BY id DESC LIMIT 3").all();
        return json({ ok: true, version: "7", ...c, budget: (await getState(env, "budget"))?.v || null, stage_queue: qs[0]?.n, irrelevant_queue: qs[1]?.n, started: (await getState(env, "started"))?.v || false,
          last_errors: errs.results });
      }
      const admin = await getAuth(env, "admin_key");
      // Drain now, from a browser: /drain/<admin_key> runs all three queues once (stage, irrelevant, the 4 LSQ sheets).
      // Within the daily write budget by default; ?force=1 goes past it (use sparingly: the account's 100,000 writes a day
      // are shared with the Google webhook buffers).
      if (seg[0] === "drain") {
        if (!admin || seg[1] !== admin) return json({ error: "unauthorized" }, 401);
        const force = u.searchParams.get("force") === "1", out = {};
        for (const slot of ["stage", "irrelevant", "lsq"]) {
          try { out[slot] = await runSlot(env, slot, force); } catch (e) { out[slot] = { error: String(e.message).slice(0, 200) }; }
        }
        return json({ ok: true, forced: force, ...out });
      }
      // admin: header x-zs-token = auth 'admin_key'

      if (!admin || req.headers.get("x-zs-token") !== admin) return json({ error: "unauthorized" }, 401);
      const action = u.searchParams.get("action") || "";
      if (action === "auth" && req.method === "POST") {   // copy the Zoho keys in (server to server, never shown)
        const b = await req.json();
        const allowed = ["refresh_token", "client_id", "client_secret", "lsq_key"];
        await env.DB.batch(Object.entries(b).filter(([k, v]) => allowed.includes(k) && v).map(([k, v]) => setAuth(env, k, String(v))));
        await env.DB.batch([setAuth(env, "access_token", ""), setAuth(env, "access_expires", "0")]);
        await accessToken(env);
        return json({ ok: true, stored: Object.keys(b).filter((k) => allowed.includes(k)) });
      }
      if (action === "run") return json(await runSlot(env, u.searchParams.get("slot") || "stage"));
      if (action === "retention") return json(await retention(env));
      if (action === "zoho" && req.method === "POST") { const b = await req.json(); return json(await zohoCall(env, b.resource, b.params)); }
      return json({ error: "unknown request" }, 400);
    } catch (e) {
      return json({ ok: false, error: String(e.message || e).slice(0, 300) }, 500);
    }
  },

  async scheduled(event, rawEnv, ctx) {
    const env = countedEnv(rawEnv);
    const t = new Date(event.scheduledTime);
    ctx.waitUntil((async () => {
      if (!(await getState(env, "started"))?.v) return;   // switched on by hand once the Supabase mirror is stopped
      if (t.getUTCHours() === 21 && t.getUTCMinutes() === 10) { await retention(env); return; }   // 02:40 IST
      const slot = ["stage", "irrelevant", "lsq"][t.getUTCMinutes() % 3];
      try { await runSlot(env, slot); } catch (e) { await log(env, slot, null, null, String(e.message).slice(0, 300)); }
    })());
  },
};

// Free-plan guard: D1's 100,000 rows written a day are shared by the whole account, the two LSQ buffer Workers (the Google
// path) included. The mirror adds up what it really writes (D1's own count) and stops for the rest of the UTC day at
// WRITE_BUDGET, so it can never take the Google path down. Events wait in their queues meanwhile; nothing is lost.
const WRITE_BUDGET = 40000;
async function runSlot(env, slot, force = false) {
  const day = new Date().toISOString().slice(0, 10);
  const b = (await getState(env, "budget"))?.v;
  const used = b?.day === day ? b.rows : 0;
  if (used >= WRITE_BUDGET && !force) return { slot, paused: "daily write budget reached", used };
  const before = WRITES;
  const res = slot === "lsq" ? await drainLsq(env) : await drainBuffer(env, slot);
  const wrote = WRITES - before;
  if (wrote) await setState(env, "budget", { day, rows: used + wrote + 2 }).run();
return { ...res, budget_used: used + (wrote ? wrote + 2 : 0) };
}
