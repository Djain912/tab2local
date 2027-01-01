import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import type { Folder } from '../src/core/pathguard.ts';
import { projectMap } from '../src/core/map.ts';
import { listDirectory, MAX_RESULT_CHARS, readFile, readFiles } from '../src/core/read.ts';
import { searchFiles } from '../src/core/search.ts';
import { decodeText, encodeText, sha256 } from '../src/core/text.ts';
import { tempDir, write } from './helpers.ts';

const base = tempDir();
const root = path.join(base, 'shared');
const folders: Folder[] = [{ alias: 'notes', path: root, mode: 'read' }];
const token = ['ghp', `_${'a'.repeat(36)}`].join('');
write(root, {
  'a.txt': 'one\ntwo\nthree\n',
  'crlf.txt': '\uFEFFone\r\ntwo\r\n',
  'mixed.txt': 'one\r\ntwo\nthree',
  'empty.txt': '',
  'long-line.txt': 'x'.repeat(MAX_RESULT_CHARS + 50),
  'big.txt': `${'y'.repeat(99)}\n`.repeat(3000),
  'binary.bin': Buffer.from([1, 0, 2]),
  'latin1.txt': Buffer.from([0x63, 0x61, 0x66, 0xe9]),
  'huge.log': Buffer.alloc(5 * 1024 * 1024 + 1, 'z'),
  'leaked.txt': `needle ${token}`,
  '.env': 'needle=1',
  'sub/Needle.MD': 'nothing here\nA NEEDLE in a line\n',
  'node_modules/x/needle.js': 'needle',
});
mkdirSync(path.join(base, 'outside'));
write(base, { 'outside/needle.txt': 'needle' });
symlinkSync(path.join(base, 'outside'), path.join(root, 'out'), 'junction');
symlinkSync(root, path.join(root, 'loop'), 'junction');

const read = (p: string, start = 1, max = 2000) => readFile(folders, `notes/${p}`, start, max);

test('reads text with its hash, paging by line', () => {
  expect(read('a.txt')).toEqual({ info: { path: 'notes/a.txt', sha256: sha256('one\ntwo\nthree\n'), total_lines: 3, lines: '1-3' }, text: 'one\ntwo\nthree\n' });
  expect(read('a.txt', 2, 1)).toMatchObject({ info: { lines: '2-2', next_start_line: 3 }, text: 'two\n' });
  expect(read('empty.txt')).toMatchObject({ info: { total_lines: 0, lines: 'the file is empty' }, text: '' });
  expect(() => read('a.txt', 4)).toThrow('has only 3 lines');
});

test('hides BOM and CRLF from the AI but shows mixed line ends', () => {
  expect(read('crlf.txt')).toMatchObject({ info: { line_ends: 'crlf', sha256: sha256('\uFEFFone\r\ntwo\r\n') }, text: 'one\ntwo\n' });
  expect(read('mixed.txt')).toMatchObject({ info: { line_ends: 'mixed', total_lines: 3 }, text: 'one\r\ntwo\nthree' });
});

