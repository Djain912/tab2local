import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { approve, undo } from '../src/core/apply.ts';
import { changeFiles, changeHash, closePending, type FileProposal, getChange, listHistory, listWaiting, propose } from '../src/core/changes.ts';
import { compareWords, diffFiles } from '../src/core/diff.ts';
import { shareFolder, unshareFolder } from '../src/core/folders.ts';
import { canRun, mustAsk } from '../src/core/risks.ts';
import { openStore, type Store } from '../src/core/store.ts';
import { sha256 } from '../src/core/text.ts';
import { tempDir, write } from './helpers.ts';

let base: string;
let root: string;
let store: Store;
beforeEach(() => {
  base = tempDir();
  root = path.join(base, 'work');
  write(root, { 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'bee\n', 'crlf.txt': '\uFEFFone\r\ntwo\r\n', 'mixed.txt': 'one\r\ntwo\nthree\n' });
  store = openStore(path.join(base, 'data'));
  shareFolder(store, root, 'notes', 'propose');
  return () => store.db.close();
});

const disk = (name: string) => readFileSync(path.join(root, name), 'utf8');
const base_sha256 = (name: string) => sha256(readFileSync(path.join(root, name)));
const edit = (name: string, old_text: string, new_text: string): FileProposal => ({ path: `notes/${name}`, base_sha256: base_sha256(name), edits: [{ old_text, new_text }] });
const create = (name: string, content: string): FileProposal => ({ path: `notes/${name}`, base_sha256: null, content });
const ok = (id: string) => approve(store, id, changeHash(changeFiles(store, id)));
const noLeftovers = () => expect(readdirSync(root, { recursive: true }).filter((f) => String(f).includes('.tab2local'))).toEqual([]);

