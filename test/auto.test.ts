import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, expect, test } from 'vitest';
import { approve, undo } from '../src/core/apply.ts';
import { applyAutomatic, setAuto } from '../src/core/auto.ts';
import { changeFiles, changeHash, getChange, propose } from '../src/core/changes.ts';
import { listFolders, shareFolder, unshareFolder } from '../src/core/folders.ts';
import { openStore, type Store } from '../src/core/store.ts';
import { sha256 } from '../src/core/text.ts';
import { tempDir, write } from './helpers.ts';

let store: Store;
let root: string;
let base: string;

beforeEach(() => {
  base = tempDir();
  root = path.join(base, 'shop');
  mkdirSync(root);
  store = openStore(path.join(base, 'data'));
  shareFolder(store, root, 'shop', 'propose');
  write(root, { 'src/cart.ts': 'old\n' });
  return () => store.db.close();
});

const edit = (name = 'src/cart.ts', content = 'new\n') => propose(store, 'A change', [{ path: `shop/${name}`, base_sha256: existsSync(path.join(root, name)) ? sha256(readFileSync(path.join(root, name))) : null, content }]).id;
const cart = () => readFileSync(path.join(root, 'src/cart.ts'), 'utf8');
/** Approves by hand, as the review page does. */
const byHand = (id: string) => approve(store, id, changeHash(changeFiles(store, id)));

test('nothing is applied by itself until the user turns it on', () => {
  const id = edit();
  applyAutomatic(store);
  expect(getChange(store, id).status).toBe('pending');
  expect(cart()).toBe('old\n');
});

test('applies new changes once it is on, says so, and undo still works', () => {
  setAuto(store, 'shop', true);
  const id = edit();
  applyAutomatic(store);
  expect(getChange(store, id)).toMatchObject({ status: 'applied', note: 'Applied automatically.' });
  expect(cart()).toBe('new\n');
  expect(readFileSync(path.join(store.dir, 'audit.log'), 'utf8')).toMatch(/"by":"auto","action":"approve".*"result":"applied"/);
  undo(store, id);
  expect(cart()).toBe('old\n');
  applyAutomatic(store);
  expect(getChange(store, id).status, 'an undone change is not applied again').toBe('undone');
});

test('a change that waited before it was turned on keeps waiting', () => {
  const id = edit();
  store.db.prepare('UPDATE changes SET created_at = created_at - 1').run();
  setAuto(store, 'shop', true);
  applyAutomatic(store);
  expect(getChange(store, id).status).toBe('pending');
});

test('a change that also touches a folder without it waits', () => {
  const other = path.join(base, 'notes');
  mkdirSync(other);
  shareFolder(store, other, 'notes', 'propose');
  setAuto(store, 'shop', true);
  const { id } = propose(store, 'Both', ['shop', 'notes'].map((folder) => ({ path: `${folder}/a.md`, base_sha256: null, content: 'x\n' })));
  applyAutomatic(store);
  expect(getChange(store, id).status).toBe('pending');
  expect(existsSync(path.join(root, 'a.md'))).toBe(false);
});

test.each([
  ['package.json', '{}\n', 'other tools'],
  ['.vscode/tasks.json', '{}\n', 'other tools'],
  ['.github/workflows/ci.yml', 'on: push\n', 'other tools'],
  ['CLAUDE.md', 'x\n', 'other tools'],
  ['a.md', 'zero\u200bwidth\n', 'cannot normally see'],
  ['b.md', '-----BEGIN RSA PRIVATE KEY-----\n', 'private key'],
])('%s waits for the user, who can still approve it', (name, content, reason) => {
  setAuto(store, 'shop', true);
  const id = edit(name, content);
  applyAutomatic(store);
  applyAutomatic(store);
  expect(getChange(store, id).status).toBe('pending');
  expect(getChange(store, id).note).toMatch(new RegExp(`^Not applied automatically\\. shop/${name.replaceAll('.', '\\.')}: .*${reason}`));
  expect(existsSync(path.join(root, name))).toBe(false);
  expect(byHand(id).status).toBe('applied');
});

test('a file that cannot be written waits with the reason and is not tried again', () => {
  setAuto(store, 'shop', true);
  const id = edit();
  chmodSync(path.join(root, 'src/cart.ts'), 0o444);
  applyAutomatic(store);
  expect(getChange(store, id)).toMatchObject({ status: 'pending', note: expect.stringContaining('read-only') });
  chmodSync(path.join(root, 'src/cart.ts'), 0o666);
  applyAutomatic(store);
  expect(cart()).toBe('old\n');
  expect(byHand(id).status).toBe('applied');
});

test('later work is never overwritten', () => {
  setAuto(store, 'shop', true);
  const id = edit();
  writeFileSync(path.join(root, 'src/cart.ts'), 'mine\n');
  applyAutomatic(store);
  expect(getChange(store, id).status).toBe('conflicted');
  expect(cart()).toBe('mine\n');
});

test('read-only folders cannot have it, and sharing read-only or anew turns it off', () => {
  setAuto(store, 'shop', true);
  shareFolder(store, root, 'shop', 'propose');
  expect(listFolders(store)[0]!.auto, 'sharing it again as it was').toBeGreaterThan(0);
  shareFolder(store, root, 'shop', 'read');
  expect(() => setAuto(store, 'shop', true)).toThrow('read-only');
  shareFolder(store, root, 'shop', 'propose');
  expect(listFolders(store)[0]!.auto).toBe(0);
  setAuto(store, 'shop', true);
  unshareFolder(store, 'shop');
  shareFolder(store, root, 'shop', 'propose');
  expect(listFolders(store)[0]!.auto).toBe(0);
});

test('data from before this setting existed keeps its folders, with it off', () => {
  const dir = path.join(base, 'older');
  mkdirSync(dir);
  const old = new DatabaseSync(path.join(dir, 'peekfile.db'));
  old.exec("CREATE TABLE folders (alias TEXT PRIMARY KEY, path TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('read', 'propose'))) STRICT; INSERT INTO folders VALUES ('shop', 'C:\\shop', 'propose')");
  old.close();
  for (const time of ['first', 'second']) {
    const opened = openStore(dir);
    expect(listFolders(opened), time).toEqual([{ alias: 'shop', path: 'C:\\shop', mode: 'propose', auto: 0 }]);
    opened.db.close();
  }
});
