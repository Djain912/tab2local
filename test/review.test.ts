import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { Storage } from '../src/auth/storage.ts';
import { approve } from '../src/core/apply.ts';
import { startLink, stopLink } from '../src/core/auto.ts';
import { changeFiles, changeHash, closePending, getChange, listWaiting, propose } from '../src/core/changes.ts';
import { usePairingCode } from '../src/auth/pairing.ts';
import { accessOf, isPaused, listFolders, shareFolder, unshareFolder } from '../src/core/folders.ts';
import { saveOutput, startRun } from '../src/core/runs.ts';
import { openStore, setMeta, type Store } from '../src/core/store.ts';
import { sha256 } from '../src/core/text.ts';
import { createLogin, identity, startReview } from '../src/http/review.ts';
import { readForm } from '../src/http/web.ts';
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
  expect((await get('/', { cookie: 'tab2local=9999999999999.' + 'a'.repeat(64) })).status).toBe(401);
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
  const session = (expires: number) => `tab2local=${expires}.${createHmac('sha256', secret).update(`session:${expires}`).digest('hex')}`;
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
  expect((await post(`/change/${id}/approve`, { ...form, junk: 'x'.repeat(20_000) })).status).toBe(413);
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
  mkdirSync(`${path.dirname(file)}/.tab2local-${id}-0.tmp`);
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
  expect((await get('/')).body).toContain('http-equiv="refresh" content="10"');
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

