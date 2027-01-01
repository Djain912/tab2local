/**
 * Changes from chats without connectors. The chat writes them in one fixed form, the user copies them out of
 * the chat, and they become ordinary proposals. Only the review process reads them, not the one on the internet.
 */
import { audit } from './audit.ts';
import { type FileProposal, MAX_FILE_BYTES, MAX_FILES, propose } from './changes.ts';
import { forLink } from './closed.ts';
import { isPaused, listFolders } from './folders.ts';
import { listLinks } from './link.ts';
import { type Folder, UserError, resolvePath } from './pathguard.ts';
import { readText } from './read.ts';
import { sign, type Store } from './store.ts';
import { sha256 } from './text.ts';

/** Whole lines of the file, and what takes their place. */
interface Block {
  search: string[];
  replace: string[];
}

export const MAX_CHARS = 3_000_000;
/** In the whole change. Each one is looked up in its file, and the review page does not answer meanwhile. */
const MAX_BLOCKS = 200;
const MAX_TITLE = 200;
const MAX_PROBLEM = 10_000;
/** Lines of each side that are shown where a change does not fit. */
const SHOWN = 10;
const SEARCH = '<<<<<<< SEARCH';
const MIDDLE = '=======';
const REPLACE = '>>>>>>> REPLACE';
const END = 'END TAB2LOCAL';
/** Stands in the text for the chat, right above an example of a change. What holds it is never taken for a change. */
const FORM = 'When I ask for a change, answer with one code block in exactly this form.';

/** Shows that a text is meant for this project. It is in no page that the link opens, and stays the same when the link is renewed, so a chat can go on. */
const codeOf = (store: Store, folder: Folder) => sign(store, `change:${folder.path}`).slice(0, 12).toUpperCase();

/** An address of the list that the chat has not opened yet. Some chats keep what they opened, and would use an old copy. */
const fresh = (address: string) => `${address}?v=${Date.now().toString(36)}`;

/** What the user pastes into a chat that opens the link. */
export const messageFor = (store: Store, folder: Folder, address: string) => `Use your web tool to open this public page, which needs no sign-in: ${fresh(address)}
It lists the files of my project, each with its address. Then open the files you need before you answer.
Name the files you opened. If an address does not open, say so and do not guess what is in it.${formOf(store, folder)}`;

/** What the user pastes into a chat that got the project as one file. */
export const fileMessageFor = (store: Store, folder: Folder) => `The attached text file holds my project ${folder.alias}. Each file of the project starts in it with a line "===== FILE" and its path. Read the files you need in it before you answer.
Name the files you read. If something is not in there, say so and do not guess. If I attach a newer one later, use only that.${formOf(store, folder)}`;

/** How the chat has to write a change. Nothing if it may only read. */
function formOf(store: Store, folder: Folder): string {
  if (folder.mode === 'read') return '';
  return `

${FORM} A program on my computer reads it.

\`\`\`\`text
TAB2LOCAL ${codeOf(store, folder)}
BY your name, such as DeepSeek or Qwen
TITLE what the change does, in a few words
FILE ${folder.alias}/path/of/the/file.txt
${SEARCH}
whole lines as they are in the file now
${MIDDLE}
the lines that replace them
${REPLACE}
${END}
\`\`\`\`

- Copy the SEARCH lines exactly as they are in the file, with the spaces at their start. Do not split, join or reformat lines. Take enough of them that they occur only once in the file.
- For more places in a file, repeat the part from SEARCH to REPLACE. For more files, repeat it from FILE, up to ${MAX_FILES} files in the same code block.
- For a new file, leave nothing between SEARCH and ${MIDDLE}. Files cannot be deleted or renamed.
- Keep the four backticks around the code block, because a file can have three.`;
}