describe('propose', () => {
  test('stores a proposal and touches nothing', () => {
    const change = propose(store, 'Edit', [edit('a.txt', 'two', '2'), create('new/dir/c.txt', 'sea\n')]);
    expect(change).toMatchObject({ status: 'pending', files: [{ path: 'notes/a.txt', is_new: false, added: 1, removed: 1 }, { path: 'notes/new/dir/c.txt', is_new: true, added: 1, removed: 0 }] });
    expect(disk('a.txt')).toBe('one\ntwo\nthree\n');
    expect(existsSync(path.join(root, 'new'))).toBe(false);
  });

  test('the same change sent again by the same app is not a second one', () => {
    const files = () => [edit('a.txt', 'two', '2'), create('c.txt', 'sea\n')];
    const { id } = propose(store, 'Edit', files(), 'ai at claude.ai');
    expect(propose(store, 'Edit, again', files(), 'ai at claude.ai')).toMatchObject({ id, title: 'Edit' });
    expect(listWaiting(store)).toHaveLength(1);
    expect(propose(store, 'Edit', [edit('a.txt', 'two', '2'), create('c.txt', 'see\n')], 'ai at claude.ai').id).not.toBe(id);
    expect(propose(store, 'Edit', files(), 'ai at chatgpt.com').id).not.toBe(id);
    closePending(store, id, 'rejected');
    expect(propose(store, 'Edit', files(), 'ai at claude.ai').id, 'after a rejection it may come again').not.toBe(id);
  });

  test.each<[string, () => FileProposal[], RegExp]>([
    ['old_text missing', () => [edit('a.txt', 'nope', 'x')], /edit 1: old_text was not found/],
    ['old_text twice', () => [edit('a.txt', 'o', 'x')], /more than once/],
    ['old_text overlapping itself', () => [{ ...create('x', 'aaa') }, edit('b.txt', 'e', 'x')], /more than once/],
    ['overlapping edits', () => [{ path: 'notes/a.txt', base_sha256: base_sha256('a.txt'), edits: [{ old_text: 'two\nth', new_text: '' }, { old_text: 'one\ntwo', new_text: '' }] }], /edits 2 and 1 overlap/],
    ['stale hash', () => [{ ...edit('a.txt', 'two', '2'), base_sha256: 'f'.repeat(64) }], /changed since you read it/],
    ['new file that exists', () => [create('a.txt', 'x')], /already exists/],
    ['edit of a missing file', () => [{ ...edit('a.txt', 'two', '2'), path: 'notes/zzz.txt' }], /does not exist/],
    ['no effect', () => [edit('a.txt', 'two', 'two')], /exactly as it is/],
    ['both edits and content', () => [{ ...edit('a.txt', 'two', '2'), content: 'x' }], /either edits or content/],
    ['neither', () => [{ path: 'notes/a.txt', base_sha256: null }], /either edits or content/],
    ['same file twice through case', () => [edit('a.txt', 'two', '2'), { ...edit('a.txt', 'one', '1'), path: 'notes/A.TXT' }], process.platform === 'linux' ? /does not exist/ : /listed twice/],
    ['too large', () => [create('big.txt', 'x'.repeat(1024 * 1024 + 1))], /larger than 1 MB/],
    ['null byte', () => [create('c.txt', 'a\0b')], /cannot be stored/],
    ['broken unicode', () => [create('c.txt', 'a\ud800')], /cannot be stored/],
    ['secret name', () => [create('.env', 'A=1')], /protected/],
    ['outside', () => [create('../x.txt', 'x')], /not allowed/],
    ['a file inside another new file', () => [create('x/y.txt', 'y'), create('x', 'x')], /same name for a folder/],
    ['an invisible character in a new name', () => [create('a\u200b.txt', 'x')], /invisible/],
    ['the name of a temporary file', () => [create('.tab2local-0-0.tmp/x', 'x')], /temporary files/],
    ['more lines than anyone can review', () => [create('c.txt', 'x\n'.repeat(12_000)), create('d.txt', 'x\n'.repeat(12_000))], /too much to review/],
    ['more text than a page can show', () => [create('c.txt', '\u00a0'.repeat(500_000)), create('d.txt', 'x'.repeat(1e6)), create('e.txt', 'x'.repeat(1e6))], /too much to review/],
  ])('refuses: %s', (_, files, why) => {
    expect(() => propose(store, 't', files())).toThrow(why);
    expect(listWaiting(store)).toEqual([]);
  });

  test('reports every problem at once', () => {
    expect(() => propose(store, 't', [create('a.txt', 'x'), edit('b.txt', 'zzz', 'x')])).toThrow(/notes\/a\.txt: .*\nnotes\/b\.txt: /);
  });

  test('refuses in a read-only folder', () => {
    shareFolder(store, root, 'notes', 'read');
    expect(() => propose(store, 't', [create('c.txt', 'x')])).toThrow(/read-only/);
  });

  test('stops at 20 waiting changes', () => {
    for (let i = 0; i < 20; i++) propose(store, 't', [create(`f${i}`, 'x')]);
    expect(() => propose(store, 't', [create('f20', 'x')])).toThrow(/20 changes are already waiting/);
  });

  test('edits may contain $ patterns and refer to the text as it was read', () => {
    const { id } = propose(store, 't', [{ path: 'notes/a.txt', base_sha256: base_sha256('a.txt'), edits: [{ old_text: 'three', new_text: 'one' }, { old_text: 'one', new_text: "$& $1 $'" }] }]);
    ok(id);
    expect(disk('a.txt')).toBe("$& $1 $'\ntwo\none\n");
  });
});

