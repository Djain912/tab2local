import { readFileSync, renameSync, symlinkSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { bundle } from '../src/core/bundle.ts';
import { setChoices, setPaused, startLink, stopLink } from '../src/core/auto.ts';
import { type Choice } from '../src/core/closed.ts';
import { listFolders, shareFolder, unshareFolder } from '../src/core/folders.ts';
import { LINK_MS, listLinks, listVisits } from '../src/core/link.ts';
import { createPin } from '../src/core/phone.ts';
import { openStore, setMeta, type Store } from '../src/core/store.ts';
import { startPublic } from '../src/http/public.ts';
import { createLogin, startReview } from '../src/http/review.ts';
import { tempDir, write } from './helpers.ts';

let base: string;
let store: Store;
let server: http.Server;
let origin: string;

beforeEach(async () => {
  base = tempDir();
  write(path.join(base, 'work'), { 'a.txt': 'hello\n', 'src/cart.ts': 'export function total() {}\n', '.env': 'KEY=top-secret-1' });
  write(path.join(base, 'other'), { 'b.txt': 'top-secret-2' });
  store = openStore(path.join(base, 'data'));
  shareFolder(store, path.join(base, 'work'), 'shop', 'propose');
  shareFolder(store, path.join(base, 'other'), 'other', 'propose');
  ({ server, origin } = await startPublic(store, 0));
});
afterEach(() => {
  vi.useRealTimers();
  server.closeAllConnections();
  server.close();
  store.db.close();
});

/** Plain node:http, because fetch tidies up ".." before it sends. A new connection each time, because a server closes one that is idle while a test writes many files. */
function ask(url: string, { method = 'GET', headers = {}, form }: { method?: string; headers?: Record<string, string>; form?: Record<string, string> | URLSearchParams } = {}) {
  const to = new URL(url, origin);
  const at = url.startsWith('http') ? url.slice(to.origin.length) : url;
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: to.hostname, port: to.port, path: at, method, headers, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject).end(form && new URLSearchParams(form).toString());
  });
}
/** Makes a link and returns the path to it. */
function link(alias = 'shop') {
  startLink(store, alias);
  return `/read/${listLinks(store).find((l) => l.alias === alias)!.secret}`;
}
const unescape = (html: string) => html.replace(/&(lt|gt|quot|#39|amp);/g, (_, name: string) => ({ lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&' })[name]!);
const contentOf = (body: string) => unescape(/<pre>\n([^]*)<\/pre>/.exec(body)![1]!);
/** The path in an address, without the version at its end. */
const nameIn = (href: string) => decodeURIComponent(href.split('?')[0]!);
const addressesIn = (body: string) => [...body.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].map(([, href, text]) => ({ href: unescape(href!), text: unescape(text!) }));

describe('a reading link', () => {
  test('opens one project, and every wrong or ended one gets the same answer', async () => {
    const shop = link();
    expect(shop).toMatch(/^\/read\/[0-9a-f]{32}$/);
    expect(await ask(shop)).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' } });
    const never = await ask(`/read/${'0'.repeat(32)}`);
    expect(never.status).toBe(404);
    const isEnded = async (url: string, why: string) => expect(await ask(url).then(({ status, body }) => ({ status, body })), why).toEqual({ status: 404, body: never.body });

    for (const url of ['/read/', '/read/shop', `${shop.slice(0, -1)}`, `${shop}0`, shop.toUpperCase().replace('/READ', '/read'), `/read//${shop.slice(6)}`]) await isEnded(url, url);
    const again = link();
    await isEnded(shop, 'replaced by a new one');
    stopLink(store, 'shop');
    await isEnded(again, 'stopped');
    await isEnded(`${again}/shop/a.txt`, 'a file behind a stopped one');

    const removed = link();
    unshareFolder(store, 'shop');
    await isEnded(removed, 'no longer shared');
    shareFolder(store, path.join(base, 'work'), 'shop', 'read');
    await isEnded(removed, 'shared again');

    const old = link();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + LINK_MS - 1000 });
    expect((await ask(old)).status).toBe(200);
    vi.setSystemTime(Date.now() + 2000);
    await isEnded(old, 'expired');
    vi.setSystemTime(Date.now() - 24 * LINK_MS);
    await isEnded(old, 'the clock was set back');
  });

  test('is for reading only', async () => {
    const shop = link();
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) expect((await ask(`${shop}/shop/a.txt`, { method })).status, method).toBe(405);
    expect(await ask(`${shop}/shop/a.txt`, { method: 'HEAD' })).toMatchObject({ status: 200, body: '' });
    expect(listVisits(store, 'shop'), 'nobody has read anything yet').toEqual([]);
  });

  test('never leaves its project and never opens secrets', async () => {
    write(path.join(base, 'outside'), { 'c.txt': 'top-secret-3' });
    symlinkSync(path.join(base, 'outside'), path.join(base, 'work', 'way-out'), 'junction');
    write(path.join(base, 'work'), { 'notes.txt': `-----BEGIN RSA PRIVATE KEY-----\ntop-secret-4` });
    const shop = link();
    const tries = ['shop/.env', 'shop/.ENV', 'shop/%2eenv', 'shop/.env%20', 'shop/.env::$DATA', 'shop/ENV~1', 'other/b.txt', 'shop/../other/b.txt', 'shop/..%2f..%2fother/b.txt', 'shop%2f..%2fother%2fb.txt', 'shop/..\\other\\b.txt',
      '../../other/b.txt', 'shop/way-out/c.txt', 'shop/notes.txt', 'C:/Windows/win.ini', '/etc/passwd', '%00', 'shop/a.txt%00', '%', '%ff', 'shop/no-such.txt', 'other', ''];
    for (const wanted of tries) {
      const { status, body } = await ask(`${shop}/${wanted}`);
      expect(status, wanted).toBe(wanted === '' ? 200 : 404);
      expect(body, wanted).not.toMatch(/top-secret|KEY=|for 16-bit/);
      expect(body, wanted).not.toContain(base.split(path.sep).at(-1));
    }
    expect((await ask(shop)).body).not.toMatch(/\.env|way-out/);
  });

  test('writes out the address of every file, and each one opens', async () => {
    const odd = ['two words.txt', '100% & #1.txt', "it's.txt", 'नमस्ते.txt', 'a+b=c.txt'];
    write(path.join(base, 'work'), Object.fromEntries(odd.map((name) => [name, `inside ${name}`])));
    const shop = link();
    const { body } = await ask(shop);
    const addresses = addressesIn(body);
    for (const { href, text } of addresses) expect(text, 'visible, because many chats only see the text').toBe(href);
    const files = addresses.filter(({ href }) => href.startsWith(`${origin}${shop}/shop/`));
    expect(files.map(({ href }) => nameIn(href).split('/shop/')[1]!).sort()).toEqual([...odd, 'a.txt', 'src/cart.ts'].sort());
    for (const name of odd) expect(contentOf((await ask(files.find(({ href }) => nameIn(href).endsWith(`/${name}`))!.href)).body)).toBe(`inside ${name}`);
    expect(body).toContain('1 lines: total');
    expect(body, 'no tool of a connector, which this chat does not have').not.toMatch(/read_files|project_map|list_directory|search_files/);
    expect(contentOf((await ask(`${shop}/shop/src`)).body), 'a folder has a page too').toContain('/shop/src/cart.ts');
  });

  test('shows a file exactly, also in parts, and as text only', async () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `${'\t'.repeat(i % 4)}line ${i} </pre><script>alert(1)</script> &amp; "${'x'.repeat(i % 60)}"\n`);
    const text = `\n\n${lines.join('')}last`;
    write(path.join(base, 'work'), { 'long.html': text, 'wide.txt': 'w'.repeat(40_000), 'empty.txt': '' });
    const shop = link();
    let read = '';
    let parts = 0;
    for (let next: string | undefined = `${shop}/shop/long.html`; next; parts++) {
      const { status, body } = await ask(next);
      expect(status).toBe(200);
      expect(body).not.toContain('<script');
      expect(contentOf(body).length).toBeLessThanOrEqual(30_000);
      read += contentOf(body);
      next = addressesIn(body).find(({ href }) => href.includes('&from='))?.href;
    }
    expect(read).toBe(text);
    expect(parts).toBeGreaterThan(3);
    expect((await ask(`${shop}/shop/wide.txt`)).body).toContain('Only its first 30000 characters');
    expect((await ask(`${shop}/shop/empty.txt`)).body).toContain('The file is empty.');
    expect((await ask(`${shop}/shop/a.txt?from=junk`)).status).toBe(200);
    expect((await ask(`${shop}/shop/a.txt?from=99`)).status).toBe(404);
  });

  test('gives a file that changed a new address, because some chats keep what they opened', async () => {
    const shop = link();
    const addressOf = async (from: string) => addressesIn((await ask(from)).body).find(({ href }) => nameIn(href).endsWith('/a.txt'))!.href;
    const before = await addressOf(shop);
    expect(await addressOf(shop), 'the same as long as the file is').toBe(before);
    write(path.join(base, 'work'), { 'a.txt': 'changed\n' });
    const list = addressesIn((await ask(`${shop}/shop/src/cart.ts`)).body).at(-1)!.href;
    expect(list, 'the way back to the list is new too').toMatch(/\/read\/[0-9a-f]{32}\?v=\w+$/);
    const after = await addressOf(list);
    expect(after).not.toBe(before);
    expect(contentOf((await ask(after)).body)).toBe('changed\n');
  });

  test('keeps the overview of a large project short, with addresses for the rest', async () => {
    write(path.join(base, 'work'), Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`part${i % 9}/file-with-a-long-name-${i}.txt`, 'x'])));
    const { body } = await ask(link());
    expect(contentOf(body).length).toBeLessThan(31_000);
    const closed = addressesIn(body).filter(({ href }) => /\/part\d\/$/.test(href));
    expect(closed.length).toBeGreaterThan(0);
    expect(addressesIn((await ask(closed[0]!.href)).body).length).toBeGreaterThan(90);
  });

  test('a pause or a stop also counts for a page that is being made', async () => {
    const shop = link();
    setPaused(store, true);
    expect((await ask(shop)).status).toBe(503);
    expect((await ask(`${shop}/shop/a.txt`)).body).not.toContain('hello');
    expect((await ask(`/read/${'0'.repeat(32)}`)).status, 'says nothing about a pause to strangers').toBe(404);
    setPaused(store, false);
    expect((await ask(shop)).status).toBe(200);
    server.once('request', () => stopLink(store, 'shop'));
    const { status, body } = await ask(shop);
    expect(status).toBe(404);
    expect(body).not.toContain('a.txt');
  });

  test('what was opened is noted, without the link itself', async () => {
    const shop = link();
    await ask(`${shop}/shop/src/cart.ts`, { headers: { 'user-agent': 'Some\tFetcher/1.0' } });
    await ask(`${shop}/shop/src/cart.ts`);
    await ask(`${shop}/shop/none.txt`);
    const other = link('other');
    for (const address of [shop, other]) await ask(`${shop}/https://pc.example.net${address}/shop/a.txt`);
    await ask(`${shop}/shop${shop}/%`);
    await ask(shop);
    expect(listVisits(store, 'shop').map((v) => v.path).sort()).toEqual(['shop', 'shop/src/cart.ts']);
    const log = readFileSync(path.join(store.dir, 'audit.log'), 'utf8');
    expect(log).toMatch(/"by":"link: SomeFetcher\/1.0","action":"read","on":\["shop\/src\/cart.ts"\],"result":"ok"/);
    expect(log).toMatch(/none\.txt"\],"result":"refused"/);
    for (const address of [shop, other]) expect(log, 'also if a chat puts one address behind another').not.toContain(address.slice(6));
    link();
    expect(listVisits(store, 'shop'), 'a new link starts from nothing').toEqual([]);
  });
});

