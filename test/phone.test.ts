import { mkdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getChange, listWaiting, propose } from '../src/core/changes.ts';
import { setAccess, setAuto } from '../src/core/auto.ts';
import { accessOf, isPaused, listFolders, shareFolder } from '../src/core/folders.ts';
import { createPin, forgetPhone, getPhone } from '../src/core/phone.ts';
import { openStore, type Store } from '../src/core/store.ts';
import { sha256 } from '../src/core/text.ts';
import { createLogin, startReview } from '../src/http/review.ts';
import { createServer } from '../src/mcp/server.ts';
import { tempDir, write } from './helpers.ts';

const HOST = 'my-pc.example.ts.net:8443';
const URL_ = `https://${HOST}`;
let store: Store;
let server: http.Server;
let local: string;
let root: string;
let pin: string;

beforeEach(async () => {
  const base = tempDir();
  root = path.join(base, 'work');
  mkdirSync(root);
  store = openStore(path.join(base, 'data'));
  shareFolder(store, root, 'notes', 'propose');
  ({ server, origin: local } = await startReview(store, 0));
  pin = createPin(store, URL_);
});
afterEach(() => {
  vi.useRealTimers();
  server.closeAllConnections();
  server.close();
  store.db.close();
});

/** What Tailscale Serve sends for a device of `me@example.com`. */
const FROM_PHONE = { host: HOST, origin: URL_, 'tailscale-user-login': 'me@example.com', 'x-forwarded-for': '100.64.0.2', 'x-forwarded-proto': 'https', 'x-forwarded-host': HOST };
type Headers = Record<string, string | undefined>;
function ask(url: string, form?: Record<string, string>, headers: Headers = {}) {
  const all = Object.fromEntries(Object.entries({ ...FROM_PHONE, ...headers }).filter((e): e is [string, string] => e[1] !== undefined));
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request(local + url, { method: form ? 'POST' : 'GET', headers: all }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject).end(form && new URLSearchParams(form).toString());
  });
}
const cookieOf = (answer: { headers: http.IncomingHttpHeaders }) => String(answer.headers['set-cookie']).split(';')[0]!;
const signIn = async (typed = pin, to = '/') => ask('/pin', { pin: typed, to });
const wrongPin = () => (pin === '000000' ? '000001' : '000000');

function proposal() {
  write(root, { 'a.txt': 'old\n' });
  return propose(store, 'A change', [{ path: 'notes/a.txt', base_sha256: sha256('old\n'), content: 'new\n' }]).id;
}