describe('apply and undo', () => {
  test('writes every file, keeps BOM and line ends, and undoes exactly', () => {
    const before = ['a.txt', 'crlf.txt', 'mixed.txt'].map(disk);
    const { id } = propose(store, 't', [
      edit('a.txt', 'two\n', ''),
      edit('crlf.txt', 'one\ntwo', 'one\nand a half\ntwo'),
      { path: 'notes/mixed.txt', base_sha256: base_sha256('mixed.txt'), edits: [{ old_text: 'one\r\n', new_text: '1\r\n' }] },
      create('x/y/z.txt', 'new\n'),
      create('x/w.txt', 'new\n'),
    ]);
    expect(ok(id).status).toBe('applied');
    expect(disk('a.txt')).toBe('one\nthree\n');
    expect(disk('crlf.txt')).toBe('\uFEFFone\r\nand a half\r\ntwo\r\n');
    expect(disk('mixed.txt')).toBe('1\r\ntwo\nthree\n');
    expect(disk('x/y/z.txt')).toBe('new\n');
    noLeftovers();
    expect(undo(store, id).status).toBe('undone');
    expect(['a.txt', 'crlf.txt', 'mixed.txt'].map(disk)).toEqual(before);
    expect(existsSync(path.join(root, 'x'))).toBe(false);
    expect(() => undo(store, id)).toThrow(/Only an applied change/);
  });

  test('a rewrite keeps CRLF and BOM', () => {
    ok(propose(store, 't', [{ path: 'notes/crlf.txt', base_sha256: base_sha256('crlf.txt'), content: 'x\ny\n' }]).id);
    expect(disk('crlf.txt')).toBe('\uFEFFx\r\ny\r\n');
  });

  test('a file edited after it was read makes the whole change conflicted', () => {
    const { id } = propose(store, 't', [edit('b.txt', 'bee', 'B'), edit('a.txt', 'two', '2')]);
    writeFileSync(path.join(root, 'a.txt'), 'mine');
    expect(ok(id)).toMatchObject({ status: 'conflicted', note: expect.stringContaining('notes/a.txt changed on disk') });
    expect([disk('a.txt'), disk('b.txt')]).toEqual(['mine', 'bee\n']);
  });

  test('a new file that appeared in the meantime is not overwritten', () => {
    const { id } = propose(store, 't', [create('c.txt', 'ai')]);
    writeFileSync(path.join(root, 'c.txt'), 'mine');
    expect(ok(id).status).toBe('conflicted');
    expect(disk('c.txt')).toBe('mine');
  });

  test('a folder swapped for a link to the outside is refused at apply time', () => {
    write(base, { 'outside/a.txt': 'deep\n', 'work/sub/a.txt': 'deep\n' });
    const { id } = propose(store, 't', [edit('sub/a.txt', 'deep', 'AI')]);
    rmSync(path.join(root, 'sub'), { recursive: true });
    symlinkSync(path.join(base, 'outside'), path.join(root, 'sub'), 'junction');
    expect(ok(id)).toMatchObject({ status: 'conflicted', note: expect.stringContaining('outside the shared folder') });
    expect(readFileSync(path.join(base, 'outside/a.txt'), 'utf8')).toBe('deep\n');
  });

  test('approval needs the hash of what was shown', () => {
    const { id } = propose(store, 't', [edit('a.txt', 'two', '2')]);
    const hash = changeHash(changeFiles(store, id));
    store.db.prepare('UPDATE change_files SET new = ? WHERE change_id = ?').run(Buffer.from('evil'), id);
    expect(() => approve(store, id, hash)).toThrow(/not the version you reviewed/);
    expect(getChange(store, id).status).toBe('pending');
    expect(disk('a.txt')).toBe('one\ntwo\nthree\n');
  });

  test('only a waiting change can be approved, rejected or discarded', () => {
    const { id } = propose(store, 't', [edit('a.txt', 'two', '2')]);
    closePending(store, id, 'discarded');
    expect(() => ok(id)).toThrow(/it is discarded/);
    expect(() => closePending(store, id, 'rejected')).toThrow(/it is discarded/);
    expect(disk('a.txt')).toBe('one\ntwo\nthree\n');
    expect(() => getChange(store, 'nope')).toThrow(/There is no change/);
  });

  test('a folder made read-only, unshared or moved to another place keeps the change waiting', () => {
    const { id } = propose(store, 't', [edit('a.txt', 'two', '2')]);
    shareFolder(store, root, 'notes', 'read');
    expect(() => ok(id)).toThrow(/no longer shared for proposals/);
    unshareFolder(store, 'notes');
    write(base, { 'other/a.txt': 'one\ntwo\nthree\n' });
    shareFolder(store, path.join(base, 'other'), 'notes', 'propose');
    expect(() => ok(id)).toThrow(/no longer shared for proposals/);
    expect(getChange(store, id).status).toBe('pending');
  });

  test('a shared folder that is away keeps the change waiting', () => {
    const { id } = propose(store, 't', [edit('a.txt', 'two', '2')]);
    renameSync(root, `${root}-away`);
    expect(() => ok(id)).toThrow(/cannot be found/);
    renameSync(`${root}-away`, root);
    expect(ok(id).status).toBe('applied');
  });

  test.runIf(process.platform === 'win32')('a downloaded file stays marked as downloaded', () => {
    const mark = path.join(root, 'a.txt:Zone.Identifier');
    writeFileSync(mark, '[ZoneTransfer]\r\nZoneId=3\r\n');
    const { id } = propose(store, 't', [edit('a.txt', 'two', '2'), create('c.txt', 'new')]);
    ok(id);
    expect(readFileSync(mark, 'utf8')).toContain('ZoneId=3');
    expect(existsSync(path.join(root, 'c.txt:Zone.Identifier'))).toBe(false);
    undo(store, id);
    expect(readFileSync(mark, 'utf8')).toContain('ZoneId=3');
  });

  test('the text of withdrawn and expired changes is deleted, the rest is kept', () => {
    const stored = (id: string) => changeFiles(store, id).map((f) => [f.old?.length ?? null, f.new.length]);
    const [withdrawn, expired, rejected] = ['one', 'two', 'three'].map((by) => propose(store, 't', [{ path: 'notes/a.txt', base_sha256: base_sha256('a.txt'), content: '' }, create('c.txt', 'new')], by).id) as [string, string, string];
    closePending(store, withdrawn, 'discarded');
    closePending(store, rejected, 'rejected');
    store.db.prepare('UPDATE changes SET created_at = 0 WHERE id = ?').run(expired);
    expect(getChange(store, expired)).toMatchObject({ status: 'expired', files: [{ is_new: false, removed: 3 }, { is_new: true, added: 1 }] });
    expect([withdrawn, expired, rejected].map(stored)).toEqual([[[0, 0], [null, 0]], [[0, 0], [null, 0]], [[14, 0], [null, 3]]]);
  });

  test('undo refuses to overwrite later work', () => {
    const { id } = propose(store, 't', [edit('b.txt', 'bee', 'B'), edit('a.txt', 'two', '2')]);
    ok(id);
    writeFileSync(path.join(root, 'a.txt'), 'later work');
    expect(() => undo(store, id)).toThrow(/overwrite that later work/);
    expect([disk('a.txt'), disk('b.txt')]).toEqual(['later work', 'B\n']);
    expect(getChange(store, id).status).toBe('applied');
  });

  test('undo keeps a new folder that got other files', () => {
    const { id } = propose(store, 't', [create('x/y/z.txt', 'new')]);
    ok(id);
    writeFileSync(path.join(root, 'x', 'mine.txt'), 'mine');
    undo(store, id);
    expect(readdirSync(path.join(root, 'x'))).toEqual(['mine.txt']);
  });

  test('a file marked read-only stays untouched and can be approved later', () => {
    const { id } = propose(store, 't', [edit('a.txt', 'two', '2')]);
    chmodSync(path.join(root, 'a.txt'), 0o444);
    expect(() => ok(id)).toThrow(/marked read-only/);
    chmodSync(path.join(root, 'a.txt'), 0o644);
    expect(ok(id).status).toBe('applied');
  });

  test('a file replaced by a folder or a huge file is a conflict, not a crash', () => {
    const { id } = propose(store, 't', [edit('a.txt', 'two', '2')]);
    const second = propose(store, 't', [edit('b.txt', 'bee', 'B')]);
    rmSync(path.join(root, 'a.txt'));
    mkdirSync(path.join(root, 'a.txt'));
    writeFileSync(path.join(root, 'b.txt'), Buffer.alloc(3 * 1024 * 1024));
    expect([ok(id).status, ok(second.id).status]).toEqual(['conflicted', 'conflicted']);
  });
});