describe('what the user keeps closed', () => {
  const KEY = '-----BEGIN RSA PRIVATE KEY-----\ntop-secret-5';
  const choose = (choices: Record<string, Choice>) => setChoices(store, listFolders(store).find((f) => f.alias === 'shop')!.path, new Map(Object.entries(choices)));
  const statusOf = async (shop: string, name: string) => (await ask(`${shop}/shop/${name}`)).status;

  test('has secrets, packages and what .gitignore names from the start', async () => {
    write(path.join(base, 'work'), { '.gitignore': 'dist/\n/docs/draft\nlocal.json\n', 'dist/out.js': 'x', 'docs/draft/a.md': 'x', 'docs/b.md': 'x', 'src/dist/c.js': 'x', 'local.json': 'x', 'node_modules/p/i.js': 'x', '.venv/lib.py': 'x', 'src/node_modules/q/i.js': 'x' });
    const shop = link();
    const list = contentOf((await ask(shop)).body);
    for (const name of ['dist/out.js', 'dist', 'docs/draft/a.md', 'src/dist/c.js', 'local.json', 'node_modules/p/i.js', '.venv/lib.py', 'src/node_modules/q/i.js', '.env']) expect(await statusOf(shop, name), name).toBe(404);
    expect(list).not.toMatch(/dist|draft|local\.json|node_modules|venv|\.env/);
    expect((await ask(shop)).body).toMatch(/\d files or folders are not shown, because the owner of this project keeps them closed/);
    for (const name of ['docs/b.md', 'src/cart.ts', 'a.txt', '.gitignore']) expect(await statusOf(shop, name), name).toBe(200);
  });

  test('cannot be opened by another spelling, a way around it, or from a link that was there before', async () => {
    write(path.join(base, 'work'), { 'private/plan.md': 'top-secret-6', 'private/deep/er.md': 'top-secret-6', 'My notes.txt': 'top-secret-6' });
    symlinkSync(path.join(base, 'work', 'private'), path.join(base, 'work', 'shortcut'), 'junction');
    const shop = link();
    expect(await statusOf(shop, 'private/plan.md')).toBe(200);
    choose({ private: 'closed', 'My notes.txt': 'closed' });
    for (const name of ['private', 'private/', 'private/plan.md', 'private/deep/er.md', 'PRIVATE/PLAN.MD', 'Private/deep', 'PRIVAT~1/plan.md', 'shortcut/plan.md', 'shortcut', 'private%2fplan.md', 'private/plan.md%20', 'private/plan.md::$DATA', 'private/./plan.md', 'src/../private/plan.md', 'my notes.txt', 'MYNOTE~1.TXT', 'My%20notes.txt?from=1', 'private/no-such.md']) {
      const { status, body } = await ask(`${shop}/shop/${name.replaceAll(' ', '%20')}`);
      expect(status, name).toBe(404);
      expect(body, name).not.toContain('top-secret');
    }
    expect((await ask(shop)).body).not.toMatch(/plan\.md|notes\.txt|private/i);
    renameSync(path.join(base, 'work', 'private'), path.join(base, 'work', 'PRIVATE'));
    expect(await statusOf(shop, 'PRIVATE/plan.md'), 'the same folder on Windows and macOS').toBe(process.platform === 'linux' ? 200 : 404);
  });

  test('opens what the user unticked, but a secret only when they said so', async () => {
    write(path.join(base, 'work'), { '.gitignore': 'dist\n', 'dist/out.js': 'built', 'dist/.env': 'KEY=top-secret-7', 'dist/key.txt': KEY, 'config/.env': 'KEY=top-secret-8', 'test/keys.ts': KEY });
    const shop = link();
    choose({ dist: 'open', '.env': 'open', 'test/keys.ts': 'open', config: 'closed', 'config/.env': 'secret' });
    expect(await statusOf(shop, 'dist/out.js')).toBe(200);
    expect(contentOf((await ask(shop)).body)).toContain('/shop/dist/out.js');
    for (const name of ['dist/.env', 'dist/key.txt', '.env', 'test/keys.ts', 'config/.env']) expect(await statusOf(shop, name), name).toBe(404);
    choose({ '.env': 'secret', 'test/keys.ts': 'secret' });
    expect(contentOf((await ask(`${shop}/shop/.env`)).body)).toBe('KEY=top-secret-1');
    expect(contentOf((await ask(`${shop}/shop/test/keys.ts`)).body)).toBe(KEY);
    expect(contentOf((await ask(shop)).body)).toContain('/shop/.env');
    expect(await statusOf(shop, 'dist/.env'), 'only the one they chose').toBe(404);
  });

  test('counts for one project, and is remembered when it is shared again', async () => {
    write(path.join(base, 'other'), { 'a.txt': 'x' });
    choose({ 'a.txt': 'closed' });
    expect(await ask(`${link('other')}/other/a.txt`)).toMatchObject({ status: 200 });
    unshareFolder(store, 'shop');
    shareFolder(store, path.join(base, 'work'), 'shop', 'read');
    expect(await statusOf(link(), 'a.txt')).toBe(404);
  });
});

