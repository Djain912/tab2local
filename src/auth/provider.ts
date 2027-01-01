import { generateKeyPairSync } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type AuthInfo, OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import Provider, { type ClientMetadata, errors, interactionPolicy } from 'oidc-provider';
import { type Db, siteOf } from './apps.ts';
import { Storage } from './storage.ts';

export const SCOPES = ['files:read', 'files:propose'];
const MINUTE = 60;
const DAY = 24 * 60 * MINUTE;
const USER = 'user';

/** The only addresses that may receive the result of a sign-in. docs/DECISIONS.md says where each comes from. */
const CALLBACKS = [
  /^https:\/\/claude\.(ai|com)\/api\/mcp\/auth_callback$/,
  /^https:\/\/chatgpt\.com\/(connector_platform_oauth_redirect|connector\/oauth\/[\w-]+)$/,
  /^https:\/\/callback\.mistral\.ai\/v1\/integrations_auth\/oauth2_callback$/,
  /^https:\/\/(www|enterprise)\.perplexity\.ai\/rest\/connections\/oauth_callback$/,
  /^https:\/\/(grok\.com|console\.x\.ai)\/connectors-oauth-exchange-code\/$/,
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?\/[\w/.-]*$/,
];

const KEPT = ['client_id', 'client_id_issued_at', 'client_secret', 'client_secret_expires_at', 'client_name', 'redirect_uris', 'token_endpoint_auth_method'];

/** Runs whenever an app registers, and whenever it is loaded again. */
function checkApp(app: ClientMetadata): void {
  const uris = [app.redirect_uris ?? []].flat();
  if (uris.length > 10) throw new errors.InvalidRedirectUri('too many redirect_uris');
  for (const uri of uris) {
    if (String(uri).length <= 500 && CALLBACKS.some((known) => known.test(uri))) continue;
    console.error('Refused an app that is not on the list of known apps. It wants its answers at', JSON.stringify(String(uri).slice(0, 200)).replace(/[^ -~]/g, '?'));
    throw new errors.InvalidRedirectUri('Tab2Local does not know this app: its redirect_uri is not on the list');
  }
  // Other fields could loosen the rules, or make this computer fetch addresses that a stranger chose.
  for (const field of Object.keys(app)) if (!KEPT.includes(field)) delete app[field];
  if (typeof app.client_name === 'string') app.client_name = app.client_name.slice(0, 100);
  // "native" makes the port of a program on this computer irrelevant: it changes with every start.
  Object.assign(app, { application_type: 'native', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
}

export function createProvider({ db }: Db, issuer: string, resource: string, errorPage: (reason: string, advice?: string) => { headers: Record<string, string>; html: string }): Provider {
  const policy = interactionPolicy.base();
  // Without this, a browser that connected once could connect again without a code.
  policy.get('login')!.checks.add(new interactionPolicy.Check('pairing', 'a pairing code is needed', 'login_required', (ctx) => !ctx.oidc.result?.login));

  const provider = new Provider(issuer, {
    adapter: (model) => new Storage(model, db),
    clientAuthMethods: ['none', 'client_secret_basic', 'client_secret_post'],
    clientDefaults: { id_token_signed_response_alg: 'ES256' },
    enabledJWA: { idTokenSigningAlgValues: ['ES256'] },
    // The library wants a key, but signs nothing with it: our tokens are random and are looked up.
    jwks: { keys: [generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }) as never] },
    // Ours belong to the tools' address, see getResourceServerInfo. Listed here they would be asked for twice.
    scopes: [],
    discovery: { scopes_supported: SCOPES },
    pkce: { required: () => true },
    responseTypes: ['code'],
    expiresWithSession: () => false,
    issueRefreshToken: () => true,
    rotateRefreshToken: true,
    ttl: { AccessToken: 60 * MINUTE, AuthorizationCode: MINUTE, Grant: 365 * DAY, Interaction: 10 * MINUTE, RefreshToken: 30 * DAY, Session: 10 * MINUTE },
    findAccount: (_ctx, id) => ({ accountId: id, claims: () => ({ sub: id }) }),
    interactions: { policy, url: (_ctx, interaction) => `/pair/${interaction.uid}` },
    routes: { authorization: '/authorize', token: '/token', registration: '/register', revocation: '/revoke', jwks: '/jwks' },
    extraClientMetadata: { properties: ['software_id'], validator: (_ctx, _key, _value, app) => checkApp(app) },
    fetch: () => Promise.reject(new Error('Tab2Local makes no requests of its own')),
    features: {
      devInteractions: { enabled: false },
      dPoP: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      registration: { enabled: true, issueRegistrationAccessToken: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, wanted) => {
          if (wanted !== resource) throw new errors.InvalidTarget(`this server only gives access to ${resource}`);
          return { scope: SCOPES.join(' '), audience: resource, accessTokenFormat: 'opaque' };
        },
      },
      revocation: { enabled: true, allowedPolicy: (_ctx, client, token) => token.clientId === client.clientId },
      rpInitiatedLogout: { enabled: false },
      userinfo: { enabled: false },
    },
    renderError: (ctx, out) => {
      const isForgotten = out.error === 'invalid_client';
      const { headers, html } = errorPage(String(out.error_description ?? out.error), isForgotten ? 'Remove Tab2Local from the chat app and add it again.' : undefined);
      ctx.set(headers);
      ctx.body = html;
    },
  });
  provider.proxy = true;
  provider.on('server_error', (_ctx, error) => console.error('Sign-in error:', error));
  return provider;
}

/** Sends the browser back to the app, with access for it. Call this only after a right pairing code. */
export async function grantAccess(provider: Provider, resource: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { params } = await provider.interactionDetails(req, res);
  const grant = new provider.Grant({ accountId: USER, clientId: String(params.client_id) });
  grant.addResourceScope(resource, String(params.scope));
  await provider.interactionFinished(req, res, { login: { accountId: USER, remember: false }, consent: { grantId: await grant.save() } });
}

export async function verifyAccessToken(provider: Provider, value: string): Promise<AuthInfo> {
  const token = await provider.AccessToken.find(value);
  const client = token?.clientId && (await provider.Client.find(token.clientId));
  // A token that was made while the user disconnected the app has no grant.
  if (!token || !client || !(await provider.Grant.find(token.grantId!))) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The token is unknown, expired or revoked');
  return {
    token: value,
    clientId: client.clientId,
    scopes: [...token.scopes],
    expiresAt: token.exp,
    ...(typeof token.aud === 'string' && { resource: new URL(token.aud) }),
    extra: { site: siteOf(client.redirectUris ?? []) },
  };
}
