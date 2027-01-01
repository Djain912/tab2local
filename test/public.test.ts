import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Client, type OAuthClientProvider, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPairingCode } from '../src/auth/pairing.ts';
import { listApps, revokeApps } from '../src/auth/apps.ts';
import { shareFolder } from '../src/core/folders.ts';
import { listWaiting } from '../src/core/changes.ts';
import { createPin } from '../src/core/phone.ts';
import { openStore, type Store } from '../src/core/store.ts';
import { startPublic } from '../src/http/public.ts';
import { tempDir, write } from './helpers.ts';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
let store: Store;
let origin: string;
let server: http.Server;
let base: string;

beforeEach(async () => {
  base = tempDir();
  write(path.join(base, 'work'), { 'a.txt': 'hello\n', '.env': 'KEY=1' });
  store = openStore(path.join(base, 'data'));
  shareFolder(store, path.join(base, 'work'), 'notes', 'propose');
  ({ server, origin } = await startPublic(store, 0));
});
afterEach(() => {
  vi.useRealTimers();
  server.closeAllConnections();
  server.close();
  store.db.close();
});

const MINUTE = 60_000;
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** What strangers left behind, all of it newer than what is there now. */
function flood(count: number) {
  const add = store.db.prepare("INSERT INTO auth (model, key, payload, expires_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) SELECT ?, 'junk' || i, '{}', ? FROM n");
  for (const [model, minutes] of [['Client', 30 * 24 * 60], ['Interaction', 10], ['Session', 10]] as const) add.run(count, model, Date.now() + minutes * MINUTE);
}

/** A browser: keeps cookies by path and does not follow redirects by itself. */
function browser() {
  const jar = new Map<string, { path: string; value: string }>();
  return async (url: string, form?: Record<string, string>) => {
    const to = new URL(url, origin);
    const cookie = [...jar].filter(([, c]) => to.pathname.startsWith(c.path)).map(([name, c]) => `${name}=${c.value}`).join('; ');
    const res = await fetch(to, { redirect: 'manual', headers: { cookie }, ...(form && { method: 'POST', body: new URLSearchParams(form) }) });
    for (const line of res.headers.getSetCookie()) {
      const [, name, value, rest] = /^([^=]+)=([^;]*)(.*)$/.exec(line)!;
      jar.set(name!, { value: value!, path: /path=([^;]+)/i.exec(rest!)?.[1] ?? '/' });
    }
    return { status: res.status, location: res.headers.get('location') ?? '', headers: res.headers, body: await res.text() };
  };
}