describe('the project as one file', () => {
  const shop = () => listFolders(store).find((f) => f.alias === 'shop')!;

  test('holds the same files as the link, and nothing that stays closed', async () => {
    const KEY = '-----BEGIN RSA PRIVATE KEY-----\ntop-secret-5';
    write(path.join(base, 'work'), { '.gitignore': 'dist\n', 'dist/out.js': 'top-secret-9', 'node_modules/p/i.js': 'top-secret-9', 'private/plan.md': 'top-secret-9', 'src/key.txt': KEY, 'config/.env': 'KEY=confirmed', 'empty.txt': '', 'no-end.txt': 'last', 'win.txt': 'a\r\nb\r\n', 'package-lock.json': '{}', 'Cargo.lock': 'x' });
    write(path.join(base, 'work'), { 'logo.png': 'a\0b' });
    symlinkSync(path.join(base, 'other'), path.join(base, 'work', 'way-out'), 'junction');
    setChoices(store, shop().path, new Map<string, Choice>([['private', 'closed'], ['config/.env', 'secret']]));
    const { text, files, left, closed, isWhole } = bundle(store, shop());
    expect(text).not.toContain('top-secret');
    expect(text, 'not even the names').not.toMatch(/private|dist\/|node_modules|way-out|shop\/\.env/);
    expect(files.map((f) => f.path)).toEqual(['.gitignore', 'a.txt', 'config/.env', 'empty.txt', 'no-end.txt', 'src/cart.ts', 'win.txt'].map((name) => `shop/${name}`));
    expect([left.sort(), isWhole]).toEqual([['shop/Cargo.lock', 'shop/logo.png', 'shop/package-lock.json', 'shop/src/key.txt'], true]);
    for (const name of left) expect(text).toContain(name);
    expect(text).toContain('4 more files or folders are not in here');
    expect(closed.sort(), 'for the user').toEqual(['.env', 'dist', 'node_modules', 'private']);
    expect(text).toContain('===== FILE shop/a.txt =====\nhello\n');
    expect(text).toContain('===== FILE shop/empty.txt =====\n\n===== FILE shop/no-end.txt =====\nlast\n\n===== FILE shop/src/cart.ts');
    const address = link();
    for (const { path: name } of files) expect(text, name).toContain(`===== FILE ${name} =====\n${contentOf((await ask(`${address}/${name}`)).body)}`);
  });

  test('has a limit for its size and for the time it takes', () => {
    write(path.join(base, 'work'), { 'big1.txt': 'x'.repeat(1_900_000), 'big2.txt': 'x'.repeat(1_900_000), 'big3.txt': 'x'.repeat(1_900_000), 'huge.txt': 'x'.repeat(3_000_000) });
    const { text, left } = bundle(store, shop());
    expect(text.length).toBeLessThan(4_010_000);
    expect(left).toEqual(['shop/big3.txt', 'shop/huge.txt']);
    expect(text, 'a small one still fits').toContain('FILE shop/src/cart.ts');
    const none = bundle(store, shop(), -1);
    expect([none.files, none.isWhole]).toEqual([[], false]);
    expect(none.text).toContain('only a part of the project');
  });

  test('is not made of a folder that is gone', () => {
    const folder = shop();
    renameSync(path.join(base, 'work'), path.join(base, 'moved'));
    expect(() => bundle(store, folder)).toThrow(/cannot be found/);
  });
});

