import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, test } from 'vitest';
import { shareFolder, unshareFolder } from '../src/core/folders.ts';
import type { Folder } from '../src/core/pathguard.ts';
import { clean, folderOf, listRuns, MAX_OUTPUT, Printed, readRun, saveOutput, startRun } from '../src/core/runs.ts';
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
    expect(see(`a\ntoken ${token}\nb`)).toBe('a\n[Tab2Local hid this line: it looks like a key or token]\nb');
    const key = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEabc', 'defg', '-----END RSA PRIVATE KEY-----'];
    expect(see(['a', ...key, 'b'].join('\n'))).not.toMatch(/MIIE|defg/);
    expect(see(['a', ...key, 'b'].join('\n'))).toMatch(/^a\n[\s\S]*\nb$/);
    expect(see([...key.slice(1), 'b'].join('\n')), 'its first line was dropped').not.toMatch(/MIIE|defg/);
    expect(see([key[0], ...Array.from({ length: 200 }, (_, i) => `line ${i}`)].join('\n')), 'one line cannot hide everything after it').toContain('line 199');
    expect(see('login with hunter2/hunter2', { DB_PASSWORD: 'hunter2/hunter2' })).toBe('login with [Tab2Local hid DB_PASSWORD]');
    expect(see(`x true ${process.execPath}`, { AUTH: 'true', SSH_ASKPASS: process.execPath }), 'short words and real paths stay').not.toContain('hid');
  });

  test('a key is hidden whole, in every form that tools print', () => {
    const id = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
    const secret = 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY';
    expect(see(`{\n  "AccessKeyId": "${id}",\n  "SecretAccessKey": "${secret}",\n  "SessionToken": "${secret}"\n}`)).not.toContain(secret);
    expect(see(`[default]\naws_access_key_id = ${id}\naws_secret_access_key = ${secret}\n`)).not.toContain(secret);
    const line = 'A1b2C3d4'.repeat(8);
    const putty = ['PuTTY-User-Key-File-3: ssh-rsa', 'Encryption: none', 'Public-Lines: 1', line, 'Private-Lines: 1', line, 'Private-MAC: 0123', 'after'].join('\n');
    expect(see(putty)).not.toMatch(/A1b2|Private/);
    expect(see(putty)).toMatch(/\nafter$/);
    const pgp = ['-----BEGIN PGP PRIVATE KEY BLOCK-----', '', ...Array.from({ length: 300 }, () => line), '=abcd', '-----END PGP PRIVATE KEY BLOCK-----', 'after'].join('\n');
    expect(see(pgp)).not.toContain('A1b2');
    expect(see(pgp)).toMatch(/\nafter$/);
  });

  test('secrets of the environment, by many names and in many spellings', () => {
    const value = 'made-up-value-1';
    for (const name of ['DB_PASS', 'MYSQL_PWD', 'GITHUB_PAT', 'SENTRY_DSN', 'SESSION_COOKIE', 'SLACK_WEBHOOK_URL', 'JWT', 'MY_API_KEY']) expect(see(`x ${value} y`, { [name]: value }), name).toBe(`x [Tab2Local hid ${name}] y`);
    const slash = '/bPxRfiCYEXAMPLEKEYwJalrXUtnFEMIK7MDENG0';
    expect(see(slash, { AWS_SECRET_ACCESS_KEY: slash }), 'looks like a path, but is none').not.toContain('bPxR');
    expect(see(slash.replace('/', '//'), { AWS_SECRET_ACCESS_KEY: slash.replace('/', '//') })).not.toContain('bPxR');
    expect(see('abcd1234.s3cr3tpart99', { API_KEY_ID: 'abcd1234', API_KEY_SECRET: 'abcd1234.s3cr3tpart99' })).toBe('[Tab2Local hid API_KEY_SECRET]');
    const odd = 'p@ss/w"rd#1';
    for (const text of [odd, encodeURIComponent(odd), JSON.stringify(odd), odd.replaceAll('"', '""')]) expect(see(text, { DB_PASSWORD: odd }), text).toMatch(/^"?\[Tab2Local hid DB_PASSWORD\]"?$/);
    expect(see('[x-token-y]', { API_TOKEN: 'x-token-y ' }), 'cmd keeps the space before &&').toBe('[[Tab2Local hid API_TOKEN]]');
    const url = 'postgres://me:p%40ssw0rd9@db.example:5432/shop';
    expect(see(`connecting to ${url}`)).toBe('connecting to postgres://me:[Tab2Local hid a password]@db.example:5432/shop');
    expect(see('refused p@ssw0rd9', { DATABASE_URL: url })).toBe('refused [Tab2Local hid DATABASE_URL]');
    expect(see('http://localhost:3000/a@b and git@github.com:a/b')).toBe('http://localhost:3000/a@b and git@github.com:a/b');
    expect(see(`in ${folder.path}`, { OLDPWD: folder.path })).toBe('in shop');
  });

  test('the name of the user is gone from paths in every spelling', () => {
    const user = path.basename(homedir());
    const rest = homedir().replace(/^\w:/, '').replaceAll('\\', '/');
    const spellings = [JSON.stringify(JSON.stringify(homedir())), ...(process.platform === 'win32' ? [`/c${rest}/x`, `/mnt/c${rest}/x`, `/cygdrive/c${rest}/x`, `file:///c%3A${rest}/x`, `C%3A${rest.replaceAll('/', '%5C')}`] : [])];
    for (const text of spellings) expect(see(text.replace(/^(\/\w*\/?\w*\/)c\//, `$1${homedir()[0]!.toLowerCase()}/`)), text).not.toContain(user);
  });

  test('a NUL character does not cut off what follows', () => {
    const id = finished('ok 1\0\nnot ok 2 - FAILED\n', 1);
    expect(readRun(store, id, undefined).text).toBe('ok 1\nnot ok 2 - FAILED\n');
  });

  test('one very long line does not take long', () => {
    const start = Date.now();
    see(`${'x'.repeat(500_000)}\n${'\r '.repeat(100_000)}`);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('collecting what a command prints', () => {
  test('one stream never lands inside a line of the other, and half a line is not shown', () => {
    const printed = new Printed();
    const [out, err] = [printed.stream(), printed.stream()];
    out('token=ghp_A1b2');
    expect(printed.text).toBe('');
    err('warning\n');
    out('C3d4\nlast');
    expect(printed.text).toBe('warning\ntoken=ghp_A1b2C3d4\n');
    err('end of the other');
    out(null);
    err(null);
    expect(printed.text).toBe('warning\ntoken=ghp_A1b2C3d4\nlast\nend of the other\n');
  });

  test('a long output keeps its end, with or without line breaks', () => {
    for (const piece of [`${'x'.repeat(99)}\n`, 'x'.repeat(100)]) {
      const printed = new Printed();
      const out = printed.stream();
      for (let i = 0; i < 300; i++) out(piece.repeat(100));
      out(`${piece}the end`);
      out(null);
      expect(printed.text.length, JSON.stringify(piece.at(-1))).toBeLessThan(MAX_OUTPUT * 1.6);
      expect(printed.text.length).toBeGreaterThan(MAX_OUTPUT * 0.9);
      expect(printed.text).toMatch(/the end\n$/);
      expect(printed.text.split('Tab2Local dropped')).toHaveLength(2);
    }
    const bar = new Printed();
    const out = bar.stream();
    out('3 tests failed\n');
    for (let i = 0; i < 300; i++) out(`${'x'.repeat(99)}\r`.repeat(100));
    out('100%\r\n');
    expect(clean(bar.text, folder, {}), 'a progress bar pushes nothing out').toBe('3 tests failed\n100%\n');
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

describe('tab2local run', () => {
  const { base: home, root, env, cli } = sandbox();
  cli('share', root, '--as', 'notes');
  // Some terminals set this one, and then Windows does not look in the current folder.
  const plain = Object.fromEntries(Object.entries(env).filter(([name]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(name)));
  const run = (args: string[], cwd = root) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [CLI, 'run', ...args], { env: { ...plain, API_TOKEN: 'super-secret-value' }, cwd });
      let [out, err] = ['', ''];
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('close', (code) => resolve({ code, out, err }));
    });
  const latest = () => {
    const db = openStore(env.TAB2LOCAL_HOME!);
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
    expect(text).toMatch(/\[Tab2Local hid API_TOKEN\] notes[\\/]check\.cjs/);
    expect(text).not.toContain('super-secret-value');
    expect(readFileSync(path.join(env.TAB2LOCAL_HOME!, 'audit.log'), 'utf8')).toMatch(/"action":"run","on":\["notes"\],"result":"exit code 3"/);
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
    expect((await run([])).err).toContain('Usage: tab2local run');
  }, 30_000);

  test.runIf(process.platform === 'win32')('does not run a program of the folder that has the name of an installed one', async () => {
    write(root, { 'sub/node.cmd': '@echo PLANTED\r\n', 'sub/hello.cmd': '@echo hello\r\n' });
    const sub = path.join(root, 'sub');
    for (const args of [['node', '--version'], ['echo 1 && node --version']]) {
      const { code, out, err } = await run(args, sub);
      expect({ code, planted: out.includes('PLANTED') }).toEqual({ code: 1, planted: false });
      expect(err).toContain('.\\node');
    }
    expect(await run(['.\\hello.cmd'], sub)).toMatchObject({ code: 0, out: expect.stringContaining('hello') });
  }, 30_000);

  test('a program that keeps running can be read before it ends', async () => {
    const child = spawn(process.execPath, [CLI, 'run', 'node', '-e', "console.log('listening'); setTimeout(() => {}, 4000)"], { env, cwd: root });
    await expect.poll(() => latest().text, { timeout: 8000 }).toBe('listening\n');
    expect(latest().info.status).toBe('running');
    await new Promise((resolve) => child.on('close', resolve));
    expect(latest().info).toMatchObject({ status: 'succeeded' });
  }, 30_000);
});
