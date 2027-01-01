import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import path from 'node:path';
import { PeekError } from './core/pathguard.ts';

/** Runs the Tailscale program. With `isShown` the user sees what it says and can answer it. */
type Tailscale = (args: string[], isShown?: boolean) => { status: number | null; stdout: string };
/** What an address of this computer leads to, as "tailscale funnel status --json" tells it. */
interface Config {
  TCP?: Record<string, unknown>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
}

const OTHER_WAY = 'Another tunnel works too: peekfile start --url https://<its address>\nApps on this computer, such as Claude Code, need none of this: peekfile connect';

function installed(): Tailscale {
  // On Windows not looked up by name: that would also find a tailscale.exe in the current folder.
  const places = { win32: path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe'), darwin: '/Applications/Tailscale.app/Contents/MacOS/Tailscale' } as Record<string, string>;
  const place = places[process.platform];
  const program = place && (process.platform === 'win32' || existsSync(place)) ? place : 'tailscale';
  return (args, isShown = false) => {
    const { error, status, stdout } = spawnSync(program, args, { encoding: 'utf8', stdio: isShown ? 'inherit' : ['ignore', 'pipe', 'ignore'], windowsHide: true, ...(!isShown && { timeout: 15_000 }) });
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      throw new PeekError(`Chat websites are on the internet, so they need a public address for this computer. Tailscale makes one:

  1. Install it from https://tailscale.com/download and sign in. Personal use is free.
  2. Run "peekfile start" again. It does the rest.

${OTHER_WAY}`);
    }
    return { status, stdout: stdout ?? '' };
  };
}

/**
 * The public address that leads to `port`. If there is none yet, Tailscale turns it on once the user agrees.
 * `ask` is missing where nobody can answer.
 */
export async function publicAddress(port: number, ask: ((question: string) => Promise<boolean>) | undefined, tailscale: Tailscale = installed()): Promise<string> {
  const read = <T>(...args: string[]): T | undefined => {
    try {
      return (JSON.parse(tailscale(args).stdout) as T | null) ?? undefined;
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  };
  const state = read<{ BackendState?: string; Self?: { DNSName?: string } }>('status', '--json', '--peers=false');
  if (state?.BackendState !== 'Running') throw new PeekError('Tailscale is installed, but not connected. Open it, sign in and turn it on. Then run "peekfile start" again.');
  const host = state.Self?.DNSName?.replace(/\.$/, '');
  if (!host) throw new PeekError('Tailscale has no name for this computer. Turn on MagicDNS at https://login.tailscale.com/admin/dns, then run "peekfile start" again.');

  const config = () => read<Config>('funnel', 'status', '--json') ?? {};
  const leadsHere = ({ Web }: Config, place: string) => {
    const handlers = Object.entries(Web?.[place]?.Handlers ?? {});
    return handlers.length === 1 && handlers[0]![0] === '/' && [`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(handlers[0]![1].Proxy ?? '');
  };
  /** The address that is on the internet now and leads to PeekFile, and nowhere else. */
  const findOn = (now: Config) => {
    const place = Object.keys(now.AllowFunnel ?? {}).find((at) => now.AllowFunnel![at] && at.startsWith(`${host}:`) && leadsHere(now, at));
    return place && new URL(`https://${place}`).origin;
  };
  const before = config();
  const address = findOn(before);
  if (address) return address;

  const command = `tailscale funnel --bg ${port}`;
  // Funnel puts everything behind this port on the internet, also what the user set up for their own devices only.
  if (before.TCP?.['443'] && !leadsHere(before, `${host}:443`)) {
    throw new PeekError(`https://${host} already leads to something else on this computer, and PeekFile leaves that alone. "tailscale serve status" shows it.

Either free it, if you no longer need it, and run "peekfile start" again:

  tailscale serve --https=443 off

Or use another port:

  tailscale funnel --bg --https=10000 ${port}
  peekfile start --url https://${host}:10000`);
  }
  if (!ask) throw new PeekError(`This computer needs a public address first. Run "peekfile start" in a terminal, which asks before it turns one on. Or do it yourself:\n\n  ${command}\n  peekfile start --url https://${host}`);
  const isWanted = await ask(`Chat websites are on the internet, so they need a public address for this computer. Tailscale can turn this one on:

  https://${host}

Anyone can see this name and open the address, but without a code from you they get no further than the sign-in page. It leads only to port ${port} of this computer, where PeekFile answers while it runs. To turn it off again: tailscale funnel --https=443 off

Turn it on? [y/N] `);
  if (!isWanted) throw new PeekError(`Nothing was changed.\n\n${OTHER_WAY}`);

  // Whatever listens on this port is on the internet from now on, so make sure first that it is not another program.
  const holder = createServer((socket) => socket.destroy()).listen(port, '127.0.0.1');
  await once(holder, 'listening');
  try {
    tailscale(['funnel', '--bg', String(port)], true);
  } finally {
    holder.close();
  }
  const turnedOn = findOn(config());
  if (!turnedOn) throw new PeekError('Tailscale did not turn the address on. Its own message is above. Once that is solved, run "peekfile start" again.');
  console.log('\nThe address is on. The first time, it can take some minutes until the whole internet knows it. "peekfile doctor" checks that.\n');
  return turnedOn;
}