describe('a visitor with the link cannot keep the computer busy', () => {
  test('with an endless path', async () => {
    const shop = link();
    const started = performance.now();
    expect((await ask(`${shop}/shop/${'a/'.repeat(7000)}b`)).body).toContain('too long');
    expect(performance.now() - started).toBeLessThan(1000);
    const again = performance.now();
    for (let i = 0; i < 5; i++) expect((await ask(`${shop}/shop/${'a/'.repeat(98)}b`)).status).toBe(404);
    expect(performance.now() - again, 'the longest path that is looked up').toBeLessThan(1000);
  });

  test('from many addresses at once', async () => {
    const [shop, other] = [link(), link('other')];
    const from = (i: number) => ({ headers: { 'x-forwarded-for': `9.9.9.${i}` } });
    for (let i = 0; i < 120; i++) expect((await ask(`${shop}/shop/a.txt`, from(i))).status).toBe(200);
    const { status, body } = await ask(`${shop}/shop/a.txt`, from(200));
    expect([status, body]).toEqual([429, expect.stringContaining('Wait a minute')]);
    expect(body).not.toContain('hello');
    expect((await ask(`${other}/other/b.txt`, from(200))).status, 'another project is not affected').toBe(200);
    expect((await ask('/style.css', from(200))).status).toBe(200);
  });
});

