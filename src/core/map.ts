/** One overview of a project, so that a chat can pick the files it needs instead of opening folder after folder. */
import path from 'node:path';
import { setImmediate as breathe } from 'node:timers/promises';
import { badName, type Folder, PeekError, resolvePath } from './pathguard.ts';
import { MAX_RESULT_CHARS, readText } from './read.ts';
import { entriesOf } from './search.ts';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_IGNORE_BYTES = 64 * 1024;
/** Files and folders together. */
const MAX_ENTRIES = 50_000;
const MAX_NAMES = 60;
/** Room for the list of files. The rest of the answer is for the names inside them. */
const LIST_CHARS = 50_000;

// shortcut: only what starts at the left edge, found by its first words. A parser for each language would find more, if that is ever missed.
const NAMES: [files: RegExp, names: RegExp][] = [
  [/\.[cm]?[jt]sx?$/i, /^(?:export[ \t]+)?(?:default[ \t]+)?(?:declare[ \t]+)?(?:abstract[ \t]+)?(?:async[ \t]+)?(?:function\*?|class|interface|type|const|let|var|enum)[ \t]+([\p{L}_$][\p{L}\p{N}_$]{0,79})/gmu],
  [/\.pyi?$/i, /^(?:async[ \t]+)?(?:def|class)[ \t]+([\p{L}_][\p{L}\p{N}_]{0,79})/gmu],
];

/** Names of folders to leave closed anywhere below, and full paths of single ones. `up` is the list of the folder above, not a copy of it. */
interface Ignore {
  names: Set<string>;
  up: Ignore | null;
}

interface Dir {
  shown: string;
  real: string;
  ignore: Ignore | null;
  files: string[];
  dirs: string[];
}

