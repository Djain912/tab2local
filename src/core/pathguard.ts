import { type BigIntStats, lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { isSecretName } from './secrets.ts';

/** An error whose message is safe to show to the AI and the user: it never holds a real disk path. */
export class PeekError extends Error {}

/** A PeekError that can go away by itself or by the user's hand: a locked file, a full disk, a drive that is away. */
export class Unavailable extends PeekError {}

export interface Folder {
  alias: string;
  /** Real path on disk, as it was when the folder was shared. */
  path: string;
  mode: 'read' | 'propose';
  /** Since when changes here are applied without asking, or 0. */
  auto?: number;
}

export interface Resolved {
  folder: Folder;
  /** Real path on disk. Never send this to the AI. */
  real: string;
  /** `alias/relative/path` after following links and fixing case and short names. */
  shown: string;
  /** Null when nothing exists there yet. */
  stats: BigIntStats | null;
}

const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)\s*(\.|$)/i;

/** Says why one path segment is not allowed, or returns null. Same rules on every platform. */
export function badName(name: string): string | null {
  if (name === '') return 'it has an empty part';
  if (name === '.' || name === '..') return '"." and ".." are not allowed';
  if (/[\x00-\x1f\x7f<>:"|?*\\/]/.test(name) || !name.isWellFormed()) return 'it has a character that is not allowed';
  if (/[. ]$/.test(name)) return 'a name cannot end with a dot or a space';
  if (DEVICE_NAME.test(name)) return 'it uses a name reserved by Windows';
  if (name.length > 255) return 'a name is too long';
  return null;
}

/** True when `child` is `parent` or below it. Both must come from realpath, which also settles case. */
export function isInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

export function fsError(error: unknown, shown: string): PeekError {
  switch ((error as NodeJS.ErrnoException).code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return new PeekError(`${shown} does not exist.`);
    case 'EACCES':
    case 'EPERM':
      return new Unavailable(`The system refused access to ${shown}. It may be read-only or open in another program.`, { cause: error });
    case 'EBUSY':
      return new Unavailable(`${shown} is in use by another program. Close it there and try again.`, { cause: error });
    case 'ENOSPC':
      return new Unavailable(`The disk is full, so ${shown} could not be written.`);
    case 'ENAMETOOLONG':
      return new PeekError('That path is too long.');
    default:
      throw error;
  }
}

const isMissing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

function entryExists(at: string): boolean {
  try {
    lstatSync(at);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function realRoot(folder: Folder): string {
  let real: string;
  try {
    real = realpathSync.native(folder.path);
  } catch {
    throw new Unavailable(`The shared folder "${folder.alias}" cannot be found. It may have been moved, or its drive is disconnected.`);
  }
  if (real.toLowerCase() !== folder.path.toLowerCase()) {
    throw new PeekError(`The shared folder "${folder.alias}" now leads somewhere else. The user has to share it again.`);
  }
  return real;
}

/** Turns `alias/relative/path` into a real path inside a shared folder, or throws. */
export function resolvePath(folders: Folder[], requested: string): Resolved {
  const [alias = '', ...names] = requested.replace(/\/$/, '').split('/');
  for (const name of [alias, ...names]) {
    const reason = badName(name);
    if (reason) throw new PeekError(`That path is not allowed: ${reason}. Use the form folder/sub/file.txt with a name from list_folders.`);
  }
  const folder = folders.find((f) => f.alias === alias.toLowerCase());
  if (!folder) throw new PeekError(`No shared folder is called "${alias}". Call list_folders to see the names.`);

  const root = realRoot(folder);
  const missing: string[] = [];
  let at = path.join(root, ...names);
  let real: string;
  for (;;) {
    try {
      real = realpathSync.native(at);
      break;
    } catch (error) {
      if (!isMissing(error)) throw fsError(error, requested);
      if (entryExists(at)) throw new PeekError(`${requested} goes through a link that leads nowhere.`);
      missing.unshift(path.basename(at));
      at = path.dirname(at);
    }
  }
  if (!isInside(root, real)) throw new PeekError(`${requested} leads outside the shared folder, so it is refused.`);

  // The rules below look at the name on disk: ENV~1 is another spelling of .env on Windows.
  const inside = [...path.relative(root, real).split(path.sep).filter(Boolean), ...missing];
  if (inside.some(isSecretName)) {
    throw new PeekError(`${requested} is protected because its name suggests passwords or keys. PeekFile never opens it.`);
  }
  const shown = [folder.alias, ...inside].join('/');
  const stats = statSync(real, { bigint: true });
  if (missing.length > 0) {
    if (!stats.isDirectory()) throw new PeekError(`${requested} does not exist: a part of the path is a file, not a folder.`);
    return { folder, real: path.join(real, ...missing), shown, stats: null };
  }
  if (!stats.isFile() && !stats.isDirectory()) throw new PeekError(`${requested} is not a regular file or folder.`);
  if (stats.isFile() && stats.nlink > 1n) {
    throw new PeekError(`${requested} is refused because it is a hard link: the same file also exists under another name.`);
  }
  return { folder, real, shown, stats };
}
