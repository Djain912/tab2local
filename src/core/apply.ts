/**
 * The only module that writes into shared folders. Nothing that talks to the AI may import it;
 * test/architecture.test.ts enforces that.
 *
 * Everything here is synchronous on purpose: within this process nothing can run in between.
 */
import { accessSync, closeSync, constants, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { audit } from './audit.ts';
import { type ChangeFile, changeFiles, changeHash, type ChangeSummary, getChange, listSession, MAX_FILE_BYTES, moveStatus, type Status } from './changes.ts';
import { listFolders } from './folders.ts';
import { fsError, UserError, type Resolved, resolvePath, Unavailable } from './pathguard.ts';
import { readBytes } from './read.ts';
import { type Store, transaction } from './store.ts';

/** The files on disk are no longer the ones the proposal was made for. */
class Conflict extends UserError {}

/** One apply or undo at a time across all processes. The system drops this lock if a process dies. */
function withLock<T>(store: Store, run: () => T): T {
  const lock = new DatabaseSync(path.join(store.dir, 'apply.lock'), { timeout: 5000 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch {
    lock.close();
    throw new UserError('Tab2Local is busy applying another change. Try again in a moment.');
  }
  try {
    return run();
  } finally {
    lock.close();
  }
}

/** Virus scanners and editors hold files open for short moments on Windows. */
function withRetry<T>(run: () => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return run();
    } catch (error) {
      const cause = (error instanceof UserError ? error.cause : error) as NodeJS.ErrnoException | undefined;
      if (attempt === 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(cause?.code ?? '')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/** What to tell the user. An unexpected error can hold disk paths, so its details go to the terminal only. */
function reasonOf(error: unknown, shown: string): string {
  try {
    return (error instanceof UserError ? error : fsError(error, shown)).message;
  } catch {
    console.error(error);
    return 'An unexpected error stopped this.';
  }
}

const tempPath = (change: string, file: ChangeFile, real: string) => path.join(path.dirname(real), `.tab2local-${change}-${file.n}.tmp`);

/** Stands for a folder or a file too large to be any version Tab2Local stores, so it never compares as equal. */
const SOMETHING_ELSE = Buffer.alloc(MAX_FILE_BYTES + 1);

/** Finds a file of a change again, through the path guard, and reads what is there now. */
function look(file: ChangeFile): Resolved & { bytes: Buffer | null } {
  const folders = [{ alias: file.path.split('/')[0]!, path: file.root, mode: 'propose' as const }];
  const at = resolvePath(folders, file.path);
  if (at.shown.toLowerCase() !== file.path.toLowerCase()) throw new UserError(`${file.path} now leads to a different place.`);
  if (!at.stats) return { ...at, bytes: null };
  if (!at.stats.isFile() || at.stats.size > MAX_FILE_BYTES) return { ...at, bytes: SOMETHING_ELSE };
  return readBytes(folders, file.path, MAX_FILE_BYTES);
}

const same = (a: Buffer | null, b: Buffer | null) => (a && b ? a.equals(b) : a === b);

/** Throws unless the file holds `expected`. Runs right before every attempt to replace or delete it, because someone can save while a retry waits. */
function requireVersion(file: ChangeFile, expected: Buffer | null): Resolved {
  let now: ReturnType<typeof look>;
  try {
    now = look(file);
  } catch (error) {
    throw error instanceof UserError && !(error instanceof Unavailable) ? new Conflict(error.message) : error;
  }
  if (!same(now.bytes, expected)) {
    throw new Conflict(expected ? `${file.path} changed on disk after the AI read it.` : `${file.path} was created by something else in the meantime.`);
  }
  return now;
}

const DOWNLOAD_MARK = ':Zone.Identifier';

// shortcut: the new file gets the folder's Windows permissions and loses the Hidden attribute, so special
// settings of one file are lost. Keeping them needs the ReplaceFile system call, which Node does not offer.
function writeFile(file: ChangeFile, real: string, data: Buffer, expected: Buffer | null, temp: string): void {
  withRetry(() => rmSync(temp, { force: true }));
  try {
    const fd = openSync(temp, 'wx');
    try {
      writeFileSync(fd, data);
      const mode = statSync(real, { throwIfNoEntry: false })?.mode;
      if (mode !== undefined) fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Windows blocks downloaded scripts because of this mark. Losing it would turn them into trusted ones.
    if (process.platform === 'win32' && existsSync(real + DOWNLOAD_MARK)) writeFileSync(temp + DOWNLOAD_MARK, readFileSync(real + DOWNLOAD_MARK));
    withRetry(() => {
      requireVersion(file, expected);
      renameSync(temp, real);
    });
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function requireWritable(file: ChangeFile, real: string): void {
  try {
    accessSync(real, constants.W_OK);
  } catch {
    throw new UserError(`${file.path} is marked read-only on disk. Clear that, then try again.`);
  }
}

function firstMissingFolder(file: ChangeFile, real: string): string | null {
  const names = file.path.split('/');
  let missing: string | null = null;
  for (let dir = path.dirname(real), depth = names.length - 1; !statSync(dir, { throwIfNoEntry: false }); dir = path.dirname(dir), depth--) {
    missing = names.slice(0, depth).join('/');
  }
  return missing;
}

function removeMadeFolders(file: ChangeFile, real: string): void {
  if (!file.made_dir) return;
  const names = file.path.split('/');
  for (let dir = path.dirname(real), depth = names.length - 1; depth >= file.made_dir.split('/').length; dir = path.dirname(dir), depth--) {
    try {
      rmdirSync(dir);
    } catch (error) {
      // Not empty: something else lives there now, so it stays.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
  }
}

/** Returns false for a file that holds neither version: someone else edited it, so it is left alone. */
function restoreFile(id: string, file: ChangeFile): boolean {
  const now = withRetry(() => look(file));
  const temp = tempPath(id, file, now.real);
  withRetry(() => rmSync(temp, { force: true }));
  if (!same(now.bytes, file.old)) {
    try {
      if (file.old) writeFile(file, now.real, file.old, file.new, temp);
      else {
        withRetry(() => {
          requireVersion(file, file.new);
          unlinkSync(now.real);
        });
      }
    } catch (error) {
      if (error instanceof Conflict) return false;
      throw error;
    }
  }
  if (!file.old) removeMadeFolders(file, now.real);
  return true;
}

/** Puts back every original it can, and returns the files it left alone. Throws at the end if some could not be handled. */
function restore(id: string, files: ChangeFile[]): string[] {
  const leftAlone: string[] = [];
  const attempt = (todo: ChangeFile[]) =>
    todo.flatMap((file) => {
      try {
        if (!restoreFile(id, file)) leftAlone.push(file.path);
        return [];
      } catch (error) {
        return [{ file, error }];
      }
    });
  // One file can stand in the way of another, so what fails gets a second try after the rest.
  const failed = attempt(attempt(files.toReversed()).map((f) => f.file));
  if (failed.length > 0) throw new UserError(failed.map(({ file, error }) => reasonOf(error, file.path)).join(' '));
  return leftAlone;
}

/** Puts the originals back and closes the change as `outcome` says. If that cannot be finished, the change stays open and its note says why. */
function rollBack(store: Store, id: string, from: 'applying' | 'undoing', outcome: (left: string) => [Status, string]): void {
  try {
    const paths = restore(id, changeFiles(store, id));
    const [status, note] = outcome(paths.length > 0 ? `Left as they are, because they were edited in the meantime: ${paths.join(', ')}.` : '');
    moveStatus(store, id, from, status, note.trim());
  } catch (error) {
    store.db.prepare('UPDATE changes SET note = ? WHERE id = ?').run(`Not finished: ${reasonOf(error, 'a file')}`, id);
  }
}

/** Finishes what a crash or a locked file interrupted. Needs the lock: then no running apply can be mistaken for a crashed one. */
function recoverLocked(store: Store): void {
  const rows = store.db.prepare("SELECT id, status FROM changes WHERE status IN ('applying', 'undoing')").all() as { id: string; status: 'applying' | 'undoing' }[];
  for (const { id, status } of rows) {
    rollBack(store, id, status, (left) => (status === 'applying' ? ['failed', `Applying was interrupted. The original files were put back. ${left}`] : ['undone', left]));
    const { status: now } = getChange(store, id);
    if (now !== status) audit(store.dir, { by: 'recovery', action: status === 'applying' ? 'approve' : 'undo', on: [id], result: now });
  }
}

export function recover(store: Store): void {
  withLock(store, () => recoverLocked(store));
}

/** Applies a change if it is still exactly what the user saw, identified by `hash`. `automatic` means that nobody saw it, so its folders have to allow that at this moment. */
export function approve(store: Store, id: string, hash: string, automatic = false): ChangeSummary {
  return withLock(store, () => {
    recoverLocked(store);
    const change = getChange(store, id);
    if (change.status !== 'pending') throw new UserError(`This change is no longer waiting: it is ${change.status}.`);
    const files = changeFiles(store, id);
    if (changeHash(files) !== hash) throw new UserError('This is not the version you reviewed. Read the change again before you approve it.');

    const folders = listFolders(store);
    for (const file of files) {
      const folder = folders.find((f) => f.path === file.root);
      if (folder?.mode !== 'propose') throw new UserError(`The folder of ${file.path} is no longer shared for proposals. Share it again with --propose, then approve.`);
      if (automatic && !folder.auto) throw new UserError('Automatic approval was turned off in the meantime.');
    }

    try {
      for (const file of files) {
        const { real } = requireVersion(file, file.old);
        if (file.old) requireWritable(file, real);
        file.made_dir = firstMissingFolder(file, real);
      }
    } catch (error) {
      if (!(error instanceof Conflict)) throw error;
      moveStatus(store, id, 'pending', 'conflicted', `${error.message} Nothing was changed.`);
      return getChange(store, id);
    }

    // From here on a crash leaves "applying" behind, and recovery puts the originals back from the store.
    transaction(store, () => {
      const save = store.db.prepare('UPDATE change_files SET made_dir = ? WHERE change_id = ? AND n = ?');
      for (const file of files) save.run(file.made_dir, id, file.n);
      if (!moveStatus(store, id, 'pending', 'applying')) throw new UserError('The AI withdrew this change just now.');
    });
    try {
      for (const file of files) {
        const { real } = requireVersion(file, file.old);
        try {
          mkdirSync(path.dirname(real), { recursive: true });
          writeFile(file, real, file.new, file.old, tempPath(id, file, real));
        } catch (error) {
          throw error instanceof UserError ? error : fsError(error, file.path);
        }
      }
    } catch (error) {
      const reason = reasonOf(error, 'a file');
      // With every original back in place, a locked file or a full disk is worth another try.
      rollBack(store, id, 'applying', (left) => [error instanceof Conflict || left ? 'conflicted' : 'pending', `${reason} ${left || 'Nothing was changed.'}`]);
      return getChange(store, id);
    }
    moveStatus(store, id, 'applying', 'applied', automatic ? 'Applied automatically.' : '');
    return getChange(store, id);
  });
}

/** Puts the originals back, but only if every file is still exactly as it was applied. */
export function undo(store: Store, id: string): ChangeSummary {
  return withLock(store, () => {
    const interrupted = ['applying', 'undoing'].includes(getChange(store, id).status);
    recoverLocked(store);
    const change = getChange(store, id);
    if (interrupted) {
      if (change.status === 'applying' || change.status === 'undoing') throw new UserError(change.note);
      return change;
    }
    return undoLocked(store, change);
  });
}

function undoLocked(store: Store, { id, status }: ChangeSummary): ChangeSummary {
  if (status !== 'applied') throw new UserError(`Only an applied change can be undone. This one is ${status}.`);
  const files = changeFiles(store, id);
  for (const file of files) {
    const now = look(file);
    if (!same(now.bytes, file.new)) {
      throw new UserError(`${file.path} was changed after this was applied. Undoing now would overwrite that later work, so nothing was done.`);
    }
    requireWritable(file, now.real);
  }
  moveStatus(store, id, 'applied', 'undoing');
  rollBack(store, id, 'undoing', (left) => ['undone', left]);
  return getChange(store, id);
}

/** Undoes the changes `ids` of a session, the last one first. One that cannot be undone keeps older changes to its files too, but does not stop the others. */
export function undoSession(store: Store, session: string, ids: string[]): { title: string; id: string; isUndone: boolean; note: string }[] {
  return withLock(store, () => {
    recoverLocked(store);
    const stays = new Map<string, string>();
    const listed = listSession(store, session).filter((change) => change.status === 'applied' && ids.includes(change.id));
    return listed.map((change) => {
      const { id, title } = change;
      const places = changeFiles(store, id).map((file) => `${file.root}\n${file.path}`);
      let result = { id, title, isUndone: false, note: '' };
      const later = places.map((place) => stays.get(place)).find((name) => name !== undefined);
      if (later !== undefined) result.note = `“${later}” changed the same file later and stays.`;
      else {
        try {
          const { status, note } = undoLocked(store, change);
          result = { ...result, isUndone: status === 'undone', note };
        } catch (error) {
          result.note = reasonOf(error, 'a file');
        }
      }
      if (!result.isUndone) for (const place of places) stays.set(place, title);
      return result;
    });
  });
}

/** Closes an interrupted change whose originals cannot be put back, for example because its folder is gone for good. */
export function giveUp(store: Store, id: string): ChangeSummary {
  return withLock(store, () => {
    recoverLocked(store);
    const paths = getChange(store, id).files.map((f) => f.path).join(', ');
    for (const from of ['applying', 'undoing'] as const) {
      moveStatus(store, id, from, 'failed', `You stopped putting the originals back. These files may still have the AI's version: ${paths}.`);
    }
    return getChange(store, id);
  });
}