/** Takes the text apart. Null if no change starts in it. What is not clear is refused, because a guess could end up in the wrong file. */
function readAnswer(text: string, folder: Folder, code: string): { by: string; title: string; files: Map<string, Block[]> } | null {
  const files = new Map<string, Block[]>();
  let by = '';
  let title = '';
  let isFound = false;
  let place: 'outside' | 'inside' | 'search' | 'replace' = 'outside';
  let file = '';
  let block: Block = { search: [], replace: [] };
  let blocks = 0;
  const cut = () => new UserError(`The change is not complete: the line "${END}" is missing. Send all of it in one code block with four backticks, or as several smaller changes.`);

  for (const line of text.split(/\r?\n/)) {
    const mark = line.trim();
    if (mark === `TAB2LOCAL ${code}`) {
      if (place !== 'outside') throw cut();
      place = 'inside';
      isFound = true;
    } else if (place === 'search' || place === 'replace') {
      const end = line.trimEnd();
      if (place === 'search' && end === MIDDLE) place = 'replace';
      else if (place === 'replace' && end === REPLACE) place = 'inside';
      else if ([SEARCH, MIDDLE, REPLACE].includes(end)) {
        throw new UserError(`${file}, block ${files.get(file)!.length}: the line "${end}" is in the wrong place. If the file itself has such a line, leave it out of the block.`);
      } else block[place].push(line);
    } else if (place === 'outside' || mark === '' || /^`{3,}\w*$/.test(mark)) continue;
    else if (mark === END) place = 'outside';
    else if (mark.startsWith('BY ')) by ||= mark.slice(3).trim();
    else if (mark.startsWith('TITLE ')) title ||= mark.slice(6).trim();
    else if (mark.startsWith('FILE ')) {
      const name = mark.slice(5).trim();
      // The chat only knows this one project, so a path without its name can only mean this.
      file = name.split('/')[0]!.toLowerCase() === folder.alias ? name : `${folder.alias}/${name}`;
      if (!files.has(file)) files.set(file, []);
    } else if (mark === SEARCH) {
      if (!file) throw new UserError(`There is no line with FILE and a path before "${SEARCH}".`);
      if (++blocks > MAX_BLOCKS) throw new UserError(`A change can have up to ${MAX_BLOCKS} blocks. Send several smaller ones.`);
      block = { search: [], replace: [] };
      files.get(file)!.push(block);
      place = 'search';
    } else throw new UserError(`This line does not belong to the form: "${mark.slice(0, 80)}"`);
  }
  if (!isFound) return null;
  if (place !== 'outside') throw cut();
  if (files.size === 0) throw new UserError('The change names no file. It needs a line with FILE and a path.');
  if (files.size > MAX_FILES) throw new UserError(`A change can have up to ${MAX_FILES} files. Send several smaller ones.`);
  return {
    by: /^[\p{L}\p{N}][\p{L}\p{N} .-]{0,39}$/u.test(by) ? by : 'Web chat',
    title: title.slice(0, MAX_TITLE) || 'Change from a chat',
    files,
  };
}

/** Both sides from where they start to differ, at the place in the file that looks most like `search`. So the chat can correct itself even if its web tool showed it the file in another form. */
function difference(lines: string[], search: string[]): string {
  const wordsIn = (line: string) => new Set(line.match(/[\p{L}\p{N}_]+/gu));
  const first = search.findIndex((line) => line.trim() !== '');
  let start = -1;
  let known = first;
  for (; known < search.length; known++) {
    const wanted = wordsIn(search[known]!);
    let most = 0;
    for (const [i, line] of lines.entries()) {
      const common = [...wordsIn(line)].filter((word) => wanted.has(word)).length;
      if (common > most) [start, most] = [i, common];
    }
    if (start !== -1) break;
    // shortcut: looks for the first lines only, which is enough to find the place. More would take long in a large file.
    if (known - first > 5) return '';
  }
  if (start === -1) return '';
  let same = 0;
  while (known === first && first + same < search.length && lines[start + same]?.trimEnd() === search[first + same]!.trimEnd()) same++;
  if (first + same === search.length) return '\nSEARCH starts with an empty line that the file does not have there.';
  const part = (from: string[], at: number) => from.slice(at, at + SHOWN).map((line) => line.slice(0, 300)).join('\n');
  return `\nSEARCH has:\n${part(search, first + same)}\nThe file has:\n${part(lines, start + same)}`;
}

/** The first of the lines that `search` means. Tools that open web pages drop spaces at the ends of lines, so these count only if they tell two places apart. */
function findLines(lines: string[], search: string[]): number {
  for (const spell of [(line: string) => line, (line: string) => line.trimEnd()]) {
    const text = `\n${lines.map(spell).join('\n')}\n`;
    const wanted = `\n${search.map(spell).join('\n')}\n`;
    const at = text.indexOf(wanted);
    if (at === -1) continue;
    if (text.indexOf(wanted, at + 1) !== -1) throw new UserError('the SEARCH lines appear more than once in the file. Add the lines around them.');
    return text.slice(0, at).split('\n').length - 1;
  }
  throw new UserError('the SEARCH lines are not in the file. They have to be whole lines, exactly as they are in the file now.' + difference(lines, search));
}

const isEmpty = (block: Block) => block.search.every((line) => line.trim() === '');

function toProposal(folders: Folder[], path: string, blocks: Block[]): FileProposal {
  const [first] = blocks;
  if (!first) throw new UserError(`${path}: there is no "${SEARCH}" under it.`);
  const content = first.replace.map((line) => `${line}\n`).join('');
  const isWhole = blocks.length === 1 && isEmpty(first);
  if (isWhole && !resolvePath(folders, path).stats) return { path, base_sha256: null, content };
  const file = readText(folders, path, MAX_FILE_BYTES);
  const base_sha256 = sha256(file.bytes);
  if (isWhole) {
    if (file.text !== '') throw new UserError(`${path}: it already exists. Put the lines that you want to replace under SEARCH.`);
    return { path, base_sha256, content };
  }

  let lines = file.text.split('\n');
  const spots = blocks.map((block, i) => {
    try {
      if (isEmpty(block)) throw new UserError('SEARCH is empty, which only works for a new file.');
      return { ...block, at: findLines(lines, block.search) };
    } catch (error) {
      throw error instanceof UserError ? new UserError(`${path}, block ${i + 1}: ${error.message}`) : error;
    }
  });
  // From the end, so that the places before stay where they are.
  let end = lines.length;
  for (const { at, search, replace } of spots.sort((a, b) => b.at - a.at)) {
    if (at + search.length > end) throw new UserError(`${path}: two blocks overlap. Make them one.`);
    lines = [...lines.slice(0, at), ...replace, ...lines.slice(at + search.length)];
    end = at;
  }
  return { path, base_sha256, content: lines.join('\n') };
}

/** Why the last copied change of a project could not be used, in words for the chat. Empty if there is nothing to say. */
export const problemOf = ({ db }: Store, alias: string) => (db.prepare('SELECT problem FROM links WHERE alias = ?').get(alias)?.problem as string | undefined) ?? '';

/** What the user sends to the chat after the files changed. It cannot notice that by itself. */
export const updateFor = (address: string) => `My files changed since you read them. Open ${fresh(address)} and then, from there, the files you need again. Use only what they say now.`;

/** What the user sends back to the chat when its change could not be used. Without an address, the chat has the project as one file. */
export const replyFor = (problem: string, address?: string) => `Tab2Local could not use your change, and nothing was written:

${problem}

${address ? `Open ${fresh(address)} and then, from there, the files again.` : 'Look at these files again in the newest file I attached.'} Send the whole change once more in the same form, with all of its files.`;

/** Whether a copied change could be used now. Otherwise nobody has to look at what the user copies. */
export function canTake(store: Store): boolean {
  const links = listLinks(store);
  return links.length > 0 && !isPaused(store) && listFolders(store).some((folder) => folder.mode === 'propose' && links.some((link) => link.alias === folder.alias));
}

/**
 * Makes a proposal of a text that the user copied. Null if it is not for Tab2Local, and then nothing is kept of it.
 * Without an id, the change could not be used, and `problemOf` says why. `site` is the website the text was copied from,
 * and names the AI if it is known. What the chat calls itself can be wrong, so it only counts without a site: DeepSeek wrote ChatGPT.
 */
export function takeAnswer(store: Store, text: string, site = ''): { alias: string; id: string | null } | null {
  if (!text.includes('TAB2LOCAL ') || text.length > MAX_CHARS || text.includes(FORM) || isPaused(store)) return null;
  for (const folder of listFolders(store)) {
    const { alias } = folder;
    const code = codeOf(store, folder);
    if (folder.mode === 'read' || !text.includes(code) || !listLinks(store).some((link) => link.alias === alias)) continue;
    const setProblem = (problem: string) => store.db.prepare('UPDATE links SET problem = ? WHERE alias = ?').run(problem, alias);
    try {
      const answer = readAnswer(text, folder, code);
      if (!answer) continue;
      // The same text copied twice is one change, or its lines would be added twice.
      const hash = sha256(JSON.stringify([folder.path, answer.title, ...answer.files]));
      const known = store.db.prepare("SELECT id FROM answers JOIN changes ON id = change_id WHERE hash = ? AND status IN ('pending', 'applying', 'applied', 'undoing')").get(hash);
      if (known) {
        setProblem('');
        return { alias, id: known.id as string };
      }
      const problems: string[] = [];
      const proposals = Array.from(answer.files, ([path, blocks]) => {
        try {
          // The chat must not learn from an answer what its link keeps closed.
          return [toProposal([forLink(store, folder)], path, blocks)];
        } catch (error) {
          if (!(error instanceof UserError)) throw error;
          problems.push(error.message.startsWith(path) ? error.message : `${path}: ${error.message}`);
          return [];
        }
      }).flat();
      if (problems.length > 0) throw new UserError(problems.join('\n'));
      const client = !site ? `chat: ${answer.by}` : /^[a-z\d-]+(\.[a-z\d-]+)+$/.test(site) ? `chat at ${site}` : 'chat at unknown website';
      const { id, files } = propose(store, answer.title, proposals, client);
      store.db.prepare('INSERT OR REPLACE INTO answers VALUES (?, ?)').run(hash, id);
      audit(store.dir, { by: client, action: 'propose', on: [id, ...files.map((f) => f.path)], result: 'ok' });
      setProblem('');
      return { alias, id };
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      setProblem(error.message.replace('Nothing was proposed.', '').trim().slice(0, MAX_PROBLEM));
      audit(store.dir, { by: 'chat', action: 'propose', on: [alias], result: 'refused' });
      return { alias, id: null };
    }
  }
  return null;
}