test('the AI apps page makes pairing codes and disconnects one app', async () => {
  const connect = async (id: string, name: string) => {
    await new Storage('Client', store.db).upsert(id, { client_id: id, client_name: name, redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
    await new Storage('Grant', store.db).upsert(`${id}-grant`, { clientId: id }, 3600);
    await new Storage('RefreshToken', store.db).upsert(`${id}-token`, { clientId: id, grantId: `${id}-grant`, iat: Math.floor(Date.now() / 1000) }, 3600);
  };
  expect((await get('/apps')).body).toMatch(/No chat website is connected[\s\S]*tab2local start/);
  setMeta(store, 'public_url', 'https://pc.example.ts.net');
  await connect('one', '<b>One');
  await connect('two', 'Two');
  const { body } = await get('/apps');
  expect(body).toContain('&lt;b&gt;One');
  expect(body).toContain('<span class="title">Claude</span>');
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

describe('two projects and several AIs', () => {
  let app: string;
  const add = (title: string, by: string, ...paths: string[]) => propose(store, title, paths.map((file) => ({ path: file, base_sha256: null, content: 'x\n' })), by).id;
  const applied = (id: string) => (approve(store, id, changeHash(changeFiles(store, id))), id);
  /** The part of the first page that belongs to one project. */
  const block = (body: string, name: string) => body.split('<section class="card">').find((part) => part.includes(`<h2><a href="/folder/${name}">`)) ?? '';

  beforeAll(() => {
    app = path.join(path.dirname(root), 'app & more');
    mkdirSync(app);
    const plans = path.join(path.dirname(root), 'plans');
    mkdirSync(plans);
    shareFolder(store, app, 'app', 'propose');
    shareFolder(store, plans, 'plans', 'read');
    for (const { id } of listWaiting(store)) closePending(store, id, 'discarded');
  });
  // Or the changes of later tests would join these sessions.
  afterAll(() => void store.db.exec("UPDATE changes SET client = 'earlier'"));

  test('an AI without a logo gets two letters, whatever it calls itself', async () => {
    const ids = ['ai at constructor', 'ai at tool.example: claude', 'chat: "#ai-claude"/>', 'ai'].map((client, i) => add(`Name ${i}`, client, `notes/n${i}.md`));
    const { body } = await get('/');
    expect([...body.matchAll(/<span class="ai"[^>]*>(.*?)<\/span>/g)].map(([, mark]) => mark)).toEqual(['co', 'cl', '&quot;#', 'An']);
    expect(body).not.toContain('<symbol');
    for (const id of ids) closePending(store, id, 'discarded');
  });

  test('each project shows only its own changes, and who made them', async () => {
    const inNotes = add('<b>For notes</b>', 'ai at claude.ai', 'notes/p1.md');
    const inApp = add('For app', 'ai at chatgpt.com', 'app/src/p1.ts');
    const inBoth = add('For both', 'ai: claude-code', 'app/p2.ts', 'notes/p2.md');
    const home = (await get('/')).body;
    expect(home).toContain('<h1>3 changes wait for you</h1>');
    expect(block(home, 'notes')).toMatch(new RegExp(`/change/${inNotes}">&lt;b&gt;For notes&lt;/b&gt;</a><div class="path">p1\\.md[\\s\\S]*?<b>Claude</b>`));
    expect(block(home, 'notes')).not.toContain('For app');
    expect(block(home, 'app')).toMatch(/For app<\/a><div class="path">src\/p1\.ts[\s\S]*?<b>ChatGPT<\/b>/);
    expect(block(home, 'app')).toMatch(/For both<\/a><div class="path">p2\.ts <i>new<\/i> <i>also changes notes<\/i>[\s\S]*?<b>Claude Code<\/b>/);
    expect(home).toMatch(/Other projects[\s\S]*href="\/folder\/plans"><span class="to">plans<\/span><\/a>[\s\S]*No changes yet[\s\S]*Read only/);

    expect(home, 'the menu').toMatch(/href="\/folder\/app">.*<span>app<\/span> <b>2<span class="sr"> waiting<\/span><\/b><\/a>\n.*<span>notes<\/span> <b>2<.*\n.*<span>plans<\/span><\/a>/);
    expect(block(home, 'notes')).toContain('<span class="ai claude" aria-hidden="true"><svg><use href="#ai-claude"/></svg></span>');
    expect(home.match(/<symbol id="ai-\w+"/g), 'each logo once, and only those in use').toEqual(['<symbol id="ai-claude"', '<symbol id="ai-chatgpt"']);

    applied(inNotes);
    applied(inApp);
    closePending(store, inBoth, 'rejected');
    const notes = (await get('/folder/notes')).body;
    expect(notes).toContain('Nothing is waiting in this project<');
    expect(notes).toMatch(new RegExp(`/change/${inNotes}"[\\s\\S]*?<b>Claude</b> <span><strong class="applied">Applied`));
    expect(notes).toContain('For both');
    expect(notes).not.toContain('For app');
    expect((await get('/folder/app')).body).not.toContain('For notes');
    expect((await get('/history')).body).toMatch(/<b>app<\/b>\/p2\.ts[\s\S]*<b>app<\/b>\/src\/p1\.ts[\s\S]*<b>notes<\/b>\/p1\.md/);
    const change = (await get(`/change/${inApp}`)).body;
    expect(change).toContain('<p class="crumb"><a href="/folder/app">app</a></p>');
    expect(change).toContain('Proposed by <b>ChatGPT</b>. <strong class="applied">Applied</strong>');
  });

  test('a list shows the first changed lines of the file it names, escaped and cut', async () => {
    const before = ['keep', ...Array.from({ length: 6 }, (_, i) => `old ${i}`), 'keep', ''].join('\n');
    write(root, { 'peek.html': before });
    const after = before.replace(/old/g, 'new').replace('new 1', `<b>\u200b${'x'.repeat(5000)}`).replace(/keep\n$/, 'last\n');
    const id = propose(store, 'Peek', [{ path: 'app/peek.ts', base_sha256: null, content: 'only in app\n' }, { path: 'notes/peek.html', base_sha256: sha256(before), content: after }], 'ai at claude.ai').id;
    /** What the list shows of each line, without the numbers that the styles leave out. */
    const peek = (body: string) => [...(/<div class="peek">.*?<\/div>/s.exec(body)?.[0] ?? '').matchAll(/<td class="sign">(.)<\/td><td class="code">(.*?)<\/td>/gs)].map(([, sign, text]) => sign + text!.replace(/<\/?(ins|del)>/g, ''));
    const home = (await get('/')).body;
    expect(peek(block(home, 'notes'))).toEqual(['−old 0', '−old 1', '+new 0', `+&lt;b&gt;<span class="mark">U+200B</span>${'x'.repeat(196)}…`]);
    expect(block(home, 'notes')).not.toContain('only in app');
    expect(peek(block(home, 'app'))).toEqual(['+only in app']);
    expect(peek((await get('/folder/notes')).body)).toHaveLength(4);
    closePending(store, id, 'rejected');
    expect(peek((await get('/')).body.split('Latest change')[1]!), 'what was decided last, when nothing waits').toEqual(['+only in app']);
    const gone = add('Withdrawn', 'ai at claude.ai', 'notes/gone.md');
    closePending(store, gone, 'discarded');
    expect((await get('/')).body).toMatch(/Latest change[\s\S]*Withdrawn/);
    expect((await get('/')).body).not.toContain('class="peek"');
  });

  test('undoing together stays inside one project', async () => {
    const by = 'ai at grok.com';
    const first = applied(add('One', by, 'app/u1.ts'));
    applied(add('Elsewhere', by, 'notes/u2.md'));
    applied(add('Two', by, 'app/u3.ts'));
    const { session } = getChange(store, first);
    expect((await get('/folder/app')).body).toContain(`<a href="/session/${session}">Undo the last 2 by Grok</a>`);
    const { body } = await get(`/session/${session}`);
    expect(body).not.toContain('Elsewhere');
    expect((await post(`/session/${session}/undo`, hiddenOf(body))).status).toBe(303);
    expect([existsSync(path.join(app, 'u1.ts')), existsSync(path.join(app, 'u3.ts')), existsSync(path.join(root, 'u2.md'))]).toEqual([false, false, true]);
  });

  test('a project has pages, and one that is no longer shared keeps what waits in sight', async () => {
    const insert = store.db.prepare("INSERT INTO changes (id, title, status, created_at, closed_at, client) VALUES (?, 'x', 'rejected', ?, ?, 'ai at claude.ai')");
    const file = store.db.prepare("INSERT INTO change_files (change_id, n, path, root, new, added, removed) VALUES (?, 0, 'app/x', ?, x'', 1, 0)");
    for (let i = 0; i < 60; i++) {
      insert.run(`app${i}`, Date.now(), Date.now() - 5000);
      file.run(`app${i}`, app);
    }
    expect((await get('/folder/app')).body).toContain('href="/folder/app?from=50">Older');
    const second = (await get('/folder/app?from=50')).body;
    expect(second).toContain('href="/folder/app">Newer');
    expect(second).not.toContain('Waiting for you');
    const next = add('Next of app', 'ai at claude.ai', 'app/n.ts');
    const before = add('Older, but of notes', 'ai at claude.ai', 'notes/n.md');
    store.db.prepare('UPDATE changes SET created_at = created_at - 1000 WHERE id = ?').run(before);
    const done = applied(add('Done', 'ai at claude.ai', 'app/done.ts'));
    expect((await get(`/change/${done}`)).body, 'stay in this project').toContain(`href="/change/${next}">Review the next one (2 waiting)`);

    unshareFolder(store, 'app');
    const home = (await get('/')).body;
    expect(home).toMatch(/<h2>No longer shared<\/h2>[\s\S]*?Next of app<\/a><div class="path"><b>app<\/b>\/n\.ts/);
    expect((await get(`/change/${next}`)).body).toContain('<p class="crumb">app</p>');
    for (const id of [next, before]) closePending(store, id, 'discarded');
  });
});

test('every AI is cut off and let back in with one button', async () => {
  const { token } = hiddenOf((await get('/folder/notes')).body);
  const press = (paused: string, headers = {}) => post('/pause', { token: token!, paused }, { referer: `${origin}/folder/notes/settings`, ...headers });
  expect((await press('yes', { origin: 'https://evil.example' })).status).toBe(403);
  expect((await press('yes', { cookie: '' })).status).toBe(401);
  expect((await post('/pause', { token: 'x', paused: 'yes' })).status).toBe(403);
  expect((await get('/pause?paused=yes')).status).toBe(405);
  expect((await press('maybe')).status).toBe(400);
  expect(isPaused(store)).toBe(false);
  expect((await get('/')).body).toContain('Pause all AI');

  expect(await press('yes')).toMatchObject({ status: 303, headers: { location: '/folder/notes/settings' } });
  expect(isPaused(store)).toBe(true);
  for (const url of ['/', '/folder/notes', '/apps', '/history']) expect((await get(url)).body, url).toMatch(/<strong>Paused\.<\/strong>[\s\S]*>Resume<\/button>/);
  expect((await press('no')).status).toBe(303);
  expect(isPaused(store)).toBe(false);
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

test('automatic approval is switched in the settings of a project, and only from there', async () => {
  const token = /name="token" value="([^"]+)"/.exec((await get('/folder/notes/settings')).body)![1]!;
  const isOn = () => Boolean(listFolders(store).find((f) => f.alias === 'notes')!.auto);
  expect((await post('/folder/notes/access', { access: 'auto', token: 'x' })).status).toBe(403);
  expect((await post('/folder/notes/access', { access: 'auto', token }, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await post('/folder/notes/access', { access: 'auto', token }, { cookie: '' })).status).toBe(401);
  expect((await get('/folder/notes/access?access=auto')).status).toBe(405);
  expect((await post('/folder/nope/access', { access: 'auto', token })).status).toBe(404);
  expect(isOn()).toBe(false);

  expect(await post('/folder/notes/access', { access: 'auto', token })).toMatchObject({ status: 303, headers: { location: '/folder/notes' } });
  expect((await get('/folder/notes')).body).toContain('Applies changes automatically');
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
  await post('/folder/notes/access', { access: 'ask', token });
  expect(isOn()).toBe(false);
});

test('what the AI may do is changed in the settings, step by step', async () => {
  const { body } = await get('/folder/plans/settings');
  expect(body).toMatch(/value="read" checked/);
  const token = /name="token" value="([^"]+)"/.exec(body)![1]!;
  const access = () => accessOf(listFolders(store).find((f) => f.alias === 'plans')!);
  for (const next of ['auto', 'ask', 'read', 'ask', 'read'] as const) {
    expect((await post('/folder/plans/access', { access: next, token })).status).toBe(303);
    expect(access()).toBe(next);
  }
  expect((await post('/folder/plans/access', { access: 'all', token })).status).toBe(400);
  expect((await post('/folder/plans/access', { token })).status).toBe(400);
  expect(access()).toBe('read');
  for (const url of ['/folder', '/folder/', '/folder/nope', '/folder/nope/settings', '/folder/notes/x', '/folder/notes/settings/x']) expect((await get(url)).status, url).toBe(404);
});

test('a folder is picked, shared and removed on the page', async () => {
  const base = path.dirname(root);
  write(base, { 'Projects/web shop & co/a.txt': 'x', 'Projects/.hidden/a.txt': 'x', 'Projects/note.txt': 'x' });
  const at = (dir: string) => `/share?at=${encodeURIComponent(dir)}`;
  const { body } = await get(at(path.join(base, 'Projects')));
  const links = body.replace(/<svg.*?<\/svg>/g, '');
  expect(links).toContain(`<a href="${at(path.join(base, 'Projects', 'web shop & co'))}">web shop &amp; co</a>`);
  expect(links).toContain(`<a href="${at(base)}">Up one folder</a>`);
  expect(body).not.toMatch(/\.hidden|note\.txt/);
  expect((await get(at(base))).body, 'the parent of shared folders').toMatch(/<i>shared<\/i>/);
  expect((await get(at(root))).body).toContain('already shared as <a href="/folder/notes">');

  const token = /name="token" value="([^"]+)"/.exec(body)![1]!;
  const dir = path.join(base, 'Projects', 'web shop & co');
  const shared = () => listFolders(store).find((f) => f.path === dir);
  for (const [form, headers, status] of [[{ token: 'x' }, {}, 403], [{ token }, { origin: 'https://evil.example' }, 403], [{ token }, { cookie: '' }, 401]] as const)
    expect((await post('/share/add', { path: dir, access: 'ask', ...form }, headers)).status).toBe(status);
  expect((await get('/share/add')).status).toBe(405);
  const refused = await post('/share/add', { path: dir, name: 'No <good> name', access: 'ask', token });
  expect(refused).toMatchObject({ status: 400, body: expect.stringContaining('&quot;no &lt;good&gt; name&quot; cannot be used as a name') });
  expect(shared()).toBeUndefined();

  expect(await post('/share/add', { path: `"${dir}"`, name: '', access: 'ask', token })).toMatchObject({ status: 303, headers: { location: '/' } });
  expect(shared()).toMatchObject({ alias: 'web-shop-co', mode: 'propose', auto: 0 });
  // A stale page cannot leave more rights than it shows.
  await post('/folder/web-shop-co/access', { access: 'auto', token });
  await post('/share/add', { path: dir, access: 'read', token });
  expect(shared()).toMatchObject({ mode: 'read', auto: 0 });
  await post('/share/add', { path: dir, access: 'auto', token });
  expect(shared(), 'automatic needs its own page').toMatchObject({ mode: 'read' });
  expect((await post('/folder/web-shop-co/unshare', { token: 'x' })).status).toBe(403);
  expect((await post('/folder/web-shop-co/unshare', { token })).headers.location).toBe('/');
  expect(shared()).toBeUndefined();
  expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('x');
});

test('the folder page says why a place cannot be shared, and never contacts another computer', async () => {
  const home = await get('/share');
  expect(home.status).toBe(200);
  expect(home.body).toContain('is too broad');
  expect(home.body).not.toContain('Share this folder');
  for (const bad of ['\\\\evil.example\\share', '//evil.example/share', '"\\\\evil.example\\share"', '\\\\?\\UNC\\evil.example\\share', '\\\\.\\pipe\\x']) {
    const start = Date.now();
    const answer = await get(`/share?at=${encodeURIComponent(bad)}`);
    expect(answer, bad).toMatchObject({ status: 400, body: expect.stringMatching(/Network folders|whole path|There is no folder/) });
    expect(Date.now() - start, 'no lookup of that name').toBeLessThan(1000);
  }
  for (const bad of ['projects', '../x', path.join(root, 'nope'), path.join(root, 'nope\0')]) expect((await get(`/share?at=${encodeURIComponent(bad)}`)).status, bad).toBe(400);
});

test('test results are listed in the settings and can be deleted', async () => {
  const folder = listFolders(store).find((f) => f.alias === 'notes')!;
  const id = startRun(store, folder, 'npm test -- <x>');
  saveOutput(store, id, folder, 'out\n', 2);
  const { body } = await get('/folder/notes/settings');
  expect(body).toContain('npm test -- &lt;x&gt;');
  expect(body).toContain('Failed with exit code 2');
  await post('/folder/notes/forget', { token: /name="token" value="([^"]+)"/.exec(body)![1]! });
  expect((await get('/folder/notes/settings')).body).toContain('tab2local run npm test');
});

test('the theme is kept in a cookie and leads back to the same page', async () => {
  const pick = (theme: string, referer: string) => post('/theme', { theme }, { referer });
  const dark = await pick('dark', `${origin}/history?from=50`);
  expect(dark).toMatchObject({ status: 303, headers: { location: '/history' } });
  const chosen = String(dark.headers['set-cookie']).split(';')[0]!;
  expect((await get('/style.css', { cookie: chosen })).body).toMatch(/:root \{ color-scheme: dark;[^}]*\}$/);
  const first = (await get('/style.css', { cookie: '' })).body;
  expect(first, 'light until the user picks dark').toMatch(/:root \{\s*color-scheme: light;/);
  expect(first).not.toMatch(/color-scheme: dark; --in|prefers-color-scheme/);
  expect((await get('/style.css', { cookie: 'tab2local_theme=constructor' })).body).not.toContain('function');
  for (const [from, to] of [[`${origin}/change/0123456789ab/approve`, '/change/0123456789ab'], [`${origin}/folder/notes`, '/folder/notes'], ['https://evil.example//evil.example', '/'], ['nonsense', '/'], [`${origin}/login?key=x`, '/']] as const)
    expect((await pick('light', from)).headers.location, from).toBe(to);
  expect((await pick('neon', origin)).status).toBe(400);
  expect((await post('/theme', { theme: 'dark' }, { origin: 'https://evil.example' })).status).toBe(403);
});

test('a character of a form that arrives in two pieces stays whole', async () => {
  const body = Buffer.from('message=नमस्ते 😀');
  for (let cut = 1; cut < body.length; cut++) {
    const req = new Readable({ read() {} });
    for (const part of [body.subarray(0, cut), body.subarray(cut), null]) req.push(part);
    expect((await readForm(req as never)).get('message')).toBe('नमस्ते 😀');
  }
});

test('a rejection can carry a message, and Enter in it cannot approve', async () => {
  const { id, read } = proposal();
  const page = (await get(`/change/${id}`)).body;
  expect(page).toMatch(/<textarea name="message"/);
  expect(page).not.toMatch(/<input(?![^>]*type="hidden")/);
  await post(`/change/${id}/reject`, { ...formOf(page), message: '  Use the <old>\r\nfunction  ' });
  expect(getChange(store, id)).toMatchObject({ status: 'rejected', note: 'Use the <old> function' });
  expect(read()).toBe('old\n');
  expect((await get(`/change/${id}`)).body).toContain('You wrote: “Use the &lt;old&gt; function” The chat does not get this by itself.');
  expect((await get('/history')).body).toContain('You wrote: Use the &lt;old&gt; function');
  const long = proposal();
  expect((await post(`/change/${long.id}/reject`, { ...formOf((await get(`/change/${long.id}`)).body), message: '\u20ac'.repeat(1500) })).status).toBe(303);
  expect(getChange(store, long.id).note).toHaveLength(1000);
});

test('asks about a new file whose name looks like a typing mistake', async () => {
  write(root, { 'test.md': 'x', 'src/cart.js': 'x', 'page1.md': 'x', '.env': 'KEY=1' });
  const pageOf = async (...names: string[]) => {
    const { id } = propose(store, 'New', names.map((name) => ({ path: `notes/${name}`, base_sha256: null, content: 'x\n' })));
    const { body } = await get(`/change/${id}`);
    closePending(store, id, 'rejected');
    expect((await get(`/change/${id}`)).body, 'only while it waits').not.toContain('there is already');
    return body;
  };
  for (const [name, meant] of [['test.d', 'test.md'], ['tset.md', 'test.md'], ['Tests.md', 'test.md'], ['scr/new.js', 'src/'], ['srcs/a/b.js', 'src/'], ['src/car.js', 'src/cart.js']] as const) {
    const body = await pageOf(name);
    expect(body, name).toContain(`This makes a new ${meant.endsWith('/') ? 'folder' : 'file'}, but there is already <code>notes/${meant}</code>`);
    expect(body).toContain('Approve');
  }
  for (const name of ['rest.md', 'page11.md', 'page.md', 'test.txt', 'env', 'src/test.d', 'other/test.md']) expect(await pageOf(name), name).not.toContain('there is already');
  expect(await pageOf('good.md', 'test.d')).toMatch(/Read with care/);
});

test('a chat without a connector gets the message as a text to copy', async () => {
  const reject = async (client: string) => {
    const { id } = propose(store, 'Add <oil>', [{ path: 'notes/oil.md', base_sha256: null, content: 'oil\n' }], client);
    closePending(store, id, 'rejected', 'In "capitals" & bold');
    return (await get(`/change/${id}`)).body;
  };
  const text = '<pre class="copy" tabindex="0">I rejected your change “Add &lt;oil&gt;”, and nothing was written:\n\nIn &quot;capitals&quot; &amp; bold\n\nCorrect it';
  const ended = await reject('chat at chat.qwen.ai');
  expect(ended).toContain(text);
  expect(ended).toContain('The reading link has ended, so <a href="/folder/notes/link">');
  expect(ended).not.toContain('read my message');
  startLink(store, 'notes');
  expect(await reject('chat: Some chat')).toMatch(/Then press Copy on its new answer[\s\S]*I rejected your change/);
  stopLink(store, 'notes');
  const connected = await reject('ai at callback.mistral.ai');
  expect(connected).toContain('read my message');
  expect(connected).not.toContain('Send this to the chat');
});

test('changed words are marked, and still escaped', async () => {
  write(root, { 'w.html': '<p>size two\n' });
  const { id } = propose(store, 'Words', [{ path: 'notes/w.html', base_sha256: sha256('<p>size two\n'), content: '<p>size &\u200b<\n' }]);
  const { body } = await get(`/change/${id}`);
  expect(body).toContain('&lt;p&gt;size <del>two</del></td>');
  expect(body).toContain('&lt;p&gt;size <ins>&amp;<span class="mark">U+200B</span>&lt;</ins></td>');
  closePending(store, id, 'discarded');
});

test('a whole session is undone at once, and what cannot be undone is named', async () => {
  const file = (name: string) => readFileSync(path.join(root, name), 'utf8');
  write(root, { 's1.txt': 'one\n', 's2.txt': 'two\n' });
  const step = (name: string, from: string, to: string, by = 'ai at claude.ai') => {
    const { id } = propose(store, `${name} ${to.trim()}`, [{ path: `notes/${name}`, base_sha256: from ? sha256(from) : null, content: to }], by);
    approve(store, id, changeHash(changeFiles(store, id)));
    return id;
  };
  const first = step('s1.txt', 'one\n', 'ONE\n');
  step('s1.txt', 'ONE\n', 'ONE!\n');
  step('s2.txt', 'two\n', 'TWO\n');
  step('s3.txt', '', 'new\n');
  const other = step('s4.txt', '', 'x\n', 'ai at chatgpt.com');
  const waiting = propose(store, 'Waits', [{ path: 'notes/s5.txt', base_sha256: null, content: 'x\n' }], 'ai at claude.ai').id;
  const { session } = getChange(store, first);
  expect([first, getChange(store, waiting).session]).toEqual([session, session]);
  expect(getChange(store, other).session).toBe(other);

  expect((await get('/history')).body).toContain('<b>Claude</b>');
  expect((await get(`/change/${first}`)).body).toContain(`<a href="/session/${session}">Undo 4 changes by Claude</a>`);
  expect((await get(`/change/${other}`)).body).not.toContain('/session/');
  const { body } = await get(`/session/${session}`);
  expect(body).toContain('Undo 4 changes</button>');
  expect(body).toContain('1 change that waits for you is not touched');
  const token = /name="token" value="([^"]+)"/.exec(body)![1]!;
  expect((await post(`/session/${session}/undo`, { token: 'x' })).status).toBe(403);
  expect((await post(`/session/${session}/undo`, { token }, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await get(`/session/${session}/undo`)).status).toBe(405);
  expect(file('s1.txt')).toBe('ONE!\n');

  // Work that came after a change is never overwritten.
  write(root, { 's2.txt': 'my own work\n' });
  const result = await post(`/session/${session}/undo`, hiddenOf(body));
  expect(result).toMatchObject({ status: 409, body: expect.stringContaining('“s2.txt TWO” is not undone: notes/s2.txt was changed after this was applied') });
  expect([file('s1.txt'), file('s2.txt'), file('s4.txt')]).toEqual(['one\n', 'my own work\n', 'x\n']);
  expect(existsSync(path.join(root, 's3.txt'))).toBe(false);
  expect(getChange(store, waiting).status).toBe('pending');
  write(root, { 's2.txt': 'TWO\n' });
  expect((await post(`/session/${session}/undo`, hiddenOf(result.body))).headers.location).toBe(`/session/${session}`);
  expect(file('s2.txt')).toBe('two\n');
  expect((await get(`/session/${session}`)).body).toContain('Nothing here can be undone');
  expect((await get('/session/0123456789ab')).status).toBe(404);
  closePending(store, waiting, 'discarded');
});

