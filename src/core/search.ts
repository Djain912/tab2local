import { type Dirent, readdirSync } from 'node:fs';
import path from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import { type Folder, UserError, resolvePath } from './pathguard.ts';
import { MAX_RESULT_CHARS, readText } from './read.ts';
import { isSecretName } from './secrets.ts';

const MAX_MATCHES = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 300;

/** Where to go on: the entry last looked at, and the last line already reported from it. */
type Position = [names: string[], line: number];

function parseCursor(cursor: string): Position {
  try {
    const [names, line] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (Array.isArray(names) && names.every((n) => typeof n === 'string') && Number.isInteger(line)) return [names, line];
  } catch {}
  throw new UserError('That cursor is not valid. Call again without it.');
}

const isLeftOut = (name: string) => name === 'node_modules' || isSecretName(name);

/** What the AI may know of in one real folder, in a fixed order. Links are left out: no loops, no duplicates. */
export function entriesOf(dir: string, leaveOut = isLeftOut): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (entry.isFile() || entry.isDirectory()) && !leaveOut(entry.name))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch {
    return [];
  }
}

/** Whether two names differ by one character too many or by two that changed places. Digits are left out, because page1 and page11 are both meant. */
function isSlip(a: string, b: string): boolean {
  const [short, long] = [a.toLowerCase(), b.toLowerCase()].sort((x, y) => x.length - y.length) as [string, string];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  const [one = '', two = ''] = long.slice(i);
  if (/\d/.test(one)) return false;
  if (long.length === short.length + 1) return short.slice(i) === long.slice(i + 1);
  return long.length === short.length && two !== '' && !/\d/.test(two) && short.slice(i) === two + one + long.slice(i + 2);
}

/** What is already there under nearly the same name as a new file, or as a folder that it needs. Chats mistype names, and then a second file appears. */
export function similarTo(folders: Folder[], newFile: { path: string; root: string }): string | null {
  const names = newFile.path.split('/');
  const own = folders.filter((folder) => folder.path === newFile.root);
  for (let n = 1; n < names.length; n++) {
    const above = names.slice(0, n).join('/');
    const entries = entriesOf(resolvePath(own, above).real);
    if (entries.some((entry) => entry.name.toLowerCase() === names[n]!.toLowerCase())) continue;
    const isFile = n === names.length - 1;
    const near = entries.find((entry) => entry.isFile() === isFile && isSlip(entry.name, names[n]!));
    return near ? `${above}/${near.name}${isFile ? '' : '/'}` : null;
  }
  return null;
}

/** Walks in a fixed order so that a search can resume. */
function* walk(dir: string, above: string[], from: string[]): Generator<{ names: string[]; isFile: boolean }> {
  const [first, ...rest] = from;
  for (const entry of entriesOf(dir)) {
    if (first !== undefined && entry.name < first) continue;
    const names = [...above, entry.name];
    const inside = entry.name === first ? rest : [];
    if (inside.length === 0) yield { names, isFile: entry.isFile() };
    if (entry.isDirectory()) yield* walk(path.join(dir, entry.name), names, inside);
  }
}

/** Matches a name against text, where "*" stands for anything. Linear time, unlike a regular expression. */
function nameMatcher(query: string): (name: string) => boolean {
  const parts = query.toLowerCase().split('*');
  if (parts.length === 1) return (name) => name.toLowerCase().includes(parts[0]!);
  const first = parts.shift()!;
  const last = parts.pop()!;
  return (raw) => {
    const name = raw.toLowerCase();
    if (!name.startsWith(first)) return false;
    let at = first.length;
    for (const part of parts) {
      const found = name.indexOf(part, at);
      if (found === -1) return false;
      at = found + part.length;
    }
    return name.length - last.length >= at && name.endsWith(last);
  };
}

function snippet(line: string, query: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  const start = Math.max(0, line.toLowerCase().indexOf(query) - 100);
  return `${start > 0 ? '…' : ''}${line.slice(start, start + MAX_LINE_CHARS)}…`;
}

export async function searchFiles(
  folders: Folder[],
  request: { folder: string; query: string; by: 'name' | 'content'; cursor?: string | undefined },
  timeLimitMs = 10_000,
) {
  const start = resolvePath(folders, request.folder);
  if (!start.stats?.isDirectory()) throw new UserError(`${request.folder} is not a folder that exists.`);
  const query = request.query.toLowerCase();
  if (/[\r\n]/.test(query)) throw new UserError('Search looks at one line at a time. Use a query without line breaks.');
  const [from, fromLine]: Position = request.cursor === undefined ? [[], 0] : parseCursor(request.cursor);
  const nameMatches = nameMatcher(query);

  const deadline = Date.now() + timeLimitMs;
  const matches: { path: string; line?: number; text?: string }[] = [];
  let chars = 0;
  let skipped = 0;
  let position: Position | null = null;
  let lastBreath = Date.now();
  const add = (match: (typeof matches)[number]) => {
    matches.push(match);
    chars += JSON.stringify(match).length + 1;
    return matches.length >= MAX_MATCHES || chars > MAX_RESULT_CHARS - 2000;
  };

  search: for (const { names, isFile } of walk(start.real, [], from)) {
    const resuming = names.length === from.length && names.every((name, i) => name === from[i]);
    const shown = `${start.shown}/${names.join('/')}`;
    if (request.by === 'name') {
      if (!resuming && nameMatches(names.at(-1)!)) {
        try {
          resolvePath(folders, shown);
          if (add({ path: shown })) position = [names, 0];
        } catch {
          skipped++;
        }
      }
    } else if (isFile) {
      try {
        // shortcut: one file at a time, about 5000 per call on a PC with a virus scanner. If real folders
        // need many calls, read in parallel, which measured three times faster.
        const { text } = readText(folders, shown, MAX_FILE_BYTES);
        if (text.toLowerCase().includes(query)) {
          for (const [i, line] of text.split('\n').entries()) {
            if ((resuming && i + 1 <= fromLine) || !line.toLowerCase().includes(query)) continue;
            if (add({ path: shown, line: i + 1, text: snippet(line, query) })) {
              position = [names, i + 1];
              break search;
            }
          }
        }
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        skipped++;
      }
    }
    if (position) break;
    // Never stop at the entry a resumed search began with: it would come back here forever.
    if (!resuming && Date.now() > deadline) {
      position = [names, Number.MAX_SAFE_INTEGER];
      break;
    }
    // Lets the server answer pings and other calls during a long search.
    if (Date.now() - lastBreath > 50) {
      await breathe();
      lastBreath = Date.now();
    }
  }
  return {
    matches,
    ...(skipped > 0 && { skipped: `${skipped} files not searched: binary, over 2 MB, protected or refused by the system.` }),
    ...(position && {
      note: 'There may be more. Call again with next_cursor.',
      next_cursor: Buffer.from(JSON.stringify(position)).toString('base64url'),
    }),
  };
}
