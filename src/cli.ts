#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Store } from './core/store.ts';

if (Number.parseInt(process.versions.node) < 24) {
  console.error(`Tab2Local needs Node.js 24 or later. This is ${process.versions.node}. You can get it from https://nodejs.org.`);
  process.exit(1);
}

// node:sqlite still prints a warning when it loads. It would be the first thing a user sees.
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: never[]) => {
  if (!String(warning).includes('SQLite is an experimental feature')) emitWarning(warning, ...rest);
}) as typeof process.emitWarning;

const HELP = `Tab2Local: AI chats read your folders and propose changes. You decide what is written.

  tab2local share <folder> [--as <name>] [--propose]
                               share a folder, read-only unless you add --propose
  tab2local unshare <name>     stop sharing a folder
  tab2local folders            list shared folders
  tab2local connect            show how to connect Claude Code or Claude Desktop
  tab2local start [--url <https address>]
                               let chat websites connect, and open the review page. The first
                               time it gets a public address from Tailscale, if you agree
  tab2local start --background the same without a terminal
  tab2local stop               end Tab2Local, and with it the public address
  tab2local autostart [on | off]
                               start Tab2Local in the background when you sign in to Windows
  tab2local phone [--url <https address> | --off]
                               approve changes from your phone, through Tailscale
  tab2local pair               make the code that lets a chat website connect
  tab2local revoke [<site> | --all]
                               list connected chat websites, or cut their access.
                               --all ends every reading link too
  tab2local review [--port <n>] [--no-open]
                               open the page where you approve changes (default port 8766)
  tab2local undo <change-id>   put back the files of an applied change
  tab2local run <command>      run a command, for example your tests, and let the chats read
                               what it prints
  tab2local doctor             check that everything works together
  tab2local stdio              MCP server for the AI app; the app starts this itself

Data, including copies of changed files for 30 days, is kept in ~/.tab2local (or TAB2LOCAL_HOME).`;

const { UserError } = await import('./core/pathguard.ts');
const { defaultDataDir, getMeta, openStore, setMeta } = await import('./core/store.ts');

/** A program of Windows. Not looked up by name: that would also find one in the current folder, which can be any project. */
const system32 = (name: string) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name);