test('a pause of an hour starts a new session', () => {
  const make = () => propose(store, 'x', [{ path: `notes/p${n++}.txt`, base_sha256: null, content: 'x\n' }], 'ai at pause.example').id;
  const [a, b] = [make(), make()];
  store.db.prepare("UPDATE changes SET created_at = created_at - 3700000 WHERE client = 'ai at pause.example'").run();
  const c = make();
  expect([a, b, c].map((id) => getChange(store, id).session)).toEqual([a, a, c]);
  for (const id of [a, b, c]) closePending(store, id, 'discarded');
});

/** Every hidden field of a page's own form, as a browser sends them. */
const hiddenOf = (body: string) => Object.fromEntries(Array.from(body.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g), (m) => [m[1]!, m[2]!]));

describe('undoing a session', () => {
  const by = 'ai at undo.example';
  const edit = (title: string, files: Record<string, [from: string | null, to: string]>) => {
    const { id } = propose(store, title, Object.entries(files).map(([name, [from, to]]) => ({ path: `notes/${name}`, base_sha256: from === null ? null : sha256(from), content: to })), by);
    approve(store, id, changeHash(changeFiles(store, id)));
    return id;
  };
  const read = (name: string) => readFileSync(path.join(root, name), 'utf8');
  const open = async (id: string) => {
    const url = `/session/${getChange(store, id).session}`;
    return { url, form: hiddenOf((await get(url)).body) };
  };
  beforeEach(() => void store.db.prepare("UPDATE changes SET client = 'earlier' WHERE client = ?").run(by));

  test('covers only what the page listed', async () => {
    const first = edit('first', { 'u1.txt': [null, '1\n'] });
    edit('second', { 'u2.txt': [null, '2\n'] });
    const { url, form } = await open(first);
    const late = edit('late', { 'u3.txt': [null, '3\n'] });
    expect((await post(url + '/undo', form)).status).toBe(303);
    expect([getChange(store, first).status, getChange(store, late).status]).toEqual(['undone', 'applied']);
    expect(read('u3.txt')).toBe('3\n');
  });

  test('says why an older change stays, and does not blame the user for it', async () => {
    const first = edit('first', { 'v1.txt': [null, 'one\n'] });
    edit('second', { 'v1.txt': ['one\n', 'two\n'], 'v2.txt': [null, 'x\n'] });
    write(root, { 'v2.txt': 'my own\n' });
    const { url, form } = await open(first);
    const { status, body } = await post(url + '/undo', form);
    expect(status).toBe(409);
    expect(body).toContain('“second” is not undone: notes/v2.txt was changed after this was applied');
    expect(body).toContain('“first” is not undone: “second” changed the same file later and stays');
    expect([read('v1.txt'), read('v2.txt')]).toEqual(['two\n', 'my own\n']);
  });

  test.runIf(process.platform === 'win32')('a locked file holds up nothing else, and is reported as it is', async () => {
    const first = edit('first', { 'w1.txt': [null, 'one\n'] });
    edit('second', { 'w2.txt': [null, 'two\n'] });
    edit('third', { 'w3.txt': [null, 'three\n'] });
    const { url, form } = await open(first);
    const lock = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${path.join(root, 'w3.txt').replaceAll("'", "''")}', 'Open', 'Read', 'Read'); 'locked'; Start-Sleep 60`]);
    await once(lock.stdout, 'data');
    const start = Date.now();
    const { status, body } = await post(url + '/undo', form);
    expect(Date.now() - start).toBeLessThan(5000);
    lock.kill();
    await once(lock, 'exit');
    expect(status).toBe(409);
    expect(body).toMatch(/“third” is not undone/);
    expect(body.match(/role="alert"/g)).toHaveLength(1);
    expect([existsSync(path.join(root, 'w1.txt')), existsSync(path.join(root, 'w2.txt')), existsSync(path.join(root, 'w3.txt'))]).toEqual([false, false, true]);
  }, 30_000);
});