describe('on the review page', () => {
  const HOST = 'my-pc.example.ts.net:8443';
  let review: http.Server;
  let local: string;
  let cookie: string;
  beforeEach(async () => {
    ({ server: review, origin: local } = await startReview(store, 0));
    cookie = String((await ask(local + createLogin(store))).headers['set-cookie']).split(';')[0]!;
  });
  afterEach(() => {
    review.closeAllConnections();
    review.close();
  });
  const get = (url: string) => ask(local + url, { headers: { cookie } });
  const tokenIn = (body: string) => /name="token" value="([^"]+)"/.exec(body)![1]!;

  test('a link is made, shown with its message, and stopped', async () => {
    expect((await get('/folder/shop/link')).body, 'there is no address on the internet yet').toContain('tab2local start');
    setMeta(store, 'public_url', origin);
    const off = (await get('/folder/shop/link')).body;
    expect(off).toContain('Make a link');
    expect((await get('/')).body).not.toContain('Reading link on');
    const post = (action: string, form: Record<string, string>) => ask(`${local}/folder/shop/${action}`, { method: 'POST', headers: { cookie, origin: local }, form });
    expect((await post('start-link', {})).status, 'no token').toBe(403);
    expect((await get('/folder/shop/start-link')).status, 'GET must not change anything').toBe(405);
    expect(listLinks(store)).toEqual([]);

    expect(await post('start-link', { token: tokenIn(off) })).toMatchObject({ status: 303, headers: { location: '/folder/shop/link' } });
    const on = (await get('/folder/shop/link')).body;
    const address = /https?:\/\/[^\s<]+\/read\/[0-9a-f]{32}/.exec(on)![0];
    expect(on).toContain('Nothing yet');
    expect((await get('/')).body).toContain('Reading link on');
    expect((await get('/')).body).not.toContain(address);
    await ask(`${address}/shop/a.txt`);
    expect((await get('/folder/shop/link')).body).toMatch(/shop\/<wbr>a\.txt/);

    expect((await post('stop-link', { token: tokenIn(on) })).status).toBe(303);
    expect((await ask(address)).status).toBe(404);
    const log = readFileSync(path.join(store.dir, 'audit.log'), 'utf8');
    expect(log).toMatch(/"action":"start-link","on":\["shop"\]/);
    expect(log).toMatch(/"action":"stop-link","on":\["shop"\]/);
  });

  test('the project is downloaded as one file while the link is on', async () => {
    setMeta(store, 'public_url', origin);
    const post = (form: Record<string, string>, from = local) => ask(`${local}/folder/shop/download`, { method: 'POST', headers: { cookie, origin: from }, form });
    const token = tokenIn((await get('/folder/shop/link')).body);
    expect(await get('/folder/shop/file'), 'without a link').toMatchObject({ status: 303, headers: { location: '/folder/shop/link' } });
    expect((await post({ token })).body).not.toContain('hello');
    link();
    expect((await get('/folder/shop/link')).body).toContain('href="/folder/shop/file"');
    const page = (await get('/folder/shop/file')).body;
    expect(page).toMatch(/2 files, about \d+ tokens\./);
    expect(page).toContain('TAB2LOCAL ');
    expect(page, 'a chat that gets the file cannot open the link').not.toMatch(/\/read\//);
    expect(page).not.toContain('32,000');
    expect(page, 'or nobody knows why the chat does not find it').toMatch(/Closed, so the chat knows nothing of them: \.env\. If/);
    const { status, headers, body } = await post({ token });
    expect([status, headers['content-type'], headers['content-disposition']]).toEqual([200, 'text/plain; charset=utf-8', expect.stringMatching(/^attachment; filename="shop-\d{4}-\d\d-\d\d-\d{4}\.txt"$/)]);
    expect(headers).toMatchObject({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    expect(body).toContain('===== FILE shop/a.txt =====\nhello\n');
    expect(body, 'what opens a change is only in the text that the user pastes').not.toMatch(/TAB2LOCAL [0-9A-F]{12}/);
    expect((await get('/folder/shop/download')).status).toBe(405);
    expect((await post({})).status, 'no token').toBe(403);
    expect((await post({ token }, 'https://evil.example')).status).toBe(403);
    expect((await ask(`${local}/folder/shop/file`)).status, 'not signed in').toBe(401);
    expect((await ask(`${origin}/folder/shop/file`)).status, 'not on the internet').toBe(404);
    expect(readFileSync(path.join(store.dir, 'audit.log'), 'utf8')).toMatch(/"by":"user","action":"download","on":\["shop"\],"result":"ok"/);

    write(path.join(base, 'work'), { 'src/very-large.txt': 'word '.repeat(30_000) });
    const large = (await get('/folder/shop/file')).body;
    expect(large).toContain('32,000 tokens');
    expect(large, 'folders first, because one tick closes them').toMatch(/<li>src\/, about 43,000 tokens<\/li>\n<li>a\.txt, about 2 tokens/);
  });

  describe('the files that stay closed are ticked', () => {
    const files = () => get('/folder/shop/files').then((a) => a.body);
    const save = async (fields: [string, string][], page?: string) => {
      const body = new URLSearchParams([['token', tokenIn(page ?? (await files()))], ...fields]);
      return ask(`${local}/folder/shop/keep-closed`, { method: 'POST', headers: { cookie, origin: local }, form: body });
    };
    /** What a browser sends for this page after the user ticked and unticked these. */
    const fieldsOf = (page: string, { tick = [], untick = [] }: { tick?: string[]; untick?: string[] } = {}) => {
      const values = (pattern: RegExp) => [...page.matchAll(pattern)].map((m) => unescape(m[1]!));
      const ticked = values(/name="closed" value="([^"]*)" checked/g);
      for (const path of untick) expect(ticked).toContain(path);
      for (const path of tick) expect(values(/name="closed" value="([^"]*)"/g)).toContain(path);
      return [...[...ticked.filter((path) => !untick.includes(path)), ...tick].map((path): [string, string] => ['closed', path]), ...values(/name="was" value="([^"]*)"/g).map((path): [string, string] => ['was', path])];
    };
    const ticked = (page: string) => fieldsOf(page).filter(([name]) => name === 'closed').map(([, path]) => path).sort();

    test('from the start for secrets, packages and .gitignore, and can be changed', async () => {
      write(path.join(base, 'work'), { '.gitignore': 'dist/\n', 'dist/out.js': 'x', 'node_modules/p/i.js': 'x', 'src/keys.ts': '-----BEGIN RSA PRIVATE KEY-----\n', "src/it's & co.txt": 'x' });
      const shop = link();
      const before = await files();
      expect(ticked(before)).toEqual(['.env', 'dist', 'node_modules', 'src/keys.ts']);
      expect(before).toContain('looks like a secret');
      expect(before, 'what is in a closed folder is not listed').not.toMatch(/out\.js|i\.js/);
      expect(before).toContain('1 closed inside');
      expect(before).toContain('value="src/it&#39;s &amp; co.txt"');

      expect(await save(fieldsOf(before, { tick: ['a.txt'], untick: ['dist'] }))).toMatchObject({ status: 303, headers: { location: '/folder/shop/files?saved' } });
      expect((await ask(`${shop}/shop/a.txt`)).status, 'at once, also for a link that is on').toBe(404);
      expect((await ask(`${shop}/shop/dist/out.js`)).status).toBe(200);
      const after = await files();
      expect(ticked(after)).toEqual(['.env', 'a.txt', 'node_modules', 'src/keys.ts']);
      expect(after).toContain('out.js');
      expect((await save(fieldsOf(after, { untick: ['a.txt'] }))).status).toBe(303);
      expect((await ask(`${shop}/shop/a.txt`)).status).toBe(200);
      write(path.join(base, 'work'), { 'a.txt': '-----BEGIN RSA PRIVATE KEY-----' });
      expect((await ask(`${shop}/shop/a.txt`)).status, 'a key put into an ordinary file later').toBe(404);
    });

    test('and a secret is opened only after a second question', async () => {
      const shop = link();
      const question = await save(fieldsOf(await files(), { tick: ['a.txt'], untick: ['.env'] }));
      expect(question).toMatchObject({ status: 200, body: expect.stringContaining('Open a file that looks like a secret?') });
      expect((await ask(`${shop}/shop/.env`)).status, 'nothing is saved yet').toBe(404);
      expect((await ask(`${shop}/shop/a.txt`)).status).toBe(200);
      const again = [...question.body.matchAll(/name="(closed|was)" value="([^"]*)"/g)].map((m): [string, string] => [m[1]!, unescape(m[2]!)]);
      expect((await save([...again, ['secrets', 'keep']], question.body)).status).toBe(303);
      expect((await ask(`${shop}/shop/.env`)).status).toBe(404);
      expect((await ask(`${shop}/shop/a.txt`)).status, 'the other choices are kept').toBe(404);
      expect((await get('/folder/shop/link')).body).not.toContain('looks like a secret:');

      expect((await save([...again, ['secrets', 'open']], question.body)).status).toBe(303);
      expect((await ask(`${shop}/shop/.env`)).body).toContain('top-secret-1');
      for (const page of ['files', 'link']) expect((await get(`/folder/shop/${page}`)).body, page).toContain('opens 1 file that looks like a secret: .env');
      const log = readFileSync(path.join(store.dir, 'audit.log'), 'utf8');
      expect(log).toMatch(/"action":"open-secrets","on":\["shop\/\.env"\]/);
      expect((await save(fieldsOf(await files(), { tick: ['.env'] }))).status).toBe(303);
      expect((await ask(`${shop}/shop/.env`)).status).toBe(404);
    });

    test('and one that appears while the page is open stays closed', async () => {
      const shop = link();
      const page = await files();
      write(path.join(base, 'work'), { 'src/.env': 'KEY=top-secret-9', 'src/new.ts': '-----BEGIN RSA PRIVATE KEY-----' });
      expect((await save(fieldsOf(page))).status).toBe(303);
      for (const name of ['src/.env', 'src/new.ts']) expect((await ask(`${shop}/shop/${name}`)).status, name).toBe(404);
    });

    test('only by this page, with names that exist on a disk', async () => {
      const fields = fieldsOf(await files(), { tick: ['a.txt'] });
      expect((await ask(`${local}/folder/shop/keep-closed`, { method: 'POST', headers: { cookie, origin: local }, form: new URLSearchParams(fields) })).status, 'no token').toBe(403);
      expect((await ask(`${local}/folder/shop/keep-closed`, { method: 'POST', headers: { cookie, origin: 'https://evil.example' }, form: new URLSearchParams(fields) })).status).toBe(403);
      expect((await get('/folder/shop/keep-closed')).status).toBe(405);
      for (const odd of ['../other/b.txt', '', 'C:/x', 'a//b']) expect((await save([['closed', odd]])).status, odd).toBe(400);
      expect(store.db.prepare('SELECT count(*) AS n FROM link_choices').get()).toEqual({ n: 0 });
    });

    test('in a project that is too large to list', async () => {
      write(path.join(base, 'work'), Object.fromEntries(Array.from({ length: 3100 }, (_, i) => [`many${i % 2}/deep/f${i}.txt`, 'x'])));
      const started = performance.now();
      const page = await files();
      expect(performance.now() - started).toBeLessThan(8000);
      expect(page).toContain('too large to list all of it');
      expect(page).toContain('too much to list');
      expect(page).toContain('value="a.txt"');
      const shop = link();
      expect((await save(fieldsOf(page, { tick: ['many1/deep'] }))).status).toBe(303);
      expect([(await ask(`${shop}/shop/many1/deep/f1.txt`)).status, (await ask(`${shop}/shop/many0/deep/f0.txt`)).status]).toEqual([404, 200]);
    });
  });

  test('the phone can stop a link, but neither make one nor see it', async () => {
    setMeta(store, 'public_url', origin);
    const pin = createPin(store, `https://${HOST}`);
    const from = { host: HOST, origin: `https://${HOST}`, 'tailscale-user-login': 'me@example.com' };
    const phone = String((await ask(`${local}/pin`, { method: 'POST', headers: from, form: { pin, to: '/' } })).headers['set-cookie']).split(';')[0]!;
    const page = () => ask(`${local}/folder/shop/link`, { headers: { ...from, cookie: phone } }).then((a) => a.body);
    const press = async (action: string) => (await ask(`${local}/folder/shop/${action}`, { method: 'POST', headers: { ...from, cookie: phone }, form: { token: tokenIn(await page()) } })).status;
    expect(await page()).not.toContain('Make a link');
    expect(await press('start-link')).toBe(403);
    expect(await press('keep-closed')).toBe(403);
    expect(await press('download')).toBe(403);
    expect((await ask(`${local}/folder/shop/file`, { headers: { ...from, cookie: phone } })).status).toBe(403);
    expect((await ask(`${local}/folder/shop/files`, { headers: { ...from, cookie: phone } })).status).toBe(403);
    expect(await page()).not.toContain('/files');
    expect(listLinks(store)).toEqual([]);
    const shop = link();
    expect(await page()).not.toContain(shop);
    expect(await page()).not.toContain('/shop/file');
    expect(await press('download')).toBe(403);
    expect(await press('stop-link')).toBe(303);
    expect(listLinks(store)).toEqual([]);
  });
});
