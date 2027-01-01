import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, expect, test } from 'vitest';
import { approve, recover, undo } from '../src/core/apply.ts';
import { applyAutomatic, setAuto, setPaused } from '../src/core/auto.ts';
import { changeFiles, changeHash, countSessions, getChange, propose } from '../src/core/changes.ts';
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

test('a pause also holds what would be applied by itself', () => {
  setAuto(store, 'shop', true);
  setPaused(store, true);
  const id = edit();
  applyAutomatic(store);
  expect(getChange(store, id)).toMatchObject({ status: 'pending', note: '' });
  setPaused(store, false);
  applyAutomatic(store);
  expect(getChange(store, id).status).toBe('applied');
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

test.each<[string, string, string]>([
  ['package.json', '{}\n', 'other tools'],
  ['.vscode/tasks.json', '{}\n', 'other tools'],
  ['.github/workflows/ci.yml', 'on: push\n', 'other tools'],
  ['CLAUDE.md', 'x\n', 'other tools'],
  ...['.cargo/config.toml', '.venv/Lib/site-packages/a.pth', 'venv/Scripts/activate.ps1', 'env/pyvenv.cfg', '.eslintrc.json', 'eslint.config.mjs', 'build.gradle.kts', 'app/app.csproj', 'Directory.Build.props', '.obsidian/app.json',
    'WindowsPowerShell/profile.ps1', 'a.url', 'git.bat', 'npm.CMD', 'node_modules/x/index.js', 'sub/HEAD', 'compose.yaml', 'docker-compose.dev.yml', 'GNUmakefile', 'build.rs', 'Dockerfile.dev', 'GEMINI.md', 'CLAUDE.local.md', '.cursorrules',
    '.github/copilot-instructions.md', 'shop.code-workspace', 'azure-pipelines.yml', 'git.js', 'package-lock.json', 'requirements-dev.txt', '.newtool/config'].map((name) => [name, 'x\n', 'other tools'] as [string, string, string]),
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

test('a new file whose name looks like a typing mistake waits', () => {
  setAuto(store, 'shop', true);
  for (const name of ['src/car.ts', 'scr/cart.ts']) {
    const id = edit(name);
    applyAutomatic(store);
    expect(getChange(store, id), name).toMatchObject({ status: 'pending', note: expect.stringContaining('nearly the same') });
    expect(existsSync(path.join(root, name))).toBe(false);
  }
  const id = edit('src/total.ts');
  applyAutomatic(store);
  expect(getChange(store, id).status, 'any other new file does not').toBe('applied');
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
  const old = new DatabaseSync(path.join(dir, 'tab2local.db'));
  old.exec("CREATE TABLE folders (alias TEXT PRIMARY KEY, path TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('read', 'propose'))) STRICT; INSERT INTO folders VALUES ('shop', 'C:\\shop', 'propose')");
  old.exec("CREATE TABLE changes (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, closed_at INTEGER) STRICT; INSERT INTO changes VALUES ('0123456789ab', 'Old', 'applied', '', unixepoch() * 1000, unixepoch() * 1000)");
  old.close();
  for (const time of ['first', 'second']) {
    const opened = openStore(dir);
    expect(listFolders(opened), time).toEqual([{ alias: 'shop', path: 'C:\\shop', mode: 'propose', auto: 0 }]);
    expect(getChange(opened, '0123456789ab'), time).toMatchObject({ status: 'applied', session: '' });
    expect(countSessions(opened).size).toBe(0);
    opened.db.close();
  }
});

test.each(['src/a.ts', 'src/environment.ts', 'docs/head.md', 'lib/config.ts', 'app/makefile.py', 'styles/a.css', 'src/composer.ts', 'src/events.js', 'README.md', '.gitignore', '.editorconfig'])('%s is applied', (name) => {
  setAuto(store, 'shop', true);
  const id = edit(name);
  applyAutomatic(store);
  expect(getChange(store, id).status).toBe('applied');
});

test('a shared folder that holds the settings of a tool never applies by itself', () => {
  for (const [dir, file] of [['.claude', 'settings.json'], ['.github/workflows', 'ci.yml']] as const) {
    mkdirSync(path.join(base, dir), { recursive: true });
    const { alias } = shareFolder(store, path.join(base, dir), undefined, 'propose');
    setAuto(store, alias, true);
    const { id } = propose(store, 'x', [{ path: `${alias}/${file}`, base_sha256: null, content: '{}\n' }]);
    applyAutomatic(store);
    expect(getChange(store, id), dir).toMatchObject({ status: 'pending', note: expect.stringContaining('other tools') });
  }
});

test('turning it off counts at once, also for changes that are already in line', () => {
  setAuto(store, 'shop', true);
  const [first, second] = [edit('a.md'), edit('b.md')];
  applyAutomatic(store);
  expect(getChange(store, first!).status, 'one at a time, so the page can answer in between').toBe('applied');
  expect(getChange(store, second!).status).toBe('pending');
  setAuto(store, 'shop', false);
  applyAutomatic(store);
  expect(getChange(store, second!).status).toBe('pending');
  // The check is repeated where the files are written.
  expect(() => approve(store, second!, changeHash(changeFiles(store, second!)), true)).toThrow('turned off');
  expect(existsSync(path.join(root, 'b.md'))).toBe(false);
});

test('a change from while the clock was ahead does not count as new', () => {
  const id = edit();
  store.db.prepare('UPDATE changes SET created_at = created_at + 3600000').run();
  setAuto(store, 'shop', true);
  applyAutomatic(store);
  expect(getChange(store, id).status).toBe('pending');
});

test('a large rewrite does not hold up the review page', () => {
  const lines = (seed: number) => Array.from({ length: 9000 }, (_, i) => `line ${(i * seed) % 9001}`).join('\n');
  write(root, { 'big.txt': lines(7) });
  setAuto(store, 'shop', true);
  const id = edit('big.txt', lines(4001));
  const start = Date.now();
  applyAutomatic(store);
  expect(getChange(store, id).status).toBe('applied');
  expect(Date.now() - start).toBeLessThan(1500);
});

test('the log also names an automatic change that a crash interrupted', () => {
  setAuto(store, 'shop', true);
  const id = edit();
  store.db.prepare("UPDATE changes SET status = 'applying'").run();
  recover(store);
  expect(getChange(store, id).status).toBe('failed');
  expect(readFileSync(path.join(store.dir, 'audit.log'), 'utf8')).toContain(`"by":"recovery","action":"approve","on":["${id}"],"result":"failed"`);
});