const register = async (metadata: Record<string, unknown> = {}) => {
  const res = await fetch(`${origin}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...metadata }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const token = async (form: Record<string, string>) => {
  const res = await fetch(`${origin}/token`, { method: 'POST', body: new URLSearchParams(form) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const mcp = (accessToken?: string) =>
  fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(accessToken && { authorization: `Bearer ${accessToken}` }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
const toolsOf = async (accessToken: string) => [...(await (await mcp(accessToken)).text()).matchAll(/"name":"(\w+)"/g)].map((m) => m[1]);

const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const authorizeUrl = (client_id: string, more: Record<string, string | undefined> = {}) => {
  const params = { client_id, response_type: 'code', redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 's1', scope: 'files:read files:propose', resource: `${origin}/mcp`, ...more };
  return `/authorize?${new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined))}`;
};
/** Goes through the pairing page and returns the address the app is sent back to. */
async function pair(client_id: string, more: Record<string, string | undefined> = {}, go = browser()): Promise<URL> {
  const { location } = await go(authorizeUrl(client_id, more));
  expect(location).toContain('/pair/');
  const done = await go(location, { code: createPairingCode(store) });
  expect(done.status).toBe(303);
  return new URL((await go(done.location)).location);
}
async function connect(more: Record<string, string | undefined> = {}) {
  const { client_id } = (await register()).body;
  const code = (await pair(client_id, more)).searchParams.get('code')!;
  const { status, body } = await token({ grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: CALLBACK });
  expect(status).toBe(200);
  return { client_id: client_id as string, code, access: body.access_token as string, refresh: body.refresh_token as string, body };
}

describe('discovery', () => {
  test('no token or a wrong one gives 401 that leads to correct metadata', async () => {
    for (const bad of [undefined, 'nonsense', 'a'.repeat(5000)]) {
      const res = await mcp(bad);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
    }
    for (const where of ['', '/mcp']) {
      expect(await (await fetch(`${origin}/.well-known/oauth-protected-resource${where}`)).json()).toMatchObject({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ['files:read', 'files:propose'],
      });
    }
    for (const name of ['openid-configuration', 'oauth-authorization-server']) {
      const res = await fetch(`${origin}/.well-known/${name}`, { headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'ftp' } });
      expect(await res.json()).toMatchObject({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        code_challenge_methods_supported: ['S256'],
        response_types_supported: ['code'],
        authorization_response_iss_parameter_supported: true,
        token_endpoint_auth_methods_supported: expect.arrayContaining(['none']),
      });
    }
  });

  test('the review page and everything else is absent', async () => {
    for (const url of ['/', '/login?key=x', '/history', '/health', '/change/000000000000', '/change/000000000000/approve', '/session/end/confirm', '/me', '/register/x', '/pair', '/mcp/x', '/device', '//evil.example/mcp', '/MCP', '/mcp/'])
      for (const method of ['GET', 'POST']) expect((await fetch(origin + url, { method, redirect: 'manual' })).status, `${method} ${url}`).toBe(404);
  });
});

describe('connecting', () => {
  test.each(['legacy', 'auto'] as const)('the official client signs in, reads and proposes, %s protocol', async (mode) => {
    let saved: any = {};
    let sentTo: URL | undefined;
    const authProvider: OAuthClientProvider = {
      redirectUrl: CALLBACK,
      clientMetadata: { client_name: 'Test chat', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' },
      clientInformation: () => saved.client,
      saveClientInformation: (client) => void (saved.client = client),
      tokens: () => saved.tokens,
      saveTokens: (tokens) => void (saved.tokens = tokens),
      redirectToAuthorization: (url) => void (sentTo = url),
      saveCodeVerifier: (v) => void (saved.verifier = v),
      codeVerifier: () => saved.verifier,
    };
    const open = () => new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider });
    const client = () => new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode }, capabilities: { elicitation: { url: {} } } });
    const first = open();
    await expect(client().connect(first)).rejects.toThrow();

    const go = browser();
    const { location } = await go(sentTo!.pathname + sentTo!.search);
    const page = await go(location);
    expect(page.body).toContain('Test chat');
    expect(page.body).toContain('claude.ai');
    const back = new URL((await go((await go(location, { code: createPairingCode(store) })).location)).location);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get('iss')).toBe(origin);
    await first.finishAuth(back.searchParams);

    const chat = client();
    await chat.connect(open());
    expect(chat.getProtocolEra()).toBe(mode === 'legacy' ? 'legacy' : 'modern');
    expect((await chat.listTools()).tools).toHaveLength(10);
    const read = await chat.callTool({ name: 'read_file', arguments: { path: 'notes/a.txt' } });
    expect((read.content as { text: string }[])[1]!.text).toBe('hello\n');
    expect((await chat.callTool({ name: 'read_file', arguments: { path: 'notes/.env' } })).isError).toBe(true);
    const proposed = await chat.callTool({ name: 'propose_changes', arguments: { title: 'New', files: [{ path: 'notes/b.txt', base_sha256: null, content: 'new\n' }] } });
    expect((proposed.content as { text: string }[])[0]!.text).toContain('"status":"pending"');
    expect(readdirSync(path.join(base, 'work'))).toEqual(['.env', 'a.txt']);

    // With phone review on: a link to open where the protocol allows it, and the same link as text elsewhere.
    createPin(store, 'https://pc.example.ts.net:8443');
    const links: string[] = [];
    chat.setRequestHandler('elicitation/create', async ({ params }) => (links.push((params as { url: string }).url), { action: 'accept' }));
    const second = await chat.callTool({ name: 'propose_changes', arguments: { title: 'New', files: [{ path: 'notes/c.txt', base_sha256: null, content: 'new\n' }] } });
    const { change_id, next = '' } = JSON.parse((second.content as { text: string }[])[0]!.text);
    const link = `https://pc.example.ts.net:8443/change/${change_id}`;
    if (mode === 'legacy') expect(next).toContain(link);
    else expect(links).toEqual([link]);
    expect(listWaiting(store), 'one change per proposal').toHaveLength(2);
    await chat.close();
    expect(readFileSync(path.join(store.dir, 'audit.log'), 'utf8')).toContain('"by":"ai at claude.ai","action":"propose_changes"');
  });

  test('works for apps that ask for no scope or no resource, and for apps with a secret', async () => {
    const { access } = await connect({ scope: undefined, resource: undefined });
    for (const scope of ['openid', 'openid files:read']) expect((await connect({ scope })).body, 'the key that is new with each start signs nothing').not.toHaveProperty('id_token');
    expect(await toolsOf(access)).toContain('propose_changes');

    const { body } = await register({ token_endpoint_auth_method: 'client_secret_post', redirect_uris: ['https://callback.mistral.ai/v1/integrations_auth/oauth2_callback'], unknown_field: 1 });
    const code = (await pair(body.client_id, { redirect_uri: body.redirect_uris[0] })).searchParams.get('code')!;
    const form = { grant_type: 'authorization_code', client_id: body.client_id, code, code_verifier: verifier, redirect_uri: body.redirect_uris[0] };
    expect((await token(form)).status, 'without the secret').toBeGreaterThanOrEqual(400);
    expect((await token({ ...form, client_secret: body.client_secret })).status).toBe(200);
  });

  test('gives the state back as it was', async () => {
    const { client_id } = (await register()).body;
    const go = browser();
    const { location } = await go(`${authorizeUrl(client_id, { state: undefined })}&state=a?b=c%26d`);
    const done = await go(location, { code: createPairingCode(store) });
    expect(new URL((await go(done.location)).location).searchParams.get('state')).toBe('a?b=c&d');
  });

  test('an app that asks only to read cannot propose', async () => {
    const { access } = await connect({ scope: 'files:read' });
    expect(await toolsOf(access)).toEqual(['list_folders', 'project_map', 'list_directory', 'search_files', 'read_file', 'read_files', 'read_command_output']);
  });

  test('only known return addresses are accepted', async () => {
    const good = [CALLBACK, 'https://claude.com/api/mcp/auth_callback', 'https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/AbC_1-2', 'https://callback.mistral.ai/v1/integrations_auth/oauth2_callback', 'https://www.perplexity.ai/rest/connections/oauth_callback', 'https://grok.com/connectors-oauth-exchange-code/', 'https://console.x.ai/connectors-oauth-exchange-code/', 'http://localhost:3118/callback', 'http://127.0.0.1:9/x'];
    for (const uri of good) expect((await register({ redirect_uris: [uri] })).status, uri).toBe(201);
    const bad = ['https://evil.example/cb', 'https://claude.ai.evil.example/api/mcp/auth_callback', 'https://claude.ai@evil.example/api/mcp/auth_callback', 'https://claude.ai/other', 'https://claude.ai/api/mcp/auth_callback/../../../x', 'https://claude.ai/api/mcp/auth_callback?next=//evil.example', 'http://claude.ai/api/mcp/auth_callback', 'https://chatgpt.com/connector/oauth/../../x', 'https://grok.com.evil.example/connectors-oauth-exchange-code/', 'https://x.ai/connectors-oauth-exchange-code/', 'http://localhost.evil.example/cb', 'http://192.168.0.2/cb', 'javascript:alert(1)', 'cursor://x/y'];
    for (const uri of bad) expect((await register({ redirect_uris: [uri] })).status, uri).toBe(400);
    expect((await register({ redirect_uris: [CALLBACK, 'https://evil.example/cb'] })).status, 'a good one hides a bad one').toBe(400);
    const { client_id } = (await register()).body;
    const refused = await browser()(authorizeUrl(client_id, { redirect_uri: 'https://claude.com/api/mcp/auth_callback' }));
    expect(refused).toMatchObject({ status: 400, location: '' });
  });

  test('PKCE with S256, the right address and a known app are required', async () => {
    const { client_id } = (await register()).body;
    const go = browser();
    for (const more of [{ code_challenge: undefined, code_challenge_method: undefined }, { code_challenge_method: 'plain' }, { resource: 'https://other.example/mcp' }, { response_type: 'token' }]) {
      const { location, status } = await go(authorizeUrl(client_id, more));
      expect(location, JSON.stringify(more)).not.toContain('/pair/');
      if (status !== 400) expect(location).toMatch(/^https:\/\/claude\.ai\/.*[?#&]error=/);
    }
    expect((await go(authorizeUrl('unknown'))).status).toBe(400);
  });
});

