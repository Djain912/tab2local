import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { expect, test } from 'vitest';
import { publicAddress } from '../src/tailscale.ts';

const PORT = 18781;
const HOST = 'pc.example.ts.net';
const web = (proxy: string, place = `${HOST}:443`, path = '/') => ({ TCP: { [place.split(':')[1]!]: { HTTPS: true } }, Web: { [place]: { Handlers: { [path]: { Proxy: proxy } } } } });
const open = (config: object, place = `${HOST}:443`) => ({ ...config, AllowFunnel: { [place]: true } });
const ours = web(`http://127.0.0.1:${PORT}`);

/** A Tailscale that only remembers. Turning the address on works unless `isBroken`. */
function pretend({ config = {} as object | null, state = { BackendState: 'Running', Self: { DNSName: `${HOST}.` } } as unknown, isBroken = false } = {}) {
  const asked: string[] = [];
  const changes: string[] = [];
  const during: string[] = [];
  const setUp = (answer: boolean | null = true) =>
    publicAddress(
      PORT,
      answer === null ? undefined : async (question) => (asked.push(question), answer),
      (args, isShown) => {
        if (args[0] === 'status') return { status: 0, stdout: state === '' ? '' : JSON.stringify(state) };
        if (args[1] === 'status') return { status: 0, stdout: JSON.stringify(config) };
        changes.push(args.join(' ') + (isShown ? ' (shown)' : ''));
        during.push(whoCanListen());
        if (!isBroken) config = open(ours);
        return { status: isBroken ? 1 : 0, stdout: '' };
      },
    );
  return { asked, changes, during, setUp };
}

const whoCanListen = () => spawnSync(process.execPath, ['-e', `require('net').createServer().on('error', (e) => console.log(e.code)).listen(${PORT}, '127.0.0.1', function () { console.log('free'); this.close(); })`], { encoding: 'utf8' }).stdout.trim();

test('the address is turned on after a yes, while no other program can take the port', async () => {
  for (const config of [{}, null, ours]) {
    const t = pretend({ config });
    expect(await t.setUp()).toBe(`https://${HOST}`);
    expect(t.asked).toEqual([expect.stringContaining(`https://${HOST}\n`)]);
    expect(t.changes).toEqual([`funnel --bg ${PORT} (shown)`]);
    expect(t.during).toEqual(['EADDRINUSE']);
    expect(whoCanListen(), 'PeekFile can take it next').toBe('free');
  }
});

test('nothing is turned on without a yes', async () => {
  const no = pretend();
  await expect(no.setUp(false)).rejects.toThrow('Nothing was changed');
  expect(no.changes).toEqual([]);
  const nobody = pretend();
  await expect(nobody.setUp(null)).rejects.toThrow(`tailscale funnel --bg ${PORT}`);
  expect(nobody.changes).toEqual([]);
});

test('an address that is on already is used without a question, and only if it leads here', async () => {
  const on = pretend({ config: open(ours) });
  expect(await on.setUp()).toBe(`https://${HOST}`);
  const other = pretend({ config: open(web(`http://127.0.0.1:${PORT}`, `${HOST}:10000`), `${HOST}:10000`) });
  expect(await other.setUp()).toBe(`https://${HOST}:10000`);
  for (const t of [on, other]) expect([t.asked, t.changes]).toEqual([[], []]);
  // The computer had another name before.
  const old = pretend({ config: open(web(`http://127.0.0.1:${PORT}`, 'old.example.ts.net:443'), 'old.example.ts.net:443') });
  await expect(old.setUp()).rejects.toThrow('already leads to something else');
});

test('what the user set up before is neither replaced nor put on the internet', async () => {
  const both = { ...ours, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${PORT}` }, '/private': { Proxy: 'http://127.0.0.1:3000' } } } } };
  for (const config of [web('http://127.0.0.1:3000'), web(`http://127.0.0.1:${PORT}`, `${HOST}:443`, '/app'), both, open(both), open(web('http://127.0.0.1:3000')), { TCP: { '443': { TCPForward: '127.0.0.1:22' } } }]) {
    const t = pretend({ config });
    await expect(t.setUp(), JSON.stringify(config)).rejects.toThrow('already leads to something else');
    expect([t.asked, t.changes]).toEqual([[], []]);
  }
});

test('a port that another program has is never put on the internet', async () => {
  const other = createServer().listen(PORT, '127.0.0.1');
  await once(other, 'listening');
  try {
    const t = pretend();
    await expect(t.setUp()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(t.changes).toEqual([]);
  } finally {
    other.close();
  }
});

test('says what to do when Tailscale is not ready or refuses', async () => {
  for (const state of ['', null, { BackendState: 'NeedsLogin' }, { BackendState: 'Stopped', Self: { DNSName: `${HOST}.` } }]) await expect(pretend({ state }).setUp()).rejects.toThrow('not connected');
  await expect(pretend({ state: { BackendState: 'Running', Self: { DNSName: '' } } }).setUp()).rejects.toThrow('MagicDNS');
  const broken = pretend({ isBroken: true });
  await expect(broken.setUp()).rejects.toThrow('did not turn the address on');
  expect(whoCanListen()).toBe('free');
});
