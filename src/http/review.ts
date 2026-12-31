import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { listApps, revokeApps } from '../auth/apps.ts';
import { createPairingCode } from '../auth/pairing.ts';
import { approve, giveUp, recover, undo } from '../core/apply.ts';
import { audit } from '../core/audit.ts';
import { changeFiles, changeHash, closePending, getChange, listHistory, listWaiting } from '../core/changes.ts';
import { listFolders } from '../core/folders.ts';
import { PeekError } from '../core/pathguard.ts';
import { getMeta, setMeta, type Store } from '../core/store.ts';
import { sha256 } from '../core/text.ts';
import { appsPage, changePage, historyPage, messagePage, show, waitingPage } from './views.ts';
import { HttpError, readForm, STYLE } from './web.ts';

export const HOST = '127.0.0.1';
const LOGIN_MS = 2 * 60 * 1000;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const PAGE = 50;

const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

function sign(store: Store, text: string): string {
  store.db.prepare("INSERT OR IGNORE INTO meta VALUES ('secret', ?)").run(randomBytes(32).toString('hex'));
  return createHmac('sha256', getMeta(store, 'secret')!).update(text).digest('hex');
}

const equal = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Proves that a server on some port is the review page of this data folder: only that one can sign a value it has not seen before. */
export const identity = (store: Store, challenge: string) => sign(store, `identity:${challenge}`);

/** A path that signs a browser in. It works once and for two minutes. */
export function createLogin(store: Store): string {
  const key = randomBytes(24).toString('base64url');
  store.db.prepare("DELETE FROM meta WHERE key LIKE 'login:%' AND CAST(value AS INTEGER) < ?").run(Date.now());
  setMeta(store, `login:${sha256(key)}`, String(Date.now() + LOGIN_MS));
  return `/login?key=${key}`;
}

function useLogin({ db }: Store, key: string): boolean {
  const used = db.prepare('DELETE FROM meta WHERE key = ? RETURNING value').get(`login:${sha256(key)}`);
  return used !== undefined && Number(used.value) > Date.now();
}