test('never returns more than the cap, and pages through all of it', () => {
  let start: number | undefined = 1;
  let all = '';
  while (start) {
    const page = read('big.txt', start, 1_000_000);
    expect(page.text.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
    all += page.text;
    start = page.info.next_start_line;
  }
  expect(all).toBe(`${'y'.repeat(99)}\n`.repeat(3000));
  expect(read('long-line.txt')).toMatchObject({ info: { warning: expect.stringContaining('very long') } });
  expect(read('long-line.txt').text).toHaveLength(MAX_RESULT_CHARS);
});

test.each([
  ['binary.bin', /not UTF-8 text/], ['latin1.txt', /not UTF-8 text/], ['huge.log', /too large/], ['leaked.txt', /private key or access token/],
  ['.env', /protected/], ['sub', /is a folder/], ['nope.txt', /does not exist/],
])('refuses to read %s', (name, why) => expect(() => read(name)).toThrow(why));

test('encoding gives back the same bytes', () => {
  for (const s of ['a\nb', '\uFEFFa\r\nb\r\n', 'a\r\nb\nc\rd', '\uFEFF', '', '\r\n', '\r'])
    expect(encodeText(decodeText(Buffer.from(s))!.text, decodeText(Buffer.from(s))!).toString(), JSON.stringify(s)).toBe(s);
});

test('lists a folder without protected names or links that leave it', () => {
  const list = listDirectory(folders, 'notes', undefined);
  const names = list.entries.map((e) => e.name);
  expect(names).toContain('a.txt');
  expect(names).toContain('loop');
  expect(names).not.toContain('.env');
  expect(names).not.toContain('out');
  expect(list.hidden).toMatch(/^2 not shown/);
  expect(JSON.stringify(list)).not.toContain('TAB2LOCAL');
  expect(() => listDirectory(folders, 'notes/a.txt', undefined)).toThrow('is a file');
  expect(() => listDirectory(folders, 'notes', '-1')).toThrow('cursor');
});

test('pages through a large folder', () => {
  write(root, Object.fromEntries(Array.from({ length: 520 }, (_, i) => [`many/f${i}.txt`, ''])));
  const first = listDirectory(folders, 'notes/many', undefined);
  const second = listDirectory(folders, 'notes/many', first.next_cursor);
  expect([first.entries.length, second.entries.length, second.next_cursor]).toEqual([300, 220, undefined]);
});

test('searches content without looking into protected, binary, linked or node_modules files', async () => {
  const found = await searchFiles(folders, { folder: 'notes', query: 'needle', by: 'content' });
  expect(found.matches).toEqual([{ path: 'notes/sub/Needle.MD', line: 2, text: 'A NEEDLE in a line' }]);
  expect(found.skipped).toMatch(/^4 files/);
});

test('searches names, with * for anything', async () => {
  const names = async (query: string, folder = 'notes') => (await searchFiles(folders, { folder, query, by: 'name' })).matches.map((m) => m.path);
  expect(await names('needle')).toEqual(['notes/sub/Needle.MD']);
  expect(await names('*.md')).toEqual(['notes/sub/Needle.MD']);
  expect(await names('n*d*.md')).toEqual(['notes/sub/Needle.MD']);
  expect(await names('f51*.txt', 'notes/many')).toHaveLength(11);
  expect(await names('f*1.txt*')).toHaveLength(52);
  expect(await names('aa*a.txt')).toEqual([]);
  expect(await names('.env')).toEqual([]);
});

test('resumes a search exactly where it stopped', async () => {
  const lines = Array.from({ length: 450 }, (_, i) => `hit ${i}`).join('\n');
  write(root, { 'paged/a.txt': lines, 'paged/b/c.txt': lines, 'paged/b.txt': 'hit' });
  for (const timeLimit of [10_000, -1]) {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await searchFiles(folders, { folder: 'notes/paged', query: 'HIT', by: 'content', cursor }, timeLimit);
      expect(page.matches.length).toBeLessThanOrEqual(200);
      seen.push(...page.matches.map((m) => `${m.path}:${m.line}`));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toHaveLength(901);
    expect(new Set(seen).size).toBe(901);
  }
  await expect(searchFiles(folders, { folder: 'notes', query: 'x', by: 'name', cursor: 'bm9wZQ' })).rejects.toThrow('cursor');
});

test('a map shows files with their names, and leaves out what is protected, linked or ignored', async () => {
  write(root, {
    'app/src/cart.ts': "import x from 'x';\nexport const TAX = 0.2;\nexport async function total() {\n  const inner = 1;\n}\nclass Cart {}\nexport default function () {}\ntype Line = { a: 1 };\nexport const { a, b } = x;\n",
    'app/src/tool.py': 'import os\n\nclass Tool:\n    def method(self):\n        pass\n\nasync def main():\n    def nested(): pass\n',
    'app/logo.png': Buffer.alloc(3000), 'app/README.md': '# Shop\n', 'app/leaked.js': '-----BEGIN PRIVATE KEY-----\nfunction leak() {}\n', 'app/.env': 'KEY=1',
    'app/.gitignore': '# built\ndist/\n/src/gen\n*.log\n!keep\n', 'app/dist/out.js': 'function built() {}', 'app/src/gen/a.ts': 'function generated() {}', 'app/src/dist/b.js': '', 'app/node_modules/x/i.js': '',
  });
  symlinkSync(path.join(root, 'sub'), path.join(root, 'app', 'link'), 'junction');
  const { info, text } = await projectMap(folders, 'notes/app');
  expect(text).toBe(`notes/app/
  .gitignore 35 B
  README.md 7 B
  leaked.js cannot be read
  logo.png 3 KB
notes/app/dist/ not opened: .gitignore leaves it out
notes/app/src/
  cart.ts 9 lines: TAX, total, Cart, Line
  tool.py 8 lines: Tool, main
notes/app/src/dist/ not opened: .gitignore leaves it out
notes/app/src/gen/ not opened: .gitignore leaves it out
`);
  // The note is there because a chat explained files that it had never opened.
  expect(info).toEqual({ path: 'notes/app', files: 6, note: expect.stringMatching(/^This shows names and sizes only[^]*open it with read_files\.$/) });
  await expect(projectMap(folders, 'notes/a.txt')).rejects.toThrow('not a folder');
  await expect(projectMap(folders, 'notes/../x')).rejects.toThrow('not allowed');
});

test('a map of a large project keeps the first levels and says where to go on', async () => {
  const big = Object.fromEntries(Array.from({ length: 2400 }, (_, i) => [`big/part${i % 4}/deep/quite-a-long-name-for-a-source-file-${i}.ts`, `export function f${i}() {}\n`]));
  write(root, { ...big, 'big/index.ts': 'export const start = 1;\n' });
  const { info, text } = await projectMap(folders, 'notes/big');
  expect(text.length).toBeLessThan(95_000);
  expect(text).toContain('  index.ts 1 lines: start\n');
  expect(text.match(/not opened: 600 files/g)?.length).toBeGreaterThan(0);
  expect(info).toMatchObject({ files: 2401, note: expect.stringContaining('Call project_map with one of them') });
  const inside = await projectMap(folders, 'notes/big/part3/deep');
  expect(inside.text.match(/lines: f\d+/g)).toHaveLength(600);
  // Out of time at once: it still answers, and does not claim to know everything.
  const hurried = await projectMap(folders, 'notes/big', -1);
  expect(hurried.info.files).toBe('more than 1');
  expect(hurried.text).toContain('notes/big/part0/ not opened: not counted');
});

test('reads several files at once, and one that fails or does not fit does not stop the others', async () => {
  write(root, { 'm/a.txt': 'a\n', 'm/b.txt': 'b\r\n', 'm/big1.txt': 'x'.repeat(60_000), 'm/big2.txt': 'y\n'.repeat(30_000), 'm/huge.txt': 'z\n'.repeat(60_000) });
  const read = (...names: string[]) => readFiles(folders, names.map((n) => `notes/${n}`));
  expect(await read('m/a.txt', '.env', 'm/none.txt', 'm/b.txt', 'm/a.txt')).toMatchObject([
    { path: 'notes/m/a.txt', sha256: sha256('a\n'), total_lines: 1 }, 'a\n',
    { path: 'notes/.env', error: expect.stringContaining('protected') },
    { path: 'notes/m/none.txt', error: expect.stringContaining('does not exist') },
    { path: 'notes/m/b.txt', line_ends: 'crlf' }, 'b\n',
  ]);
  const full = await read('m/big1.txt', 'm/big2.txt', 'm/a.txt');
  expect(full.at(-1)).toMatchObject({ not_read: ['notes/m/big2.txt'] });
  expect(full).toHaveLength(5);
  expect((await read('m/huge.txt', 'm/a.txt'))[0], 'a file larger than one answer comes in parts').toMatchObject({ next_start_line: expect.any(Number) });
});

test('hostile files cannot block or flood an answer', async () => {
  write(root, { 'flood/n.txt': '\n'.repeat(5_000_000), 'flood/m.txt': 'x\n'.repeat(1_000_000), 'flood/s.txt': 'small\n', 'flood/long.js': `const ${'a'.repeat(1_500_000)} = 1;\nconst next = 2;\n` });
  for (let i = 0; i < 1500; i++) mkdirSync(path.join(root, `deep/d${i}/a/b`), { recursive: true });
  let longest = 0;
  let last = Date.now();
  const timer = setInterval(() => ((longest = Math.max(longest, Date.now() - last)), (last = Date.now())), 5);
  const names = ['n', 'N'].flatMap((n) => ['flood', 'Flood', 'fLood', 'flOod', 'FLOOD'].map((b) => `notes/${b}/${n}.txt`));
  const blocks = (await readFiles(folders, [...(process.platform === 'win32' ? names : ['notes/flood/n.txt']), 'notes/flood/m.txt', 'notes/flood/s.txt'])) as any[];
  expect(blocks[0]).toMatchObject({ path: 'notes/flood/n.txt', next_start_line: 95_001 });
  expect(blocks.at(-1)).toMatchObject({ not_read: ['notes/flood/m.txt', 'notes/flood/s.txt'] });
  expect(blocks, 'the same file only once').toHaveLength(3);
  const { text } = await projectMap(folders, 'notes/flood');
  expect(text.length).toBeLessThan(2000);
  expect(text).toMatch(/long\.js 2 lines: a{80}, next/);

  expect((await projectMap(folders, 'notes/deep', 60_000)).text, 'with time enough, also on a busy computer').toContain('d1499/ not opened: 0 files');
  clearInterval(timer);
  expect(longest, 'longest time in which nobody else is served').toBeLessThan(700);
}, 60_000);
