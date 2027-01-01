import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { UserError } from './core/pathguard.ts';

/** The Tailscale program: `run` waits for its answer, `keep` leaves it running. */
export interface Tailscale {
  run(args: string[]): string;
  keep(args: string[]): ChildProcess;
}
/** What the addresses of this computer lead to, as "tailscale funnel status --json" tells it. */
interface Config {
  TCP?: Record<string, unknown>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
  /** Addresses that are on only as long as the program that asked for them runs. */
  Foreground?: Record<string, Config>;
}

const OTHER_WAY = 'Another tunnel works too: tab2local start --url https://<its address>\nApps on this computer, such as Claude Code, need none of this: tab2local connect';

function installed(): Tailscale {
  // On Windows not looked up by name: that would also find a tailscale.exe in the current folder.
  const places = { win32: path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe'), darwin: '/Applications/Tailscale.app/Contents/MacOS/Tailscale' } as Record<string, string>;
  const place = places[process.platform];
  const program = place && (process.platform === 'win32' || existsSync(place)) ? place : 'tailscale';
  return {
    run(args) {
      const { error, stdout } = spawnSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15_000 });
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return stdout ?? '';
      throw new UserError(`Chat websites are on the internet, so they need a public address for this computer. Tailscale makes one:

  1. Install it from https://tailscale.com/download and sign in. Personal use is free.
  2. Run "tab2local start" again. It does the rest.

${OTHER_WAY}`);
    },
    keep: (args) => spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }),
  };
}

function look(tailscale: Tailscale) {
  const read = <T>(...args: string[]): T | undefined => {
    const text = tailscale.run(args);
    try {
      return (JSON.parse(text) as T | null) ?? undefined;
    } catch {
      return undefined;
    }
  };
  const state = read<{ BackendState?: string; Self?: { DNSName?: string } }>('status', '--json', '--peers=false');
  return {
    isConnected: state?.BackendState === 'Running',
    host: state?.Self?.DNSName?.replace(/\.$/, ''),
    config: () => read<Config>('funnel', 'status', '--json') ?? {},
  };
}

/** Whether `place`, such as "pc.example.ts.net:443", leads to `port` of this computer and nowhere else. */
function leadsHere({ Web }: Config, place: string, port: number): boolean {
  const handlers = Object.entries(Web?.[place]?.Handlers ?? {});
  return handlers.length === 1 && handlers[0]![0] === '/' && [`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(handlers[0]![1].Proxy ?? '');
}

const isOn = (config: Config, place: string, port: number) => [config, ...Object.values(config.Foreground ?? {})].some((one) => one.AllowFunnel?.[place] && leadsHere(one, place, port));

/**
 * The public address that this computer gets from Tailscale, once the user agrees to it. Nothing is turned on yet.
 * `ask` is missing where nobody can answer.
 */
export async function choosePublicAddress(port: number, ask: ((question: string) => Promise<boolean>) | undefined, tailscale = installed()): Promise<string> {
  const { isConnected, host, config } = look(tailscale);
  if (!isConnected) throw new UserError('Tailscale is installed, but not connected. Open it, sign in and turn it on. Then run "tab2local start" again.');
  if (!host) throw new UserError('Tailscale has no name for this computer. Turn on MagicDNS at https://login.tailscale.com/admin/dns, then run "tab2local start" again.');
  const origin = `https://${host}`;
  const now = config();
  if (isOn(now, `${host}:443`, port)) return origin;
  if (now.TCP?.['443'] && !leadsHere(now, `${host}:443`, port)) {
    throw new UserError(`${origin} already leads to something else on this computer, and Tab2Local leaves that alone. "tailscale serve status" shows it.

Either free it, if you no longer need it, and run "tab2local start" again:

  tailscale serve --https=443 off

Or use another port:

  tab2local start --url ${origin}:10000`);
  }
  if (!ask) throw new UserError(`This computer needs a public address first. Run "tab2local start" in a terminal, which asks you about it. Or agree to it here:\n\n  tab2local start --url ${origin}`);
  const isWanted = await ask(`Chat websites are on the internet, so they need a public address for this computer. Tailscale can give it this one:

  ${origin}

Anyone can see this name and open the address, but without a code from you they get no further than the sign-in page. It is on only while Tab2Local runs, and leads to nothing else on this computer.

Use it? [y/N] `);
  if (!isWanted) throw new UserError(`Nothing was changed.\n\n${OTHER_WAY}`);
  return origin;
}

const LONGEST_WAIT = 60_000;

/**
 * Turns an address of Tailscale on for as long as this process runs, and again whenever Tailscale drops it.
 * Our server has to have `port` already, or another program could be the one on the internet.
 * Resolves with what the user has to know if it is not on soon. Other tunnels are left to the user.
 */
export async function keepPublic(origin: string, port: number, tailscale = installed(), patience = 10_000): Promise<string | undefined> {
  const { hostname, port: own } = new URL(origin);
  if (!hostname.endsWith('.ts.net')) return undefined;
  let seen;
  try {
    seen = look(tailscale);
  } catch {
    return 'Tab2Local does not find Tailscale on this computer, so it cannot turn this address on. You get Tailscale from https://tailscale.com/download.';
  }
  const { host, config } = seen;
  if (host && host !== hostname) return `Tailscale now calls this computer ${host}, so ${hostname} does not lead here. To use the new name, run "tab2local start --url https://${host}" and connect your chats again.`;
  const at = `--https=${own || 443}`;
  const place = `${hostname}:${own || 443}`;

  let said = '';
  let wait = 500;
  let child: ChildProcess;
  const turnOn = () => {
    // Turned on by hand or by an earlier version, it would stay on without Tab2Local.
    if (leadsHere(config(), place, port)) tailscale.run(['funnel', at, 'off']);
    const since = Date.now();
    let heard = '';
    child = tailscale.keep(['funnel', at, String(port)]);
    for (const stream of [child.stdout, child.stderr]) stream?.setEncoding('utf8').on('data', (text: string) => (said = heard = (heard + text).slice(-2000)));
    child.on('error', () => {}).on('close', () => {
      wait = Date.now() - since > LONGEST_WAIT ? 500 : Math.min(wait * 2, LONGEST_WAIT);
      setTimeout(turnOn, wait).unref();
    });
  };
  turnOn();
  process.on('exit', () => child.kill());

  for (const deadline = Date.now() + patience; Date.now() < deadline; await sleep(200)) {
    if (isOn(config(), place, port)) return undefined;
    const link = /https:\/\/login\.tailscale\.com\/\S+/.exec(said)?.[0];
    if (link) return `One step is left: Tailscale needs your permission for public addresses. Open this, and the address turns on by itself:\n\n  ${link}`;
  }
  return `The public address is not on yet, and Tab2Local keeps trying while it runs. Look whether Tailscale is open and connected.${said && ` It says: ${said.trim()}`}`;
}
