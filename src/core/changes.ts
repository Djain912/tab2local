import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { countLines, DIFF_MS, diffFiles } from './diff.ts';
import { listFolders } from './folders.ts';
import { type Folder, UserError, resolvePath } from './pathguard.ts';
import { readText } from './read.ts';
import { HIDDEN } from './risks.ts';
import { type Store, transaction } from './store.ts';
import { decodeText, encodeText, sha256 } from './text.ts';

export type Status = 'pending' | 'applying' | 'applied' | 'undoing' | 'undone' | 'rejected' | 'conflicted' | 'discarded' | 'expired' | 'failed';

export interface ChangeFile {
  n: number;
  path: string;
  /** Real path of the shared folder when this was proposed. */
  root: string;
  /** Null for a new file. */
  old: Buffer | null;
  new: Buffer;
  /** First folder that had to be created for this file, as `alias/path`. */
  made_dir: string | null;
}

export interface ChangeSummary {
  id: string;
  title: string;
  status: Status;
  note: string;
  created_at: number;
  closed_at: number | null;
  /** Which app proposed it, as in the audit log. */
  client: string;
  /** The id of the first change of its session. Empty for changes of older versions. */
  session: string;
  /** `root` is a real path, so it is for the user's pages only. */
  files: { path: string; root: string; is_new: boolean; added: number; removed: number }[];
}

/** A shared folder with what happened in it. Without a folder, it holds what still waits for folders that are no longer shared. */
export interface Project {
  folder: Folder | null;
  waiting: ChangeSummary[];
  last: ChangeSummary | undefined;
}

export interface FileProposal {
  path: string;
  base_sha256: string | null;
  edits?: { old_text: string; new_text: string }[] | undefined;
  content?: string | undefined;
}

export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PENDING = 20;
/** What a person can review, and a browser can show, as one page. */
const MAX_DIFF_LINES = 20_000;
const MAX_DIFF_CHARS = 2_000_000;
export const EXPIRES_MS = 24 * 60 * 60 * 1000;
const HISTORY_MS = 30 * EXPIRES_MS;
/** Chats do not say which conversation a change is from. Changes of one app in one project belong together until it pauses for this long. */
const SESSION_PAUSE_MS = 60 * 60 * 1000;

/** Applies edits that all refer to the text as it was read, so their order does not matter. */
function applyEdits(text: string, edits: { old_text: string; new_text: string }[]): string {
  const spots = edits.map(({ old_text, new_text }, i) => {
    const start = text.indexOf(old_text);
    if (start === -1) throw new UserError(`edit ${i + 1}: old_text was not found. Copy it exactly from read_file, with its spaces.`);
    if (text.indexOf(old_text, start + 1) !== -1) throw new UserError(`edit ${i + 1}: old_text appears more than once. Add surrounding lines to make it unique.`);
    return { start, end: start + old_text.length, new_text, number: i + 1 };
  });
  spots.sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const [i, spot] of spots.entries()) {
    if (spot.start < at) throw new UserError(`edits ${spots[i - 1]!.number} and ${spot.number} overlap. Merge them into one edit.`);
    out += text.slice(at, spot.start) + spot.new_text;
    at = spot.end;
  }
  return out + text.slice(at);
}

function prepare(folders: Folder[], file: FileProposal, deadline: number) {
  const at = resolvePath(folders, file.path);
  if (at.folder.mode !== 'propose') {
    throw new UserError(`the folder "${at.folder.alias}" is read-only. The user can allow proposals by running "tab2local share" on it again with --propose.`);
  }
  if ((file.edits === undefined) === (file.content === undefined)) throw new UserError('give either edits or content, not both.');
  if ([file.content, ...(file.edits ?? []).map((e) => e.new_text)].some((s) => s && (!s.isWellFormed() || s.includes('\0')))) {
    throw new UserError('the new text has characters that cannot be stored as UTF-8 text.');
  }

  let old: Buffer | null = null;
  let next: Buffer;
  if (file.base_sha256 === null) {
    if (at.stats) throw new UserError('it already exists. Read it, then send its sha256 as base_sha256.');
    if (file.content === undefined) throw new UserError('a new file needs content, not edits.');
    if (at.shown.search(HIDDEN) !== -1) throw new UserError('the name of a new file cannot have invisible characters.');
    if (at.shown.includes('/.tab2local-')) throw new UserError('names that start with ".tab2local-" are kept for temporary files.');
    next = Buffer.from(file.content, 'utf8');
  } else {
    const current = readText(folders, file.path, MAX_FILE_BYTES);
    old = current.bytes;
    if (sha256(old) !== file.base_sha256.toLowerCase()) throw new UserError('the file changed since you read it. Read it again.');
    const lf = (s: string) => (current.eol === 'mixed' ? s : s.replaceAll('\r\n', '\n'));
    const text = file.content ?? applyEdits(current.text, file.edits!.map((e) => ({ old_text: lf(e.old_text), new_text: lf(e.new_text) })));
    next = encodeText(text, current);
    if (next.equals(old)) throw new UserError('this would leave the file exactly as it is.');
  }
  if (next.length > MAX_FILE_BYTES) throw new UserError('the result is larger than 1 MB.');
  if (!decodeText(next)) throw new UserError('the result is not text.');
  return { path: at.shown, key: at.real.toLowerCase(), root: at.folder.path, old, next, ...countLines(diffFiles(old, next, Math.max(0, deadline - Date.now()))) };
}

