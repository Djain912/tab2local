import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { bearerAuthChallengeResponse, createMcpHandler, verifyBearerToken } from '@modelcontextprotocol/server';
import { usePairingCode } from '../auth/pairing.ts';
import { createProvider, grantAccess, SCOPES, verifyAccessToken } from '../auth/provider.ts';
import { audit } from '../core/audit.ts';
import type { Store } from '../core/store.ts';
import { createServer } from '../mcp/server.ts';
import { messagePage, pairPage, show } from './views.ts';
import { HttpError, readForm, STYLE } from './web.ts';

export const PUBLIC_PORT = 8765;
const PATHS = /^\/(mcp|authorize(\/[\w-]+)?|pair\/[\w-]+|token|register|revoke|jwks|style\.css|\.well-known\/(oauth-protected-resource(\/mcp)?|oauth-authorization-server|openid-configuration))$/;
const REQUESTS_PER_MINUTE = 120;
const MAX_BODY = 4 * 1024 * 1024;

// Not here, unlike on the review page: form-action, because Chrome also applies it to the way back to the
// app, and Cross-Origin-Opener-Policy, because it cuts the link to the chat that opened this as a pop-up.
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'",
  'Content-Type': 'text/html; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

const errorPage = (reason: string, advice = 'Go back to the chat app and connect again.') => ({
  headers: HEADERS,
  html: messagePage('This sign-in cannot go on', `<p>${advice}</p><p class="meta">Reason: ${show(reason)}</p>`),
});

/** Counts requests per sender. The tunnel, which is the only way in from outside, names the sender itself. */
function createLimiter(): (req: IncomingMessage) => boolean {
  const seen = new Map<string, number>();
  let until = 0;
  return (req) => {
    // Not Date.now(), which stands still for hours when the clock of the computer is set back.
    if (performance.now() > until) {
      seen.clear();
      until = performance.now() + 60_000;
    }
    const address = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim().replace(/^::ffff:/i, '');
    // One sender can have a whole /48 of IPv6 addresses.
    const sender = address.includes(':') ? address.split(':').slice(0, 3).join(':') : address;
    // Counted apart: a stranger can make a chat website call here from the same addresses as the user's connector does.
    const bucket = `${sender} ${req.headers.authorization !== undefined || req.url === '/token'}`;
    const count = (seen.get(bucket) ?? 0) + 1;
    seen.set(bucket, count);
    return count > REQUESTS_PER_MINUTE;
  };
}

/**
 * Serves AI apps on the internet: sign-in and the MCP tools, nothing else. It listens on this computer
 * only, and a tunnel brings requests for `publicUrl` here. Rejects with EADDRINUSE if the port is taken.
 */
