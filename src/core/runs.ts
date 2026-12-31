/** What commands printed that the user started with "peekfile run". This module only stores and shows it: nothing here can start a command. */
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { EXPIRES_MS } from './changes.ts';
import { listFolders } from './folders.ts';
import { type Folder, isInside, PeekError } from './pathguard.ts';
import { MAX_RESULT_CHARS } from './read.ts';
import { hasSecretContent } from './secrets.ts';
import type { Store } from './store.ts';

/** The end of a long output says what went wrong, so the start is dropped. */
export const MAX_OUTPUT = 500_000;
const KEEP = 20;
/** Without a start line, an answer has this many of the last lines. */
const LAST_LINES = 400;

export interface Run {
  id: string;
  root: string;
  command: string;
  /** Null while it runs, and when it was killed together with PeekFile. */
  exit_code: number | null;
  started_at: number;
  ended_at: number | null;
  pid: number;
}

const HIDDEN_LINE = '[PeekFile hid this line: it looks like a key or token]';
const SECRET_VARIABLE = /key|token|secret|passw|credential|auth/i;

/** A private key of 8192 bits has about 100 lines. Hiding ends there if its last line never comes. */
const KEY_LINES = 110;

/** Makes output fit to be shown: no colours, no overwritten progress lines, no secrets, and paths as the AI knows them. */
export function clean(output: string, folder: Folder, env: NodeJS.ProcessEnv = process.env): string {
  let text = stripVTControlCharacters(output)
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .map((line) => line.slice(line.lastIndexOf('\r') + 1))
    .join('\n');
  // Paths hold the name of the user. The shared folder comes first, because it is usually inside the home folder.
  for (const [place, name] of [[folder.path, folder.alias], [homedir(), '~']] as const) {
    const parts = place.split(/[\\/]/).map((part) => part.replace(/[.*+?^${}()|[\]]/g, '\\$&').replaceAll(' ', '(?: |%20)'));
    text = text.replace(new RegExp(`(?:file:///?)?${parts.join(String.raw`(?:[\\/]|\\\\)`)}(?![\\p{L}\\p{N}_-])`, process.platform === 'linux' ? 'gu' : 'giu'), name);
  }
  for (const [name, value] of Object.entries(env)) {
    const isPath = /^([a-z]:)?[\\/]/i.test(value ?? '');
    if (value && value.length >= 8 && SECRET_VARIABLE.test(name) && !isPath) text = text.replaceAll(value, `[PeekFile hid ${name}]`);
  }
  // The start of a long output is dropped, and with it perhaps the first line of a key.
  const [begin, end] = [text.indexOf('-----BEGIN'), text.indexOf('-----END')];
  let left = end !== -1 && (begin === -1 || begin > end) ? KEY_LINES : 0;
  return text
    .split('\n')
    .map((line) => {
      const isSecret = hasSecretContent(line);
      if (isSecret && line.includes('-----BEGIN')) left = KEY_LINES;
      const hide = isSecret || left > 0;
      left = line.includes('-----END') ? 0 : Math.max(0, left - 1);
      return hide ? HIDDEN_LINE : line;
    })
    .join('\n');
}

/** The shared folder that holds `dir`, a real path. What a command prints is only kept for one of those. */
export function folderOf(store: Store, dir: string): Folder {
  const folder = listFolders(store).find((f) => isInside(f.path, dir));
  if (!folder) throw new PeekError('This folder is not shared, so nothing was run. Go to a shared folder first, or share this one with: peekfile share .');
  return folder;
}

export function startRun({ db }: Store, folder: Folder, command: string): string {
  const id = randomBytes(6).toString('hex');
  db.prepare('INSERT INTO runs (id, root, command, started_at, pid) VALUES (?, ?, ?, ?, ?)').run(id, folder.path, clean(command, folder), Date.now(), process.pid);
  db.prepare('DELETE FROM runs WHERE started_at < ? OR id NOT IN (SELECT id FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?)').run(Date.now() - EXPIRES_MS, KEEP);
  return id;
}