test('a folder with characters that cannot be seen is shared, and a refused name keeps what was chosen', async () => {
  for (const name of ['my\u00a0project', '\u3000japan', 'family \u{1F468}\u200d\u{1F469}', 'soft\u00adhyphen', "it's & co"]) {
    const dir = path.join(path.dirname(root), 'odd', name);
    mkdirSync(dir, { recursive: true });
    const page = await get(`/share?at=${encodeURIComponent(dir)}`);
    const form = Object.fromEntries(Object.entries(hiddenOf(page.body)).map(([k, v]) => [k, v.replaceAll('&#39;', "'").replaceAll('&amp;', '&')]));
    expect(form.path, name).toBe(dir);
    const refused = await post('/share/add', { ...form, access: 'read', name: 'my project' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatch(/value="read" checked/);
    expect(refused.body).toMatch(/name="name" value="my project"/);
    expect((await post('/share/add', { ...form, access: 'read', name: 'odd' })).status, name).toBe(303);
    expect(listFolders(store).find((f) => f.alias === 'odd')).toMatchObject({ path: dir, mode: 'read' });
    unshareFolder(store, 'odd');
  }
});

test('a change says where its folder is when the name now belongs to another one', async () => {
  const { id } = proposal('new\n');
  const other = path.join(path.dirname(root), 'other-notes');
  mkdirSync(other);
  expect((await get(`/change/${id}`)).body).not.toContain('was proposed');
  unshareFolder(store, 'notes');
  shareFolder(store, other, 'notes', 'propose');
  const { body } = await get(`/change/${id}`);
  expect(body).toContain('“notes” was another folder when this was proposed');
  expect(body.replace(/<wbr>/g, '')).toContain(root);
  unshareFolder(store, 'notes');
  shareFolder(store, root, 'notes', 'propose');
  closePending(store, id, 'discarded');
});
