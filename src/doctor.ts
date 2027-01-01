import { existsSync } from 'node:fs';
import { Resolver } from 'node:dns/promises';
import { request } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { listApps } from './auth/apps.ts';
import { isPaused, listFolders } from './core/folders.ts';
import { getPhone } from './core/phone.ts';
import { getMeta, type Store } from './core/store.ts';

const RENEW_DAYS = 14;
type Result = ['ok' | 'off' | 'problem', string];

/** Asks a public server for the address, because on a Tailscale device the name leads to the private one. */
async function publicAddress(hostname: string): Promise<string | undefined> {
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  for (const find of ['resolve4', 'resolve6'] as const) {
    const [address] = await resolver[find](hostname).catch(() => []);
    if (address) return address;
  }
}

/** Loads a page, from `address` if that is given instead of from where the name leads. */
function get(url: URL, address?: string): Promise<{ body: string; daysLeft: number }> {
  return new Promise((resolve, reject) => {
    const { hostname, host, port, pathname: path } = url;
    const req = request({ host: address ?? hostname, port, path, servername: hostname, headers: { host }, agent: false, signal: AbortSignal.timeout(10_000) }, (res) => {
      const daysLeft = Math.floor((Date.parse((res.socket as TLSSocket).getPeerCertificate().valid_to) - Date.now()) / 86_400_000);
      let body = '';
      res.setEncoding('utf8').on('data', (d) => (body += d)).on('end', () => resolve({ body, daysLeft })).on('error', reject);
    });
    req.on('error', reject).end();
  });
}

const reason = (error: unknown) => (error as NodeJS.ErrnoException).code ?? (error as Error).message;
const isOurs = (body: string, origin: string) => body.includes(`"resource":"${origin}/mcp"`);
const HINT = 'With Tailscale, look whether it is connected. After a start, it can take some minutes until the whole internet knows the address';
const METADATA = '/.well-known/oauth-protected-resource';

async function checkPublic(origin: string, port: number): Promise<Result> {
  const local = await fetch(`http://127.0.0.1:${port}${METADATA}`, { signal: AbortSignal.timeout(3000) }).then((r) => r.text(), () => '');
  if (!isOurs(local, origin)) return ['off', 'Chat websites cannot connect now. To let them: tab2local start'];
  if (!origin.startsWith('https:')) return ['ok', `Runs at ${origin}, for this computer only`];
  const url = new URL(METADATA, origin);
  const address = await publicAddress(url.hostname);
  if (!address) return ['problem', `${url.hostname} has no address on the internet. The tunnel is off, or the name is wrong. ${HINT}`];
  try {
    const { body, daysLeft } = await get(url, address);
    if (!isOurs(body, origin)) return ['problem', `${origin} answers, but it is not this Tab2Local. The tunnel has to lead to port ${port}`];
    if (daysLeft < RENEW_DAYS) return ['problem', `The certificate of ${url.hostname} ends in ${daysLeft} days. Its renewal does not work`];
    return ['ok', `Chat websites reach ${origin}/mcp. Its certificate is valid for ${daysLeft} more days`];
  } catch (error) {
    return ['problem', `${origin} cannot be reached from the internet (${reason(error)}). ${HINT}`];
  }
}

async function checkPhone(url: string): Promise<Result> {
  const page = new URL(url);
  const address = await publicAddress(page.hostname);
  if (address && (await get(page, address).then(() => true, () => false))) {
    return ['problem', `The review page answers on the internet at ${url}. Turn that off now: tailscale funnel --https=${page.port || 443} off`];
  }
  try {
    const { body } = await get(page);
    return body.includes('Tab2Local') ? ['ok', `Your own devices reach the review page at ${url}`] : ['off', `Your phone gets no review page: "tab2local start" or "tab2local review" is not running`];
  } catch (error) {
    return ['problem', `Your phone cannot reach ${url} (${reason(error)}). "tab2local phone" shows the steps`];
  }
}

/** Looks at everything that has to work together. `reviewUrl` is where the review page runs now, if it does. */
export async function diagnose(store: Store, publicPort: number, reviewUrl: string | null): Promise<Result[]> {
  const folders = listFolders(store).map(({ alias, path, mode, auto }): Result =>
    existsSync(path) ? ['ok', `Folder "${alias}" (${auto ? 'applies changes automatically' : mode}): ${path}`] : ['problem', `Folder "${alias}" is not there: ${path}. If it is gone for good: tab2local unshare ${alias}`],
  );
  const publicUrl = getMeta(store, 'public_url');
  const phone = getPhone(store);
  const apps = listApps(store);
  return [
    ['ok', `Node.js ${process.versions.node}, data in ${store.dir}`],
    ...(isPaused(store) ? [['off', 'You paused Tab2Local, so no AI can use it. To go on, press Resume on the review page'] as Result] : []),
    ...(folders.length > 0 ? folders : [['off', 'No folder is shared. To share one: tab2local share <folder>'] as Result]),
    reviewUrl ? ['ok', `The review page runs at ${reviewUrl}`] : ['off', 'The review page does not run. To open it: tab2local review'],
    publicUrl ? await checkPublic(publicUrl, publicPort) : ['off', 'Chat websites are not set up. To do that: tab2local start'],
    ...(publicUrl ? [['ok', `Connected chat websites: ${apps.map((app) => app.site).join(', ') || 'none'}`] as Result] : []),
    phone ? await checkPhone(phone.url) : ['off', 'Approving from the phone is not set up. To do that: tab2local phone'],
  ];
}
