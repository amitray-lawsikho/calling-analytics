// zoho-sheets (Calling project): mirrors the two LSQ live sheets into Zoho Sheet (Amit, 8 Dec 2026). The Cloudflare
// webhook workers keep sending to the Google Apps Scripts exactly as before; they also send the same batches here, and
// this function writes the SAME rows the Apps Scripts write (ported 1:1) into the Zoho copies. Google is never touched.
//   POST ?sheet=stage       (lsq-webhook-buffer-2)  -> Stage Changed (Version 2): 17 columns A..Q, one tab
//   POST ?sheet=irrelevant  (lsq-webhook-buffer)    -> Irrelevant/Not Interested/Invalid: 13 columns A..M, Combined Data +
//                                                      Not Interested / Irrelevant / Invalid by new-stage prefix
//   POST ?action=setup      (GitHub workflow)       -> stores the Zoho Sheet refresh token
//   POST ?action=retention  (pg_cron, nightly)      -> drops rows older than 60 / 90 days, like deleteOldRows
//   POST ?action=config     (by hand)               -> sheet ids / tab names
//   POST /lsq/<team>/<key>  (LeadSquared, 2nd webhook) -> Followup / Discovery / Roadmap Created live sheets (Amit, 9 Dec 2026):
//        the raw body is queued in zoho.inbox and answered at once; ?action=drain (pg_cron, every minute) writes the queued
//        events to the team's Zoho copy (Combined Data, 12 columns A..L like the 4 Apps Scripts, team / vertical from the Zoho
//        team_members_data_amit > Teamlist). The Apps Scripts keep their own LSQ webhook, unchanged.
// Body for the sheets: {"records":[<raw LSQ payload>, ...]} - the Worker's batch format. Header x-zs-token must match.
// verify_jwt = false (the callers are a Worker and GitHub), checked against zoho.auth 'zs_token' / 'zs_setup_token'.
import postgres from "https://deno.land/x/postgresjs@v3.4.4/mod.js";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 4, prepare: false });
const SHEET_API = "https://sheet.zoho.in/api/v2/";
const ACCOUNTS = "https://accounts.zoho.in/oauth/v2/token";
const TEAM_CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vRT73ztvPNZSvIu5WLxo-3WQ76JMAnt4P9dITd4EAbjSvuDytfgvdfri1WPXotCjm_Etnb80_Q7S-wf/pub?gid=0&single=true&output=csv";
const TZ = "Asia/Kolkata";

const STAGE_HEADERS = ["Timestamp", "ProspectID", "FirstName", "EmailAddress", "Phone", "Alternate_Phone_Number", "Source",
  "Old_Contact_Stage", "New_Contact_Stage", "Phone call counter", "Last Called Date", "Stage Changed By", "Stage_Changed_On",
  "Comments", "Team Name", "Vertical Name", "Date"];
const IRR_HEADERS = ["Timestamp", "Date", "Prospect ID", "Name", "Phone Number", "Email-ID", "Owner", "Contact Stage Old",
  "Contact Stage New", "Team", "Vertical", "Comments", "Dedupe Key"];
const STAGE_SHEET_MAP: Record<string, string> = { "not interested": "Not Interested", "irrelevant": "Irrelevant", "invalid": "Invalid" };
const DEDUPE_HOURS = 6;

const out = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

// ---------------------------------------------------------------- helpers (same as the Apps Scripts)
const norm = (v: unknown) => v === null || v === undefined ? "" :
  String(v).replace(/[\u00A0\u200B-\u200D\uFEFF]/g, " ").replace(/\s+/g, " ").trim();
const val = (v: unknown) => { const s = norm(v); return !s || ["null", "undefined"].includes(s.toLowerCase()) ? "" : s; };
const phoneVal = (v: unknown) => { const s = val(v); return s.includes("-") ? s.substring(s.lastIndexOf("-") + 1).trim() : s; };
const normalizeKey = (s: unknown) => norm(s).toLowerCase();
function parts(d: Date) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(d);
  const g = (t: string) => f.find((p) => p.type === t)!.value;
  return { y: g("year"), m: g("month"), d: g("day"), H: g("hour") === "24" ? "00" : g("hour"), M: g("minute"), S: g("second") };
}
const stamp = (d: Date) => { const p = parts(d); return `${p.d}/${p.m}/${p.y} ${p.H}:${p.M}:${p.S}`; };   // dd/MM/yyyy HH:mm:ss IST
const ddmmyyyy = (d: Date) => { const p = parts(d); return `${p.d}/${p.m}/${p.y}`; };
async function md5(s: string) {
  const b = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s)));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- team map (published CSV, 1 h cache)
