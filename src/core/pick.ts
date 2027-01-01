/**
 * Lists folders of this computer, for the page where the user picks one to share. This looks outside shared folders,
 * so nothing that talks to the AI may import it; test/architecture.test.ts enforces that.
 */
import { readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Place } from './folders.ts';
import { UserError } from './pathguard.ts';

const MAX_NAMES = 500;

/** Without `input` it starts at the home folder. */
export function openPlace(input: string): Place {
  // "Copy as path" in Explorer adds quotes.
  const wanted = input.trim().replace(/^"(.*)"$/, '$1') || homedir();
  if (!path.isAbsolute(wanted) || wanted.includes('\0')) throw new UserError(`Write the whole path, for example ${path.join(homedir(), 'Projects')}.`);
  const full = path.resolve(wanted);
  // Before anything touches the disk: Windows signs in to the server of such a path, and any website can link to this page.
  if (/^[\\/]{2}/.test(full)) throw new UserError('Network folders cannot be shared: replacing files safely is not guaranteed there.');
  try {
    const at = realpathSync.native(full);
    const names = readdirSync(at, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !/^[.$]/.test(entry.name) && entry.name !== 'AppData' && entry.name.isWellFormed())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    const parent = path.dirname(at);
    return { at, parent: parent === at ? null : parent, folders: names.slice(0, MAX_NAMES).map((name) => ({ name, path: path.join(at, name) })) };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') throw new UserError(`There is no folder at ${full}.`);
    if (code === 'ENOTDIR') throw new UserError(`${full} is a file. Choose the folder that holds it.`);
    throw new UserError(`The system does not let Tab2Local look into ${full}.`);
  }
}