describe('the pairing code', () => {
  const open = async () => {
    const go = browser();
    const { location } = await go(authorizeUrl((await register()).body.client_id));
    return (code: string) => go(location, { code });
  };

  test('works once, however it is typed', async () => {
    const code = createPairingCode(store);
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    expect((await (await open())(` ${code.toLowerCase().replace('-', ' ')} `)).status).toBe(303);
    expect((await (await open())(code)).status).toBe(403);
    const twice = await open();
    const again = createPairingCode(store);
    expect([(await twice(again)).status, (await twice(again)).status], 'a double click').toEqual([303, 303]);
  });

  test('survives the wrong tries of strangers', async () => {
    const [stranger, user] = [await open(), await open()];
    const code = createPairingCode(store);
    for (let i = 0; i < 20; i++) expect((await stranger('AAAA-AAAA')).status).toBe(403);
    expect((await user(code)).status).toBe(303);
  });

  test('dies after two minutes, when a new one is made, and when the clock was wrong', async () => {
    const submit = await open();
    const old = createPairingCode(store);
    const current = createPairingCode(store);
    expect((await submit(old)).status, 'replaced by a new code').toBe(403);
    expect((await submit('')).status).toBe(403);
    later(-5 * 60 * MINUTE);
    expect((await submit(current)).status, 'the clock moved back five hours').toBe(403);
    vi.useRealTimers();
    later(2 * MINUTE + 1);
    expect((await submit(current)).status, 'expired').toBe(403);
    expect(listApps(store)).toEqual([]);
  });

  test('is needed for every new connection, also in a browser that connected before', async () => {
    const go = browser();
    const { client_id } = (await register()).body;
    await pair(client_id, {}, go);
    expect((await go(authorizeUrl(client_id))).location).toContain('/pair/');
    expect(new URL((await go(authorizeUrl(client_id, { prompt: 'none' }))).location).searchParams.get('error')).toBe('login_required');
    expect((await go(authorizeUrl(client_id, { prompt: 'consent' }))).location).toContain('/pair/');
  });

  test('its page needs the browser that started, and shows hostile names as text', async () => {
    const { client_id } = (await register({ client_name: '<script>alert(1)</script>\u202e' })).body;
    const go = browser();
    const { location } = await go(authorizeUrl(client_id));
    const page = await go(location);
    expect(page.body).toContain('&lt;script&gt;');
    expect(page.body).not.toMatch(/<script|\u202e/);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.body, 'folder names are not for strangers').not.toContain('notes');
    const stranger = browser();
    expect((await stranger(location)).status).toBe(400);
    const code = createPairingCode(store);
    expect((await stranger(location, { code })).status).toBe(400);
    expect((await go(location, { code })).status, 'the stranger did not use it up').toBe(303);
  });
});