let teamCache: { at: number; map: Record<string, { team: string; vertical: string }> } | null = null;
function parseCsv(t: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = "", q = false;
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
async function ownerMap() {
  if (teamCache && Date.now() - teamCache.at < 3600_000) return teamCache.map;
  const map: Record<string, { team: string; vertical: string }> = {};
  try {
    const r = await fetch(TEAM_CSV_URL);
    if (r.ok) {
      const rows = parseCsv(await r.text());
      const h = (rows[0] || []).map(normalizeKey);
      const find = (c: string[]) => { for (const x of c) { const i = h.indexOf(x); if (i !== -1) return i; } return -1; };
      const ci = find(["caller name", "caller", "name"]), ti = find(["team name", "team"]), vi = find(["vertical", "vertical name"]);
      if (ci !== -1) for (const r2 of rows.slice(1)) {
        const caller = norm(r2[ci]); if (!caller) continue;
        map[normalizeKey(caller)] = { team: ti !== -1 ? norm(r2[ti]) : "", vertical: vi !== -1 ? norm(r2[vi]) : "" };
      }
    }
  } catch (_) { /* rows still land, just without team, like the Apps Script */ }
  teamCache = { at: Date.now(), map };
  return map;
}

// ---------------------------------------------------------------- rows (ported 1:1)
type Built = { row: unknown[]; key: string; parseFail: boolean; target?: string };
function payloadOf(raw: unknown) {
  if (raw && typeof raw === "object") return raw as Record<string, any>;
  let p = JSON.parse(String(raw)); if (typeof p === "string") p = JSON.parse(p); return p;
}
function stageRow(raw: unknown, om: Record<string, any>): Built {
  const now = new Date();
  let p: Record<string, any>;
  try { p = payloadOf(raw); } catch (_) {
    const bad = new Array(17).fill(""); bad[0] = stamp(now); bad[1] = "PARSE_FAIL"; bad[13] = String(raw).slice(0, 45000); bad[16] = ddmmyyyy(now);
    return { row: bad, key: "parsefail-" + now.getTime() + "-" + Math.random(), parseFail: true };
  }
  const before = p.Before || {}, after = p.After || {};
  const prospectId = val(after.ProspectID), oldStage = val(before.ProspectStage), newStage = val(after.ProspectStage);
  let changedBy = val(after.ModifiedByName);
  if (!changedBy || changedBy.toLowerCase() === "system") changedBy = val(after.Owner_FullName);
  const stageChangedOn = val(after.ModifiedOn);
  const counterRaw = val(after.mx_Phone_call_counter);
  let comment = val(after.mx_Conversation_Summary); if (!comment) comment = val(after.mx_Bot_Call_Comments);
  const info = om[normalizeKey(changedBy)] || { team: "", vertical: "" };
  const row = [stamp(now), prospectId, val(after.FirstName), val(after.EmailAddress), phoneVal(after.Phone), phoneVal(after.Mobile),
    val(after.Source), oldStage, newStage, counterRaw === "" ? 0 : counterRaw, val(after.mx_Last_Call_new), changedBy, stageChangedOn,
    comment, info.team, info.vertical, ddmmyyyy(now)];
  return { row, key: "d2_" + [prospectId, oldStage, newStage, changedBy, stageChangedOn].join("|"), parseFail: false };
}
function resolveStageSheet(stage: string) {
  const key = norm(stage).toLowerCase(); if (!key) return "";
  if (STAGE_SHEET_MAP[key]) return STAGE_SHEET_MAP[key];
  for (const k of Object.keys(STAGE_SHEET_MAP)) if (key.indexOf(k) === 0) return STAGE_SHEET_MAP[k];
  return "";
}
function irrRow(raw: unknown, om: Record<string, any>): Built {
  const now = new Date();
  let p: Record<string, any>;
  try { p = payloadOf(raw); } catch (_) {
    const row = [stamp(now), ddmmyyyy(now), "PARSE_FAIL", "", "", "", "", "", "", "", "", String(raw).slice(0, 45000), "parsefail-" + now.getTime()];
    return { row, key: "dk_" + row[12], parseFail: true };
  }
  const before = p.Before || {}, after = p.After || p || {};
  const prospectId = val(after.ProspectID);
  const firstName = val(after.FirstName), lastName = val(after.LastName);
  const name = lastName ? (firstName + " " + lastName).trim() : firstName;
  let owner = val(after.ModifiedByName); if (!owner || owner.toLowerCase() === "system") owner = val(after.Owner_FullName);
  const oldStage = val(before.ProspectStage), newStage = val(after.ProspectStage);
  const info = om[owner.toLowerCase()] || { team: "", vertical: "" };
  const dedupeKey = [prospectId, val(after.ModifiedOn) || val(after.ProspectStageModifiedOn) || "", newStage].join("|");
  const row = [stamp(now), ddmmyyyy(now), prospectId, name, phoneVal(after.Phone), val(after.EmailAddress), owner, oldStage, newStage,
    info.team, info.vertical, val(after.mx_Conversation_Summary), dedupeKey];
  return { row, key: "dk_" + dedupeKey, parseFail: false, target: resolveStageSheet(newStage) };
}

// ---------------------------------------------------------------- dedupe (6 h, like CacheService)
async function freshOnly(built: Built[]) {
  const keys = await Promise.all(built.map((b) => md5(b.key)));
  const seen = new Set((await sql`select key from zoho.seen where key = any(${keys}) and at > now() - make_interval(hours => ${DEDUPE_HOURS})`)
    .map((r: any) => r.key));
  const used = new Set<string>(), fresh: Built[] = [], freshKeys: string[] = [];
  built.forEach((b, i) => { const k = keys[i]; if (seen.has(k) || used.has(k)) return; used.add(k); fresh.push(b); freshKeys.push(k); });
  return { fresh, freshKeys };
}
async function markSeen(keys: string[]) {
  if (!keys.length) return;
  await sql`insert into zoho.seen ${sql(keys.map((key) => ({ key })))} on conflict (key) do update set at = now()`;
  await sql`delete from zoho.seen where at < now() - make_interval(hours => ${DEDUPE_HOURS})`;
}

// ---------------------------------------------------------------- Zoho
async function getAuth(k: string) { const r = await sql`select v from zoho.auth where k = ${k}`; return r[0]?.v || ""; }
async function accessToken() {
  const exp = Number(await getAuth("access_expires") || 0), tok = await getAuth("access_token");
  if (tok && Date.now() < exp - 120_000) return tok;
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: await getAuth("refresh_token"),
    client_id: await getAuth("client_id"), client_secret: await getAuth("client_secret") });
  const j = await (await fetch(ACCOUNTS, { method: "POST", body })).json();
  if (!j.access_token) throw new Error("Zoho sign-in failed: " + (j.error || "no token"));
  await sql`insert into zoho.auth (k, v) values ('access_token', ${j.access_token}), ('access_expires', ${String(Date.now() + (j.expires_in || 3600) * 1000)})
            on conflict (k) do update set v = excluded.v, updated_at = now()`;
  return j.access_token as string;
}
// WorkDrive (Amit, 18 Dec 2026: report uploads into the Amit folders): its own grant (wd_refresh_token, WorkDrive scopes)
const WD = "https://www.zohoapis.in/workdrive/api/v1/";
async function wdToken() {
  const exp = Number(await getAuth("wd_access_expires") || 0), tok = await getAuth("wd_access_token");
  if (tok && Date.now() < exp - 120_000) return tok;
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: await getAuth("wd_refresh_token"),
    client_id: await getAuth("client_id"), client_secret: await getAuth("client_secret") });
  const j = await (await fetch(ACCOUNTS, { method: "POST", body })).json();
  if (!j.access_token) throw new Error("Zoho WorkDrive sign-in failed: " + (j.error || "no token"));
  await sql`insert into zoho.auth (k, v) values ('wd_access_token', ${j.access_token}), ('wd_access_expires', ${String(Date.now() + (j.expires_in || 3600) * 1000)})
            on conflict (k) do update set v = excluded.v, updated_at = now()`;
  return j.access_token as string;
}
async function wd(path: string, init: RequestInit = {}) {
  const r = await fetch(WD + path, { ...init, headers: { Accept: "application/vnd.api+json", Authorization: "Zoho-oauthtoken " + await wdToken(),
    ...(init.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`WorkDrive ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  return j;
}
async function wdChildren(folder: string) {
  const all: any[] = [];
  for (let off = 0; off < 2000; off += 50) {
    const j = await wd(`files/${folder}/files?page%5Blimit%5D=50&page%5Boffset%5D=${off}`);
    const d = (j.data || []).map((f: any) => ({ id: f.id, name: f.attributes?.name, type: f.attributes?.type,
      is_folder: !!f.attributes?.is_folder, modified: f.attributes?.modified_time, link: f.attributes?.permalink }));
    all.push(...d);
    if (d.length < 50) break;
  }
  return all;
}
async function wdFolder(parent: string, name: string) {   // a subfolder by name, made on first use
  const hit = (await wdChildren(parent)).find((f) => f.is_folder && f.name === name);
  if (hit) return hit.id as string;
  const j = await wd("files", { method: "POST", headers: { "Content-Type": "application/vnd.api+json" },
    body: JSON.stringify({ data: { attributes: { name, parent_id: parent }, type: "files" } }) });
  return j.data.id as string;
}
const stem = (n: string) => String(n || "").replace(/\.(xlsx|pdf|csv|docx|zsheet)$/i, "").trim().toLowerCase();
async function wdUpload(parent: string, name: string, data: Uint8Array) {
  // same name again = the earlier copy is replaced (WorkDrive may keep an uploaded xlsx under its name without ".xlsx")
  const before = (await wdChildren(parent)).filter((f) => !f.is_folder && stem(f.name) === stem(name));
  const fd = new FormData();
  fd.append("content", new Blob([data]), name);
  const q = new URLSearchParams({ filename: name, parent_id: parent, "override-name-exist": "true" });
  const j = await wd("upload?" + q, { method: "POST", body: fd });
  const a = j.data?.[0]?.attributes || {};
  const id = a.resource_id || a.resourceId || "";
  for (const f of before) if (f.id !== id) {   // an older copy under another spelling of the name goes to the trash
    await wd(`files/${f.id}`, { method: "PATCH", headers: { "Content-Type": "application/vnd.api+json" },
      body: JSON.stringify({ data: { attributes: { status: "51" }, type: "files" } }) }).catch(() => null);
  }
  return { id, name: a.FileName || name, link: a.Permalink || a.permalink || (id ? `https://workdrive.zoho.in/file/${id}` : "") };
}
async function zohoCall(resource: string, params: Record<string, string>, tries = 4) {
  let last = "";
  for (let i = 0; i < tries; i++) {
    const r = await fetch(SHEET_API + resource, { method: "POST", headers: { Authorization: "Zoho-oauthtoken " + await accessToken() },
      body: new URLSearchParams(params) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.status !== "failure") return j;
    last = `${r.status} ${JSON.stringify(j).slice(0, 150)}`;
    if (r.status === 429 || r.status >= 500) { if (i < tries - 1) await new Promise((s) => setTimeout(s, 3000 * (i + 1))); continue; }
    throw new Error(`Zoho ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  }
  throw new Error(`Zoho busy after ${tries} tries: ` + last);
}
// Zoho can answer "too many people are working on this spreadsheet" (500) on a big sheet and STILL add the rows, sometimes
// minutes later (seen on Combined Data, 8 Dec 2026: every retry landed too, so rows were doubled). So an add is never
// repeated straight away. A refused chunk is parked in zoho.pending with its last row as a marker; from 5 minutes on,
// each run looks for the marker: there -> it landed, drop it; still missing after 5 more minutes -> send it once more.
async function countWhere(resource: string, worksheet: string, col: string, v: string) {
  const j = await zohoCall(resource, { method: "worksheet.records.fetch", worksheet_name: worksheet, header_row: "1",
    criteria: `"${col}"="${v.replace(/"/g, '\\"')}"`, column_names: col });
  return Number(j.records_count || (j.records || []).length || 0);
}
async function addOnce(resource: string, worksheet: string, data: unknown[]) {
  await zohoCall(resource, { method: "worksheet.records.add", worksheet_name: worksheet, header_row: "1", json_data: JSON.stringify(data) }, 1);
}
async function appendRows(resource: string, worksheet: string, headers: string[], rows: unknown[][], probeCol: string) {
  const pi = headers.indexOf(probeCol);
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const data = chunk.map((r) => Object.fromEntries(headers.map((h, k) => [h, r[k] ?? ""])));
    const probe = String(chunk[chunk.length - 1][pi] ?? "");
    const before = probe ? await countWhere(resource, worksheet, probeCol, probe) : 0;
    try { await addOnce(resource, worksheet, data); }
    catch (e) {
      await sql`insert into zoho.pending (resource, worksheet, probe_col, probe, before, data, error)
                values (${resource}, ${worksheet}, ${probeCol}, ${probe}, ${before}, ${sql.json(data)}, ${String((e as Error).message).slice(0, 300)})`;
    }
  }
}
async function settlePending(resource: string) {
  const rows = await sql`select * from zoho.pending where resource = ${resource} and tries < 99 and at < now() - interval '5 minutes' order by id limit 5`;
  for (const p of rows) {
    if (p.probe && await countWhere(resource, p.worksheet, p.probe_col, p.probe) > p.before) {
      await sql`delete from zoho.pending where id = ${p.id}`;   // it landed
    } else if (p.tries >= 3) {
      await sql`update zoho.pending set tries = 99, error = 'gave up after 3 sends: ' || coalesce(error, '') where id = ${p.id}`;
    } else {
      try { await addOnce(resource, p.worksheet, p.data); } catch (_) { /* checked again in 5 minutes */ }
      await sql`update zoho.pending set at = now(), tries = tries + 1 where id = ${p.id}`;
    }
  }
}
async function config() { const r = await sql`select v from zoho.state where k = 'config'`; return r[0]?.v || {}; }

// ---------------------------------------------------------------- Followup / Discovery / Roadmap Created live sheets
const LSQ_HEADERS = ["Timestamp", "Date", "Prospect ID", "Name", "Phone Number", "Email-ID", "Owner", "Contact Stage Old",
  "Contact Stage New", "Team", "Vertical", "Comments"];
const TEAMLIST = { resource: "ngu72b10445755b4949b39df7a88b5a2ff99d", worksheet: "Teamlist" };   // Zoho team_members_data_amit
async function zohoTeamMap(): Promise<Record<string, { team: string; vertical: string }>> {
  const st = (await sql`select v, updated_at from zoho.state where k = 'teamlist'`)[0];
  if (st && Date.now() - new Date(st.updated_at).getTime() < 3600_000) return st.v;
  const map: Record<string, { team: string; vertical: string }> = {};
  try {
    const j = await zohoCall(TEAMLIST.resource, { method: "worksheet.records.fetch", worksheet_name: TEAMLIST.worksheet,
      header_row: "1", column_names: "Caller Name,Team Name,Vertical" });
    for (const r of j.records || []) {
      const caller = norm(r["Caller Name"]); if (!caller) continue;
      map[caller.toLowerCase()] = { team: norm(r["Team Name"]), vertical: norm(r["Vertical"]) };
    }
  } catch (_) { if (st) return st.v; }   // keep the last good list if Zoho is busy
  if (Object.keys(map).length) {
    await sql`insert into zoho.state (k, v) values ('teamlist', ${sql.json(map)}) on conflict (k) do update set v = excluded.v, updated_at = now()`;
  }
  return Object.keys(map).length ? map : (st?.v || {});
}
// The row the 4 Apps Scripts write (doPost), column for column; the time is when the webhook reached us, in IST.
function lsqRow(raw: string, at: Date, om: Record<string, any>) {
  let p: Record<string, any>;
  try { p = JSON.parse(raw); if (typeof p === "string") p = JSON.parse(p); } catch (_) {
    return [stamp(at), "PARSE_FAIL", "", "", "", "", "", "", "", "", "", raw.slice(0, 45000)];
  }
  const before = p.Before || {}, after = p.After || {};
  const firstName = val(after.FirstName), lastName = val(after.LastName);
  let owner = val(after.ModifiedByName); if (!owner || owner.toLowerCase() === "system") owner = val(after.Owner_FullName);
  const info = owner ? (om[owner.toLowerCase().trim()] || { team: "", vertical: "" }) : { team: "", vertical: "" };
  return [stamp(at), ddmmyyyy(at), val(after.ProspectID), lastName ? (firstName + " " + lastName).trim() : firstName,
    phoneVal(after.Phone), val(after.EmailAddress), owner, val(before.ProspectStage), val(after.ProspectStage),
    info.team, info.vertical, val(after.mx_Conversation_Summary)];
}
async function drainLsq() {
  const sheets = (await sql`select v from zoho.state where k = 'lsq_sheets'`)[0]?.v || {};
  const waiting = await sql`select team, count(*)::int n from zoho.inbox group by team`;
  const om = waiting.length ? await zohoTeamMap() : {};
  const res: Record<string, unknown> = {};
  // the 4 workbooks are written side by side, so one slow sheet does not hold up the others
  await Promise.all((Object.entries(sheets) as [string, any][]).map(async ([team, c]) => {
    let rows: any[] = [];
    try {
      await settlePending(c.resource);
      // taken out of the queue in one step, so a run that overlaps the next minute's cannot write the same events twice
      rows = await sql`delete from zoho.inbox where id in (select id from zoho.inbox where team = ${team} order by id limit 300
                       for update skip locked) returning id, at, team, body`;
      if (!rows.length) { res[team] = 0; return; }
      rows.sort((a, b) => Number(a.id) - Number(b.id));
      await appendRows(c.resource, c.main, LSQ_HEADERS, rows.map((r: any) => lsqRow(r.body, new Date(r.at), om)), "Prospect ID");
      res[team] = rows.length;
      await sql`insert into zoho.log (sheet, received, written) values (${"lsq:" + team}, ${rows.length}, ${rows.length})`;
    } catch (e) {
      // nothing was handed to Zoho (a refused add is parked in zoho.pending, not thrown): put the events back for next minute
      if (rows.length) await sql`insert into zoho.inbox ${sql(rows.map((r: any) => ({ id: r.id, at: r.at, team: r.team, body: r.body })))}`;
      res[team] = String((e as Error).message).slice(0, 200);
      await sql`insert into zoho.log (sheet, error) values (${"lsq:" + team}, ${String(res[team])})`;
    }
  }));
  return res;
}


// ---------------------------------------------------------------- Follow Up / Discovery / Roadmap tabs and their pivots (Amit, 9 Dec 2026)
// The copies into Zoho were values only, so these tabs were frozen. ?action=views (once per workbook) puts back the Google
// FILTER formulas and rebuilds the 3 pivot tabs as formula pivots (team x day of a chosen month, count of the stage), so they
// follow Combined Data by themselves. Zoho Sheet takes ';' between arguments.
const CD = (c: string) => `'Combined Data'!$${c}$2:$${c}$100000`;
const S = "DATE(VALUE(RIGHT($B$2;4));VALUE(LEFT($B$2;2));1)", E = `EOMONTH(${S};0)`;
const FILTER_TABS: [string, string][] = [
  ["Follow Up", `REGEXMATCH(${CD("I")};"Follow")`],
  ["Discovery", `${CD("I")}="Discovery Call Done"`],
  ["Roadmap", `REGEXMATCH(${CD("I")};"Roadmap")`],
];
const PIVOTS: [string, string, string, string][] = [   // tab, title, regex for the team list, COUNTIFS criterion
  ["Follow Up Pivots", "TEAMWISE FOLLOWUPS", "^Follow Up For Closure$", "Follow Up For Closure"],
  ["Discovery Pivots", "TEAMWISE DISCOVERY", "^Discovery Call Done$", "Discovery Call Done"],
  ["Roadmap Pivots", "TEAMWISE ROADMAPS", "^Roadmap.Done$", "Roadmap?Done"],   // '.' / '?' also match the no-break space LSQ sometimes sends
];
async function setCell(res: string, ws: string, row: number, col: number, content: string) {
  await zohoCall(res, { method: "cell.content.set", worksheet_name: ws, row: String(row), column: String(col), content });
}
async function buildViews(res: string) {
  const done: string[] = [];
  const names = ((await zohoCall(res, { method: "worksheet.list" })).worksheet_names || []).map((w: any) => w.worksheet_name);
  for (const [tab, cond] of FILTER_TABS) {
    if (names.includes(tab)) {
      const ua = await zohoCall(res, { method: "worksheet.usedarea", worksheet_name: tab });
      const r = Number(ua.used_row_index ?? ua.used_row ?? 0), c = Number(ua.used_column_index ?? ua.used_column ?? 0);
      if (r > 0 && c > 0) await zohoCall(res, { method: "range.content.clear", worksheet_name: tab, start_row: "1", start_column: "1",
        end_row: String(r), end_column: String(c) });
    } else await zohoCall(res, { method: "worksheet.insert", worksheet_name: tab });
    await setCell(res, tab, 1, 1, "='Combined Data'!A1:J1");
    await setCell(res, tab, 2, 1, `=IFERROR(FILTER('Combined Data'!A2:J100000;${cond});"")`);
    done.push(tab);
  }
  for (const [tab, title, rx, crit] of PIVOTS) {
    if (names.includes(tab)) await zohoCall(res, { method: "worksheet.delete", worksheet_name: tab });
    await zohoCall(res, { method: "worksheet.insert", worksheet_name: tab });
    const T = CD("J"), D = CD("B"), G = CD("I"), days = `${S}+SEQUENCE(1;DAY(${E});0)`;
    const cells: [number, number, string][] = [
      [1, 1, title],
      [2, 1, "Month (MM/YYYY)"], [2, 2, '=TEXT(TODAY();"MM/YYYY")'],
      [3, 1, "Grand Total"],
      [3, 2, `=COUNTIFS(${D};">="&${S};${D};"<="&${E};${G};"${crit}")`],
      [3, 3, `=COUNTIFS(${D};${days};${G};"${crit}")`],
      [4, 1, "Team"], [4, 2, "Total"],
      [4, 3, `=TEXT(${days};"DD/MM/YYYY")`],
      [5, 1, `=IFERROR(SORT(UNIQUE(FILTER(${T};(${T}<>"")*REGEXMATCH(${G};"${rx}")*(${D}>=${S})*(${D}<=${E}))));"")`],
      [5, 2, `=IF(A5:A80="";"";COUNTIFS(${T};A5:A80;${D};">="&${S};${D};"<="&${E};${G};"${crit}"))`],
      [5, 3, `=IF(A5:A80="";"";COUNTIFS(${T};A5:A80;${D};${days};${G};"${crit}"))`],
    ];
    for (const [r, c, v] of cells) await setCell(res, tab, r, c, v);
    done.push(tab);
  }
  return done;
}

// ---------------------------------------------------------------- handlers
async function ingest(sheet: string, records: unknown[]) {
  const cfg = await config();
  const c = cfg[sheet];
  if (!c || !c.resource) throw new Error(`Zoho sheet for '${sheet}' not configured yet`);
  await settlePending(c.resource);
  const om = await ownerMap();
  const built = records.map((r) => sheet === "stage" ? stageRow(r, om) : irrRow(r, om));
  const parseFailed = built.filter((b) => b.parseFail).length;
  // repeats are tracked per tab, and each tab is marked as soon as it is written: a retry after a Zoho failure part-way
  // writes only the tabs that are still missing, so nothing is doubled
  const groups: Record<string, Built[]> = {};
  if (sheet === "stage") groups[c.main] = built;
  else for (const b of built) { (groups[c.main] ||= []).push(b); if (b.target) (groups[b.target] ||= []).push(b); }
  let written = 0;
  for (const [ws, list] of Object.entries(groups)) {
    const { fresh, freshKeys } = await freshOnly(ws === c.main ? list : list.map((b) => ({ ...b, key: b.key + "|" + ws })));
    if (!fresh.length) continue;
    await appendRows(c.resource, ws, sheet === "stage" ? STAGE_HEADERS : IRR_HEADERS, fresh.map((b) => b.row),
      sheet === "stage" ? "ProspectID" : "Dedupe Key");
    await markSeen(freshKeys);
    if (ws === c.main) written = fresh.length;
  }
  await sql`insert into zoho.log (sheet, received, written, parse_failed) values (${sheet}, ${records.length}, ${written}, ${parseFailed})`;
  await sql`delete from zoho.log where at < now() - interval '14 days'`;
  return { ok: parseFailed === 0, received: records.length, written, parseFailed };
}

Deno.serve(async (req) => {
  const u = new URL(req.url);
  const action = u.searchParams.get("action") || "";
  const sheet = u.searchParams.get("sheet") || "";
  const tok = req.headers.get("x-zs-token") || "";
  try {
    const ZS_TOKEN = await getAuth("zs_token"), ZS_SETUP_TOKEN = await getAuth("zs_setup_token");
    // LeadSquared's second webhook: /zoho-sheets/lsq/<team>/<key>. LSQ drops any ?query it is given, so the key is in the path.
    const seg = u.pathname.split("/").filter(Boolean), li = seg.indexOf("lsq");
    if (li !== -1) {
      if (req.method !== "POST") return out({ ok: true, service: "zoho-sheets lsq" });   // LSQ probes the URL before saving
      const team = seg[li + 1] || "", key = seg[li + 2] || "";
      const lsqKey = await getAuth("lsq_key");
      if (!lsqKey || key !== lsqKey) return out({ error: "unauthorized" }, 401);
      const sheets = (await sql`select v from zoho.state where k = 'lsq_sheets'`)[0]?.v || {};
      if (!sheets[team]) return out({ error: "unknown team" }, 404);
      const body = await req.text();
      if (!body.trim()) return out({ ok: true, probe: true });
      await sql`insert into zoho.inbox (team, body) values (${team}, ${body})`;   // a 500 here makes LSQ retry
      return out({ ok: true });
    }
    if (req.method === "GET") return out({ ok: true, service: "zoho-sheets" });
    if (action === "setup" || action === "check" || action === "topup" || action === "copytab" || action === "upload" || action === "wdlist") {
      // the GitHub setup key, or this project's service key (its own env value, or one Auth's admin API accepts)
      let how = "";
      if (ZS_SETUP_TOKEN && tok === ZS_SETUP_TOKEN) how = "setup key";
      else if (tok && tok === (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "-")) how = "service key";
      else if (tok.length > 40) {
        const r = await fetch(Deno.env.get("SUPABASE_URL") + "/auth/v1/admin/users?per_page=1", { headers: { apikey: tok } });
        if (r.ok) how = "secret key"; await r.body?.cancel();
      }
      if (!how) {
        const kind = tok.startsWith("eyJ") ? "jwt" : tok.startsWith("sb_") ? tok.slice(0, 10) : "other";
        await sql`insert into zoho.log (sheet, error) values ('setup', ${"refused: key kind " + kind + ", length " + tok.length})`;
        return out({ error: "unauthorized" }, 401);
      }
      if (action === "check") return out({ ok: true, how });
      if (action === "wdlist") return out({ ok: true, items: await wdChildren(u.searchParams.get("folder") || "") });
      if (action === "upload") {   // a report file into a WorkDrive folder (GitHub daily reports): body = the file's bytes
        const parent = u.searchParams.get("folder") || "", name = u.searchParams.get("name") || "", sub = u.searchParams.get("sub") || "";
        if (!parent || !name) return out({ error: "need folder and name" }, 400);
        const data = new Uint8Array(await req.arrayBuffer());
        if (!data.length) return out({ error: "empty file" }, 400);
        const target = sub ? await wdFolder(parent, sub) : parent;
        return out({ ok: true, folder: target, ...(await wdUpload(target, name, data)) });
      }
      if (action === "copytab") {   // copy a block of Google values into a Zoho tab as they are (GitHub workflow; values, no formulas)
        const b = await req.json();
        if (!b.resource || !b.worksheet || !Array.isArray(b.rows)) return out({ error: "need resource, worksheet, rows" }, 400);
        const names = ((await zohoCall(b.resource, { method: "worksheet.list" })).worksheet_names || []).map((w: any) => w.worksheet_name);
        if (!names.includes(b.worksheet)) await zohoCall(b.resource, { method: "worksheet.insert", worksheet_name: b.worksheet });
        if (b.clear) {
          const ua = await zohoCall(b.resource, { method: "worksheet.usedarea", worksheet_name: b.worksheet });
          const r = Number(ua.used_row_index ?? 0), c = Number(ua.used_column_index ?? 0);
          if (r > 0 && c > 0) await zohoCall(b.resource, { method: "range.content.clear", worksheet_name: b.worksheet, start_row: "1",
            start_column: "1", end_row: String(r), end_column: String(c) });
        }
        const cell = (v: unknown) => { const t = v === null || v === undefined ? "" : String(v); return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
        if (b.rows.length) await zohoCall(b.resource, { method: "worksheet.csvdata.set", worksheet_name: b.worksheet,
          row: String(b.start_row || 1), column: "1", data: b.rows.map((r: unknown[]) => r.map(cell).join(",")).join("\n") });
        return out({ ok: true, worksheet: b.worksheet, rows: b.rows.length });
      }
      if (action === "topup") {   // one-off gap fill from GitHub: rows read from the Google sheet, written as they are
        const b = await req.json();
        const c = (await config())[b.sheet];
        if (!c?.resource || !Array.isArray(b.rows)) return out({ error: "need sheet + rows" }, 400);
        const headers = b.sheet === "stage" ? STAGE_HEADERS : IRR_HEADERS;
        const rows = b.rows.map((r: unknown[]) => headers.map((_, i) => r[i] ?? ""));
        const groups: Record<string, unknown[][]> = { [c.main]: rows };
        if (b.sheet === "irrelevant") for (const r of rows) { const t = resolveStageSheet(String(r[8])); if (t) (groups[t] ||= []).push(r); }
        const res: Record<string, number> = {};
        for (const [ws, list] of Object.entries(groups)) {
          await appendRows(c.resource, ws, headers, list, b.sheet === "stage" ? "ProspectID" : "Dedupe Key");
          res[ws] = list.length;
        }
        return out({ ok: true, res });
      }
      const b = await req.json();
      for (const k of ["refresh_token", "client_id", "client_secret"]) if (!b[k]) return out({ error: "missing " + k }, 400);
      await sql`insert into zoho.auth (k, v) values ('refresh_token', ${b.refresh_token}), ('client_id', ${b.client_id}),
                ('client_secret', ${b.client_secret}), ('access_token', ''), ('access_expires', '0')
                on conflict (k) do update set v = excluded.v, updated_at = now()`;
      await accessToken();
      return out({ ok: true, stored: true });
    }
    if (!ZS_TOKEN || tok !== ZS_TOKEN) return out({ error: "unauthorized" }, 401);
    if (action === "config") {
      const b = await req.json();
      await sql`insert into zoho.state (k, v) values ('config', ${sql.json(b)}) on conflict (k) do update set v = excluded.v, updated_at = now()`;
      return out({ ok: true });
    }
    if (action === "list") {   // tab names of a Zoho sheet, to fill the config
      return out(await zohoCall(u.searchParams.get("resource") || "", { method: "worksheet.list" }));
    }
    if (action === "zoho") {   // a raw Zoho Sheet call, for setup checks by hand (same token)
      const b = await req.json();
      return out(await zohoCall(b.resource, b.params));
    }
    if (action === "delete_rows") {   // remove a block of rows by hand (bottom-up, 100 at a time: Zoho's limit per call)
      const b = await req.json();
      let n = 0;
      for (let hi = Number(b.to); hi >= Number(b.from); hi -= 100) {
        const lo = Math.max(Number(b.from), hi - 99);
        const ids = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
        await zohoCall(b.resource, { method: "worksheet.records.delete", worksheet_name: b.worksheet, header_row: "1",
          delete_rows: "true", row_array: "[" + ids.join(",") + "]" });
        n += ids.length;
      }
      return out({ ok: true, rows: n });
    }
    if (action === "drain") return out({ ok: true, res: await drainLsq() });
    if (action === "views") return out({ ok: true, done: await buildViews(u.searchParams.get("resource") || "") });
    if (action === "retention") {
      const cfg = await config(), res: Record<string, unknown> = {};
      // the 4 Followup / Discovery / Roadmap sheets: Combined Data only, 90 days (their deleteOldRows)
      const lsqSheets = (await sql`select v from zoho.state where k = 'lsq_sheets'`)[0]?.v || {};
      for (const [team, c] of Object.entries(lsqSheets) as [string, any][]) {
        const p = parts(new Date(Date.now() - 90 * 86400_000));
        try {
          res[`lsq:${team}`] = await zohoCall(c.resource, { method: "worksheet.records.delete", worksheet_name: c.main, header_row: "1",
            criteria: `"Timestamp"<"${p.y}-${p.m}-${p.d}"`, delete_rows: "true" });
        } catch (e) { res[`lsq:${team}`] = String((e as Error).message).slice(0, 200); }
      }
      for (const [name, days, tabs] of [["stage", 60, null], ["irrelevant", 90, ["Not Interested", "Irrelevant", "Invalid"]]] as const) {
        const c = cfg[name]; if (!c?.resource) continue;
        const cutoff = new Date(Date.now() - days * 86400_000);
        const p = parts(cutoff);
        for (const ws of [c.main, ...(tabs || [])]) {
          try {
            res[`${name}:${ws}`] = await zohoCall(c.resource, { method: "worksheet.records.delete", worksheet_name: ws, header_row: "1",
              criteria: `"Timestamp"<"${p.y}-${p.m}-${p.d}"`, delete_rows: "true" });
          } catch (e) { res[`${name}:${ws}`] = String((e as Error).message).slice(0, 200); }
        }
      }
      return out({ ok: true, res });
    }
    if (sheet === "stage" || sheet === "irrelevant") {
      const b = await req.json();
      if (!Array.isArray(b?.records)) return out({ error: "body must be {records:[...]}" }, 400);
      return out(await ingest(sheet, b.records));
    }
    return out({ error: "unknown request" }, 400);
  } catch (e) {
    const m = String((e as Error).message || e).slice(0, 300);
    try { await sql`insert into zoho.log (sheet, error) values (${sheet || action}, ${m})`; } catch (_) { /* ignore */ }
    return out({ ok: false, error: m }, 500);   // 500 -> the Worker keeps the batch and retries
  }
});