export async function startPublic(store: Store, port: number, publicUrl?: string): Promise<{ server: Server; origin: string }> {
  const server = createHttpServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const origin = publicUrl ?? `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const resource = `${origin}/mcp`;
  const { host, protocol } = new URL(origin);
  const provider = createProvider(store, origin, resource, errorPage);
  const signIn = provider.callback();
  const isTooMuch = createLimiter();
  const mcp = createMcpHandler(async ({ authInfo }) => {
    // Again, because the user may have disconnected the app while it was still sending the request.
    await verifyAccessToken(provider, authInfo!.token);
    return createServer(store, { by: `ai at ${authInfo!.extra!.site}`, scopes: authInfo!.scopes });
  }, {
    maxRequestBodySize: MAX_BODY,
    onerror: (error) => console.error('PeekFile:', error.message),
  });
  const auth = {
    verifier: { verifyAccessToken: (token: string) => verifyAccessToken(provider, token) },
    expectedResource: new URL(resource),
    resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource/mcp`,
  };

  async function answer(res: ServerResponse, response: Response): Promise<void> {
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) await pipeline(Readable.fromWeb(response.body as never), res);
    else res.end();
  }

  async function serveMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let authInfo;
    try {
      authInfo = await verifyBearerToken(req.headers.authorization, auth);
    } catch (error) {
      if (isTooMuch(req)) throw new HttpError(429, 'Too many requests.');
      return answer(res, bearerAuthChallengeResponse(error, auth));
    }
    if (req.method === 'TRACE') throw new HttpError(405, 'That is not possible here.');
    // Said before reading, so the app gets this answer and not a broken connection.
    if (Number(req.headers['content-length']) > MAX_BODY) throw new HttpError(413, 'That request is too large.');
    const gone = new AbortController();
    res.once('close', () => gone.abort());
    const headers = Object.entries(req.headersDistinct).flatMap(([name, values]) => values!.map((value): [string, string] => [name, value]));
    const body = req.method === 'GET' || req.method === 'HEAD' ? null : (Readable.toWeb(req) as ReadableStream);
    return answer(res, await mcp.fetch(new Request(resource, { method: req.method!, headers, body, duplex: 'half', signal: gone.signal } as RequestInit), { authInfo }));
  }

  async function servePairing(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'That is not possible here.');
    const { params, result, returnTo } = await provider.interactionDetails(req, res).catch(() => {
      throw new HttpError(400, 'This sign-in is finished or has expired, or it was started in another browser. The chat app shows whether PeekFile is connected.');
    });
    // The right code was given already, for example by the first half of a double click.
    if (result?.login) return void res.writeHead(303, { Location: returnTo }).end();
    const site = new URL(String(params.redirect_uri)).hostname;
    if (req.method === 'POST' && usePairingCode(store, (await readForm(req)).get('code') ?? '')) {
      audit(store.dir, { by: 'user', action: 'connect', on: [site], result: 'ok' });
      return grantAccess(provider, resource, req, res);
    }
    const name = (await provider.Client.find(String(params.client_id)))?.clientName ?? '';
    const page = pairPage({ site, name, canPropose: String(params.scope).includes('files:propose') }, req.method === 'POST');
    res.writeHead(req.method === 'POST' ? 403 : 200, HEADERS).end(page);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const [, path, query] = /^([^?]*)\??(.*)$/s.exec(req.url!) as unknown as [string, string, string];
    if (path === '/mcp') return serveMcp(req, res);
    if (isTooMuch(req)) throw new HttpError(429, 'Too many requests. Wait a minute and try again.');
    if (!PATHS.test(path)) throw new HttpError(404, 'There is no such page.');
    if (path === '/style.css') return void res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/css; charset=utf-8' }).end(STYLE);
    if (path.startsWith('/pair/')) return servePairing(req, res);
    if (path.startsWith('/.well-known/oauth-protected-resource')) {
      const metadata = { resource, authorization_servers: [origin], scopes_supported: SCOPES, bearer_methods_supported: ['header'], resource_name: 'PeekFile' };
      return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(metadata));
    }

    // The library builds addresses from these. They have to be ours, whatever the request says.
    delete req.headers['x-forwarded-for'];
    Object.assign(req.headers, { host, 'x-forwarded-host': host, 'x-forwarded-proto': protocol.slice(0, -1) });
    if (path === '/authorize') {
      const params = new URLSearchParams(query);
      const asked = (params.get('scope') ?? '').split(' ');
      const known = SCOPES.filter((scope) => asked.includes(scope));
      // Some apps ask for nothing, or for the usual sign-in scopes. They get what we have.
      params.set('scope', (known.length > 0 ? known : SCOPES).join(' '));
      req.url = `${path}?${params}`;
    }
    return signIn(req, res) as unknown as Promise<void>;
  }

  server.on('request', (req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!(error instanceof HttpError)) console.error('Public server error:', error);
      const { html } = errorPage(error instanceof HttpError ? error.message : 'Something went wrong.');
      const status = error instanceof HttpError ? error.status : 500;
      res.writeHead(status, { ...HEADERS, ...(status === 429 && { 'Retry-After': '60' }) }).end(html);
    });
  });
  return { server, origin };
}
