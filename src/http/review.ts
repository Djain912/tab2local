import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { listApps, revokeApps } from '../auth/apps.ts';
import { createPairingCode } from '../auth/pairing.ts';
import { approve, giveUp, recover, undo, undoSession } from '../core/apply.ts';
import { audit } from '../core/audit.ts';
import { applyAutomatic, setAccess, setPaused } from '../core/auto.ts';
import { changeFiles, changeHash, closePending, countSessions, getChange, listHistory, listProjects, listSession, listWaiting } from '../core/changes.ts';
import { ACCESS, type Access, accessOf, checkFolder, isPaused, listFolders, shareFolder, unshareFolder } from '../core/folders.ts';
import { PeekError } from '../core/pathguard.ts';
import { getPhone, type Phone, usePin } from '../core/phone.ts';
import { openPlace } from '../core/pick.ts';
import { forgetRuns, listRuns } from '../core/runs.ts';
import { getMeta, setMeta, sign, type Store } from '../core/store.ts';
import { sha256 } from '../core/text.ts';
import { appsPage, changePage, type Frame, historyPage, homePage, MAX_MESSAGE, messagePage, pinPage, projectPage, sessionPage, settingsPage, sharePage, show } from './views.ts';
import { HttpError, readForm, STYLE } from './web.ts';

export const HOST = '127.0.0.1';
const LOGIN_MS = 2 * 60 * 1000;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const PAGE = 50;
/** Room for the longest message or path, where one character can take nine. */
const MAX_FORM = 16_384;
const AUTO_MS = 250;

/** Added to the styles when the user chose one. Without it, the pages follow the system. */
const THEMES: Record<string, string> = {
  light: ':root { color-scheme: light; --in-light: inline-flex; --in-dark: none; }',
  dark: ':root { color-scheme: dark; --in-light: none; --in-dark: inline-flex; }',
};

const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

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

/** The page to go back to. It comes from the browser, so anything unknown leads to the first page. */
const pageOf = (path = '') => /^\/((change|session)\/[0-9a-f]{12}|folder\/[a-z0-9_-]{1,32}(\/settings)?|history|apps|share)?(?=\/|$)/.exec(path)?.[0] ?? '/';

/** What a session is signed for. A device that used the PIN is signed out by the next PIN. */
const purpose = (phone: Phone | null) => (phone ? `phone:${phone.made}` : 'session');

/** SameSite is Lax and not Strict, or a link to a change in a chat would open signed out. Every action checks its origin and a token. */
function newSession(store: Store, phone: Phone | null): Record<string, string> {
  const expires = String(Date.now() + SESSION_MS);
  return { 'Set-Cookie': `peekfile=${expires}.${sign(store, `${purpose(phone)}:${expires}`)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${phone ? '; Secure' : ''}` };
}

