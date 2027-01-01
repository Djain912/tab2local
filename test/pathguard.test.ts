import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { type Folder, UserError, resolvePath } from '../src/core/pathguard.ts';
import { hasSecretContent, isSecretName } from '../src/core/secrets.ts';
import { tempDir, write } from './helpers.ts';

const windows = process.platform === 'win32';
const base = tempDir();
const root = path.join(base, 'shared');
write(base, {
  'shared/todo.md': 'x',
  'shared/sub/deep.txt': 'x',
  'shared/.env': 'SECRET=1',
  'shared/.env.example': 'SECRET=',
  'shared/.git/config': 'x',
  'shared-evil/a.txt': 'outside',
  'outside/secret.txt': 'outside',
});
symlinkSync(path.join(base, 'outside'), path.join(root, 'out'), 'junction');
symlinkSync(path.join(root, 'sub'), path.join(root, 'in'), 'junction');
symlinkSync(path.join(root, '.git'), path.join(root, 'harmless'), 'junction');
mkdirSync(path.join(base, 'gone'));
symlinkSync(path.join(base, 'gone'), path.join(root, 'dangling'), 'junction');
rmSync(path.join(base, 'gone'), { recursive: true });
linkSync(path.join(base, 'outside', 'secret.txt'), path.join(root, 'hard.txt'));

const folders: Folder[] = [{ alias: 'notes', path: root, mode: 'propose' }];
const resolve = (p: string) => resolvePath(folders, p);
const refused = (p: string, why: RegExp) => {
  let error: unknown;
  try {
    resolve(p);
  } catch (e) {
    error = e;
  }
  expect(error, p).toBeInstanceOf(UserError);
  expect((error as Error).message).toMatch(why);
  expect((error as Error).message, 'must not reveal the disk path').not.toContain(base);
};

test('resolves files, folders, the root and paths that do not exist yet', () => {
  expect(resolve('notes/todo.md')).toMatchObject({ real: path.join(root, 'todo.md'), shown: 'notes/todo.md' });
  expect(resolve('notes').stats?.isDirectory()).toBe(true);
  expect(resolve('notes/sub/').shown).toBe('notes/sub');
  expect(resolve('notes/new/dir/file.md')).toMatchObject({ real: path.join(root, 'new', 'dir', 'file.md'), stats: null });
  expect(resolve('notes/.env.example').shown).toBe('notes/.env.example');
});

test.each([
  '', '/', '..', 'notes/..', 'notes/../outside/secret.txt', 'notes/sub/../../outside', 'notes/./todo.md', 'notes//todo.md',
  '/etc/passwd', 'C:/Windows/win.ini', 'C:\\Windows\\win.ini', '//server/share/x', '\\\\server\\share', '\\\\?\\C:\\x', '//?/C:/x',
  'notes\\todo.md', 'notes/sub\\..\\..\\outside',
])('refuses traversal, absolute and network path %j', (p) => refused(p, /not allowed/));

test.each([
  'notes/todo.md:stream', 'notes/.env::$DATA', 'notes/sub:$I30:$INDEX_ALLOCATION/deep.txt', 'notes/C:', 'notes/a\0.txt', 'notes/a\n.txt',
  'notes/NUL', 'notes/con', 'notes/nul.txt', 'notes/COM1.log', 'notes/lpt¹', 'notes/aux .md', 'notes/CONIN$', 'notes/nul/x',
  'notes/todo.md.', 'notes/todo.md ', 'notes/.env.', 'notes/sub./deep.txt', 'notes/\ud800.txt', 'notes/what?.md', `notes/${'a'.repeat(256)}`,
])('refuses Windows path trick %j', (p) => refused(p, /not allowed/));

test('refuses an unknown folder and a sibling whose name starts the same', () => {
  refused('photos/a.txt', /No shared folder is called "photos"/);
  symlinkSync(path.join(base, 'shared-evil'), path.join(root, 'sibling'), 'junction');
  refused('notes/sibling/a.txt', /outside/);
});

test('refuses links that leave the folder, also for a file that does not exist yet', () => {
  refused('notes/out', /outside/);
  refused('notes/out/secret.txt', /outside/);
  refused('notes/out/new.txt', /outside/);
  refused('notes/out/new/deeper.txt', /outside/);
  refused('notes/dangling', /leads nowhere/);
  refused('notes/dangling/new.txt', /leads nowhere/);
  refused('notes/hard.txt', /hard link/);
});

test('follows a link that stays inside and reports the true location', () => {
  expect(resolve('notes/in/deep.txt').shown).toBe('notes/sub/deep.txt');
  expect(resolve('notes/in/new.txt').shown).toBe('notes/sub/new.txt');
});

test('applies secret rules to the resolved path', () => {
  refused('notes/.env', /protected/);
  refused('notes/.git/config', /protected/);
  refused('notes/harmless/config', /protected/);
  refused('notes/sub/credentials.json', /protected/);
  refused('notes/new/.ssh/authorized_keys', /protected/);
});

test.runIf(windows)('sees through case and 8.3 short names', () => {
  refused('notes/.ENV', /protected/);
  refused('notes/.GiT/config', /protected/);
  expect(resolve('NOTES/TODO.MD').shown).toBe('notes/todo.md');
  const listing = execFileSync('cmd', ['/c', 'dir', '/x', '/a', root], { encoding: 'utf8' });
  expect(listing, 'this drive has short names switched off, so the case below is not tested').toContain('ENV~1');
  refused('notes/ENV~1', /protected/);
  refused('notes/GIT~1/config', /protected/);
});

test('reports a path that runs through a file', () => refused('notes/todo.md/child.txt', /a part of the path is a file/));

test('refuses a shared folder that was moved or swapped for a link', () => {
  const swapped = path.join(base, 'swapped');
  write(swapped, { 'a.txt': 'x' });
  const share: Folder[] = [{ alias: 's', path: swapped, mode: 'read' }];
  expect(resolvePath(share, 's/a.txt').shown).toBe('s/a.txt');
  renameSync(swapped, `${swapped}-old`);
  expect(() => resolvePath(share, 's/a.txt')).toThrow(/cannot be found/);
  symlinkSync(path.join(base, 'outside'), swapped, 'junction');
  expect(() => resolvePath(share, 's/secret.txt')).toThrow(/leads somewhere else/);
});

test('secret names', () => {
  for (const n of ['.env', '.ENV.local', '.env-prod', '.env~', '.envrc', 'prod.env', 'server.PEM', 'id_rsa.old', 'x.kdbx', '.ssh', '.npmrc', 'credentials', 'Secrets.yaml', 'client_secret_1.json', '.credentials.json', '.secrets.toml', '.secrets'])
    expect(isSecretName(n), n).toBe(true);
  for (const n of ['.env.example', '.environment', 'environment.ts', 'keys.md', 'monkey', '.gitignore', '.github', 'my-secrets.md', 'secretary.txt', 'idea.md'])
    expect(isSecretName(n), n).toBe(false);
});

test('secret content', () => {
  // Joined at run time so that secret scanners do not flag this file.
  for (const s of [['-----BEGIN OPENSSH', ' PRIVATE KEY-----'], ['AKIA', 'ABCDEFGHIJKLMNOP'], ['ghp', `_${'a'.repeat(36)}`], ['sk-ant', `-api03-${'a'.repeat(30)}`]])
    expect(hasSecretContent(`before ${s.join('')} after`), s[0]).toBe(true);
  expect(hasSecretContent('-----BEGIN PUBLIC KEY-----\nsk-learn and task-ant-farm npm_config_registry')).toBe(false);
});
