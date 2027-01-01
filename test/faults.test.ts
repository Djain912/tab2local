import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { approve, giveUp, recover, undo } from '../src/core/apply.ts';
import { changeFiles, changeHash, type FileProposal, getChange, listWaiting, propose } from '../src/core/changes.ts';
import { shareFolder } from '../src/core/folders.ts';
import { openStore, type Store } from '../src/core/store.ts';
import { sha256 } from '../src/core/text.ts';
import { tempDir, write } from './helpers.ts';

let root: string;
let store: Store;
beforeEach(() => {
  const base = tempDir();
  root = path.join(base, 'work');
  write(root, { 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'bee\n' });
  store = openStore(path.join(base, 'data'));
  shareFolder(store, root, 'notes', 'propose');
  return () => store.db.close();
});

const disk = (name: string) => readFileSync(path.join(root, name), 'utf8');
const edit = (name: string, old_text: string, new_text: string): FileProposal => ({ path: `notes/${name}`, base_sha256: sha256(disk(name)), edits: [{ old_text, new_text }] });
const ok = (id: string) => approve(store, id, changeHash(changeFiles(store, id)));

/** Runs an approve or undo in another process, with a fault put into fs first. */
const CHILD = path.join(import.meta.dirname, 'fault-child.ts');
const faulty = (action: 'approve' | 'undo', id: string, fault: string) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CHILD, store.dir, action, id, fault], { encoding: 'utf8' });

describe('faults', () => {
  const three = () =>
    propose(store, 't', [edit('a.txt', 'two', '2'), { path: 'notes/x/new.txt', base_sha256: null, content: 'new' }, edit('b.txt', 'bee', 'B')]).id;
  const untouched = () => {
    expect([disk('a.txt'), disk('b.txt'), existsSync(path.join(root, 'x'))]).toEqual(['one\ntwo\nthree\n', 'bee\n', false]);
    expect(readdirSync(root, { recursive: true }).filter((f) => String(f).includes('.tab2local'))).toEqual([]);
  };

  test.each([1, 2, 3])('a crash right before rename %i is repaired', (n) => {
    const id = three();
    expect(faulty('approve', id, `crash-before-rename:${n}`).status).toBe(99);
    expect(getChange(store, id).status).toBe('applying');
    recover(store);
    expect(getChange(store, id)).toMatchObject({ status: 'failed', note: expect.stringContaining('put back') });
    untouched();
  });

  test('a crash after the last rename is repaired', () => {
    const id = three();
    expect(faulty('approve', id, 'crash-after-rename:3').status).toBe(99);
    recover(store);
    untouched();
  });

  test('a crash during undo is finished later', () => {
    const id = three();
    ok(id);
    expect(faulty('undo', id, 'crash-after-rename:1').status).toBe(99);
    expect(getChange(store, id).status).toBe('undoing');
    expect(undo(store, id).status).toBe('undone');
    untouched();
  });

  test('recovery leaves work alone that came after the crash', () => {
    const id = three();
    faulty('approve', id, 'crash-after-rename:3');
    writeFileSync(path.join(root, 'a.txt'), 'my own work');
    recover(store);
    expect(disk('a.txt')).toBe('my own work');
    expect(disk('b.txt')).toBe('bee\n');
    expect(getChange(store, id).note).toContain('notes/a.txt');
  });

  test.each([['ENOSPC', /disk is full/], ['EIO', /unexpected error/]])('%s in the middle rolls back and can be tried again', (code, why) => {
    const id = three();
    const run = faulty('approve', id, `${code}:3`);
    expect(JSON.parse(run.stdout)).toMatchObject({ status: 'pending', closed_at: null, note: expect.stringMatching(why) });
    untouched();
    expect(ok(id).status).toBe('applied');
  });

  test.runIf(process.platform === 'win32')('a file locked by another program rolls back and can be tried again', async () => {
    const id = three();
    const holder: ChildProcess = spawn('powershell', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${path.join(root, 'b.txt')}','Open','Read','Read'); 'held'; [Console]::In.ReadLine()`]);
    await new Promise((resolve) => holder.stdout!.once('data', resolve));
    expect(ok(id)).toMatchObject({ status: 'pending', note: expect.stringMatching(/notes\/b\.txt.*open in another program.*Nothing was changed/) });
    untouched();
    const gone = new Promise((resolve) => holder.once('exit', resolve));
    holder.stdin!.write('\n');
    await gone;
    expect(ok(id).status).toBe('applied');
  });

  test('work saved while a retry waits is kept, in apply and in undo', () => {
    const id = three();
    expect(JSON.parse(faulty('approve', id, 'save-during-rename:3').stdout)).toMatchObject({ status: 'conflicted', note: expect.stringContaining('Left as they are') });
    expect([disk('a.txt'), disk('b.txt'), existsSync(path.join(root, 'x'))]).toEqual(['one\ntwo\nthree\n', 'my own work', false]);

    writeFileSync(path.join(root, 'b.txt'), 'bee\n');
    const second = three();
    ok(second);
    expect(JSON.parse(faulty('undo', second, 'save-during-rename:1').stdout)).toMatchObject({ status: 'undone', note: expect.stringContaining('notes/b.txt') });
    expect([disk('a.txt'), disk('b.txt')]).toEqual(['one\ntwo\nthree\n', 'my own work']);
  });

  test('a file that stands in the way of another does not stop the rollback', () => {
    const { id } = propose(store, 't', [edit('a.txt', 'two', '2'), { path: 'notes/x', base_sha256: null, content: 'x' }, { path: 'notes/y', base_sha256: null, content: 'y' }]);
    // propose refuses such a pair, but two spellings of one name on disk can still have this effect.
    store.db.prepare("UPDATE change_files SET path = 'notes/x/y.txt' WHERE change_id = ? AND n = 2").run(id);
    expect(ok(id).status).toBe('conflicted');
    untouched();
  });

  test('one change that cannot be finished does not block the others, and can be given up', () => {
    const id = three();
    faulty('approve', id, 'crash-before-rename:3');
    // A folder where the temporary file should be: removing it fails with an unexpected error.
    const temp = path.join(root, `.tab2local-${id}-2.tmp`);
    rmSync(temp);
    mkdirSync(temp);
    const other = propose(store, 't', [{ path: 'notes/c.txt', base_sha256: null, content: 'c' }]);
    expect(ok(other.id).status).toBe('applied');
    expect(getChange(store, id)).toMatchObject({ status: 'applying', note: expect.stringContaining('Not finished') });
    expect(disk('a.txt'), 'the rest is back already').toBe('one\ntwo\nthree\n');
    expect(giveUp(store, id)).toMatchObject({ status: 'failed', note: expect.stringContaining('may still have') });
    expect(listWaiting(store)).toEqual([]);
    expect(giveUp(store, other.id).status, 'only for interrupted changes').toBe('applied');
  });

  test('a drive that disappears during recovery is tried again when it is back', () => {
    const id = three();
    faulty('approve', id, 'crash-after-rename:3');
    renameSync(root, `${root}-away`);
    recover(store);
    expect(getChange(store, id)).toMatchObject({ status: 'applying', note: expect.stringContaining('cannot be found') });
    renameSync(`${root}-away`, root);
    recover(store);
    untouched();
  });
});