function readSession(store: Store, req: IncomingMessage, phone: Phone | null): string | null {
  const session = /(?:^|;\s*)peekfile=(\d+\.[0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
  if (!session) return null;
  const [expires, signature] = session.split('.') as [string, string];
  return equal(signature, sign(store, `${purpose(phone)}:${expires}`)) && Number(expires) > Date.now() ? session : null;
}

/**
 * Stops other websites and tunnels, except Tailscale Serve once the user turned phone review on. A tunnel
 * delivers from 127.0.0.1 too, so the sender's address proves nothing. Returns the phone settings if they apply.
 */
function checkSource(store: Store, req: IncomingMessage, local: string): Phone | null {
  const phone = getPhone(store);
  const isPhone = phone !== null && `https://${req.headers.host}` === phone.url;
  if (isPhone) {
    // Serve names the account itself and drops this header from what a visitor sends. Funnel, which is public, never sends it.
    const login = req.headers['tailscale-user-login'];
    if (!login || req.headers['tailscale-funnel-request'] || (phone.login && phone.login !== login)) throw new HttpError(403, 'This page is only for the devices of the person who runs PeekFile.');
  } else {
    if (`http://${req.headers.host}` !== local) throw new HttpError(403, `Open this page at ${local}.`);
    const proxied = Object.keys(req.headers).some((h) => /^(x-forwarded-|forwarded$|x-real-ip$|via$|cf-|tailscale-)/.test(h));
    if (proxied) throw new HttpError(403, 'This page only works on this computer, not through a tunnel or proxy.');
  }
  if (req.method === 'POST' && req.headers.origin !== (isPhone ? phone.url : local)) throw new HttpError(403, 'This request came from another website.');
  return isPhone ? phone : null;
}

async function handle(store: Store, origin: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  checkSource(store, req, origin);
  const form = req.method === 'POST' ? await readForm(req, MAX_FORM) : new URLSearchParams();
  // From here on nothing waits. What a request is checked against, such as the PIN or the rights of a folder, can so not change before it acts.
  respond(store, origin, checkSource(store, req, origin), req, form, res);
}

function respond(store: Store, origin: string, phone: Phone | null, req: IncomingMessage, form: URLSearchParams, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', origin);
  const send = (status: number, body: string | Buffer, headers: Record<string, string> = {}) =>
    void res.writeHead(status, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8', ...headers }).end(body);
  const redirect = (to: string, headers: Record<string, string> = {}) => send(303, '', { Location: to, ...headers });

  const [, section = '', id = '', action, extra] = url.pathname.split('/');
  const isAction = section === 'change' && ['approve', 'reject', 'undo', 'giveup'].includes(action ?? '') && extra === undefined;
  const isOther = ['/apps/pair', '/apps/disconnect', '/theme', '/pause', '/share/add'].includes(url.pathname) || (((section === 'folder' && ['access', 'unshare', 'forget'].includes(action ?? '')) || (section === 'session' && action === 'undo')) && extra === undefined);
  const isPin = phone !== null && url.pathname === '/pin';
  if (req.method !== (isAction || isOther || isPin ? 'POST' : 'GET')) throw new HttpError(405, 'That is not possible here.');

  if (url.pathname === '/style.css') {
    const theme = /(?:^|;\s*)peekfile_theme=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
    return send(200, `${STYLE}${Object.hasOwn(THEMES, theme) ? THEMES[theme] : ''}`, { 'Content-Type': 'text/css; charset=utf-8' });
  }
  if (isPin) {
    const to = pageOf(form.get('to') ?? '');
    const login = String(req.headers['tailscale-user-login']);
    const result = usePin(store, phone, login, form.get('pin') ?? '');
    audit(store.dir, { by: 'user', action: 'phone', on: [login], result });
    if (result === 'wait') throw new HttpError(429, 'Too many wrong PINs. Wait 15 minutes, or run "peekfile phone" on your computer for a new PIN.');
    return result === 'right' ? redirect(to, newSession(store, phone)) : send(403, pinPage(to, true));
  }
  if (phone && !readSession(store, req, phone)) return send(401, pinPage(url.pathname, false));
  if (url.pathname === '/health') return send(200, identity(store, url.search), { 'Content-Type': 'text/plain' });
  if (url.pathname === '/login') {
    if (!useLogin(store, url.searchParams.get('key') ?? '')) {
      return send(401, messagePage('This link was already used', '<p>Each link works once and for two minutes. For a new one, run this in a terminal:</p><pre>peekfile review</pre>'));
    }
    return redirect('/', newSession(store, phone));
  }

  const session = readSession(store, req, phone);
  if (!session) {
    return send(401, messagePage('Open PeekFile from your terminal', '<p>This browser is not signed in. Run this, and the page opens by itself:</p><pre>peekfile review</pre>'));
  }

  if (url.pathname === '/theme') {
    const theme = form.get('theme') ?? '';
    if (!Object.hasOwn(THEMES, theme)) throw new HttpError(400, 'There is no such theme.');
    return redirect(pageOf(URL.parse(req.headers.referer ?? '')?.pathname), { 'Set-Cookie': `peekfile_theme=${theme}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${phone ? '; Secure' : ''}` });
  }
  const token = sign(store, `form:${session}`);
  if (req.method === 'POST' && !equal(form.get('token') ?? '', token)) throw new HttpError(403, 'This page is out of date. Go back, reload it and try again.');
  const frame = (): Frame => ({ waiting: listWaiting(store).length, token, isPaused: isPaused(store), isPhone: phone !== null });
  /** One page of a list, with the addresses of the pages around it. */
  const readPage = (root?: string) => {
    const from = Math.max(0, Math.trunc(Number(url.searchParams.get('from'))) || 0);
    const rows = listHistory(store, from, PAGE + 1, root);
    const at = (n: number) => `${url.pathname}${n > 0 ? `?from=${n}` : ''}`;
    return { rows: rows.slice(0, PAGE), newer: from > 0 ? at(Math.max(0, from - PAGE)) : null, older: rows.length > PAGE ? at(from + PAGE) : null };
  };
  if (url.pathname === '/') return send(200, homePage(listProjects(store), listApps(store).length > 0, listHistory(store, 0, 1).length > 0, frame()));
  if (url.pathname === '/history') {
    const { rows, newer, older } = readPage();
    return send(200, historyPage(rows, frame(), newer, older));
  }
  if (url.pathname === '/pause') {
    const choice = form.get('paused');
    if (choice !== 'yes' && choice !== 'no') throw new HttpError(400, 'There is no such choice.');
    if (phone && choice === 'no') throw new HttpError(403, 'PeekFile is only resumed at the computer that runs it.');
    setPaused(store, choice === 'yes');
    audit(store.dir, { by: 'user', action: choice === 'yes' ? 'pause' : 'resume', on: [], result: 'ok' });
    return redirect(pageOf(URL.parse(req.headers.referer ?? '')?.pathname));
  }
  const showApps = (code?: string) => send(200, appsPage(listApps(store), getMeta(store, 'public_url'), frame(), code));
  if (url.pathname === '/apps') return showApps();
  if (url.pathname === '/apps/pair') {
    if (phone) throw new HttpError(403, 'Pairing codes are only made on the computer that runs PeekFile.');
    return showApps(createPairingCode(store));
  }
  if (url.pathname === '/apps/disconnect') {
    const app = form.get('app') ?? '';
    const on = listApps(store).filter(({ id }) => id === app).map(({ site }) => site);
    revokeApps(store, app);
    audit(store.dir, { by: 'user', action: 'disconnect', on, result: 'ok' });
    return redirect('/apps');
  }
  if (section === 'folder' && extra === undefined && (action === undefined || action === 'settings' || isOther)) {
    const folder = listFolders(store).find((f) => f.alias === id);
    if (!folder) throw new HttpError(404, 'No shared folder has this name.');
    if (action === undefined) {
      const { rows, newer, older } = readPage(folder.path);
      const waiting = listWaiting(store).filter((c) => c.files.some((f) => f.root === folder.path));
      return send(200, projectPage(folder, waiting, rows, countSessions(store), frame(), newer, older));
    }
    if (action === 'settings') return send(200, settingsPage(folder, listRuns(store).filter((r) => r.root === folder.path), frame()));
    const log = (what: string) => audit(store.dir, { by: 'user', action: what, on: [id], result: 'ok' });
    if (action === 'forget') {
      forgetRuns(store, folder);
      log('forget-output');
      return redirect(`/folder/${id}/settings`);
    }
    if (action === 'unshare') {
      unshareFolder(store, id);
      log('unshare');
      return redirect('/');
    }
    const access = form.get('access') as Access;
    if (!ACCESS.includes(access)) throw new HttpError(400, 'There is no such choice.');
    // A phone can be lost, so it can only take rights away.
    if (phone && ACCESS.indexOf(access) > ACCESS.indexOf(accessOf(folder))) throw new HttpError(403, 'The AI only gets more rights at the computer that runs PeekFile.');
    if (access !== accessOf(folder)) {
      setAccess(store, id, access);
      log(`access-${access}`);
    }
    return redirect(`/folder/${id}`);
  }
  if (section === 'share' && (action === undefined || isOther)) {
    if (phone) throw new HttpError(403, 'Folders are only shared at the computer that runs PeekFile.');
    const showPicker = (input: string, access: Access, name: string, problem?: string) => {
      let place;
      try {
        place = openPlace(input);
      } catch (error) {
        if (!(error instanceof PeekError)) throw error;
        problem ??= error.message;
        place = openPlace('');
      }
      let refusal = '';
      try {
        checkFolder(store, place.at);
      } catch (error) {
        if (!(error instanceof PeekError)) throw error;
        refusal = error.message;
      }
      send(problem ? 400 : 200, sharePage(place, refusal, listFolders(store), { access, name }, frame(), problem));
    };
    if (!isOther) return showPicker(url.searchParams.get('at') ?? '', 'ask', '');
    const input = form.get('path') ?? '';
    const name = form.get('name')?.trim() ?? '';
    const access: Access = form.get('access') === 'ask' ? 'ask' : 'read';
    try {
      const { alias } = shareFolder(store, openPlace(input).at, name || undefined, 'read');
      setAccess(store, alias, access);
      audit(store.dir, { by: 'user', action: 'share', on: [alias], result: access });
      return redirect('/');
    } catch (error) {
      if (!(error instanceof PeekError)) throw error;
      return showPicker(input, access, name, error.message);
    }
  }
  if (section === 'session' && /^[0-9a-f]{12}$/.test(id) && (action === undefined || isOther)) {
    const show = (status: number, problems: string[] = []) => {
      const changes = listSession(store, id);
      if (changes.length === 0) throw new HttpError(404, 'There is no such session. Changes are forgotten after 30 days.');
      send(status, sessionPage(id, changes, listFolders(store), frame(), problems));
    };
    if (!isOther) return show(200);
    // Only what the page listed: a chat can have changed more since then.
    const results = undoSession(store, id, (form.get('changes') ?? '').split(' '));
    for (const { id: change, isUndone } of results) audit(store.dir, { by: 'user', action: 'undo', on: [change], result: isUndone ? 'undone' : 'refused' });
    const problems = results.flatMap(({ title, isUndone, note }) => (note ? [`“${title}” is ${isUndone ? '' : 'not '}undone: ${note}`] : []));
    return problems.length > 0 ? show(409, problems) : redirect(`/session/${id}`);
  }
  if (section !== 'change' || !/^[0-9a-f]{12}$/.test(id) || (action !== undefined && !isAction)) throw new HttpError(404, 'There is no such page.');

  const showChange = (status: number, problem?: string) => {
    const files = changeFiles(store, id);
    send(status, changePage(getChange(store, id), files, changeHash(files), listFolders(store), listWaiting(store), countSessions(store), frame(), problem));
  };
  if (!isAction) {
    getChange(store, id);
    return showChange(200);
  }

  const on = [id, ...getChange(store, id).files.map((f) => f.path)];
  try {
    if (action === 'approve') approve(store, id, form.get('hash') ?? '');
    else if (action === 'undo') undo(store, id);
    else if (action === 'giveup') giveUp(store, id);
    else closePending(store, id, 'rejected', (form.get('message') ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE));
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
      const body = messagePage(error instanceof PeekError ? 'Not found' : 'That did not work', `<p>${show(text)}</p><p><a href="/">Back to your projects</a></p>`);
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
  const timer = setInterval(() => {
    try {
      applyAutomatic(store);
    } catch (error) {
      console.error('Applying automatically failed:', error);
    }
  }, AUTO_MS);
  server.on('close', () => clearInterval(timer));
  return { server, origin };
}
