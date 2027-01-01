import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface Store {
  dir: string;
  db: DatabaseSync;
}

/**
 * Not in AppData: Windows gives packaged apps such as Claude Desktop a private copy of what they
 * write there, so the review page would never see proposals made from that app.
 */
export const defaultDataDir = () => path.resolve(process.env.TAB2LOCAL_HOME || path.join(homedir(), '.tab2local'));

export function openStore(dir: string): Store {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dir, 'tab2local.db'), { timeout: 5000 });
  db.exec(`
    PRAGMA auto_vacuum = FULL;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS folders (
      alias TEXT PRIMARY KEY,
      path  TEXT NOT NULL,
      mode  TEXT NOT NULL CHECK (mode IN ('read', 'propose')),
      auto  INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS changes (
      id         TEXT PRIMARY KEY,
      title      TEXT NOT NULL,
      status     TEXT NOT NULL,
      note       TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      closed_at  INTEGER,
      client     TEXT NOT NULL DEFAULT '',
      session    TEXT NOT NULL DEFAULT ''
    ) STRICT;
    CREATE TABLE IF NOT EXISTS change_files (
      change_id TEXT NOT NULL REFERENCES changes (id) ON DELETE CASCADE,
      n         INTEGER NOT NULL,
      path      TEXT NOT NULL,
      root      TEXT NOT NULL,
      old       BLOB,
      new       BLOB NOT NULL,
      added     INTEGER NOT NULL,
      removed   INTEGER NOT NULL,
      made_dir  TEXT,
      PRIMARY KEY (change_id, n)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS runs (
      id         TEXT PRIMARY KEY,
      root       TEXT NOT NULL,
      command    TEXT NOT NULL,
      output     TEXT NOT NULL DEFAULT '',
      exit_code  INTEGER,
      started_at INTEGER NOT NULL,
      ended_at   INTEGER,
      pid        INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS links (
      alias      TEXT PRIMARY KEY REFERENCES folders (alias) ON DELETE CASCADE,
      secret     TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      problem    TEXT NOT NULL DEFAULT ''
    ) STRICT;
    CREATE TABLE IF NOT EXISTS answers (
      hash      TEXT PRIMARY KEY,
      change_id TEXT NOT NULL REFERENCES changes (id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS visits (
      alias TEXT NOT NULL REFERENCES links (alias) ON DELETE CASCADE,
      path  TEXT NOT NULL,
      at    INTEGER NOT NULL,
      PRIMARY KEY (alias, path)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS link_choices (
      root   TEXT NOT NULL,
      path   TEXT NOT NULL,
      choice TEXT NOT NULL CHECK (choice IN ('closed', 'open', 'secret')),
      PRIMARY KEY (root, path)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS auth (
      model      TEXT NOT NULL,
      key        TEXT NOT NULL,
      payload    TEXT NOT NULL,
      grant_id   TEXT,
      uid        TEXT,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (model, key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS auth_by_age ON auth (model, expires_at, key);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  `);
  // Older data folders lack these, and SQLite has no "add column if it is missing".
  for (const [table, column, type] of [['folders', 'auto', 'INTEGER NOT NULL DEFAULT 0'], ['changes', 'client', "TEXT NOT NULL DEFAULT ''"], ['changes', 'session', "TEXT NOT NULL DEFAULT ''"], ['links', 'problem', "TEXT NOT NULL DEFAULT ''"]] as const) {
    if (!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  db.exec('COMMIT');
  return { dir, db };
}

/** Signs with a key that never leaves the data folder. Start `text` with what it is for, so one signature cannot pass as another. */
export function sign(store: Store, text: string): string {
  if (!getMeta(store, 'secret')) store.db.prepare("INSERT OR IGNORE INTO meta VALUES ('secret', ?)").run(randomBytes(32).toString('hex'));
  return createHmac('sha256', getMeta(store, 'secret')!).update(text).digest('hex');
}

export function transaction<T>({ db }: Store, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getMeta({ db }: Store, key: string): string | undefined {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value as string | undefined;
}

export function setMeta({ db }: Store, key: string, value: string): void {
  db.prepare('INSERT INTO meta VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
}