function readSession(store: Store, req: IncomingMessage): string | null {
  const session = /(?:^|;\s*)peekfile=(\d+\.[0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
  if (!session) return null;
  const [expires, signature] = session.split('.') as [string, string];
  return equal(signature, sign(store, `session:${expires}`)) && Number(expires) > Date.now() ? session : null;
}

/** Stops other websites and tunnels. A tunnel delivers from 127.0.0.1 too, so the sender's address proves nothing. */
function checkSource(req: IncomingMessage, origin: string): void {
  if (`http://${req.headers.host}` !== origin) throw new HttpError(403, `Open this page at ${origin}.`);
  const proxied = Object.keys(req.headers).some((h) => /^(x-forwarded-|forwarded$|x-real-ip$|via$|cf-|tailscale-)/.test(h));
  if (proxied) throw new HttpError(403, 'This page only works on this computer, not through a tunnel or proxy.');
  if (req.method === 'POST' && req.headers.origin !== origin) throw new HttpError(403, 'This request came from another website.');
}

async function handle(store: Store, origin: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  checkSource(req, origin);
  const url = new URL(req.url ?? '/', origin);
  const send = (status: number, body: string | Buffer, headers: Record<string, string> = {}) =>
    void res.writeHead(status, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8', ...headers }).end(body);
  const redirect = (to: string, headers: Record<string, string> = {}) => send(303, '', { Location: to, ...headers });

  const [, section = '', id = '', action, extra] = url.pathname.split('/');
  const isAction = section === 'change' && ['approve', 'reject', 'undo', 'giveup'].includes(action ?? '') && extra === undefined;
  const isAppAction = url.pathname === '/apps/pair' || url.pathname === '/apps/disconnect';
  if (req.method !== (isAction || isAppAction ? 'POST' : 'GET')) throw new HttpError(405, 'That is not possible here.');

  if (url.pathname === '/style.css') return send(200, STYLE, { 'Content-Type': 'text/css; charset=utf-8' });
  if (url.pathname === '/health') return send(200, identity(store, url.search), { 'Content-Type': 'text/plain' });
  if (url.pathname === '/login') {
    if (!useLogin(store, url.searchParams.get('key') ?? '')) {
      return send(401, messagePage('This link was already used', '<p>Each link works once and for two minutes. For a new one, run this in a terminal:</p><pre>peekfile review</pre>'));
    }
    const expires = String(Date.now() + SESSION_MS);
    const cookie = `peekfile=${expires}.${sign(store, `session:${expires}`)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`;
    return redirect('/', { 'Set-Cookie': cookie });
  }

  const session = readSession(store, req);
  if (!session) {
    return send(401, messagePage('Open PeekFile from your terminal', '<p>This browser is not signed in. Run this, and the page opens by itself:</p><pre>peekfile review</pre>'));
  }

  if (url.pathname === '/') return send(200, waitingPage(listWaiting(store), listFolders(store).length > 0));
  if (url.pathname === '/history') {
    const from = Math.max(0, Math.trunc(Number(url.searchParams.get('from'))) || 0);
    const rows = listHistory(store, from, PAGE + 1);
    const newer = from > 0 ? `/history?from=${Math.max(0, from - PAGE)}` : null;
    return send(200, historyPage(rows.slice(0, PAGE), listWaiting(store).length, newer, rows.length > PAGE ? `/history?from=${from + PAGE}` : null));
  }
  const token = sign(store, `form:${session}`);
  const readOwnForm = async () => {
    const form = await readForm(req);
    if (!equal(form.get('token') ?? '', token)) throw new HttpError(403, 'This page is out of date. Go back, reload it and try again.');
    return form;
  };
  const showApps = (code?: string) => send(200, appsPage(listApps(store), listWaiting(store).length, token, getMeta(store, 'public_url'), code));
  if (url.pathname === '/apps') return showApps();
  if (url.pathname === '/apps/pair') {
    await readOwnForm();
    return showApps(createPairingCode(store));
  }
  if (url.pathname === '/apps/disconnect') {
    const app = (await readOwnForm()).get('app') ?? '';
    const on = listApps(store).filter(({ id }) => id === app).map(({ site }) => site);
    revokeApps(store, app);
    audit(store.dir, { by: 'user', action: 'disconnect', on, result: 'ok' });
    return redirect('/apps');
  }
  if (section !== 'change' || !/^[0-9a-f]{12}$/.test(id) || (action !== undefined && !isAction)) throw new HttpError(404, 'There is no such page.');

  const showChange = (status: number, problem?: string) => {
    const files = changeFiles(store, id);
    send(status, changePage(getChange(store, id), files, { token, hash: changeHash(files) }, listWaiting(store), problem));
  };
  if (!isAction) {
    getChange(store, id);
    return showChange(200);
  }

  const form = await readOwnForm();
  const on = [id, ...getChange(store, id).files.map((f) => f.path)];
  try {
    if (action === 'approve') approve(store, id, form.get('hash') ?? '');
    else if (action === 'undo') undo(store, id);
    else if (action === 'giveup') giveUp(store, id);
    else closePending(store, id, 'rejected');
  } catch (error) {
    if (!(error instanceof PeekError)) throw error;
    audit(store.dir, { by: 'user', action: action!, on, result: 'refused' });
    return showChange(409, error.message);
  }
  audit(store.dir, { by: 'user', action: action!, on, result: getChange(store, id).status });
  return redirect(`/change/${id}`);
}

/** Serves the review page on this computer only. Rejects with EADDRINUSE if the port is taken. */
export async function startReview(store: Store, port: number): Promise<{ server: Server; origin: string }> {
  let origin = '';
  const server = createServer((req, res) => {
    handle(store, origin, req, res).catch((error) => {
      const known = error instanceof HttpError || error instanceof PeekError;
      if (!known) console.error('Review page error:', error);
      if (res.headersSent) return res.destroy();
      const text = known ? error.message : 'Something went wrong. The terminal that runs "peekfile review" shows the details.';
      const body = messagePage(error instanceof PeekError ? 'Not found' : 'That did not work', `<p>${show(text)}</p><p><a href="/">Back to waiting changes</a></p>`);
      res.writeHead(error instanceof HttpError ? error.status : known ? 404 : 500, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8' }).end(body);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, resolve);
  });
  origin = `http://${HOST}:${(server.address() as AddressInfo).port}`;
  setMeta(store, 'review_url', origin);
  try {
    recover(store);
  } catch (error) {
    // The page has to open all the same: it shows what is unfinished, and every approval tries again.
    console.error('Interrupted changes are not finished yet:', error instanceof PeekError ? error.message : error);
  }
  return { server, origin };
}