function openInBrowser(url: string): void {
  const [command, ...args] =
    process.platform === 'win32' ? [system32('rundll32.exe'), 'url.dll,FileProtocolHandler', url] : [process.platform === 'darwin' ? 'open' : 'xdg-open', url];
  spawn(command!, args, { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref();
}

/** Whether the review page of this data folder runs at `origin`. */
async function isOurs(store: Store, origin: string): Promise<boolean> {
  const { identity } = await import('./http/review.ts');
  try {
    const challenge = `?${randomUUID()}`;
    const answer = await fetch(`${origin}/health${challenge}`, { signal: AbortSignal.timeout(2000), redirect: 'error' });
    return (await answer.text()) === identity(store, challenge);
  } catch {
    return false;
  }
}

/** Ends this process once "tab2local stop" asks for it. Without a terminal, nothing else could. */
function stopWhenAsked(store: Store): void {
  const before = getMeta(store, 'stop');
  setInterval(() => {
    try {
      if (getMeta(store, 'stop') !== before) process.exit();
    } catch {
      // The data folder is busy. The next look is in half a second.
    }
  }, 500).unref();
}

async function stop(): Promise<void> {
  const store = openStore(defaultDataDir());
  const page = getMeta(store, 'review_url');
  const ran = page !== undefined && (await isOurs(store, page));
  setMeta(store, 'stop', randomUUID());
  if (!ran) return console.log('Tab2Local was not running.');
  for (let i = 0; i < 50; i++) {
    await sleep(200);
    if (!(await isOurs(store, page))) return console.log('Tab2Local has stopped. Chat websites can no longer reach your folders.');
  }
  throw new UserError('Tab2Local did not stop within 10 seconds. You can end it in the Task Manager, where it is called "Node.js".');
}

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
/** Windows ignores longer ones. */
const MAX_RUN = 260;

/** An entry among the user's own startup apps, where Windows also shows it and can turn it off. */
function autostart(what: string | undefined, ports: string[]): void {
  if (process.platform !== 'win32') throw new UserError('This is for Windows. On this system, add this to the programs that start when you sign in: tab2local start --background');
  const reg = (...args: string[]) => spawnSync(system32('reg.exe'), args, { encoding: 'utf8', windowsHide: true });
  const isOn = () => reg('query', RUN_KEY, '/v', 'Tab2Local').status === 0;
  if (what === undefined) return console.log(isOn() ? 'Tab2Local starts when you sign in to Windows. To change that: tab2local autostart off' : 'Tab2Local does not start by itself. To change that: tab2local autostart on');
  if (what !== 'on' && what !== 'off') throw new UserError('Usage: tab2local autostart [on | off]');
  if (what === 'off') {
    if (isOn() && reg('delete', RUN_KEY, '/v', 'Tab2Local', '/f').status !== 0) throw new UserError('Windows refused to remove the entry. You can turn Tab2Local off in the Task Manager, under Startup apps.');
    return console.log('Tab2Local no longer starts by itself. If it runs now, "tab2local stop" ends it.');
  }
  if (process.env.TAB2LOCAL_HOME) throw new UserError('TAB2LOCAL_HOME is set here, and Windows would start Tab2Local without it. Autostart only works with the normal data folder.');
  if (!getMeta(openStore(defaultDataDir()), 'public_url')) throw new UserError('Run "tab2local start" once first. It asks for the public address of this computer, and keeps it.');
  const command = [`"${process.execPath}"`, `"${fileURLToPath(import.meta.url)}"`, 'start', '--background', ...ports].join(' ');
  if (command.length > MAX_RUN) throw new UserError('The path to Tab2Local is too long for the startup apps of Windows. Install it in a folder with a shorter path.');
  const { status, stderr } = reg('add', RUN_KEY, '/v', 'Tab2Local', '/t', 'REG_SZ', '/d', command, '/f');
  if (status !== 0) throw new UserError(`Windows refused to add Tab2Local to the startup apps. ${stderr.trim()}`);
  console.log(`Tab2Local now starts in the background when you sign in to Windows. A window may flash for a moment.
Connected chats can then use your shared folders whenever this computer is on. "Pause all AI" on the review page cuts them off.

To start it now, without signing in again: tab2local start --background`);
}

async function review(port: number, open: boolean): Promise<void> {
  const { createLogin, HOST, startReview } = await import('./http/review.ts');
  const store = openStore(defaultDataDir());
  const announce = (origin: string, running: boolean) => {
    const link = origin + createLogin(store);
    console.log(`${running ? 'The review page is already running.' : 'The review page is running. Press Ctrl+C to stop it.'}\n\n  ${link}\n\nThis link works once and for two minutes. Run "tab2local review" again for a new one.`);
    if (open) openInBrowser(link);
    if (process.connected) process.send!(STARTED);
  };

  const last = getMeta(store, 'review_url');
  if (last && (await isOurs(store, last))) return announce(last, true);
  try {
    // Only Windows for now. Elsewhere, the user pastes the change on the page of the reading link.
    const { watchClipboard } = await import('./clipboard.ts');
    const open = (page: string) => openInBrowser(`${getMeta(store, 'review_url')}${createLogin(store)}&to=${page}`);
    announce((await startReview(store, port, process.platform === 'win32' ? { watch: watchClipboard, open } : undefined)).origin, false);
    // Started by "tab2local start": stop with it, however it ends.
    if (process.connected) process.on('disconnect', () => process.exit());
    else stopWhenAsked(store);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    if (await isOurs(store, `http://${HOST}:${port}`)) return announce(`http://${HOST}:${port}`, true);
    throw new UserError(`Port ${port} is used by another program. Choose another one, for example: tab2local review --port ${port + 1}`);
  }
}

function publicOrigin(url: string): string {
  const { protocol, hostname, username, origin } = URL.parse(url) ?? {};
  if (!username && (protocol === 'https:' || (protocol === 'http:' && hostname === '127.0.0.1'))) return origin!;
  throw new UserError('--url needs the public address of this computer. It starts with https:// and is the one your tunnel shows.');
}

/** Asks in the terminal. Anything but yes is no. */
async function ask(question: string): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  terminal.on('SIGINT', () => process.exit(130));
  try {
    const answer = await Promise.race([terminal.question(question), new Promise<string>((resolve) => terminal.once('close', () => resolve('')))]);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    terminal.close();
  }
}

const STARTED = 'started';

/** Runs "tab2local start" in a process without a terminal, and waits until that one works or says why not. */
async function startInBackground(args: string[]): Promise<void> {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'start', '--no-open', ...args], { detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const answer = await new Promise<unknown>((resolve) => {
    child.on('message', resolve).on('error', (error) => resolve(error.message)).on('exit', () => resolve('Tab2Local stopped right away. Run "tab2local start" to see why.'));
  });
  if (typeof answer !== 'string' || !answer.startsWith(STARTED)) {
    child.kill();
    throw new UserError(String(answer));
  }
  child.disconnect();
  child.unref();
  console.log(`Tab2Local runs in the background.${answer.slice(STARTED.length)}\n\n  tab2local review   opens its page\n  tab2local stop     ends it`);
}

async function start(origin: string, publicPort: number, reviewPort: number, open: boolean): Promise<void> {
  const { startPublic } = await import('./http/public.ts');
  const { keepPublic } = await import('./tailscale.ts');
  const store = openStore(defaultDataDir());
  try {
    await startPublic(store, publicPort, origin);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    throw new UserError(`Port ${publicPort} is in use. Either Tab2Local is already running, then "tab2local review" opens its page and "tab2local stop" ends it. Or another program has the port. For another one, add --public-port ${publicPort + 1}.`);
  }
  setMeta(store, 'public_url', origin);
  const problem = await keepPublic(origin, publicPort);
  const note = problem ? `\n\n${problem}` : '';
  console.log(`${problem ? 'Tab2Local runs.' : 'Chat websites can connect now.'}${note}${note && '\n'}
Add a connector with this address to your chat:

  ${origin}/mcp

When it asks for a pairing code, use AI apps on the review page, or run "tab2local pair". Press Ctrl+C to stop.
The address works only while Tab2Local runs. After a start it can take some minutes until the whole internet knows it. "tab2local doctor" checks that.
`);

  // The page that can change files runs in a process of its own, away from everything the internet can reach.
  const args = [fileURLToPath(import.meta.url), 'review', '--port', String(reviewPort), ...(open ? [] : ['--no-open'])];
  const page = spawn(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true });
  // Whether the page opened, for the one that started this in the background.
  const tell = (answer: unknown) => void (process.connected && process.send!(answer));
  page.on('message', (answer) => tell(answer === STARTED ? STARTED + note : answer)).on('exit', () => tell('The review page stopped right away. Run "tab2local review" to see why.'));
  stopWhenAsked(store);
}

