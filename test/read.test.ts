import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import type { Folder } from '../src/core/pathguard.ts';
import { listDirectory, MAX_RESULT_CHARS, readFile } from '../src/core/read.ts';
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
  expect(JSON.stringify(list)).not.toContain('PEEKFILE');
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