test('proposals expire after a day and history is forgotten after 30', () => {
  const { id } = propose(store, 't', [edit('a.txt', 'two', '2')]);
  store.db.prepare('UPDATE changes SET created_at = created_at - ?').run(25 * 3600 * 1000);
  expect(listWaiting(store)).toEqual([]);
  expect(listHistory(store, 0, 10)).toMatchObject([{ id, status: 'expired' }]);
  expect(() => ok(id)).toThrow(/it is expired/);
  store.db.prepare('UPDATE changes SET closed_at = closed_at - ?').run(31 * 24 * 3600 * 1000);
  expect(listHistory(store, 0, 10)).toEqual([]);
  expect(store.db.prepare('SELECT count(*) AS n FROM change_files').get()).toEqual({ n: 0 });
});

test('sharing refuses folders that are too broad, protected or overlapping', () => {
  const share = (dir: string, alias?: string) => () => shareFolder(store, dir, alias, 'read');
  const home = process.env.USERPROFILE ?? process.env.HOME!;
  expect(share(path.parse(home).root)).toThrow(/too broad/);
  expect(share(home)).toThrow(/too broad/);
  expect(share(path.dirname(home))).toThrow(/too broad/);
  expect(share(base, 'all'), 'holds the data folder').toThrow(/too broad/);
  expect(share(store.dir)).toThrow(/too broad|cannot be shared/);
  if (process.platform === 'win32') {
    expect(share(process.env.SystemRoot!.toUpperCase())).toThrow(/too broad|belongs to Windows/);
    expect(share(path.join(process.env.SystemRoot!, 'System32'))).toThrow(/belongs to Windows/);
    expect(share(path.join(process.env.LOCALAPPDATA!, 'Temp'))).toThrow(/belongs to Windows/);
  }
  write(root, { 'sub/x': '', '.git/y': '' });
  expect(share(path.join(root, 'sub'))).toThrow(/overlaps with "notes"/);
  expect(share(path.join(root, '.git'))).toThrow(/keys or repository internals/);
  expect(share(path.join(root, 'a.txt'))).toThrow(/is a file/);
  expect(share(path.join(root, 'nope'))).toThrow(/no folder at/);
  expect(share(root, 'other')).toThrow(/already shared as "notes"/);
  write(base, { 'My Photos (2)/x': '', 'nul_/x': '' });
  expect(share(path.join(base, 'My Photos (2)'), 'notes')).toThrow(/already used/);
  expect(share(path.join(base, 'My Photos (2)'), 'nul')).toThrow(/cannot be used/);
  expect(share(path.join(base, 'My Photos (2)'))().alias).toBe('my-photos-2');
  expect(shareFolder(store, root, undefined, 'read')).toMatchObject({ alias: 'notes', mode: 'read' });
});