async function phone(url: string | undefined, off: boolean, reviewPort: number): Promise<void> {
  const { createPin, forgetPhone, getPhone } = await import('./core/phone.ts');
  const store = openStore(defaultDataDir());
  if (off) {
    forgetPhone(store);
    return console.log('Your phone can no longer open the review page. To also take it out of Tailscale:\n\n  tailscale serve --https=8443 off');
  }
  const publicUrl = getMeta(store, 'public_url');
  const own = publicUrl?.endsWith('.ts.net') ? `${publicUrl}:8443` : undefined;
  const address = url ? URL.parse(url) : null;
  if (url && (address?.protocol !== 'https:' || address.username)) throw new UserError('--url needs the address that "tailscale serve" shows. It starts with https://.');
  const origin = address?.origin ?? getPhone(store)?.url ?? own;
  const serve = `tailscale serve --bg --https=8443 ${reviewPort}`;
  if (!origin) throw new UserError(`Tab2Local needs the Tailscale address of this computer. This shows it:\n\n  ${serve}\n\nThen:\n\n  tab2local phone --url https://<that address>:8443`);
  if (origin === publicUrl) throw new UserError(`${origin} is the address that chat websites use, and it is public. The review page needs one of its own, for example ${own ?? `${origin}:8443`}`);
  const pin = createPin(store, origin);
  console.log(`1. Let your own Tailscale devices reach the review page. You need this once:

     ${serve}

2. On your phone, install Tailscale and sign in with the same account.
3. While Tab2Local runs on this computer, open this address on the phone:

     ${origin}

   PIN  ${pin.slice(0, 3)} ${pin.slice(3)}

The PIN is only shown now. "tab2local phone" makes a new one and signs out every device. "tab2local phone --off" turns this off.
From now on, the AI gives you a link in the chat for each change it proposes.`);
}