describe('tokens', () => {
  test('a code works once, and only for its app, verifier and address', async () => {
    const { client_id } = (await register()).body;
    const other = (await register()).body.client_id;
    const form = { grant_type: 'authorization_code', client_id, code_verifier: verifier, redirect_uri: CALLBACK };
    for (const wrong of [{ client_id: other }, { code_verifier: 'x'.repeat(43) }, { redirect_uri: 'https://claude.com/api/mcp/auth_callback' }]) {
      const code = (await pair(client_id)).searchParams.get('code')!;
      expect((await token({ ...form, code, ...wrong })).body.error, JSON.stringify(wrong)).toBe('invalid_grant');
    }
    const connected = await connect();
    expect((await mcp(connected.access)).status).toBe(200);
    expect((await token({ ...form, client_id: connected.client_id, code: connected.code })).body.error).toBe('invalid_grant');
    expect((await mcp(connected.access)).status, 'a stolen code that is tried again cuts the connection').toBe(401);
  });

  const renew = (client_id: string, refresh_token: string) => token({ grant_type: 'refresh_token', client_id, refresh_token });

  test('refresh tokens rotate, and using an old one later cuts the connection', async () => {
    const { client_id, access, refresh, body } = await connect();
    expect(body.expires_in).toBe(3600);
    const again = await renew(client_id, refresh);
    expect(again.status).toBe(200);
    expect(again.body.refresh_token).not.toBe(refresh);
    expect((await mcp(again.body.access_token)).status).toBe(200);
    later(2 * MINUTE);
    expect((await renew(client_id, refresh)).body.error).toBe('invalid_grant');
    for (const t of [access, again.body.access_token]) expect((await mcp(t)).status).toBe(401);
    expect((await renew(client_id, again.body.refresh_token)).body.error).toBe('invalid_grant');
  });

  test('a renewal whose answer got lost can be repeated', async () => {
    const { client_id, access, refresh } = await connect();
    await renew(client_id, refresh);
    later(MINUTE / 2);
    const again = await renew(client_id, refresh);
    expect(again.status).toBe(200);
    for (const t of [access, again.body.access_token]) expect((await mcp(t)).status).toBe(200);
  });

  test('renewals at the same moment all work, and later only one of them goes on', async () => {
    const { client_id, refresh } = await connect();
    const all = await Promise.all([0, 1, 2].map(() => renew(client_id, refresh)));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    for (const { body } of all) expect((await mcp(body.access_token)).status).toBe(200);
    later(50 * MINUTE);
    const [kept, thief] = all.map((r) => r.body.refresh_token as string);
    const next = await renew(client_id, kept!);
    expect(next.status).toBe(200);
    later(2 * MINUTE);
    expect((await mcp(next.body.access_token)).status).toBe(200);
    expect((await renew(client_id, thief!)).body.error, 'two holders of one connection').toBe('invalid_grant');
    expect((await mcp(next.body.access_token)).status).toBe(401);
  });

  test('expired tokens and tokens for another address are refused', async () => {
    const { access } = await connect();
    const change = (field: string, value: unknown) => store.db.prepare("UPDATE auth SET payload = json_set(payload, ?, ?) WHERE model = 'AccessToken'").run(`$.${field}`, value as never);
    change('aud', 'https://other.example/mcp');
    expect((await mcp(access)).status).toBe(401);
    change('aud', `${origin}/mcp`);
    expect((await mcp(access)).status).toBe(200);
    change('exp', Math.floor(Date.now() / 1000) - 60);
    expect((await mcp(access)).status).toBe(401);
  });

  test('a restart keeps the connection, and idle connections last 30 days', async () => {
    const { client_id, access, refresh } = await connect();
    const port = Number(new URL(origin).port);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ({ server } = await startPublic(store, port));
    // The first try may still use a connection to the old server.
    await expect.poll(() => mcp(access).then((r) => r.status, () => 0)).toBe(200);
    expect((await token({ grant_type: 'refresh_token', client_id, refresh_token: refresh })).status).toBe(200);
    const days = store.db.prepare("SELECT model, round((max(expires_at) - ?) / 86400000.0) AS days FROM auth WHERE model IN ('RefreshToken', 'Grant') GROUP BY model ORDER BY model").all(Date.now());
    expect(days.map((d) => ({ ...d }))).toEqual([{ model: 'Grant', days: 365 }, { model: 'RefreshToken', days: 30 }]);
  });

  test('revoke cuts one app or all of them at once', async () => {
    const claude = await connect();
    const { body } = await register({ redirect_uris: ['http://localhost:3118/callback'], client_name: 'Local' });
    const code = (await pair(body.client_id, { redirect_uri: 'http://localhost:3118/callback' })).searchParams.get('code')!;
    const local = (await token({ grant_type: 'authorization_code', client_id: body.client_id, code, code_verifier: verifier, redirect_uri: 'http://localhost:3118/callback' })).body;
    expect(listApps(store).map((a) => [a.site, a.name])).toEqual([['claude.ai', 'Claude'], ['localhost', 'Local']]);
    expect(revokeApps(store, 'claude.ai')).toBe(1);
    expect([(await mcp(claude.access)).status, (await mcp(local.access_token)).status]).toEqual([401, 200]);
    expect((await token({ grant_type: 'refresh_token', client_id: claude.client_id, refresh_token: claude.refresh })).status).toBeGreaterThanOrEqual(400);
    expect(revokeApps(store)).toBe(1);
    expect((await mcp(local.access_token)).status).toBe(401);
    expect(listApps(store)).toEqual([]);
  });

  test('an app that was disconnected can connect again, with a new code', async () => {
    const { client_id, access } = await connect();
    const [id] = listApps(store).map((app) => app.id);
    expect(revokeApps(store, id)).toBe(1);
    expect((await pair(client_id)).searchParams.get('code')).toBeTruthy();
    expect((await mcp(access)).status).toBe(401);
    revokeApps(store);
    expect(listApps(store)).toEqual([]);
    expect((await pair(client_id)).searchParams.get('code')).toBeTruthy();
  });

  test('a disconnect wins over a renewal that is under way', async () => {
    const { client_id, refresh } = await connect();
    const answers = await Promise.all([renew(client_id, refresh), ...Array.from({ length: 40 }, async (_, i) => {
      await new Promise((resolve) => setTimeout(resolve, i / 4));
      return i === 20 ? void revokeApps(store) : undefined;
    })]);
    const [{ body }] = answers as [Awaited<ReturnType<typeof renew>>];
    if (body.access_token) expect((await mcp(body.access_token)).status).toBe(401);
    // The same, with the worst timing: the new tokens are saved after the disconnect.
    const second = await connect();
    store.db.prepare("DELETE FROM auth WHERE model = 'Grant'").run();
    expect((await mcp(second.access)).status).toBe(401);
    expect((await renew(second.client_id, second.refresh)).body.error).toBe('invalid_grant');
    expect(listApps(store)).toEqual([]);
  });

  test('a request that began before the disconnect gets nothing after it', async () => {
    const { client_id, access } = await connect();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'notes/a.txt' } } });
    const held = async (cut: boolean) => {
      const answer = new Promise<string>((resolve, reject) => {
        const req = http.request(`${origin}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': body.length } }, (res) => {
          let text = '';
          res.on('data', (d) => (text += d)).on('end', () => resolve(text));
        });
        req.on('error', reject).flushHeaders();
        setTimeout(() => {
          if (cut) revokeApps(store, client_id);
          req.end(body);
        }, 200);
      });
      return answer;
    };
    expect(await held(false)).toContain('hello');
    expect(await held(true)).not.toContain('hello');
  });

  test('an app that has the code but not yet its tokens can be disconnected too', async () => {
    const { client_id } = (await register()).body;
    const code = (await pair(client_id)).searchParams.get('code')!;
    expect(revokeApps(store, 'claude.ai')).toBe(1);
    expect((await token({ grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: CALLBACK })).body.error).toBe('invalid_grant');
  });

  test('an app can end its own connection', async () => {
    const { client_id, access, refresh } = await connect();
    expect((await fetch(`${origin}/revoke`, { method: 'POST', body: new URLSearchParams({ client_id, token: refresh }) })).status).toBe(200);
    expect((await mcp(access)).status).toBe(401);
  });

  test('nothing secret is stored or logged in a usable form', async () => {
    const { access, refresh, code } = await connect();
    const again = createPairingCode(store);
    const stored = readdirSync(store.dir).map((f) => readFileSync(path.join(store.dir, f), 'latin1')).join('');
    for (const secret of [access, refresh, code, again, again.replace('-', '')]) expect(stored).not.toContain(secret);
  });
});

describe('strangers', () => {
  const from = (ip: string, url = '/.well-known/openid-configuration') =>
    new Promise<number>((resolve, reject) => http.get(origin + url, { headers: { 'x-forwarded-for': ip } }, (res) => (res.resume(), resolve(res.statusCode!))).on('error', reject));

  test('are slowed down one by one, while connected apps are not', async () => {
    const { access } = await connect();
    const answers: number[] = [];
    for (let i = 0; i < 125; i++) answers.push(await from('203.0.113.5'));
    expect(answers.filter((s) => s === 200)).toHaveLength(120);
    expect(answers.at(-1)).toBe(429);
    expect(await from('203.0.113.6')).toBe(200);
    for (let i = 0; i < 130; i++) if ((await mcp(access)).status !== 200) throw new Error(`stopped at ${i}`);
  });

  test('of one IPv6 network count as one', async () => {
    for (let i = 0; i < 120; i++) expect(await from(`2001:db8:1:${i.toString(16)}::1`)).toBe(200);
    expect(await from('2001:db8:1:ffff::1')).toBe(429);
    expect(await from('2001:db8:2::1')).toBe(200);
    expect(await from('::ffff:203.0.113.7')).toBe(200);
  });

  test('of one signed-in app are limited too, without holding up another app', async () => {
    const [{ access }, { access: other }] = [await connect(), await connect()];
    for (let i = 0; i < 300; i += 50) expect(await Promise.all(Array.from({ length: 50 }, () => mcp(access).then(async (r) => (await r.text(), r.status))))).toEqual(Array(50).fill(200));
    expect((await mcp(access)).status).toBe(429);
    expect((await mcp(other)).status).toBe(200);
  });

  test('are not kept out longer than a minute when the clock moves back', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    for (let i = 0; i < 121; i++) await from('203.0.113.8');
    expect(await from('203.0.113.8')).toBe(429);
    vi.setSystemTime(Date.now() - 5 * 60 * MINUTE);
    vi.advanceTimersByTime(MINUTE + 1);
    expect(await from('203.0.113.8')).toBe(200);
  });

  test('cannot fill the disk, and cannot push out a connected app', async () => {
    const { client_id, access } = await connect();
    store.db.prepare('UPDATE auth SET expires_at = expires_at - ?').run(340 * 24 * 60 * MINUTE);
    store.db.prepare("UPDATE auth SET expires_at = ? WHERE model = 'AccessToken'").run(Date.now() + 60 * MINUTE);
    flood(12_000);
    await browser()(authorizeUrl((await register()).body.client_id));
    for (const { n } of store.db.prepare("SELECT count(*) AS n FROM auth WHERE model IN ('Client', 'Interaction') GROUP BY model").all()) expect(n).toBeLessThanOrEqual(10_001);
    expect((await mcp(access)).status).toBe(200);
    expect((await browser()(authorizeUrl(client_id))).location).toContain('/pair/');
    expect((await fetch(`${origin}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'x'.repeat(100_000), redirect_uris: [CALLBACK] }) })).status).toBe(400);
    expect((await register({ client_name: 'x'.repeat(5000) })).body.client_name).toHaveLength(100);
    expect((await register({ redirect_uris: Array(11).fill(CALLBACK) })).status).toBe(400);
    expect((await register({ redirect_uris: [`http://localhost/${'x'.repeat(500)}`] })).status).toBe(400);
  });

  test('cannot push out a sign-in that is under way', async () => {
    const { client_id } = (await register()).body;
    const go = browser();
    const { location } = await go(authorizeUrl(client_id));
    flood(5000);
    await browser()(authorizeUrl((await register()).body.client_id));
    const done = await go(location, { code: createPairingCode(store) });
    expect(done.status).toBe(303);
    expect((await go(done.location)).location).toContain('code=');
  });

  test('an app that comes back days later can still connect, and a forgotten one is told what to do', async () => {
    const { client_id } = (await register()).body;
    later(20 * 24 * 60 * MINUTE);
    await register();
    expect((await browser()(authorizeUrl(client_id))).location).toContain('/pair/');
    later(11 * 24 * 60 * MINUTE);
    const page = await browser()(authorizeUrl(client_id));
    expect(page).toMatchObject({ status: 400, location: '' });
    expect(page.body).toContain('Remove Tab2Local from the chat app and add it again');
  });

  test('a request that is too large or broken gets an answer, and the server stays up', async () => {
    const { access } = await connect();
    const send = (body: string) => fetch(`${origin}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${access}` }, body }).then((r) => r.status);
    expect(await send('x'.repeat(5 * 1024 * 1024))).toBe(413);
    expect(await send('{')).toBe(400);
    expect((await fetch(`${origin}/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status).toBe(400);
    const status = await new Promise((resolve, reject) => http.request(`${origin}/mcp`, { method: 'TRACE', headers: { authorization: `Bearer ${access}` } }, (res) => (res.resume(), resolve(res.statusCode))).on('error', reject).end());
    expect(status, 'TRACE').toBe(405);
    expect((await mcp(access)).status).toBe(200);
  });
});
