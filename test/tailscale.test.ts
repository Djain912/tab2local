import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, expect, test } from 'vitest';
import { choosePublicAddress, keepPublic } from '../src/tailscale.ts';

const PORT = 18781;
const HOST = 'pc.example.ts.net';
const web = (proxy: string, place = `${HOST}:443`, path = '/') => ({ TCP: { [place.split(':')[1]!]: { HTTPS: true } }, Web: { [place]: { Handlers: { [path]: { Proxy: proxy } } } } });
const open = (config: object, place = `${HOST}:443`) => ({ ...config, AllowFunnel: { [place]: true } });
const ours = web(`http://127.0.0.1:${PORT}`);
const running = { BackendState: 'Running', Self: { DNSName: `${HOST}.` } };

let isOver = false;
afterEach(() => void (isOver = true));

/** A Tailscale that only remembers. `onKeep` decides what happens when Tab2Local asks for the address. */
function pretend({ config = {} as object | null, state = running as unknown, onKeep = (_say: (text: string) => void, _nth: number) => {} } = {}) {
  isOver = false;
  const t = {
    config,
    asked: [] as string[],
    changes: [] as string[],
    programs: [] as EventEmitter[],
    run(args: string[]) {
      if (args[0] === 'status') return state === '' ? '' : JSON.stringify(state);
      if (args[1] === 'status') return JSON.stringify(t.config);
      t.changes.push(args.join(' '));
      if (args.at(-1) === 'off') t.config = {};
      return '';
    },
    keep(args: string[]) {
      const program = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
      if (isOver) return program as unknown as ChildProcess;
      t.changes.push(args.join(' '));
      t.programs.push(program);
      const place = `${HOST}:${args[1]!.split('=')[1]}`;
      t.turnOn = () => (t.config = { ...t.config, Foreground: { abc: open(web(`http://127.0.0.1:${args[2]}`, place), place) } });
      onKeep((text) => program.stderr.write(text), t.programs.length);
      return program as unknown as ChildProcess;
    },
    turnOn: () => {},
    choose: (answer: boolean | null = true) => choosePublicAddress(PORT, answer === null ? undefined : async (question) => (t.asked.push(question), answer), t as never),
    hold: (origin = `https://${HOST}`, patience = 3000) => keepPublic(origin, PORT, t as never, patience),
  };
  return t;
}

test('the address is used after a yes, and nothing is turned on before Tab2Local runs', async () => {
  for (const config of [{}, null, ours]) {
    const t = pretend({ config });
    expect(await t.choose()).toBe(`https://${HOST}`);
    expect(t.asked).toEqual([expect.stringContaining(`https://${HOST}\n`)]);
    expect(t.changes).toEqual([]);
  }
  await expect(pretend().choose(false)).rejects.toThrow('Nothing was changed');
  await expect(pretend().choose(null)).rejects.toThrow(`tab2local start --url https://${HOST}`);
});

test('an address that leads here already needs no question', async () => {
  for (const config of [open(ours), { Foreground: { abc: open(ours) } }]) {
    const t = pretend({ config });
    expect(await t.choose(null)).toBe(`https://${HOST}`);
  }
});

test('what the user set up before is neither replaced nor put on the internet', async () => {
  const both = { ...ours, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${PORT}` }, '/private': { Proxy: 'http://127.0.0.1:3000' } } } } };
  for (const config of [web('http://127.0.0.1:3000'), web(`http://127.0.0.1:${PORT}`, `${HOST}:443`, '/app'), both, open(both), open(web('http://127.0.0.1:3000')), { TCP: { '443': { TCPForward: '127.0.0.1:22' } } }]) {
    const t = pretend({ config });
    await expect(t.choose(), JSON.stringify(config)).rejects.toThrow('already leads to something else');
    // Nor later: Tailscale itself refuses a second use of the port.
    await t.hold(undefined, 300);
    expect([t.asked, t.changes]).toEqual([[], [`funnel --https=443 ${PORT}`]]);
  }
});

test('says what to do when Tailscale is not ready', async () => {
  for (const state of ['', null, { BackendState: 'NeedsLogin' }, { ...running, BackendState: 'Stopped' }]) await expect(pretend({ state }).choose()).rejects.toThrow('not connected');
  await expect(pretend({ state: { BackendState: 'Running', Self: { DNSName: '' } } }).choose()).rejects.toThrow('MagicDNS');
});

test('the address is on as long as Tab2Local runs, and a permanent one is replaced', async () => {
  for (const [config, origin, changes] of [
    [{}, `https://${HOST}`, [`funnel --https=443 ${PORT}`]],
    [{}, `https://${HOST}:10000`, [`funnel --https=10000 ${PORT}`]],
    [open(ours), `https://${HOST}`, ['funnel --https=443 off', `funnel --https=443 ${PORT}`]],
  ] as const) {
    const t = pretend({ config, onKeep: () => t.turnOn() });
    expect(await t.hold(origin)).toBeUndefined();
    expect(t.changes).toEqual(changes);
  }
  const other = pretend();
  for (const origin of ['https://tab2local.example.com', 'http://127.0.0.1:8765']) expect(await other.hold(origin)).toBeUndefined();
  expect(other.changes, 'another tunnel').toEqual([]);
});

test('it comes back when Tailscale restarts, or was not ready yet', async () => {
  const t = pretend({ onKeep: (_, nth) => void (nth === 1 ? setTimeout(() => t.programs[0]!.emit('close')) : t.turnOn()) });
  expect(await t.hold()).toBeUndefined();
  expect(t.programs).toHaveLength(2);
  t.programs[1]!.emit('close');
  await expect.poll(() => t.programs.length, { timeout: 5000 }).toBe(3);
});

test('the user learns what is missing', async () => {
  const first = pretend({ onKeep: (say) => say('\nFunnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=abc\n') });
  expect(await first.hold()).toMatch(/permission[\s\S]*https:\/\/login\.tailscale\.com\/f\/funnel\?node=abc$/);
  expect(await pretend({ onKeep: (say) => say('no backend\n') }).hold(undefined, 500)).toMatch(/keeps trying[\s\S]*It says: no backend$/);
  const renamed = pretend({ state: { ...running, Self: { DNSName: 'new.example.ts.net.' } } });
  expect(await renamed.hold()).toContain('--url https://new.example.ts.net');
  expect(renamed.changes, 'an address that nobody asked for').toEqual([]);
  const missing = { ...pretend(), run: () => { throw new Error('ENOENT'); } };
  expect(await keepPublic(`https://${HOST}`, PORT, missing as never)).toContain('does not find Tailscale');
});
