import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { expect, test } from 'vitest';
import { startLink } from '../src/core/auto.ts';
import { listLinks } from '../src/core/link.ts';
import { openStore } from '../src/core/store.ts';
import { CLI, sandbox } from './sandbox.ts';

const { root, env, cli } = sandbox();
const PUBLIC = 'http://127.0.0.1:18765';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
// A new connection each time: the commands below block this process, and a server closes a connection that is idle for 5 seconds.
const fetch = (url: string | URL, init: RequestInit = {}) => globalThis.fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), connection: 'close' } });
const isUp = (url: string) => fetch(url).then(() => true, () => false);

test('start, pair, use and revoke, each from its own process', async () => {
  cli('share', root, '--as', 'notes');
  const start = spawn(process.execPath, [CLI, 'start', '--url', PUBLIC, '--public-port', '18765', '--port', '18767', '--no-open'], { env });
  let out = '';
  start.stdout.on('data', (d) => (out += d));
  start.stderr.on('data', (d) => (out += d));
  try {
    await expect.poll(() => out, { timeout: 40_000 }).toMatch(/127\.0\.0\.1:18765\/mcp[\s\S]*http:\/\/127\.0\.0\.1:18767\/login/);
    expect((await fetch(`${PUBLIC}/history`)).status, 'the review page is not public').toBe(404);
    expect(cli('start', '--no-open', '--public-port', '18765')).toMatchObject({ status: 1, stderr: expect.stringContaining('already running') });

    const { client_id } = (await (await fetch(`${PUBLIC}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }) })).json()) as { client_id: string };
    const verifier = 'v'.repeat(43);
    const query = new URLSearchParams({ client_id, response_type: 'code', redirect_uri: CALLBACK, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    const jar: string[] = [];
    const go = async (url: string, body?: URLSearchParams) => {
      const res = await fetch(new URL(url, PUBLIC), { redirect: 'manual', headers: { cookie: jar.join('; ') }, ...(body && { method: 'POST', body }) });
      jar.push(...res.headers.getSetCookie().map((c) => c.split(';')[0]!).filter((c) => !c.endsWith('=')));
      return res.headers.get('location')!;
    };
    const page = await go(`/authorize?${query}`);
    const code = /[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(cli('pair').stdout)![0];
    const back = await go(await go(page, new URLSearchParams({ code })));
    const form = { grant_type: 'authorization_code', client_id, code: new URL(back).searchParams.get('code')!, code_verifier: verifier, redirect_uri: CALLBACK };
    const { access_token } = (await (await fetch(`${PUBLIC}/token`, { method: 'POST', body: new URLSearchParams(form) })).json()) as { access_token: string };
    const list = () =>
      fetch(`${PUBLIC}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_folders', arguments: {} } }),
      });
    expect(await (await list()).text()).toContain('notes');
    expect(cli('doctor', '--public-port', '18765')).toMatchObject({ status: 0, stdout: expect.stringMatching(/ok +The review page runs at http:\/\/127\.0\.0\.1:18767\nok +Runs at http:\/\/127\.0\.0\.1:18765[\s\S]*Connected chat websites: claude\.ai/) });

    const store = openStore(env.TAB2LOCAL_HOME!);
    startLink(store, 'notes');
    const link = `${PUBLIC}/read/${listLinks(store)[0]!.secret}`;
    store.db.close();
    expect(cli('revoke').stdout).toContain('claude.ai');
    expect(cli('revoke', 'chatgpt.com')).toMatchObject({ status: 1, stderr: expect.stringContaining('chatgpt.com') });
    expect((await list()).status).toBe(200);
    expect((await fetch(link)).status).toBe(200);
    expect(cli('revoke', '--all').stdout).toMatch(/Disconnected: 1\.[\s\S]*reading link/);
    expect((await list()).status).toBe(401);
    expect((await fetch(link)).status, 'a link is access too').toBe(404);
    expect(out, 'secrets stay out of the terminal').not.toMatch(new RegExp(`${access_token}|${code}`));
  } finally {
    // Windows holds the test folder until the process is gone.
    if (start.exitCode === null) {
      start.kill();
      await once(start, 'exit');
    }
  }
  await expect.poll(() => isUp('http://127.0.0.1:18767/health'), { timeout: 10_000, message: 'the review page stops with it' }).toBe(false);
}, 90_000);

test('runs without a terminal until it is told to stop', async () => {
  const ports = ['--public-port', '18769', '--port', '18770'];
  const url = 'http://127.0.0.1:18769';
  const ups = () => Promise.all([isUp(`${url}/health`), isUp('http://127.0.0.1:18770/health')]);
  expect(cli('stop')).toMatchObject({ status: 0, stdout: expect.stringContaining('was not running') });
  try {
    expect(cli('start', '--background', '--url', url, ...ports)).toMatchObject({ status: 0, stdout: expect.stringContaining('runs in the background'), stderr: '' });
    expect(await ups(), 'both work once it says so').toEqual([true, true]);
    expect(cli('start', '--background', ...ports), 'the reason of the hidden process is shown').toMatchObject({ status: 1, stderr: expect.stringContaining('already running') });
    expect(await ups()).toEqual([true, true]);
  } finally {
    expect(cli('stop')).toMatchObject({ status: 0, stdout: expect.stringContaining('Tab2Local has stopped') });
  }
  await expect.poll(ups, { timeout: 10_000 }).toEqual([false, false]);
}, 90_000);

test('a background start without its review page is no start', async () => {
  const other = createServer().listen(18772, '127.0.0.1');
  await once(other, 'listening');
  try {
    expect(cli('start', '--background', '--url', 'http://127.0.0.1:18771', '--public-port', '18771', '--port', '18772')).toMatchObject({ status: 1, stderr: expect.stringContaining('Port 18772 is used by another program') });
    await expect.poll(() => isUp('http://127.0.0.1:18771/health'), { timeout: 5000 }).toBe(false);
  } finally {
    other.close();
  }
}, 60_000);

// Never with "on" or "off" and a real data folder: that would change the startup apps of this computer.
test.runIf(process.platform === 'win32')('starting with Windows is refused where it could not work', () => {
  expect(cli('autostart', 'on')).toMatchObject({ status: 1, stderr: expect.stringContaining('TAB2LOCAL_HOME is set') });
  expect(cli('autostart', 'maybe')).toMatchObject({ status: 1, stderr: expect.stringContaining('Usage') });
  expect(cli('autostart')).toMatchObject({ status: 0, stdout: expect.stringMatching(/start/) });
});