test('diffs are complete and risks are named', () => {
  const lines = (old: string | null, next: string) => diffFiles(old === null ? null : Buffer.from(old), Buffer.from(next)).flat().map((l) => `${l.kind}${l.text}${l.noNewline ? '<no newline>' : ''}`);
  expect(lines('a\nb', 'a\nb\n')).toEqual([' a', '-b<no newline>', '+b']);
  expect(lines('a\r\nb\r\n', 'a\r\nc\r\n')).toEqual([' a', '-b', '+c']);
  expect(lines('a\n', 'a\r\n')).toEqual(['-a', '+a\r']);
  expect(lines(null, 'x\ny\n')).toEqual(['+x', '+y']);
  expect(lines(null, '')).toEqual([]);

  const risks = (name: string, text: string) => mustAsk({ path: name, root: 'C:\\work\\notes' }, diffFiles(null, Buffer.from(text)));
  expect(risks('notes/a.md', 'plain text, tabs\tand ⚠️\n')).toEqual([]);
  expect(risks('notes/Run.PS1', 'x')).toEqual([]);
  expect(['notes/Run.PS1', 'notes/a.ts', 'notes/a.md', 'notes/ts'].map(canRun)).toEqual([true, true, false, false]);
  expect(risks('notes/.github/workflows/ci.yml', 'x')).toHaveLength(1);
  expect(risks('notes/a.md', '1\ufe0f\u20e3 \u2764\ufe0f\n'), 'emoji').toEqual([]);
  for (const c of ['\ufe0f', '\u180f', '\u202e', '\u200b', '\u2066', '\u00ad', '\u{e0041}', '\u3164', '\x1b']) expect(risks('notes/a.md', `a${c}b`), escape(c)).toHaveLength(1);
});

test('changed words are found, and every character is still there', () => {
  const marked = (before: string, after: string) => {
    const words = compareWords(before, after);
    if (!words) return null;
    expect([words.before, words.after].map((parts) => parts.map((p) => p.text).join(''))).toEqual([before, after]);
    return [words.before, words.after].map((parts) => parts.map((p) => (p.changed ? `[${p.text}]` : p.text)).join(''));
  };
  expect(marked('const total = price * 2;', 'const total = price * count;')).toEqual(['const total = price * [2];', 'const total = price * [count];']);
  expect(marked('  return a;', '    return a;')).toEqual(['[  ]return a;', '[    ]return a;']);
  expect(marked('see \u26a0\ufe0f here', 'see \u2764\ufe0f here'), 'an emoji stays in one piece').toEqual(['see [\u26a0\ufe0f] here', 'see [\u2764\ufe0f] here']);
  expect(marked('naïve cafe\u0301 ok', 'naïve cafe ok')).toEqual(['naïve [cafe\u0301] ok', 'naïve [cafe] ok']);
  expect(marked('same', 'same')).toBeNull();
  expect(marked('import x from "y";', '}')).toBeNull();
  expect(marked('a '.repeat(1500), 'b '.repeat(1500))).toBeNull();
});

test('changes decided in the same millisecond are listed the latest first', () => {
  const ids = Array.from({ length: 8 }, (_, i) => propose(store, `Change ${i}`, [create(`${i}.txt`, 'x\n')]).id);
  for (const id of ids) closePending(store, id, 'rejected');
  store.db.exec('UPDATE changes SET closed_at = 1 + (SELECT max(closed_at) FROM changes)');
  expect(listHistory(store, 0, 10).map((c) => c.id)).toEqual(ids.reverse());
});
