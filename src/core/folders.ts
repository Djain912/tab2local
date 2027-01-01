import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { badName, type Folder, isInside, UserError } from './pathguard.ts';
import { getMeta, type Store } from './store.ts';

/** A folder of this computer that the user looks at, to share it. */
export interface Place {
  at: string;
  parent: string | null;
  /** Folders right inside, without hidden ones and links. */
  folders: { name: string; path: string }[];
}

export type Access = 'read' | 'ask' | 'auto';

/** From least to most, so that a device which may only take rights away can be held to that. */
export const ACCESS: Access[] = ['read', 'ask', 'auto'];

export const accessOf = (folder: Folder): Access => (folder.mode === 'read' ? 'read' : folder.auto ? 'auto' : 'ask');

/** While this is on, no AI gets anything from Tab2Local. Only core/auto turns it on and off. */
export const isPaused = (store: Store): boolean => getMeta(store, 'paused') === 'yes';

export function listFolders({ db }: Store): Folder[] {
  return db.prepare('SELECT alias, path, mode, auto FROM folders ORDER BY alias').all() as unknown as Folder[];
}

function realOrNull(dir: string | undefined): string | null {
  try {
    return dir ? realpathSync.native(dir) : null;
  } catch {
    return null;
  }
}

/** The real path of a folder that may be shared, or an error that says why not. Messages here go to the user, so they may hold paths. */
export function checkFolder(store: Store, input: string): string {
  const real = realOrNull(path.resolve(input));
  if (!real) throw new UserError(`There is no folder at ${path.resolve(input)}.`);
  if (!statSync(real).isDirectory()) throw new UserError(`${real} is a file. Share the folder that holds it.`);
  if (real.startsWith('\\\\')) throw new UserError('Network folders cannot be shared: replacing files safely is not guaranteed there.');

  const { env } = process;
  const home = homedir();
  const system = [path.join(home, 'AppData'), env.APPDATA, env.LOCALAPPDATA, env.SystemRoot, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramData, store.dir]
    .concat(process.platform === 'win32' ? [] : ['/etc', '/usr', '/boot', '/dev', '/proc', '/sys'])
    .map(realOrNull)
    .filter((dir) => dir !== null);
  const tooWide = [...system, realOrNull(home)].some((dir) => dir && isInside(real, dir));
  if (real === path.parse(real).root || tooWide) {
    throw new UserError(`${real} is too broad: it holds system files, app data or your whole user folder. Share a folder inside it.`);
  }
  if (system.some((dir) => isInside(dir, real))) throw new UserError(`${real} belongs to Windows, an app or Tab2Local itself, so it cannot be shared.`);
  if (real.split(path.sep).some((part) => /^\.(ssh|aws|azure|gnupg|git|kube|docker)$/i.test(part))) {
    throw new UserError(`${real} is where keys or repository internals are kept, so it cannot be shared.`);
  }
  return real;
}

/** Shares a folder, or changes the mode of one that is already shared. */
export function shareFolder(store: Store, input: string, alias: string | undefined, mode: Folder['mode']): Folder {
  const real = checkFolder(store, input);
  const folders = listFolders(store);
  const same = folders.find((f) => f.path.toLowerCase() === real.toLowerCase());
  const name = (alias ?? same?.alias ?? path.basename(real).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 32)).toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) || badName(name)) {
    throw new UserError(`"${name}" cannot be used as a name. Choose one with --as, using letters, digits, "-" and "_".`);
  }
  if (same && same.alias !== name) throw new UserError(`That folder is already shared as "${same.alias}". Run "tab2local unshare ${same.alias}" first to rename it.`);
  if (!same) {
    if (folders.some((f) => f.alias === name)) throw new UserError(`"${name}" is already used for another folder. Choose a different name with --as.`);
    const overlap = folders.find((f) => isInside(f.path, real) || isInside(real, f.path));
    if (overlap) throw new UserError(`That folder overlaps with "${overlap.alias}" (${overlap.path}), which is already shared. Unshare one of them first.`);
  }
  store.db.prepare("INSERT INTO folders (alias, path, mode) VALUES (?, ?, ?) ON CONFLICT (alias) DO UPDATE SET mode = excluded.mode, auto = iif(excluded.mode = 'read', 0, auto)").run(name, real, mode);
  return listFolders(store).find((f) => f.alias === name)!;
}

export function unshareFolder({ db }: Store, alias: string): void {
  // What commands printed there was kept for the chats, and none can read it any more.
  db.prepare('DELETE FROM runs WHERE root = (SELECT path FROM folders WHERE alias = ?)').run(alias.toLowerCase());
  if (db.prepare('DELETE FROM folders WHERE alias = ?').run(alias.toLowerCase()).changes === 0) {
    throw new UserError(`No shared folder is called "${alias}". Run "tab2local folders" to see them.`);
  }
}
