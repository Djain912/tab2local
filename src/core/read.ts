import { closeSync, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { setImmediate as breathe } from 'node:timers/promises';
import { type Folder, fsError, UserError, type Resolved, resolvePath } from './pathguard.ts';
import { hasSecretContent } from './secrets.ts';
import { decodeText, sha256, type Text } from './text.ts';

export const MAX_READ_BYTES = 5 * 1024 * 1024;
export const MAX_RESULT_CHARS = 95_000;
const PAGE_ENTRIES = 300;

/** Reads a file through the path guard. */
export function readBytes(folders: Folder[], requested: string, maxBytes: number): Resolved & { bytes: Buffer } {
  const at = resolvePath(folders, requested);
  if (!at.stats) throw new UserError(`${requested} does not exist.`);
  if (!at.stats.isFile()) throw new UserError(`${requested} is a folder. Use list_directory to see what it holds.`);
  let fd: number;
  try {
    fd = openSync(at.real, 'r');
  } catch (error) {
    throw fsError(error, requested);
  }
  try {
    // Another program could have swapped a folder for a link before the open. Look again: the path
    // must still lead to the very file that is now open.
    const opened = fstatSync(fd, { bigint: true });
    const now = resolvePath(folders, requested);
    if (now.real !== at.real || now.stats?.ino !== opened.ino || now.stats.dev !== opened.dev) {
      throw new UserError(`${requested} was replaced while it was being opened. Try again.`);
    }
    if (opened.size > maxBytes) {
      throw new UserError(`${requested} is too large: ${Math.ceil(Number(opened.size) / 1024)} KB, and the limit is ${maxBytes / 1024} KB.`);
    }
    return { ...at, bytes: readFileSync(fd) };
  } catch (error) {
    throw error instanceof UserError ? error : fsError(error, requested);
  } finally {
    closeSync(fd);
  }
}

/** Reads a text file, refusing binaries and files that hold keys. */
export function readText(folders: Folder[], requested: string, maxBytes: number): Resolved & Text & { bytes: Buffer } {
  const file = readBytes(folders, requested, maxBytes);
  const text = decodeText(file.bytes);
  if (!text) throw new UserError(`${requested} is not UTF-8 text, so it cannot be read or changed here.`);
  if (hasSecretContent(text.text) && !file.folder.link?.isConfirmed(file.shown.split('/').slice(1))) {
    throw new UserError(`${requested} is protected because it holds what looks like a private key or access token.`);
  }
  return { ...file, ...text };
}

export function readFile(folders: Folder[], requested: string, startLine: number, maxLines: number, maxChars = MAX_RESULT_CHARS) {
  const file = readText(folders, requested, MAX_READ_BYTES);
  const lines = file.text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  if (startLine > Math.max(lines.length, 1)) throw new UserError(`${requested} has only ${lines.length} lines.`);

  let text = '';
  let next = startLine - 1;
  while (next < lines.length && next < startLine - 1 + maxLines && text.length + lines[next]!.length <= maxChars) {
    text += lines[next++];
  }
  // One line that is longer than a whole result would otherwise stop the reader for good.
  const cut = text === '' && next < lines.length;
  if (cut) text = lines[next++]!.slice(0, maxChars);

  return {
    info: {
      path: file.shown,
      sha256: sha256(file.bytes),
      total_lines: lines.length,
      lines: lines.length === 0 ? 'the file is empty' : `${startLine}-${next}`,
      ...(file.eol !== 'lf' && { line_ends: file.eol }),
      ...(cut && { warning: `Line ${next} is very long. Only its first ${maxChars} characters are shown.` }),
      ...(next < lines.length && { next_start_line: next + 1 }),
    },
    text,
  };
}

/** Reads several files into one answer. One that cannot be read does not stop the others, and what no longer fits is named. */
export async function readFiles(folders: Folder[], requested: string[]): Promise<unknown[]> {
  const blocks: unknown[] = [];
  const left: string[] = [];
  let room = MAX_RESULT_CHARS;
  const seen = new Set<string>();
  for (const name of requested) {
    // Lets the server answer other calls in between.
    await breathe();
    try {
      const { real, stats } = resolvePath(folders, name);
      if (seen.has(real)) continue;
      seen.add(real);
      // A character takes three bytes at most, so this one is not worth opening.
      if (room < MAX_RESULT_CHARS && Number(stats?.size ?? 0) > room * 3) {
        left.push(name);
        continue;
      }
      const { info, text } = readFile(folders, name, 1, Infinity, room);
      // Only the first one may come in part. Otherwise a file larger than one answer would never be read.
      if (room < MAX_RESULT_CHARS && (info.next_start_line || info.warning)) {
        left.push(name);
        continue;
      }
      room -= text.length;
      blocks.push(info, text);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      blocks.push({ path: name, error: error.message });
    }
  }
  if (left.length > 0) blocks.push({ not_read: left, note: 'These did not fit in this answer. Call read_files again with them.' });
  return blocks;
}

export function listDirectory(folders: Folder[], requested: string, cursor: string | undefined) {
  const at = resolvePath(folders, requested);
  if (!at.stats) throw new UserError(`${requested} does not exist.`);
  if (!at.stats.isDirectory()) throw new UserError(`${requested} is a file. Use read_file to read it.`);
  if (cursor !== undefined && !/^\d{1,9}$/.test(cursor)) throw new UserError('That cursor is not valid. Call again without it.');
  let names: string[];
  try {
    names = readdirSync(at.real).sort();
  } catch (error) {
    throw fsError(error, requested);
  }

  const start = Number(cursor ?? 0);
  const end = start + PAGE_ENTRIES;
  let hidden = 0;
  const entries = names.slice(start, end).flatMap((name) => {
    try {
      const { stats } = resolvePath(folders, `${at.shown}/${name}`);
      if (!stats) return [];
      const modified = new Date(Number(stats.mtimeMs)).toISOString();
      return [stats.isDirectory() ? { name, type: 'folder', modified } : { name, type: 'file', size: Number(stats.size), modified }];
    } catch {
      hidden++;
      return [];
    }
  });
  return {
    path: at.shown,
    entries,
    ...(hidden > 0 && { hidden: `${hidden} not shown: protected names, links that leave the folder, or items the system refused.` }),
    ...(end < names.length && { next_cursor: String(end) }),
  };
}
