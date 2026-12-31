import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, test } from 'vitest';
import { shareFolder, unshareFolder } from '../src/core/folders.ts';
import type { Folder } from '../src/core/pathguard.ts';
import { clean, folderOf, listRuns, readRun, saveOutput, startRun } from '../src/core/runs.ts';
import { openStore, type Store } from '../src/core/store.ts';
import { tempDir, write } from './helpers.ts';
import { CLI, sandbox } from './sandbox.ts';

let store: Store;
let folder: Folder;
let base: string;

beforeEach(() => {
  base = tempDir();
  mkdirSync(path.join(base, 'My shop'));
  store = openStore(path.join(base, 'data'));
  folder = shareFolder(store, path.join(base, 'My shop'), 'shop', 'read');
  return () => store.db.close();
});
const finished = (output: string, code = 0, command = 'npm test') => {
  const id = startRun(store, folder, command);
  saveOutput(store, id, folder, output, code);
  return id;
};

describe('what the chat gets to see', () => {
  const token = ['ghp', `_${'a'.repeat(36)}`].join('');
  const see = (output: string, env = {}) => clean(output, folder, env);

  test('no colours and no overwritten progress', () => {
    expect(see('\x1b[31mfailed\x1b[39m\r\n10%\r50%\r100%\r\nok\n')).toBe('failed\n100%\nok\n');
  });

  test('paths as the chat knows them, without the name of the user', () => {
    const file = path.join(folder.path, 'src', 'a.ts');
    expect(see(`at ${file}:3`)).toBe(`at shop${path.sep}src${path.sep}a.ts:3`);
    expect(see(`at ${pathToFileURL(file)}:3`)).toBe('at shop/src/a.ts:3');
    expect(see(JSON.stringify({ file }))).toContain('"shop');
    expect(see(`${folder.path}2`), 'another folder').toContain('My shop2');
    for (const text of [file, String(pathToFileURL(file)), JSON.stringify(file), `${folder.path}2`, path.join(homedir(), 'x')]) expect(see(text)).not.toContain(path.basename(homedir()));
  });

  test('no keys, no tokens, and no secrets from the environment', () => {
    expect(see(`a\ntoken ${token}\nb`)).toBe('a\n[PeekFile hid this line: it looks like a key or token]\nb');
    const key = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEabc', 'defg', '-----END RSA PRIVATE KEY-----'];
    expect(see(['a', ...key, 'b'].join('\n'))).not.toMatch(/MIIE|defg/);
    expect(see(['a', ...key, 'b'].join('\n'))).toMatch(/^a\n[\s\S]*\nb$/);
    expect(see([...key.slice(1), 'b'].join('\n')), 'its first line was dropped').not.toMatch(/MIIE|defg/);
    expect(see([key[0], ...Array.from({ length: 200 }, (_, i) => `line ${i}`)].join('\n')), 'one line cannot hide everything after it').toContain('line 199');
    expect(see('login with hunter2/hunter2', { DB_PASSWORD: 'hunter2/hunter2' })).toBe('login with [PeekFile hid DB_PASSWORD]');
    expect(see('x true /tmp/agent', { AUTH: 'true', SSH_AUTH_SOCK: '/tmp/agent' })).toBe('x true /tmp/agent');
  });

  test('one very long line does not take long', () => {
    const start = Date.now();
    see(`${'x'.repeat(500_000)}\n${'\r '.repeat(100_000)}`);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

test('the latest result comes first, from its end, and earlier lines can be read', () => {
  finished('old\n', 0, 'npm run build');
  const id = finished(Array.from({ length: 1000 }, (_, i) => `line ${i + 1}\n`).join(''), 1);
  const { info, text } = readRun(store, undefined, undefined);
  expect(info).toMatchObject({ run_id: id, command: 'npm test', folder: 'shop', status: 'failed', exit_code: 1, total_lines: 1000, lines: '601-1000', other_results: [{ command: 'npm run build', status: 'succeeded' }] });
  expect(text.endsWith('line 1000\n')).toBe(true);
  expect(readRun(store, id, 1)).toMatchObject({ info: { lines: '1-1000' }, text: expect.stringMatching(/^line 1\n/) });
  expect(() => readRun(store, id, 1001)).toThrow('only 1000 lines');
  expect(() => readRun(store, 'nope', undefined)).toThrow('no result "nope"');
});

test('output larger than one answer comes in parts, also when it is a single line', () => {
  finished('y'.repeat(200_000));
  expect(readRun(store, undefined, undefined)).toMatchObject({ info: { warning: expect.any(String) }, text: 'y'.repeat(95_000) });
  const id = finished(`${'z'.repeat(999)}\n`.repeat(300));
  let next: number | undefined = 1;
  let all = '';
  while (next) {
    const part = readRun(store, id, next);
    all += part.text;
    next = part.info.next_start_line;
  }
  expect(all).toHaveLength(300_000);
  finished('');
  expect(readRun(store, undefined, undefined)).toMatchObject({ info: { lines: 'it printed nothing' }, text: '' });
});

test('results of a folder that is no longer shared are gone, and old ones too', () => {
  finished('secret plans\n');
  expect(listRuns(store)).toHaveLength(1);
  unshareFolder(store, 'shop');
  expect(() => readRun(store, undefined, undefined)).toThrow('Only the user can start a command');
  folder = shareFolder(store, folder.path, 'shop', 'read');
  expect(listRuns(store), 'sharing it again does not bring them back').toHaveLength(0);
  for (let i = 0; i < 25; i++) finished(`${i}`);
  expect(listRuns(store)).toHaveLength(20);
  store.db.prepare('UPDATE runs SET started_at = started_at - 90000000').run();
  expect(listRuns(store)).toHaveLength(0);
});

test('a run whose process is gone is not called running', () => {
  const id = startRun(store, folder, 'npm run dev');
  expect(readRun(store, id, undefined).info.status).toBe('running');
  store.db.prepare('UPDATE runs SET pid = 2147483646').run();
  expect(readRun(store, id, undefined).info.status).toBe('stopped');
});

test('only a shared folder counts', () => {
  expect(folderOf(store, path.join(folder.path, 'src')).alias).toBe('shop');
  expect(() => folderOf(store, `${folder.path}2`)).toThrow('not shared');
  expect(() => folderOf(store, realpathSync.native(base))).toThrow('nothing was run');
});

describe('peekfile run', () => {
  const { base: home, root, env, cli } = sandbox();
  cli('share', root, '--as', 'notes');
  const run = (args: string[], cwd = root) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [CLI, 'run', ...args], { env: { ...env, API_TOKEN: 'super-secret-value' }, cwd });
      let [out, err] = ['', ''];
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('close', (code) => resolve({ code, out, err }));
    });
  const latest = () => {
    const db = openStore(env.PEEKFILE_HOME!);
    try {
      return readRun(db, undefined, undefined);
    } finally {
      db.db.close();
    }
  };

  test('shows the output, passes the exit code on, and keeps a clean copy', async () => {
    write(root, { 'check.cjs': "console.log('args', JSON.stringify(process.argv.slice(2)));\nconsole.log(process.env.API_TOKEN, __filename);\nconsole.error('1 test failed');\nprocess.exitCode = 3;\n" });
    const odd = ['a b', 'say "hi"', 'x&y|z', '--watch', 'back\\', 'c d\\', '', "it's", '<>^()'];
    const result = await run(['node', 'check.cjs', ...odd]);
    expect(result).toMatchObject({ code: 3, out: expect.stringContaining('super-secret-value'), err: expect.stringMatching(/1 test failed[\s\S]*exit code 3/) });
    expect(JSON.parse(/args (.*)/.exec(result.out)![1]!), 'every argument arrives as it was typed').toEqual(odd);
    const { info, text } = latest();
    expect(info).toMatchObject({ folder: 'notes', status: 'failed', exit_code: 3 });
    expect(text).toContain('1 test failed');
    expect(text).toMatch(/\[PeekFile hid API_TOKEN\] notes[\\/]check\.cjs/);
    expect(text).not.toContain('super-secret-value');
    expect(readFileSync(path.join(env.PEEKFILE_HOME!, 'audit.log'), 'utf8')).toMatch(/"action":"run","on":\["notes"\],"result":"exit code 3"/);
  }, 30_000);

  test('takes a whole line for the shell, and a command that does not exist fails', async () => {
    expect(await run(['node -e "console.log(1+1)" && echo second'])).toMatchObject({ code: 0, out: expect.stringMatching(/2\s+second/) });
    expect((await run(['no-such-command-here'])).code).not.toBe(0);
    expect(latest().text).toContain('no-such-command-here');
  }, 30_000);

  test('runs nothing outside a shared folder', async () => {
    write(home, { 'other/mark.cjs': "require('fs').writeFileSync('ran.txt', '')" });
    const result = await run(['node', 'mark.cjs'], path.join(home, 'other'));
    expect(result).toMatchObject({ code: 1, err: expect.stringContaining('nothing was run') });
    expect(() => readFileSync(path.join(home, 'other', 'ran.txt'))).toThrow();
    expect((await run([])).err).toContain('Usage: peekfile run');
  }, 30_000);

  test('a program that keeps running can be read before it ends', async () => {
    const child = spawn(process.execPath, [CLI, 'run', 'node', '-e', "console.log('listening'); setTimeout(() => {}, 4000)"], { env, cwd: root });
    await expect.poll(() => latest().text, { timeout: 8000 }).toBe('listening\n');
    expect(latest().info.status).toBe('running');
    await new Promise((resolve) => child.on('close', resolve));
    expect(latest().info).toMatchObject({ status: 'succeeded' });
  }, 30_000);
});
