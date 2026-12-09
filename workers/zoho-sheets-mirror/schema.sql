-- D1 database zoho_mirror (3949445f-863a-4d38-bd5e-ac95f13c8b21): state of the Zoho sheets mirror (Amit, 9 Dec 2026)
CREATE TABLE IF NOT EXISTS auth (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;   -- one write per key, not two
CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, resource TEXT NOT NULL, worksheet TEXT NOT NULL,
  probe_col TEXT, probe TEXT, before INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, error TEXT);
-- no AUTOINCREMENT and no extra index: each event costs one write in and one out (9 Dec 2026, free-plan writes)
CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY, at TEXT NOT NULL, team TEXT NOT NULL, body TEXT NOT NULL,
  batch_id TEXT, claimed_at INTEGER);
CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')), sheet TEXT,
  received INTEGER, written INTEGER, error TEXT);