/** The plain folder names in a .gitignore. Patterns are left out, so this can miss a folder, but never hides one that is not named there. */
function ignoredIn(folders: Folder[], dir: Dir): Ignore | null {
  let text: string;
  try {
    ({ text } = readText(folders, `${dir.shown}/.gitignore`, MAX_IGNORE_BYTES));
  } catch {
    return dir.ignore;
  }
  const names = text.split('\n').map((line) => line.trim()).filter((line) => line && !/^[#!]|[*?[\\]/.test(line)).map((line) => line.replace(/\/$/, ''));
  return { names: new Set(names.map((name) => (name.includes('/') ? `${dir.shown}/${name.replace(/^\//, '')}` : name))), up: dir.ignore };
}

function isIgnored(ignore: Ignore | null, ...spellings: string[]): boolean {
  for (let list = ignore; list; list = list.up) if (spellings.some((name) => list.names.has(name))) return true;
  return false;
}

const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${Math.round(bytes / 1024 / 1024)} MB`);

export async function projectMap(folders: Folder[], requested: string, timeLimitMs = 8000) {
  const start = resolvePath(folders, requested);
  if (!start.stats?.isDirectory()) throw new PeekError(`${requested} is not a folder that exists.`);
  const deadline = Date.now() + timeLimitMs;
  let lastBreath = Date.now();
  // Lets the server answer other calls in between.
  const pause = async () => {
    if (Date.now() - lastBreath > 50) {
      await breathe();
      lastBreath = Date.now();
    }
  };

  // Level by level, so that a huge project loses its deepest folders and not half of the first level.
  const all = new Map<string, Dir>();
  const ignored = new Set<string>();
  const queue: Dir[] = [{ shown: start.shown, real: start.real, ignore: null, files: [], dirs: [] }];
  let found = 0;
  let refused = 0;
  for (const dir of queue) {
    if (all.size > 0 && (found + queue.length > MAX_ENTRIES || Date.now() > deadline - timeLimitMs / 2)) break;
    all.set(dir.shown, dir);
    const ignore = ignoredIn(folders, dir);
    for (const entry of entriesOf(dir.real)) {
      const shown = `${dir.shown}/${entry.name}`;
      if (entry.isFile()) {
        dir.files.push(entry.name);
        found++;
      } else if (badName(entry.name)) refused++;
      else {
        dir.dirs.push(shown);
        if (isIgnored(ignore, entry.name, shown)) ignored.add(shown);
        else queue.push({ shown, real: path.join(dir.real, entry.name), ignore, files: [], dirs: [] });
      }
    }
    await pause();
  }
  const complete = all.size === queue.length;

  // Open folders from the top as long as their lists fit.
  const open = new Set<string>();
  let room = LIST_CHARS;
  for (const shown of all.keys()) {
    const dir = all.get(shown)!;
    const cost = dir.files.reduce((sum, name) => sum + name.length + 12, shown.length) + dir.dirs.reduce((sum, name) => sum + name.length + 24, 0);
    if (shown !== start.shown && (cost > room || !open.has(path.posix.dirname(shown)))) continue;
    open.add(shown);
    room -= cost;
  }

  // From the deepest level up, so that each folder adds up what is right inside it.
  const below = new Map<string, { count: number; exact: boolean }>();
  for (const dir of [...all.values()].reverse()) {
    const inside = dir.dirs.filter((name) => !ignored.has(name)).map((name) => below.get(name));
    below.set(dir.shown, { count: inside.reduce((sum, d) => sum + (d?.count ?? 0), dir.files.length), exact: inside.every((d) => d?.exact) });
  }

  let text = '';
  let hidden = refused;
  let unnamed = 0;
  let cut = false;
  const closed: string[] = [];
  const describe = (shown: string, name: string): string => {
    const { stats } = resolvePath(folders, shown);
    const rule = NAMES.find(([files]) => files.test(name))?.[1];
    if (!rule) return `${name} ${size(Number(stats?.size ?? 0))}`;
    if (text.length > MAX_RESULT_CHARS - 20_000 || Date.now() > deadline) {
      unnamed++;
      return `${name} ${size(Number(stats?.size ?? 0))}`;
    }
    try {
      const source = readText(folders, shown, MAX_FILE_BYTES).text;
      const names = [...new Set(Array.from(source.matchAll(rule), (match) => match[1]!))];
      const more = names.length > MAX_NAMES ? ` and ${names.length - MAX_NAMES} more` : '';
      return `${name} ${source.split('\n').length - Number(source.endsWith('\n'))} lines${names.length > 0 ? `: ${names.slice(0, MAX_NAMES).join(', ')}${more}` : ''}`;
    } catch (error) {
      if (!(error instanceof PeekError)) throw error;
      return `${name} cannot be read`;
    }
  };
  // Depth first, so that a folder stands right before what is in it.
  const print = async (dir: Dir): Promise<void> => {
    text += `${dir.shown}/\n`;
    for (const name of dir.files) {
      if (text.length > MAX_RESULT_CHARS - 5000) {
        cut = true;
        break;
      }
      try {
        text += `  ${describe(`${dir.shown}/${name}`, name)}\n`;
      } catch (error) {
        if (!(error instanceof PeekError)) throw error;
        hidden++;
      }
      await pause();
    }
    for (const shown of dir.dirs) {
      if (text.length > MAX_RESULT_CHARS - 3000) {
        cut = true;
        break;
      }
      if (open.has(shown)) await print(all.get(shown)!);
      else if (ignored.has(shown)) text += `${shown}/ not opened: .gitignore leaves it out\n`;
      else {
        const inside = below.get(shown);
        closed.push(shown);
        text += `${shown}/ not opened: ${inside ? `${inside.exact ? '' : 'more than '}${inside.count} files` : 'not counted'}\n`;
      }
    }
  };
  await print(all.get(start.shown)!);

  const notes = [
    'This shows names and sizes only, not what is in the files. Before you say what a file does, or change it, open it with read_files.',
    closed.length > 0 && 'Some folders are not opened, because the project is large. Call project_map with one of them to see inside.',
    cut && 'The list is cut, because one folder holds too much. Use list_directory or search_files there.',
    unnamed > 0 && `${unnamed} source files are listed without the names in them. Call project_map with a smaller folder to get those.`,
    hidden > 0 && `${hidden} files or folders are not shown: protected, or refused by the system.`,
  ].filter(Boolean);
  return { info: { path: start.shown, files: complete ? found : `more than ${found}`, note: notes.join(' ') }, text };
}