function connect(): void {
  const cli = fileURLToPath(import.meta.url);
  // AI apps do not pass on environment variables, so a data folder set by one has to be in their settings.
  const home = process.env.TAB2LOCAL_HOME && defaultDataDir();
  const server = { command: process.execPath, args: [cli, 'stdio'], ...(home && { env: { TAB2LOCAL_HOME: home } }) };
  console.log(`Claude Code: run this once.

  claude mcp add --scope user tab2local${home ? ` --env "TAB2LOCAL_HOME=${home}"` : ''} -- "${process.execPath}" "${cli}" stdio

Claude Desktop: open Settings > Developer > Edit Config, add this, and restart the app.

${JSON.stringify({ mcpServers: { tab2local: server } }, null, 2)}

If "mcpServers" is already in that file, add only the "tab2local" part to it.

Chat websites, such as claude.ai or ChatGPT: run "tab2local start". It explains the rest.`);
}

/** Spells one argument so that the shell hands it on unchanged. */
function quoted(arg: string): string {
  if (process.platform !== 'win32') return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
  return /^[^\s"&|<>^()!%]+$/.test(arg) ? arg : `"${arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * The file in `dir` that cmd.exe would run in place of an installed program with the same name, because it looks there first.
 * PowerShell does not, so "tab2local run" in front of a command would otherwise change what runs.
 */
function plantedIn(line: string, dir: string): string | undefined {
  if (process.platform !== 'win32' || process.env.NoDefaultCurrentDirectoryInExePath !== undefined) return undefined;
  const endings = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD;.VBS;.JS').toLowerCase().split(';');
  const here = readdirSync(dir).filter((name) => endings.includes(path.extname(name).toLowerCase()));
  const commands = Array.from(line.matchAll(/(?:^|[&|(])[\s@(]*"?([^\s"&|()<>\\/:]+)/g), (match) => match[1]!.toLowerCase());
  return here.find((name) => commands.some((command) => command === name.toLowerCase() || command === path.parse(name).name.toLowerCase()));
}

/** Runs what the user typed and keeps a copy of what it prints for the chats. */
async function run(args: string[]): Promise<void> {
  if (args[0] === '--') args.shift();
  if (args.length === 0 || /^(-h|--help)$/.test(args[0]!)) throw new UserError('Usage: tab2local run <command>, for example: tab2local run npm test');
  const { folderOf, Printed, saveOutput, startRun } = await import('./core/runs.ts');
  const { audit } = await import('./core/audit.ts');
  const store = openStore(defaultDataDir());
  const folder = folderOf(store, realpathSync.native(process.cwd()));
  // One argument is a whole line for the shell, such as "npm test && npm run build".
  const line = args.length === 1 ? args[0]! : args.map(quoted).join(' ');
  const planted = plantedIn(line, process.cwd());
  if (planted) throw new UserError(`This folder has a file named ${planted}, and Windows would run that one instead of an installed program. Nothing was run. If you mean the file, write .\\${planted}`);
  const id = startRun(store, folder, line);

  const colors = process.stdout.isTTY && !process.env.NO_COLOR && !process.env.FORCE_COLOR && { FORCE_COLOR: '1' };
  const child = spawn(line, { shell: true, stdio: ['inherit', 'pipe', 'pipe'], env: { ...process.env, ...colors } });
  const printed = new Printed();
  let changed = false;
  let isKept = false;
  const save = (exitCode?: number) => {
    try {
      isKept = saveOutput(store, id, folder, printed.text, exitCode);
      changed = false;
    } catch (error) {
      isKept = false;
      if (exitCode !== undefined) console.error('Tab2Local could not keep this output for the chat:', (error as Error).message);
    }
  };
  for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
    const decoder = new StringDecoder('utf8');
    const print = printed.stream();
    from.on('data', (chunk: Buffer) => {
      to.write(chunk);
      print(decoder.write(chunk));
      changed = true;
    });
    from.on('end', () => print(null));
  }
  // A dev server never ends, so the chats see what it printed so far.
  const timer = setInterval(() => changed && save(), 1000);
  // Ctrl+C reaches the command too. Tab2Local stays until that has ended, to keep the rest.
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => child.kill());
  const code = await new Promise<number>((resolve) => {
    child.on('error', (error) => {
      printed.text += `${error.message}\n`;
      console.error(error.message);
      resolve(1);
    });
    child.on('close', (exitCode) => resolve(exitCode ?? 130));
  });
  clearInterval(timer);
  save(code);
  audit(store.dir, { by: 'user', action: 'run', on: [folder.alias], result: `exit code ${code}` });
  console.error(`\n${code === 0 ? 'Done' : `It ended with exit code ${code}`}. ${isKept ? 'The chats can read this now: ask yours to look at the result.' : 'The chats cannot read this. Either the result was deleted, or the folder is no longer shared.'}`);
  process.exitCode = code;
}

async function main(): Promise<void> {
  // Options after "run" belong to that command.
  if (process.argv[2] === 'run') return run(process.argv.slice(3));
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      as: { type: 'string' },
      propose: { type: 'boolean', default: false },
      port: { type: 'string', default: '8766' },
      'public-port': { type: 'string', default: '8765' },
      url: { type: 'string' },
      all: { type: 'boolean', default: false },
      off: { type: 'boolean', default: false },
      'no-open': { type: 'boolean', default: false },
      background: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [command = 'help', target, extra] = positionals;
  const need = (what: string) => {
    if (!target || extra) throw new UserError(`Usage: tab2local ${command} ${what}. A path with spaces needs quotes.`);
    return target;
  };
  const portOf = (option: 'port' | 'public-port') => {
    const port = Number(values[option]);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new UserError(`--${option} needs a number from 1024 to 65535.`);
    return port;
  };
  /** The ports, if they are not the usual ones, for another process. */
  const otherPorts = () => (['port', 'public-port'] as const).flatMap((option) => (portOf(option) === (option === 'port' ? 8766 : 8765) ? [] : [`--${option}`, String(portOf(option))]));
  if (values.help || command === 'help') return console.log(HELP);

  switch (command) {
    case 'share': {
      const { shareFolder } = await import('./core/folders.ts');
      const folder = shareFolder(openStore(defaultDataDir()), need('<folder>'), values.as, values.propose ? 'propose' : 'read');
      console.log(`Shared ${folder.path} as "${folder.alias}".`);
      console.log(folder.auto ? 'The AI can read it, and changes it proposes are applied automatically. You can turn that off on the review page.' : folder.mode === 'propose' ? 'The AI can read it and propose changes. Nothing changes until you approve.' : 'The AI can read it. To let it propose changes, run this again with --propose.');
      console.log('Everything the AI reads there is sent to its provider.\n\nNext: "tab2local connect" shows how to connect your AI app, "tab2local review" opens the review page.');
      return;
    }
    case 'unshare': {
      const { unshareFolder } = await import('./core/folders.ts');
      unshareFolder(openStore(defaultDataDir()), need('<name>'));
      console.log(`"${target}" is no longer shared.`);
      return;
    }
    case 'folders': {
      const { listFolders } = await import('./core/folders.ts');
      const folders = listFolders(openStore(defaultDataDir()));
      if (folders.length === 0) console.log('No folder is shared. Share one with: tab2local share <folder>');
      const width = Math.max(...folders.map((f) => f.alias.length));
      for (const f of folders) console.log(`${f.alias.padEnd(width)}  ${(f.auto ? 'automatic' : f.mode).padEnd(9)}  ${f.path}`);
      return;
    }
    case 'connect':
      return connect();
    case 'review':
      return review(portOf('port'), !values['no-open']);
    case 'start': {
      const port = portOf('public-port');
      const { choosePublicAddress } = await import('./tailscale.ts');
      const origin = values.url === undefined ? (getMeta(openStore(defaultDataDir()), 'public_url') ?? (await choosePublicAddress(port, process.stdin.isTTY ? ask : undefined))) : publicOrigin(values.url);
      if (values.background) return startInBackground([...otherPorts(), '--url', origin]);
      return start(origin, port, portOf('port'), !values['no-open']);
    }
    case 'stop':
      return stop();
    case 'autostart':
      return autostart(target, otherPorts());
    case 'phone':
      return phone(values.url, values.off, portOf('port'));
    case 'pair': {
      const { createPairingCode } = await import('./auth/pairing.ts');
      console.log(`\n  ${createPairingCode(openStore(defaultDataDir()))}\n\nType this on the sign-in page. It works once and for two minutes.`);
      return;
    }
    case 'revoke': {
      const { listApps, revokeApps } = await import('./auth/apps.ts');
      const { audit } = await import('./core/audit.ts');
      const store = openStore(defaultDataDir());
      if (!target && !values.all) {
        const apps = listApps(store);
        if (apps.length === 0) return console.log('No app is connected over the internet.');
        for (const app of apps) console.log(`${app.site}  last seen ${new Date(app.lastSeen).toLocaleString()}`);
        return console.log('\nTo cut the access of one: tab2local revoke <site>. Of all: tab2local revoke --all');
      }
      if (values.all) (await import('./core/auto.ts')).stopAllLinks(store);
      const count = revokeApps(store, values.all ? undefined : need('<site>'));
      if (count === 0 && !values.all) throw new UserError(`No connected app is from "${target}". "tab2local revoke" lists them.`);
      audit(store.dir, { by: 'user', action: 'disconnect', on: [target ?? 'all'], result: 'ok' });
      console.log(`Disconnected: ${count}. To connect again, an app needs a new pairing code.${values.all ? '\nNo reading link works any more. You can make a new one on the review page.' : ''}`);
      return;
    }
    case 'undo': {
      const { undo } = await import('./core/apply.ts');
      const change = undo(openStore(defaultDataDir()), need('<change-id>'));
      console.log(`${change.status === 'undone' ? 'Undone. These files are as they were before:' : change.note}\n${change.files.map((f) => `  ${f.path}`).join('\n')}`);
      return;
    }
    case 'doctor': {
      const { diagnose } = await import('./doctor.ts');
      const store = openStore(defaultDataDir());
      const page = getMeta(store, 'review_url');
      const results = await diagnose(store, portOf('public-port'), page && (await isOurs(store, page)) ? page : null);
      for (const [state, text] of results) console.log(`${state.padEnd(7)}  ${text}`);
      if (results.some(([state]) => state === 'problem')) process.exitCode = 1;
      return;
    }
    case 'stdio': {
      // This process answers the AI, so it must never load core/apply.
      const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
      const { createServer } = await import('./mcp/server.ts');
      const store = openStore(defaultDataDir());
      serveStdio(() => createServer(store), { onerror: (error) => console.error('Tab2Local:', error.message) });
      return;
    }
    default:
      throw new UserError(`There is no command "${command}". Run "tab2local help" to see them all.`);
  }
}

try {
  await main();
} catch (error) {
  const usage = String((error as NodeJS.ErrnoException).code).startsWith('ERR_PARSE_ARGS');
  console.error(error instanceof UserError || usage ? (error as Error).message : error);
  // For the process that started this one.
  if (process.connected) process.send!((error as Error).message);
  process.exitCode = 1;
}