describe('the review page on the phone', () => {
  test('opens a link from the chat, asks for the PIN once, and approves', async () => {
    const id = proposal();
    const first = await ask(`/change/${id}`);
    expect(first.status).toBe(401);
    expect(first.body).not.toContain('A change');
    expect(first.body).toContain(`name="to" value="/change/${id}"`);
    const done = await signIn(`${pin.slice(0, 3)} ${pin.slice(3)}`, `/change/${id}`);
    expect(done).toMatchObject({ status: 303, headers: { location: `/change/${id}` } });
    expect(String(done.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Lax;.*Secure/);
    const cookie = cookieOf(done);
    const { body } = await ask(`/change/${id}`, undefined, { cookie });
    const form = { token: /name="token" value="([^"]+)"/.exec(body)![1]!, hash: /name="hash" value="([^"]+)"/.exec(body)![1]! };
    expect((await ask(`/change/${id}/approve`, form, { cookie, origin: 'https://my-pc.example.ts.net' })).status, 'the public address is another origin').toBe(403);
    expect((await ask(`/change/${id}/approve`, form, { cookie })).status).toBe(303);
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('new\n');
  });

  test('is closed to the internet, to other accounts, and when it is off', async () => {
    const login = 'tailscale-user-login';
    expect((await ask('/', undefined, { [login]: undefined })).status, 'no account').toBe(403);
    expect((await ask('/', undefined, { 'tailscale-funnel-request': '?1' })).status, 'Funnel').toBe(403);
    expect((await ask('/', undefined, { host: 'other.example.ts.net:8443' })).status, 'another name').toBe(403);
    expect((await ask('/', undefined, { host: new URL(local).host })).status, 'the local name through a tunnel').toBe(403);
    const cookie = cookieOf(await signIn());
    expect((await ask('/', undefined, { cookie })).status).toBe(200);
    expect((await ask('/', undefined, { cookie, [login]: 'other@example.com' })).status, 'another account of the network').toBe(403);
    expect((await ask('/pin', { pin, to: '/' }, { [login]: 'other@example.com' })).status, 'even with the PIN').toBe(403);
    forgetPhone(store);
    expect((await ask('/', undefined, { cookie })).status).toBe(403);
  });

  test('a new PIN signs out every device, and a session of the computer is not one of the phone', async () => {
    const cookie = cookieOf(await signIn());
    await new Promise((resolve) => setTimeout(resolve, 2));
    createPin(store, URL_);
    expect((await ask('/', undefined, { cookie })).status).toBe(401);
    const link = createLogin(store);
    expect((await ask(link)).status, 'the login link is for the computer').toBe(401);
    const own = await ask(link, undefined, { host: new URL(local).host, 'tailscale-user-login': undefined, 'x-forwarded-for': undefined, 'x-forwarded-proto': undefined, 'x-forwarded-host': undefined });
    expect(own.status).toBe(303);
    expect((await ask('/', undefined, { cookie: cookieOf(own) })).status).toBe(401);
  });

  test('five wrong PINs mean a wait, and nothing leads off the page', async () => {
    for (let i = 0; i < 5; i++) expect((await signIn(wrongPin())).status).toBe(403);
    expect((await signIn()).status, 'the right one, too soon').toBe(429);
    vi.setSystemTime(Date.now() + 15 * 60_000 + 1);
    expect((await signIn(pin, '//evil.example')).headers.location).toBe('/');
    expect((await signIn(pin, 'https://evil.example')).headers.location).toBe('/');
    expect((await ask('/pin', { pin, to: '/' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect(readFileSync(path.join(store.dir, 'audit.log'), 'utf8')).not.toContain(pin);
    expect(getPhone(store)!.pin).not.toContain(pin);
  });

  test('cannot make pairing codes', async () => {
    const cookie = cookieOf(await signIn());
    const { body } = await ask('/apps', undefined, { cookie });
    expect(body).not.toContain('New pairing code');
    expect((await ask('/apps/pair', { token: 'x' }, { cookie })).status).toBe(403);
  });
});

describe('the link in the chat', () => {
  async function chat(elicitation: { url: {} } | undefined, onLink: (url: string) => void) {
    const client = new Client({ name: 'chat', version: '1' }, { capabilities: elicitation ? { elicitation } : {} });
    if (elicitation) {
      client.setRequestHandler('elicitation/create', async ({ params }) => {
        onLink((params as { url: string }).url);
        return { action: 'accept' };
      });
    }
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(store).connect(b);
    await client.connect(a);
    write(root, { 'a.txt': 'old\n' });
    const result = await client.callTool({ name: 'propose_changes', arguments: { title: 'T', files: [{ path: 'notes/a.txt', base_sha256: sha256('old\n'), content: 'new\n' }] } });
    await client.close();
    return JSON.parse((result.content as { text: string }[])[0]!.text) as { change_id: string; status: string; next?: string };
  }

  test('an app that can open links shows it, and calling again makes no second change', async () => {
    const links: string[] = [];
    const answer = await chat({ url: {} }, (url) => links.push(url));
    expect(links).toEqual([`${URL_}/change/${answer.change_id}`]);
    expect(answer.status).toBe('pending');
    expect(listWaiting(store)).toHaveLength(1);
  });

  test('an app that cannot gets it as text', async () => {
    const answer = await chat(undefined, () => expect.fail('it was asked to open a link'));
    expect(answer.next).toContain(`${URL_}/change/${answer.change_id}`);
    expect(getChange(store, answer.change_id).status).toBe('pending');
    forgetPhone(store);
    expect((await chat({ url: {} }, () => expect.fail('phone review is off'))).next).toContain('127.0.0.1');
  });
});

test('the phone can take rights away from the AI, but not give any', async () => {
  const cookie = cookieOf(await signIn());
  const token = /name="token" value="([^"]+)"/.exec((await ask('/folder/notes', undefined, { cookie })).body)![1]!;
  expect((await ask('/folder/notes/settings', undefined, { cookie })).body).toMatch(/value="auto" disabled/);
  expect((await ask('/pause', { paused: 'yes', token }, { cookie })).status).toBe(303);
  expect(isPaused(store)).toBe(true);
  const paused = (await ask('/', undefined, { cookie })).body;
  expect(paused).toContain('You can only resume at the computer.');
  expect(paused).not.toContain('action="/pause"');
  expect((await ask('/pause', { paused: 'no', token }, { cookie })).status).toBe(403);
  expect(isPaused(store)).toBe(true);
  expect((await ask('/folder/notes/access', { access: 'auto', token }, { cookie })).status).toBe(403);
  expect(listFolders(store)[0]!.auto).toBe(0);
  setAuto(store, 'notes', true);
  expect((await ask('/folder/notes/access', { access: 'ask', token }, { cookie })).status).toBe(303);
  expect(listFolders(store)[0]!.auto).toBe(0);
  expect((await ask('/folder/notes/access', { access: 'read', token }, { cookie })).status).toBe(303);
  expect((await ask('/folder/notes/access', { access: 'ask', token }, { cookie })).status).toBe(403);
  expect(listFolders(store)[0]!.mode).toBe('read');
  expect((await ask('/', undefined, { cookie })).body).not.toContain('/share');
  expect((await ask('/share', undefined, { cookie })).status).toBe(403);
  expect((await ask('/share/add', { path: root, access: 'ask', token }, { cookie })).status).toBe(403);
  expect((await ask('/folder/notes/unshare', { token }, { cookie })).status).toBe(303);
  expect(listFolders(store)).toEqual([]);
});

test('what changes while a form is still on its way counts', async () => {
  // Sends only the headers, then runs `meanwhile`, and only then sends the form.
  const askSlowly = (url: string, form: Record<string, string>, headers: Headers, meanwhile: () => void) =>
    new Promise<number>((resolve, reject) => {
      const body = new URLSearchParams(form).toString();
      const all = Object.fromEntries(Object.entries({ ...FROM_PHONE, ...headers, 'content-length': String(body.length) }).filter((e): e is [string, string] => e[1] !== undefined));
      const req = http.request(local + url, { method: 'POST', headers: all }, (res) => res.resume().on('end', () => resolve(res.statusCode!)));
      req.on('error', reject).flushHeaders();
      setTimeout(() => (meanwhile(), req.end(body)), 200);
    });

  const guesses = await Promise.all(Array.from({ length: 30 }, () => askSlowly('/pin', { pin: wrongPin(), to: '/' }, {}, () => {})));
  expect(guesses.filter((status) => status === 403), 'five tries, also when they come at once').toHaveLength(5);
  expect((await signIn()).status).toBe(429);

  pin = createPin(store, URL_);
  const cookie = cookieOf(await signIn());
  const token = /name="token" value="([^"]+)"/.exec((await ask('/folder/notes', undefined, { cookie })).body)![1]!;
  setAccess(store, 'notes', 'auto');
  expect(await askSlowly('/folder/notes/access', { access: 'ask', token }, { cookie }, () => setAccess(store, 'notes', 'read'))).toBe(403);
  expect(accessOf(listFolders(store)[0]!)).toBe('read');
  expect(await askSlowly('/folder/notes/unshare', { token }, { cookie }, () => forgetPhone(store)), 'signed out in the meantime').toBe(403);
  expect(listFolders(store)).toHaveLength(1);

  pin = createPin(store, URL_);
  await askSlowly('/pin', { pin: wrongPin(), to: '/' }, {}, () => forgetPhone(store));
  expect(getPhone(store), 'stays off').toBeNull();
});
