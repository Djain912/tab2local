import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Storage } from '../src/auth/storage.ts';
import { closePending, getChange, listWaiting, propose } from '../src/core/changes.ts';
import { usePairingCode } from '../src/auth/pairing.ts';
import { listFolders, shareFolder } from '../src/core/folders.ts';
import { openStore, setMeta, type Store } from '../src/core/store.ts';
import { sha256 } from '../src/core/text.ts';
import { createLogin, identity, startReview } from '../src/http/review.ts';
import { tempDir, write } from './helpers.ts';

let store: Store;
let origin: string;
let server: http.Server;
let cookie: string;
let root: string;

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Plain node:http, because fetch does not allow a test to set Host or Origin. */
function request(method: string, url: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(origin + url, { method, headers: { cookie, ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
    });
    req.on('error', reject).end(body);
  });
}
const get = (url: string, headers?: Record<string, string>) => request('GET', url, headers);
const post = (url: string, form: Record<string, string>, headers: Record<string, string> = {}) => request('POST', url, { origin, ...headers }, new URLSearchParams(form).toString());
const formOf = (body: string) => ({ token: /name="token" value="([^"]+)"/.exec(body)![1]!, hash: /name="hash" value="([^"]+)"/.exec(body)![1]! });

beforeAll(async () => {
  const base = tempDir();
  root = path.join(base, 'work');
  mkdirSync(root);
  store = openStore(path.join(base, 'data'));
  shareFolder(store, root, 'notes', 'propose');
  ({ server, origin } = await startReview(store, 0));
  cookie = '';
  const login = await get(createLogin(store));
  cookie = String(login.headers['set-cookie']).split(';')[0]!;
});
afterAll(() => {
  server.close();
  store.db.close();
});

let n = 0;
function proposal(content = 'hello\n', title = 'A change') {
  const name = `f${n++}.txt`;
  write(root, { [name]: 'old\n' });
  const { id } = propose(store, title, [{ path: `notes/${name}`, base_sha256: sha256('old\n'), content }]);
  return { id, read: () => readFileSync(path.join(root, name), 'utf8'), file: path.join(root, name) };
}