/** Keeps what was printed so far. `exitCode` closes the run. */
export function saveOutput({ db }: Store, id: string, folder: Folder, output: string, exitCode?: number): void {
  db.prepare('UPDATE runs SET output = ?, exit_code = ?, ended_at = ? WHERE id = ?').run(clean(output, folder), exitCode ?? null, exitCode === undefined ? null : Date.now(), id);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export const stateOf = (run: Run) => (run.ended_at !== null ? (run.exit_code === 0 ? 'succeeded' : 'failed') : isAlive(run.pid) ? 'running' : 'stopped');

/** Newest first, and only of folders that are still shared. */
export function listRuns({ db }: Store): Run[] {
  return db
    .prepare('SELECT id, root, command, exit_code, started_at, ended_at, pid FROM runs WHERE started_at > ? AND root IN (SELECT path FROM folders) ORDER BY started_at DESC, rowid DESC')
    .all(Date.now() - EXPIRES_MS) as unknown as Run[];
}

export function forgetRuns({ db }: Store, folder: Folder): void {
  db.prepare('DELETE FROM runs WHERE root = ?').run(folder.path);
}

/** For the AI: what one command printed, by default the latest and from its end. */
export function readRun(store: Store, id: string | undefined, startLine: number | undefined) {
  const runs = listRuns(store);
  const run = id === undefined ? runs[0] : runs.find((r) => r.id === id);
  if (!run) {
    throw new PeekError(
      id === undefined
        ? 'No command result is there yet. Only the user can start a command. Ask them to run it in a terminal inside the shared folder with "peekfile run" in front, for example: peekfile run npm test'
        : `There is no result "${id}". Results are kept for 24 hours. Call read_command_output without run_id for the latest.`,
    );
  }
  const folders = listFolders(store);
  const nameOf = (root: string) => folders.find((f) => f.path === root)!.alias;
  const { output } = store.db.prepare('SELECT output FROM runs WHERE id = ?').get(run.id) as { output: string };
  const lines = output.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  if (startLine !== undefined && startLine > Math.max(lines.length, 1)) throw new PeekError(`This output has only ${lines.length} lines.`);

  let from = (startLine ?? 1) - 1;
  if (startLine === undefined) {
    from = lines.length;
    for (let room = MAX_RESULT_CHARS; from > 0 && lines.length - from < LAST_LINES && lines[from - 1]!.length <= room; from--) room -= lines[from - 1]!.length;
  }
  let to = from;
  for (let room = MAX_RESULT_CHARS; to < lines.length && lines[to]!.length <= room; to++) room -= lines[to]!.length;
  // One line that is longer than a whole answer would otherwise never be shown.
  const cut = to === from && lines.length > 0;
  if (cut && startLine === undefined) from = lines.length - 1;
  const text = cut ? lines[from]!.slice(-MAX_RESULT_CHARS) : lines.slice(from, to).join('');
  if (cut) to = from + 1;

  const others = runs.filter((r) => r !== run).slice(0, 5);
  return {
    info: {
      run_id: run.id,
      command: run.command,
      folder: nameOf(run.root),
      status: stateOf(run),
      ...(run.exit_code !== null && { exit_code: run.exit_code }),
      started: new Date(run.started_at).toISOString(),
      ...(run.ended_at !== null && { seconds: Math.round((run.ended_at - run.started_at) / 100) / 10 }),
      total_lines: lines.length,
      lines: lines.length === 0 ? 'it printed nothing' : `${from + 1}-${to}`,
      ...(cut && { warning: `Line ${to} is very long. Only its last ${MAX_RESULT_CHARS} characters are shown.` }),
      ...(from > 0 && startLine === undefined && { note: 'This is the end. For the lines before it, call again with start_line.' }),
      ...(to < lines.length && { next_start_line: to + 1 }),
      ...(others.length > 0 && { other_results: others.map((r) => ({ run_id: r.id, command: r.command, folder: nameOf(r.root), status: stateOf(r) })) }),
    },
    text,
  };
}