/** Stores a proposal. Nothing in a shared folder is touched. An app that lost the answer may send the same again, and gets the change that waits already. */
export function propose(store: Store, title: string, proposals: FileProposal[], client = 'ai'): ChangeSummary {
  const folders = listFolders(store);
  const problems: string[] = [];
  const files: ReturnType<typeof prepare>[] = [];
  const deadline = Date.now() + DIFF_MS;
  for (const proposal of proposals) {
    try {
      const file = prepare(folders, proposal, deadline);
      if (files.some((other) => other.key === file.key)) throw new UserError('it is listed twice. Put all edits for one file in one entry.');
      const under = (a: string, b: string) => a.startsWith(b + path.sep);
      if (files.some((other) => under(other.key, file.key) || under(file.key, other.key))) throw new UserError('another file of this change needs the same name for a folder.');
      files.push(file);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      problems.push(`${proposal.path}: ${error.message}`);
    }
    const total = (key: 'added' | 'removed' | 'chars') => files.reduce((sum, f) => sum + f[key], 0);
    if (total('added') + total('removed') > MAX_DIFF_LINES || total('chars') > MAX_DIFF_CHARS) {
      throw new UserError('Nothing was proposed. This changes too much to review at once. Split it into smaller changes.');
    }
  }
  if (problems.length > 0) throw new UserError(`Nothing was proposed.\n${problems.join('\n')}`);

  let id = randomBytes(6).toString('hex');
  const hash = changeHash(files.map((f) => ({ ...f, new: f.next })));
  tidy(store);
  transaction(store, () => {
    const same = store.db.prepare("SELECT id FROM changes WHERE status = 'pending' AND client = ? AND id IN (SELECT change_id FROM change_files WHERE n = 0 AND path = ? AND new = ?)").all(client, files[0]!.path, files[0]!.next).find((row) => changeHash(changeFiles(store, row.id as string)) === hash);
    if (same) return void (id = same.id as string);
    const { waiting } = store.db.prepare("SELECT count(*) AS waiting FROM changes WHERE status = 'pending'").get() as { waiting: number };
    if (waiting >= MAX_PENDING) throw new UserError(`${waiting} changes are already waiting. Ask the user to review them, or discard some.`);
    const now = Date.now();
    const last = store.db.prepare("SELECT session FROM changes JOIN change_files AS f ON f.change_id = id AND f.n = 0 WHERE client = ? AND f.root = ? AND session <> '' AND created_at > ? ORDER BY created_at DESC, changes.rowid DESC LIMIT 1").get(client, files[0]!.root, now - SESSION_PAUSE_MS);
    store.db.prepare("INSERT INTO changes (id, title, status, created_at, client, session) VALUES (?, ?, 'pending', ?, ?, ?)").run(id, title, now, client, (last?.session as string | undefined) ?? id);
    const insert = store.db.prepare('INSERT INTO change_files (change_id, n, path, root, old, new, added, removed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    files.forEach((f, n) => insert.run(id, n, f.path, f.root, f.old, f.next, f.added, f.removed));
  });
  return getChange(store, id);
}

/** Expires old proposals, forgets history after 30 days, and drops the text of proposals nobody decided on, or an AI could fill the disk with them. */
export function tidy({ db }: Store): void {
  const now = Date.now();
  db.prepare("UPDATE changes SET status = 'expired', closed_at = ? WHERE status = 'pending' AND created_at < ?").run(now, now - EXPIRES_MS);
  db.prepare("DELETE FROM changes WHERE closed_at < ? AND status NOT IN ('pending', 'applying', 'undoing')").run(now - HISTORY_MS);
  db.exec(`UPDATE change_files SET new = x'', old = iif(old IS NULL, NULL, x'')
    WHERE length(new) + ifnull(length(old), 0) > 0 AND change_id IN (SELECT id FROM changes WHERE status IN ('discarded', 'expired'))`);
}

function withFiles({ db }: Store, rows: unknown[]): ChangeSummary[] {
  const files = db.prepare('SELECT path, root, old IS NULL AS is_new, added, removed FROM change_files WHERE change_id = ? ORDER BY n');
  return (rows as Omit<ChangeSummary, 'files'>[]).map((row) => ({
    ...row,
    files: (files.all(row.id) as unknown as ChangeSummary['files']).map((f) => ({ ...f, is_new: Boolean(f.is_new) })),
  }));
}

export function getChange(store: Store, id: string): ChangeSummary {
  tidy(store);
  const [change] = withFiles(store, store.db.prepare('SELECT * FROM changes WHERE id = ?').all(id));
  if (!change) throw new UserError(`There is no change "${id}". Changes are forgotten after 30 days.`);
  return change;
}

export function listWaiting(store: Store): ChangeSummary[] {
  tidy(store);
  return withFiles(store, store.db.prepare("SELECT * FROM changes WHERE status IN ('pending', 'applying', 'undoing') ORDER BY created_at").all());
}

/** What was decided, the latest first. `root` is the folder of one project. */
export function listHistory(store: Store, offset: number, limit: number, root: string | null = null): ChangeSummary[] {
  tidy(store);
  const rows = store.db.prepare(
    `SELECT * FROM changes WHERE status NOT IN ('pending', 'applying', 'undoing') AND (?1 IS NULL OR id IN (SELECT change_id FROM change_files WHERE root = ?1))
     ORDER BY closed_at DESC, rowid DESC LIMIT ?2 OFFSET ?3`,
  );
  return withFiles(store, rows.all(root, limit, offset));
}

/** Every project once: those that wait for the user first, then by their last change. */
export function listProjects(store: Store): Project[] {
  const waiting = listWaiting(store);
  const folders = listFolders(store);
  const projects: Project[] = folders.map((folder) => ({
    folder,
    waiting: waiting.filter((c) => c.files.some((f) => f.root === folder.path)),
    last: listHistory(store, 0, 1, folder.path)[0],
  }));
  const lost = waiting.filter((c) => !c.files.some((f) => folders.some(({ path }) => path === f.root)));
  if (lost.length > 0) projects.push({ folder: null, waiting: lost, last: undefined });
  return projects.sort((a, b) => Number(b.waiting.length > 0) - Number(a.waiting.length > 0) || (b.last?.closed_at ?? 0) - (a.last?.closed_at ?? 0));
}

/** All changes of one session, the latest decision first, which is also the order in which they can be undone. */
export function listSession(store: Store, session: string): ChangeSummary[] {
  tidy(store);
  return withFiles(store, store.db.prepare('SELECT * FROM changes WHERE session = ? ORDER BY closed_at IS NOT NULL, closed_at DESC, created_at DESC, rowid DESC').all(session));
}

/** How many changes each session has that can be undone, for those with more than one. */
export function countSessions({ db }: Store): Map<string, number> {
  const rows = db.prepare("SELECT session, count(*) AS n FROM changes WHERE status = 'applied' AND session <> '' GROUP BY session HAVING n > 1").all();
  return new Map(rows.map((row) => [row.session as string, row.n as number]));
}

export function changeFiles({ db }: Store, id: string, path: string | null = null): ChangeFile[] {
  const buffer = (data: unknown) => (data === null ? null : Buffer.from(data as Uint8Array));
  return db
    .prepare('SELECT n, path, root, old, new, made_dir FROM change_files WHERE change_id = ?1 AND (?2 IS NULL OR path = ?2) ORDER BY n')
    .all(id, path)
    .map((row) => ({ ...(row as unknown as ChangeFile), old: buffer(row.old), new: buffer(row.new)! }));
}

/** Covers everything an approval stands for: what is written, where, and over which version. */
export function changeHash(files: Pick<ChangeFile, 'path' | 'root' | 'old' | 'new'>[]): string {
  return sha256(JSON.stringify(files.map((f) => [f.path, f.root, f.old && sha256(f.old), sha256(f.new)])));
}

/** Moves a change to a new status only if it is still in the expected one. */
export function moveStatus({ db }: Store, id: string, from: Status, to: Status, note = ''): boolean {
  const open = to === 'pending' || to === 'applying' || to === 'undoing';
  const result = db.prepare('UPDATE changes SET status = ?, note = ?, closed_at = ? WHERE id = ? AND status = ?').run(to, note, open ? null : Date.now(), id, from);
  return result.changes === 1;
}

/** Closes a waiting change without touching any file. `note` is what the user wrote to the chat about it. */
export function closePending(store: Store, id: string, to: 'rejected' | 'discarded', note = ''): void {
  if (!moveStatus(store, id, 'pending', to, note)) {
    throw new UserError(`This change is no longer waiting: it is ${getChange(store, id).status}.`);
  }
  tidy(store);
}