test('needs a login link, which works once', async () => {
  expect((await get('/', { cookie: '' })).status).toBe(401);
  expect((await get('/', { cookie: 'peekfile=9999999999999.' + 'a'.repeat(64) })).status).toBe(401);
  const link = createLogin(store);
  const first = await get(link, { cookie: '' });
  expect(first).toMatchObject({ status: 303, headers: { location: '/' } });
  expect(String(first.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Lax/);
  expect((await get(link, { cookie: '' })).status).toBe(401);
  expect((await get('/login', { cookie: '' })).status).toBe(401);
  store.db.prepare("UPDATE meta SET value = '1' WHERE key LIKE 'login:%'").run();
  const late = createLogin(store);
  store.db.prepare("UPDATE meta SET value = '1' WHERE key LIKE 'login:%'").run();
  expect((await get(late, { cookie: '' })).status, 'an expired link').toBe(401);
  expect((await get('/')).status).toBe(200);
});

test('an expired session is refused even with a valid signature', async () => {
  const { createHmac } = await import('node:crypto');
  const secret = store.db.prepare("SELECT value FROM meta WHERE key = 'secret'").get()!.value as string;
  const session = (expires: number) => `peekfile=${expires}.${createHmac('sha256', secret).update(`session:${expires}`).digest('hex')}`;
  expect((await get('/', { cookie: session(Date.now() + 60_000) })).status).toBe(200);
  expect((await get('/', { cookie: session(Date.now() - 1) })).status).toBe(401);
});

test('refuses other hosts, tunnels and other websites', async () => {
  const { id, read } = proposal();
  const form = formOf((await get(`/change/${id}`)).body);
  expect((await get('/', { host: 'evil.example' })).status).toBe(403);
  expect((await get('/', { host: 'evil.example:8766' })).status).toBe(403);
  for (const h of ['x-forwarded-for', 'forwarded', 'tailscale-user-login', 'x-forwarded-host', 'cf-connecting-ip'])
    expect((await get('/', { [h]: 'x' })).status, h).toBe(403);
  expect((await post(`/change/${id}/approve`, form, { origin: 'http://evil.example' })).status).toBe(403);
  expect((await post(`/change/${id}/approve`, form, { origin: 'null' })).status).toBe(403);
  expect((await request('POST', `/change/${id}/approve`, {}, new URLSearchParams(form).toString())).status, 'no Origin').toBe(403);
  expect((await post(`/change/${id}/approve`, { ...form, token: 'x' })).status).toBe(403);
  expect((await post(`/change/${id}/approve`, { hash: form.hash })).status).toBe(403);
  expect((await post(`/change/${id}/approve`, form, { cookie: '' })).status).toBe(401);
  expect((await post(`/change/${id}/approve`, { ...form, junk: 'x'.repeat(5000) })).status).toBe(413);
  expect((await get(`/change/${id}/approve`)).status, 'GET must not change anything').toBe(405);
  expect(getChange(store, id).status).toBe('pending');
  expect(read()).toBe('old\n');
});

test('approve, undo and history work through the page', async () => {
  const { id, read } = proposal('new\n', 'Rename things');
  const page = await get(`/change/${id}`);
  expect(page.body).toContain('Approve and write 1 file');
  const done = await post(`/change/${id}/approve`, formOf(page.body));
  expect(done).toMatchObject({ status: 303, headers: { location: `/change/${id}` } });
  expect(read()).toBe('new\n');

  const history = await get('/history');
  expect(history.body).toContain('Rename things');
  expect(history.body).toContain('Applied');
  const applied = await get(`/change/${id}`);
  expect(applied.body).toContain('Undo this change');
  await post(`/change/${id}/undo`, formOf(applied.body));
  expect(read()).toBe('old\n');
  expect(getChange(store, id).status).toBe('undone');
});

test('reject leaves the file alone', async () => {
  const { id, read } = proposal();
  await post(`/change/${id}/reject`, formOf((await get(`/change/${id}`)).body));
  expect(getChange(store, id).status).toBe('rejected');
  expect(read()).toBe('old\n');
  expect((await get(`/change/${id}`)).body).not.toContain('formaction');
});

test('a second click, a stale hash and later work are explained, not executed', async () => {
  const { id, read, file } = proposal('new\n');
  const form = formOf((await get(`/change/${id}`)).body);
  expect(await post(`/change/${id}/approve`, { ...form, hash: 'f'.repeat(64) })).toMatchObject({ status: 409, body: expect.stringContaining('not the version you reviewed') });
  expect(read()).toBe('old\n');
  await post(`/change/${id}/approve`, form);
  expect(await post(`/change/${id}/approve`, form)).toMatchObject({ status: 409, body: expect.stringContaining('no longer waiting') });
  writeFileSync(file, 'later work');
  expect(await post(`/change/${id}/undo`, form)).toMatchObject({ status: 409, body: expect.stringContaining('overwrite that later work') });
  expect(read()).toBe('later work');
});

test('hostile text is shown as text, and hidden characters are marked', async () => {
  const attack = `<script>alert(1)</script>"'><img src=x onerror=alert(1)>\naccess\u202elevel\u202c zero\u200bwidth \x1b[31m\n`;
  const { id } = proposal(attack, `<b onclick="x">title</b>\u202e`);
  for (const url of ['/', `/change/${id}`]) {
    const { body, headers } = await get(url);
    expect(body).not.toMatch(/<script|<img|<b onclick|[\u202e\u202c\u200b\x1b]/);
    expect(body).toContain('&lt;b onclick=&quot;x&quot;&gt;title&lt;/b&gt;<span class="mark">U+202E</span>');
    expect(headers['content-security-policy']).toBe("default-src 'none'; style-src 'self'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    expect(headers['cache-control']).toBe('no-store');
  }
  const { body } = await get(`/change/${id}`);
  expect(body).toContain('access<span class="mark">U+202E</span>level');
  expect(body).toContain('Adds characters you cannot normally see');
});

test('the text of a withdrawn change is not shown as an empty file', async () => {
  const { id } = proposal('new\n');
  closePending(store, id, 'discarded');
  const { status, body } = await get(`/change/${id}`);
  expect(status).toBe(200);
  expect(body).toContain('is not kept');
  expect(body).not.toContain('An empty file');
});

test('an interrupted change can be given up from its page', async () => {
  const { id, file } = proposal('new\n');
  store.db.prepare("UPDATE changes SET status = 'applying' WHERE id = ?").run(id);
  rmSync(file);
  mkdirSync(`${path.dirname(file)}/.peekfile-${id}-0.tmp`);
  const { body } = await get(`/change/${id}`);
  await post(`/change/${id}/giveup`, formOf(body));
  expect(getChange(store, id).status).toBe('failed');
});

test('health answers a different value for every question', async () => {
  const answers = await Promise.all(['?a', '?b'].map(async (q) => (await get(`/health${q}`, { cookie: '' })).body));
  expect(answers).toEqual([identity(store, '?a'), identity(store, '?b')]);
  expect(answers[0]).not.toBe(answers[1]);
});

test('files that can run come first and are flagged', async () => {
  const { id } = propose(store, 'Two files', [
    { path: 'notes/plain.md', base_sha256: null, content: 'x\n' },
    { path: 'notes/setup.ps1', base_sha256: null, content: 'Remove-Item x\n' },
    { path: 'notes/.vscode/tasks.json', base_sha256: null, content: '{}\n' },
  ]);
  const { body } = await get(`/change/${id}`);
  expect(body).toMatch(/notes\/setup\.ps1<\/a>[^\n]*?can run code/);
  expect(body.match(/Read with care/g), 'only where a person has to look').toHaveLength(1);
  const at = (name: string) => body.indexOf(`href="#f${name}"`);
  expect([at('2'), at('1'), at('0')], 'most careful first').toEqual([at('2'), at('1'), at('0')].toSorted((a, b) => a - b));
});

test('unknown pages and ids', async () => {
  for (const url of ['/nope', '/change', '/change/zzz', '/change/000000000000', '/change/..%2f..', '/change/000000000000/delete', '/history/x']) {
    const { status, body } = await get(url);
    expect([404, 405], url).toContain(status);
    expect(body).toContain('<h1>');
  }
  expect((await request('DELETE', '/')).status).toBe(405);
});

test('history has pages, and the waiting list refreshes itself, slowly while there is something to read', async () => {
  for (const c of listWaiting(store)) store.db.prepare("UPDATE changes SET status = 'rejected', closed_at = 5 + ? WHERE id = ?").run(Date.now(), c.id);
  expect((await get('/')).body).toContain('http-equiv="refresh" content="3"');
  const { id } = proposal();
  expect((await get('/')).body).toContain('http-equiv="refresh" content="30"');
  expect((await get(`/change/${id}`)).body).not.toContain('http-equiv="refresh"');
  const add = store.db.prepare("INSERT INTO changes (id, title, status, created_at, closed_at) VALUES (?, 'x', 'rejected', ?, ?)");
  for (let i = 0; i < 60; i++) add.run(`old${i}`, Date.now(), Date.now() - 1000);
  const first = await get('/history');
  expect(first.body).toContain('href="/history?from=50">Older');
  const second = await get('/history?from=50');
  expect(second.body).toContain('Newer');
  expect(second.body).not.toContain('Older');
  expect((await get('/history?from=-3&from=x')).status).toBe(200);
  expect(getChange(store, id).status).toBe('pending');
});

test('the Apps page makes pairing codes and disconnects one app', async () => {
  const connect = async (id: string, name: string) => {
    await new Storage('Client', store.db).upsert(id, { client_id: id, client_name: name, redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
    await new Storage('Grant', store.db).upsert(`${id}-grant`, { clientId: id }, 3600);
    await new Storage('RefreshToken', store.db).upsert(`${id}-token`, { clientId: id, grantId: `${id}-grant`, iat: Math.floor(Date.now() / 1000) }, 3600);
  };
  expect((await get('/apps')).body).toMatch(/No chat website is connected[\s\S]*peekfile start/);
  setMeta(store, 'public_url', 'https://pc.example.ts.net');
  await connect('one', '<b>One');
  await connect('two', 'Two');
  const { body } = await get('/apps');
  expect(body).toContain('&lt;b&gt;One');
  expect(body).toContain('https://pc.example.ts.net/mcp');
  const token = /name="token" value="([^"]+)"/.exec(body)![1]!;

  expect((await post('/apps/pair', { token: 'x' })).status).toBe(403);
  expect((await post('/apps/pair', { token }, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await get('/apps/pair')).status).toBe(405);
  const code = /[A-Z2-9]{4}-[A-Z2-9]{4}/.exec((await post('/apps/pair', { token })).body)![0];
  expect(usePairingCode(store, code)).toBe(true);

  expect(await post('/apps/disconnect', { token, app: 'one' })).toMatchObject({ status: 303, headers: { location: '/apps' } });
  const after = (await get('/apps')).body;
  expect(after).not.toContain('One');
  expect(after).toContain('Two');
  expect((await post('/apps/disconnect', { token, app: 'one' })).status, 'twice is fine').toBe(303);
  expect((await post('/apps/other', { token })).status).toBe(405);
});

test('the first page also shows shared folders, chat websites and the latest decisions', async () => {
  const other = path.join(path.dirname(root), 'read-only & more');
  mkdirSync(other);
  shareFolder(store, other, 'plans', 'read');
  const { id } = proposal('new\n', '<b>Recent</b>');
  closePending(store, id, 'rejected');
  await new Storage('Client', store.db).upsert('home', { client_id: 'home', client_name: 'x', redirect_uris: ['https://chatgpt.com/cb'] });
  await new Storage('Grant', store.db).upsert('home-grant', { clientId: 'home' }, 3600);
  await new Storage('RefreshToken', store.db).upsert('home-token', { clientId: 'home', grantId: 'home-grant', iat: Math.floor(Date.now() / 1000) }, 3600);

  const { body } = await get('/');
  expect(body).toMatch(/<b>notes<\/b>[\s\S]*?Asks you before each change[\s\S]*?<b>plans<\/b>[\s\S]*?Read only/);
  expect(body).toContain('read-only &amp; more');
  expect(body).toContain('<b>chatgpt.com</b>');
  expect(body).toMatch(new RegExp(`href="/change/${id}">&lt;b&gt;Recent&lt;/b&gt;</a>[\\s\\S]*?Rejected`));
});

test('a change to several files starts with links to each of them', async () => {
  write(root, { 'one.md': 'old\n', 'two.js': 'old\n' });
  const { id } = propose(store, 'Two files', ['one.md', 'two.js'].map((name) => ({ path: `notes/${name}`, base_sha256: sha256('old\n'), content: 'new\n' })));
  const { body } = await get(`/change/${id}`);
  expect(body.indexOf('href="#f1">notes/two.js</a> <i>can run code</i>')).toBeLessThan(body.indexOf('href="#f0">notes/one.md'));
  expect(body).toContain('id="f0"');
  expect(body).toContain('id="f1"');
  expect((await get(`/change/${proposal().id}`)).body).not.toContain('href="#f0"');
});

test('automatic approval is switched on its folder page, and only from there', async () => {
  const token = /name="token" value="([^"]+)"/.exec((await get('/folder/notes')).body)![1]!;
  const isOn = () => Boolean(listFolders(store).find((f) => f.alias === 'notes')!.auto);
  expect((await post('/folder/notes/auto', { auto: 'on', token: 'x' })).status).toBe(403);
  expect((await post('/folder/notes/auto', { auto: 'on', token }, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await post('/folder/notes/auto', { auto: 'on', token }, { cookie: '' })).status).toBe(401);
  expect((await get('/folder/notes/auto?auto=on')).status).toBe(405);
  expect((await post('/folder/nope/auto', { auto: 'on', token })).status).toBe(404);
  expect(isOn()).toBe(false);

  expect(await post('/folder/notes/auto', { auto: 'on', token })).toMatchObject({ status: 303, headers: { location: '/' } });
  expect((await get('/')).body).toContain('Applies changes automatically');
  const { id, read } = proposal('new\n');
  await expect.poll(() => getChange(store, id).status, { timeout: 5000 }).toBe('applied');
  expect(read()).toBe('new\n');
  const { body } = await get(`/change/${id}`);
  expect(body).toContain('Applied automatically');
  expect(body).toContain('Undo this change');
  expect(body).not.toContain('class="note"');

  const held = propose(store, 'Scripts', [{ path: 'notes/package.json', base_sha256: null, content: '{}\n' }]).id;
  await expect.poll(() => getChange(store, held).note, { timeout: 5000 }).toContain('Not applied automatically');
  expect((await get('/')).body).toContain('<div class="why">Not applied automatically. notes/package.json: Can make other tools');
  await post('/folder/notes/auto', { auto: 'off', token });
  expect(isOn()).toBe(false);
});

test('a read-only folder has no automatic approval to choose', async () => {
  const { status, body } = await get('/folder/plans');
  expect(status).toBe(200);
  expect(body).toContain('--propose');
  expect(body).not.toContain('<form class="settings"');
  for (const url of ['/folder', '/folder/', '/folder/nope', '/folder/notes/x']) expect((await get(url)).status, url).toBe(404);
});

test('the theme is kept in a cookie and leads back to the same page', async () => {
  const pick = (theme: string, referer: string) => post('/theme', { theme }, { referer });
  const dark = await pick('dark', `${origin}/history?from=50`);
  expect(dark).toMatchObject({ status: 303, headers: { location: '/history' } });
  const chosen = String(dark.headers['set-cookie']).split(';')[0]!;
  expect((await get('/style.css', { cookie: chosen })).body).toMatch(/:root \{ color-scheme: dark;[^}]*\}$/);
  expect((await get('/style.css', { cookie: '' })).body).not.toMatch(/color-scheme: dark; --in/);
  expect((await get('/style.css', { cookie: 'peekfile_theme=constructor' })).body).not.toContain('function');
  for (const [from, to] of [[`${origin}/change/0123456789ab/approve`, '/change/0123456789ab'], [`${origin}/folder/notes`, '/folder/notes'], ['https://evil.example//evil.example', '/'], ['nonsense', '/'], [`${origin}/login?key=x`, '/']] as const)
    expect((await pick('light', from)).headers.location, from).toBe(to);
  expect((await pick('neon', origin)).status).toBe(400);
  expect((await post('/theme', { theme: 'dark' }, { origin: 'https://evil.example' })).status).toBe(403);
});
