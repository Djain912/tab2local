/**
 * What a reading link keeps closed. The user ticks files and folders, and what nobody decided on follows from its
 * name. A closed folder takes everything in it along. Only core/auto writes the choices.
 */
import path from 'node:path';
import { type Ignore, ignoredIn, isIgnored } from './map.ts';
import { badName, type Folder, type LinkRules, UserError, resolvePath } from './pathguard.ts';
import { MAX_READ_BYTES, readBytes } from './read.ts';
import { entriesOf } from './search.ts';
import { hasSecretContent, isSecretName } from './secrets.ts';
import type { Store } from './store.ts';
import { decodeText } from './text.ts';

/** `secret` opens what looks like one, which the user confirmed. `open` never does, also not when a key is put into that file later. */
export type Choice = 'closed' | 'open' | 'secret';
export type Reason = 'secret' | 'packages' | 'ignored';

const PACKAGES = /^(node_modules|bower_components|\.?venv|__pycache__)$/i;
/** More than anyone looks through, and still a page that a browser shows at once. */
const MAX_ROWS = 3000;

/** Paths are compared like this, because Windows and macOS take another case for the same file. */
export const spell = (inside: string) => (process.platform === 'linux' ? inside : inside.toLowerCase());

function rulesOf({ db }: Store, folder: Folder): LinkRules & { reasonFor(inside: string[]): Reason | null } {
  const chosen = new Map(db.prepare('SELECT path, choice FROM link_choices WHERE root = ?').all(folder.path).map((row) => [row.path as string, row.choice as Choice]));
  const choiceOf = (inside: string[]) => chosen.get(spell(inside.join('/')));
  const lists = new Map<string, Ignore | null>();
  /** What the .gitignore files from the top down to this folder name. */
  const ignoreAt = (dir: string[]): Ignore | null => {
    const shown = [folder.alias, ...dir].join('/');
    if (!lists.has(shown)) lists.set(shown, ignoredIn([folder], { shown, ignore: dir.length > 0 ? ignoreAt(dir.slice(0, -1)) : null }));
    return lists.get(shown)!;
  };
  const reasonFor = (inside: string[]): Reason | null => {
    const name = inside.at(-1)!;
    if (isSecretName(name)) return 'secret';
    if (PACKAGES.test(name)) return 'packages';
    return isIgnored(ignoreAt(inside.slice(0, -1)), name, [folder.alias, ...inside].join('/')) ? 'ignored' : null;
  };
  const known = new Map<string, boolean>();
  const isClosed = (inside: string[]): boolean => {
    if (inside.length === 0) return false;
    const key = inside.join('/');
    let result = known.get(key);
    if (result === undefined) {
      const choice = choiceOf(inside);
      result = isClosed(inside.slice(0, -1)) || choice === 'closed' || (choice !== 'secret' && (isSecretName(inside.at(-1)!) || (choice !== 'open' && reasonFor(inside) !== null)));
      known.set(key, result);
    }
    return result;
  };
  return { isClosed, isConfirmed: (inside) => choiceOf(inside) === 'secret', reasonFor };
}

/** The folder as a reading link may open it. Made anew for each request, so a new choice counts at once. */
export const forLink = (store: Store, folder: Folder): Folder => ({ ...folder, link: rulesOf(store, folder) });

/** Whether a file looks like it holds keys, by its name or its text. Only says so, and gives nothing of it. */
export function looksSecret(folder: Folder, inside: string): boolean {
  if (isSecretName(inside.split('/').at(-1)!)) return true;
  try {
    const all = { ...folder, link: { isClosed: () => false, isConfirmed: () => true } };
    const text = decodeText(readBytes([all], `${folder.alias}/${inside}`, MAX_READ_BYTES).bytes);
    return text !== null && hasSecretContent(text.text);
  } catch (error) {
    if (error instanceof UserError) return false;
    throw error;
  }
}

/** What the link opens although it looks like a secret. */
export function openSecrets(store: Store, folder: Folder): string[] {
  const target = forLink(store, folder);
  return store.db.prepare("SELECT path FROM link_choices WHERE root = ? AND choice = 'secret' ORDER BY path").all(folder.path).flatMap((row) => {
    try {
      const { shown, stats } = resolvePath([target], `${folder.alias}/${row.path}`);
      return stats && looksSecret(folder, row.path as string) ? [shown.slice(folder.alias.length + 1)] : [];
    } catch (error) {
      if (error instanceof UserError) return [];
      throw error;
    }
  });
}

/** A file or folder to tick. */
export interface Row {
  path: string;
  name: string;
  isFolder: boolean;
  isClosed: boolean;
  reason: Reason | null;
  /** What is in a folder. Null if it is closed or holds too much to list. */
  rows: Row[] | null;
}

/** Everything in a project that can be ticked. `isChecked` is false if there was no time to look for keys in every file. */
export function listRows(store: Store, folder: Folder, timeLimitMs = 1000): { rows: Row[]; isWhole: boolean; isChecked: boolean } {
  const rules = rulesOf(store, folder);
  const { real } = resolvePath([folder], folder.alias);
  const top: Row = { path: '', name: '', isFolder: true, isClosed: false, reason: null, rows: null };
  const files: Row[] = [];
  const queue = [{ row: top, real }];
  let found = 0;
  let isWhole = true;
  // Level by level, so that a huge project loses its deepest folders and not half of the first level.
  for (const { row, real } of queue) {
    const entries = entriesOf(real, () => false).filter((entry) => !badName(entry.name));
    if (found + entries.length > MAX_ROWS) {
      isWhole = false;
      if (row !== top) continue;
    }
    row.rows = entries.slice(0, MAX_ROWS).map((entry) => {
      const inside = [...row.path.split('/').filter(Boolean), entry.name];
      const next: Row = { path: inside.join('/'), name: entry.name, isFolder: entry.isDirectory(), isClosed: rules.isClosed(inside), reason: rules.reasonFor(inside), rows: null };
      if (!next.isFolder) files.push(next);
      else if (!next.isClosed) queue.push({ row: next, real: path.join(real, entry.name) });
      return next;
    });
    row.rows.sort((a, b) => Number(b.isFolder) - Number(a.isFolder));
    found += row.rows.length;
  }

  const deadline = Date.now() + timeLimitMs;
  let isChecked = true;
  for (const row of files) {
    if (row.isClosed || row.reason === 'secret') continue;
    if (Date.now() > deadline) {
      isChecked = false;
      break;
    }
    if (!looksSecret(folder, row.path)) continue;
    row.reason = 'secret';
    row.isClosed = !rules.isConfirmed(row.path.split('/'));
  }
  return { rows: top.rows ?? [], isWhole, isChecked };
}
