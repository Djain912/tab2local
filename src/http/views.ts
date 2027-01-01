import type { App } from '../auth/apps.ts';
import { type ChangeFile, type ChangeSummary, EXPIRES_MS, type Project, type Status } from '../core/changes.ts';
import type { Bundle } from '../core/bundle.ts';
import type { listRows, Reason, Row } from '../core/closed.ts';
import { compareWords, countLines, DIFF_MS, type DiffLine, diffFiles, type Part } from '../core/diff.ts';
import { ACCESS, type Access, accessOf, type Place } from '../core/folders.ts';
import type { ReadingLink } from '../core/link.ts';
import type { Folder } from '../core/pathguard.ts';
import { canRun, HIDDEN, mustAsk } from '../core/risks.ts';
import { type Run, stateOf } from '../core/runs.ts';
import { LOGOS } from './logos.ts';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** For the value of a field and for whole files, which have to come back exactly as they are. What people read goes through `show`. */
const attribute = (text: string) => text.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

const codeOf = (c: string) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;

/** Makes any text safe in HTML and marks characters the reader could not see. Every value from outside goes through here. */
export const show = (text: string) => attribute(text).replace(HIDDEN, (c) => `<span class="mark">${codeOf(c)}</span>`);

/** For text that the user carries back to a chat: nothing in it may be invisible to them. */
const carried = (text: string) => attribute(text.replace(HIDDEN, (c) => (c === '\n' ? c : `[${codeOf(c)}]`)));

// The same drawing as docs/logo/logo.svg.
const MARK = '<path d="M6 10A8 8 0 0 1 14 2H43L58 17V29.5H46A3.5 3.5 0 0 1 42.5 26V23A9.5 9.5 0 0 0 33 13.5H21A9.5 9.5 0 0 0 11.5 23V26A3.5 3.5 0 0 1 8 29.5H6ZM6 34.5H8A8.5 8.5 0 0 0 16.5 26V23A4.5 4.5 0 0 1 21 18.5H33A4.5 4.5 0 0 1 37.5 23V26A8.5 8.5 0 0 0 46 34.5H58V54A8 8 0 0 1 50 62H14A8 8 0 0 1 6 54Z"/>';
const LOGO = `<svg width="28" height="28" viewBox="0 0 64 64" aria-hidden="true" fill="currentColor">${MARK}</svg>`;
const ICON = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><style>path{fill:#000}@media(prefers-color-scheme:dark){path{fill:#fff}}</style>${MARK}</svg>`)}`;

const icon = (d: string) => `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
const HOME = icon('M2.5 8 9 2.5 15.5 8v7.5h-4.25V11h-4.5v4.5H2.5Z');
const CLOCK = icon('M9 2.25a6.75 6.75 0 1 0 0 13.5 6.75 6.75 0 0 0 0-13.5ZM9 5.25V9l2.5 1.75');
const PLUG = icon('M6.5 2v3.5M11.5 2v3.5M4 5.5h10V8a5 5 0 0 1-10 0ZM9 13v3');
const FOLDER = icon('M2 4.5h4.75L8.5 6.25H16v8.25H2Z');
const PLUS = icon('M9 3.5v11M3.5 9h11');
const PAUSE = icon('M6.25 4v10M11.75 4v10');
const UP = icon('M9 14.5v-11M4.5 8 9 3.5 13.5 8');

// Both are in the page, and the styles show the one that changes something: only the browser knows what "follow the system" means now.
const THEME = `<form class="theme" method="post" action="/theme">
<button name="theme" value="dark">${icon('M7 2.5a6.5 6.5 0 1 0 8.5 8.5A5.75 5.75 0 0 1 7 2.5Z')}<span>Dark mode</span></button>
<button name="theme" value="light">${icon('M9 5.75a3.25 3.25 0 1 0 0 6.5 3.25 3.25 0 0 0 0-6.5ZM9 1.5V3M9 15v1.5M1.5 9H3M15 9h1.5M3.7 3.7l1.05 1.05M13.25 13.25l1.05 1.05M3.7 14.3l1.05-1.05M13.25 4.75l1.05-1.05')}<span>Light mode</span></button>
</form>`;

/** What every page of a signed-in user shows around its content. */
export interface Frame {
  waiting: number;
  /** For the menu: each shared folder, with how many changes wait in it. */
  projects: { alias: string; waiting: number }[];
  token: string;
  isPaused: boolean;
  isPhone: boolean;
  links: ReadingLink[];
}

const hidden = ({ token }: Frame) => `<input type="hidden" name="token" value="${token}">`;

export const MAX_MESSAGE = 1000;

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function ago(time: number): string {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  const text =
    minutes < 1 ? 'just now'
    : minutes < 60 ? `${minutes} min ago`
    : minutes < 48 * 60 ? `${count(Math.floor(minutes / 60), 'hour')} ago`
    : `${Math.floor(minutes / 1440)} days ago`;
  const date = new Date(time);
  return `<time datetime="${date.toISOString()}" title="${show(date.toLocaleString())}">${text}</time>`;
}

const clock = (time: number) => `<time datetime="${new Date(time).toISOString()}">${show(new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</time>`;

const STATUS: Record<Status, string> = {
  pending: 'Waiting',
  applying: 'Interrupted',
  applied: 'Applied',
  undoing: 'Undo interrupted',
  undone: 'Undone',
  rejected: 'Rejected',
  conflicted: 'Conflict',
  discarded: 'Withdrawn by the AI',
  expired: 'Expired',
  failed: 'Failed',
};

const statusOf = (change: ChangeSummary) => (change.status === 'applied' && change.note ? 'Applied automatically' : STATUS[change.status]);

const totals = (added: number, removed: number) =>
  `<span class="totals"><span class="plus" aria-label="${count(added, 'line')} added">+${added}</span> <span class="minus" aria-label="${count(removed, 'line')} removed">−${removed}</span></span>`;

/** `here` is the address of the entry in the menu that the page belongs to. */
function page(title: string, here: string, frame: Frame | null, body: string, refresh = 0): string {
  const waiting = frame?.waiting ?? 0;
  const link = (href: string, icon: string, name: string, waiting = 0) =>
    `<a href="${href}"${href === here ? ' aria-current="true"' : ''}>${icon}<span>${name}</span>${waiting > 0 ? ` <b>${waiting}<span class="sr"> waiting</span></b>` : ''}</a>`;
  const pause = (value: string, text: string) => `<form method="post" action="/pause">${hidden(frame!)}<button name="paused" value="${value}">${text}</button></form>`;
  const top = frame
    ? `<a class="skip" href="#main">Skip the menu</a>
<a class="name" href="/">${LOGO}Tab2Local</a>
<nav>${link('/', HOME, 'Home', waiting)}${link('/history', CLOCK, 'All changes')}${link('/apps', PLUG, 'AI apps')}</nav>
<nav class="shared" aria-labelledby="shared">
<h2 id="shared">Projects</h2>
${frame.projects.map((p) => link(`/folder/${p.alias}`, FOLDER, show(p.alias), p.waiting)).join('\n')}
${frame.isPhone ? '' : link('/share', PLUS, 'Share a folder')}
</nav>
${frame.links.length > 0 && !frame.isPaused ? `<p class="live" role="status"><strong>Reading link on</strong> ${frame.links.map((l) => `<span>Whoever has it can read <a href="/folder/${l.alias}/link">${show(l.alias)}</a> until ${clock(l.expires_at)}</span>`).join(' ')}</p>\n` : ''}<div class="tools">${frame.isPaused ? '' : pause('yes', `${PAUSE}<span>Pause all AI</span>`)}${THEME}</div>`
    : `<span class="name">${LOGO}Tab2Local</span>`;
  const banner = frame?.isPaused
    ? `\n<div class="paused" role="status"><p><strong>Paused.</strong> No AI can read your projects or propose changes.${frame.isPhone ? ' You can only resume at the computer.' : ''}</p>${frame.isPhone ? '' : pause('no', 'Resume')}</div>`
    : '';
  // Each logo is in the page once, however many rows show it. Text from outside cannot hold these quotes.
  const logos = Object.entries(LOGOS).filter(([name]) => body.includes(`<use href="#ai-${name}"/>`));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh ? `<meta http-equiv="refresh" content="${refresh}">\n` : ''}<title>${waiting ? `(${waiting}) ` : ''}${title} · Tab2Local</title>
<link rel="icon" href="${ICON}">
<link rel="stylesheet" href="/style.css">
</head>
<body${frame ? '' : ' class="alone"'}>
<header class="menu">
${top}
</header>
<div class="stage">${banner}
<main id="main">
${body}
</main>
</div>${logos.length > 0 ? `\n<svg class="logos" aria-hidden="true">${logos.map(([, drawing]) => drawing).join('')}</svg>` : ''}
</body>
</html>
`;
}

/** What people call the AI behind a name in the log. */
const AIS: [RegExp, string][] = [
  [/^(ai|chat) at claude\.(ai|com)(,|$)/, 'Claude'],
  [/^(ai|chat) at chatgpt\.com(,|$)/, 'ChatGPT'],
  [/^ai at callback\.mistral\.ai/, 'Mistral'],
  [/^ai at \w+\.perplexity\.ai/, 'Perplexity'],
  [/^ai at (grok\.com|console\.x\.ai)/, 'Grok'],
  [/^chat at (\w+\.)?deepseek\.com$/, 'DeepSeek'],
  [/^chat at (\w+\.)?qwen\.ai$/, 'Qwen'],
  [/^chat at (\w+\.)?kimi\.(com|ai)$/, 'Kimi'],
  [/^chat at gemini\.google\.com$/, 'Gemini'],
  [/^ai.*: claude-code$/, 'Claude Code'],
  [/^ai.*: claude-ai$/, 'Claude Desktop'],
  [/^ai.*: codex-mcp-client$/, 'Codex'],
  [/^ai$/, 'An app on this computer'],
  [/^$/, 'Unknown AI'],
];
const knownAi = (client: string) => AIS.find(([is]) => is.test(client))?.[1];
const aiOf = (client: string) => show(knownAi(client) ?? client.replace(/^.*?: |^(ai|chat) at /, ''));
/** The logo of the AI in its colour, or the first two letters where there is none. Its name is always next to it. */
function badge(client: string): string {
  const name = knownAi(client) ?? client.replace(/^.*?: |^(ai|chat) at /, '');
  const logo = name === 'Codex' ? 'chatgpt' : name.split(' ')[0]!.toLowerCase();
  return knownAi(client) && Object.hasOwn(LOGOS, logo)
    ? `<span class="ai ${logo}" aria-hidden="true"><svg><use href="#ai-${logo}"/></svg></span>`
    : `<span class="ai" aria-hidden="true">${show([...name].slice(0, 2).join(''))}</span>`;
}

const expiry = (change: ChangeSummary) => `Expires in ${count(Math.max(1, Math.round((change.created_at + EXPIRES_MS - Date.now()) / 3_600_000)), 'hour')}`;

/** The files of a change, as seen from one project, or with the names of all their projects. */
function filesOf(change: ChangeSummary, root?: string): string {
  const here = root === undefined ? change.files : change.files.filter((f) => f.root === root);
  const [first, ...rest] = here;
  const [, project = '', name = ''] = /^([^/]*)\/(.*)$/s.exec(first?.path ?? '') ?? [];
  const others = [...new Set(change.files.filter((f) => !here.includes(f)).map((f) => f.path.split('/')[0]!))];
  return `<div class="path">${root === undefined ? `<b>${show(project)}</b>/` : ''}${show(name)}${first?.is_new ? ' <i>new</i>' : ''}${rest.length > 0 ? ` <i>and ${count(rest.length, 'more file')}</i>` : ''}${others.length > 0 ? ` <i>also changes ${show(others.join(', '))}</i>` : ''}</div>`;
}

/** The text of these is deleted. */
const isGone = ({ status }: ChangeSummary) => status === 'discarded' || status === 'expired';

const PEEK_MS = 200;
const PEEK_CHARS = 200;

/** Reads one file of a change. */
export type ReadFile = (id: string, path: string) => ChangeFile | undefined;
type Peek = (change: ChangeSummary, root?: string) => string;

/** Shows the first changed lines of each change in a list. The rest of a long list goes without, so that the page stays quick. */
function peeker(read: ReadFile): Peek {
  const deadline = Date.now() + PEEK_MS;
  return (change, root) => {
    const path = change.files.find((f) => root === undefined || f.root === root)?.path;
    const file = path !== undefined && !isGone(change) && Date.now() < deadline ? read(change.id, path) : undefined;
    const [hunk = []] = file ? diffFiles(file.old, file.new, Math.max(1, deadline - Date.now())) : [];
    const start = hunk.findIndex((l) => l.kind !== ' ');
    if (start < 0) return '';
    const removed = runFrom(hunk, start, '-');
    const added = runFrom(hunk, start + removed.length, '+');
    const before = removed.slice(0, added.length > 0 ? 2 : 4);
    const short = [...before, ...added.slice(0, 4 - before.length)].map(({ noNewline: _, ...l }): DiffLine => (l.text.length > PEEK_CHARS ? { ...l, text: `${l.text.slice(0, PEEK_CHARS)}…` } : l));
    return `\n<div class="peek"><table class="diff" aria-label="First changed lines">${hunkRows(short, deadline)}</table></div>`;
  };
}

const LATE_MS = 6 * 3_600_000;

function openRow(change: ChangeSummary, root?: string, peek?: Peek): string {
  const sum = (key: 'added' | 'removed') => change.files.reduce((n, f) => n + f[key], 0);
  const isLate = change.created_at + EXPIRES_MS - Date.now() < LATE_MS;
  return `<li class="row">${badge(change.client)}
<div class="what"><a class="title" href="/change/${change.id}">${show(change.title)}</a>${filesOf(change, root)}${change.note ? `<div class="why">${show(change.note)}</div>` : ''}</div>
<div class="meta"><b>${aiOf(change.client)}</b> <span>${change.status === 'pending' ? ago(change.created_at) : `<strong>${STATUS[change.status]}</strong>`}</span>${change.status === 'pending' && isLate ? ` <span>${expiry(change)}</span>` : ''}</div>
${totals(sum('added'), sum('removed'))}<span class="button" aria-hidden="true">Review</span>${peek?.(change, root) ?? ''}
</li>`;
}

const decidedRow = (change: ChangeSummary, root?: string, peek?: Peek) => `<li class="row">${badge(change.client)}
<div class="what"><a class="title" href="/change/${change.id}">${show(change.title)}</a>${filesOf(change, root)}${change.status === 'rejected' && change.note ? `<div class="said">You wrote: ${show(change.note)}</div>` : ''}</div>
<div class="meta"><b>${aiOf(change.client)}</b> <span><strong class="${change.status}">${statusOf(change)}</strong> ${ago(change.closed_at!)}</span></div>${peek?.(change, root) ?? ''}
</li>`;

/** The way back to the project of a file, or only its name if that folder is not shared now. */
function crumb(file: { path: string; root: string } | undefined, folders: Folder[]): string {
  const alias = folders.find((f) => f.path === file?.root)?.alias;
  return `<p class="crumb">${alias ? `<a href="/folder/${alias}">${show(alias)}</a>` : show(file?.path.split('/')[0] ?? '')}</p>`;
}

/** Long paths break after a slash. */
const showPath = (path: string) => path.split(/(?<=[\\/])/).map(show).join('<wbr>');

const SHORT: Record<Access, string> = { read: 'Read only', ask: 'Asks you before each change', auto: 'Applies changes automatically' };
const accessLabel = (folder: Folder) => `<span class="label ${accessOf(folder)}">${SHORT[accessOf(folder)]}</span>`;

/** The top of every page of a project, which has three. */
const projectTop = (folder: Folder, here: '' | '/link' | '/settings', { links }: Frame) => `<div class="head"><h1>${show(folder.alias)}</h1>${accessLabel(folder)}</div>
<nav class="tabs" aria-label="Pages of ${show(folder.alias)}">${([['', 'Changes'], ['/link', `Reading link${links.some((l) => l.alias === folder.alias) ? ' <b>On</b>' : ''}`], ['/settings', 'Settings']] as const)
  .map(([at, name]) => `<a href="/folder/${folder.alias}${at}"${at === here ? ' aria-current="true"' : ''}>${name}</a>`)
  .join('')}</nav>`;

/** `latest` is the last change that was decided in any project. */
export function homePage(projects: Project[], hasApps: boolean, latest: ChangeSummary | undefined, read: ReadFile, frame: Frame): string {
  const { waiting, isPhone } = frame;
  const peek = peeker(read);
  const open = projects.filter((p) => p.waiting.length > 0);
  const quiet = projects.filter((p) => p.waiting.length === 0);
  const title = waiting > 0 ? `${count(waiting, 'change')} ${waiting === 1 ? 'waits' : 'wait'} for you` : projects.length > 0 ? 'Nothing is waiting' : 'Share a folder to start';
  const intro =
    waiting > 0 ? ''
    : projects.length === 0
    ? isPhone ? '<p>Folders are shared on the computer that runs Tab2Local.</p>'
      : '<p>Choose the project that your AI may read. Nothing else on this computer is open to it.</p>\n<p><a class="button" href="/share">Choose a folder</a></p>\n<p>Then connect your AI: a chat website under <a href="/apps">AI apps</a>, or an app on this computer. This prints how:</p><pre>tab2local connect</pre>'
    : hasApps || latest ? '<p class="meta">When an AI proposes a change, it shows up here by itself</p>'
    : '<p>No chat website is connected yet. <a href="/apps">Connect one</a></p>';
  const groups = open.map(({ folder, waiting }) => `<section class="card">
<h2>${folder ? `<a href="/folder/${folder.alias}"><span class="to">${show(folder.alias)}</span></a>` : 'No longer shared'}</h2>
<ul class="list">${waiting.map((c) => openRow(c, folder?.path, peek)).join('\n')}</ul>
</section>`);
  const rows = quiet.map(({ folder, last }) => `<li class="row">${FOLDER}
<div class="what"><a class="title" href="/folder/${folder!.alias}"><span class="to">${show(folder!.alias)}</span></a>
<div class="meta">${last ? `Last change by ${aiOf(last.client)}, ${ago(last.closed_at!)}` : 'No changes yet'}</div></div>
${accessLabel(folder!)}
</li>`);
  return page(
    'Home',
    '/',
    frame,
    `<h1>${title}</h1>
${intro}${groups.join('\n')}${waiting === 0 && latest ? `<section class="card">\n<h2>Latest change</h2>\n<ul class="list">${decidedRow(latest, undefined, peek)}</ul>\n</section>` : ''}
${rows.length > 0 ? `<section class="card">\n<h2>${open.length > 0 ? 'Other projects' : 'Your projects'}</h2>\n<ul class="list">${rows.join('\n')}</ul>\n</section>` : ''}`,
    waiting > 0 ? 30 : 10,
  );
}

/** One project: what waits in it, and everything that was decided there. */
export function projectPage(folder: Folder, waiting: ChangeSummary[], history: ChangeSummary[], sessions: Map<string, number>, read: ReadFile, frame: Frame, newer: string | null, older: string | null): string {
  const [last] = history;
  const peek = peeker(read);
  const together = !newer && last && sessions.get(last.session);
  return page(
    show(folder.alias),
    `/folder/${folder.alias}`,
    frame,
    `${projectTop(folder, '', frame)}
${newer ? '' : `<section class="card">\n<h2>Waiting for you</h2>\n${waiting.length > 0 ? `<ul class="list">${waiting.map((c) => openRow(c, folder.path, peek)).join('\n')}</ul>` : '<p class="meta">Nothing is waiting in this project</p>'}\n</section>`}
<section class="card">
<div class="head"><h2>History</h2>${together ? `<a href="/session/${last.session}">Undo the last ${together} by ${aiOf(last.client)}</a>` : ''}</div>
${history.length > 0 ? `<ul class="list">${history.map((c) => decidedRow(c, folder.path)).join('\n')}</ul>` : '<p class="meta">No changes in the last 30 days</p>'}
${pages(newer, older)}</section>`,
  );
}

const pages = (newer: string | null, older: string | null) => (newer || older ? `<p class="links">${newer ? `<a href="${newer}">Newer</a>` : ''} ${older ? `<a href="${older}">Older</a>` : ''}</p>\n` : '');

const CHOICES: Record<Access, [name: string, text: string]> = {
  read: ['Only read', 'The AI can look at the files. It cannot propose changes.'],
  ask: ['Ask me before each change', 'You read every changed line, then approve or reject it. Nothing is written before that.'],
  auto: ['Apply changes automatically', 'Files change right away, without you looking. You find each change in the history of the project and can undo it there.'],
};

function accessChoices(options: Access[], chosen: Access, disabled: Access[] = []): string {
  const rows = options.map((value) => {
    const [name, text] = CHOICES[value];
    const off = disabled.includes(value);
    return `<label class="choice"><input type="radio" name="access" value="${value}"${value === chosen ? ' checked' : ''}${off ? ' disabled' : ''}><span><b>${name}</b> <span class="meta">${text}${off ? ' You can only choose this at the computer.' : ''}</span></span></label>`;
  });
  return `<fieldset>\n<legend>What the AI may do here</legend>\n${rows.join('\n')}\n</fieldset>`;
}

export function settingsPage(folder: Folder, runs: Run[], frame: Frame): string {
  const now = accessOf(folder);
  const results = runs.map((run) => {
    const state = stateOf(run);
    return `<li><div class="path">${show(run.command)}</div><div class="meta"><strong class="${state}">${{ succeeded: 'Succeeded', failed: `Failed with exit code ${run.exit_code}`, running: 'Still running', stopped: 'Stopped' }[state]}</strong> ${ago(run.ended_at ?? run.started_at)}</div></li>`;
  });
  return page(
    `Settings of ${show(folder.alias)}`,
    `/folder/${folder.alias}`,
    frame,
    `${projectTop(folder, '/settings', frame)}
<p class="path">${showPath(folder.path)}</p>
<div class="split">
<form class="card settings" method="post" action="/folder/${folder.alias}/access">${hidden(frame)}
${accessChoices(ACCESS, now, frame.isPhone ? ACCESS.slice(ACCESS.indexOf(now) + 1) : [])}
<div class="before">
<h2>Before you choose automatic</h2>
<ul class="points">
<li>Every connected chat can then change this folder. Code it writes can run at once, for example when a dev server reloads or your editor checks it.</li>
<li>Text that the AI reads can try to talk it into a bad change. Use this for a project you can restore, for example with Git.</li>
<li>Some changes still wait for you: hidden characters, what looks like a key, a new file with nearly the name of another one, and known files that make other tools run code, such as <code>package.json</code> or <code>.vscode</code>. That list cannot be complete.</li>
<li>While a reading link is on, this also counts for what you copy from the website of Claude, ChatGPT, DeepSeek, Qwen or Kimi. A change from any other place waits for you.</li>
<li>It starts with the next change. What waits now keeps waiting.</li>
</ul>
</div>
<div class="bar"><button class="main">Save</button><a href="/folder/${folder.alias}">Cancel</a></div>
</form>
<div>
<section class="card">
<h2>Test results the chats can read</h2>
${
  results.length > 0
    ? `<ul class="list">${results.join('\n')}</ul>
<form method="post" action="/folder/${folder.alias}/forget">${hidden(frame)}<button>Delete these results</button></form>`
    : '<p>Put <code>tab2local run</code> in front of a command in this folder, and the chats can read what it prints. Results are deleted after 24 hours.</p><pre>tab2local run npm test</pre>'
}
</section>
<section class="card">
<h2>Stop sharing</h2>
<p>The AI can no longer open this folder. Your files stay as they are. Changes that still wait for it can no longer be approved.</p>
<form method="post" action="/folder/${folder.alias}/unshare">${hidden(frame)}<button class="danger">Stop sharing ${show(folder.alias)}</button></form>
</section>
</div>
</div>`,
  );
}

/** `address` is where the public server answers, if it was ever started. `message` starts a chat and holds the link. */
export function linkPage(folder: Folder, address: string | undefined, message: string, update: string, isRefused: boolean, visits: { path: string; at: number }[], secrets: string[], frame: Frame): string {
  const link = frame.links.find((l) => l.alias === folder.alias);
  const press = (action: string, text: string) => `<form method="post" action="/folder/${folder.alias}/${action}">${hidden(frame)}<button${action === 'start-link' ? ' class="main"' : ''}>${text}</button></form>`;
  const body = link
    ? `${isRefused ? `<p class="note" role="status">The last change you copied did not fit the files. <a href="/folder/${folder.alias}/refused">See why, and what to tell the chat</a></p>\n` : ''}<div class="split">
<div>
${
        frame.isPhone ? '<section class="card">\n<h2>The link</h2>\n<p>It is only shown on the computer that runs Tab2Local.</p>\n</section>'
        : `<section class="card">
<h2><span class="step">1</span> Start the chat</h2>
<p>Click the box to select its text, press Ctrl+C, and paste it into the chat. Turn on web search there, and Thinking if the chat has it. Write your question under the text.</p>
<pre class="copy long" tabindex="0">${attribute(message)}</pre>
<p class="tip">Gemini cannot open the link. <a href="/folder/${folder.alias}/file">Give it your project as one file</a> instead. This also works for other chats that take files.</p>
</section>
<section class="card">
<h2><span class="step">2</span> When the chat sends a change</h2>
${
  folder.mode === 'read'
    ? `<p class="tip">This project is read only, so nothing happens. You can allow changes in its <a href="/folder/${folder.alias}/settings">settings</a>. Then give the chat the new text from here.</p>`
    : `<p>Press Copy on its code block. Tab2Local notices that and ${folder.auto ? 'writes the change right away, because this project applies changes automatically. If your browser does not say which website it is from, the change opens instead' : 'opens the change, so that you can approve or reject it'}.</p>
<p class="tip">Nothing happened? <a href="/folder/${folder.alias}/paste">Paste it yourself</a>.</p>
<p class="meta">While this link is on, Tab2Local looks at each text you copy. It only takes changes with the code of this project, with the name of the website they are from, and keeps nothing else.</p>`
}
</section>
<section class="card">
<h2><span class="step">3</span> When your files change</h2>
<p>The link always shows your files as they are now, but the chat does not notice a change. Send it this, and it reads them again.</p>
<pre class="copy" tabindex="0">${attribute(update)}</pre>
</section>`
      }
</div>
<div>
<section class="card">
<h2>The link is on</h2>
<p class="meta">Until ${clock(link.expires_at)}</p>
${press('stop-link', 'Stop the link')}
</section>
${frame.isPhone ? '' : `<section class="card">
<h2>What stays closed</h2>
<p>Secrets, packages such as <code>node_modules</code>, what <code>.gitignore</code> names, and what you tick.</p>
<p><a class="button quiet" href="/folder/${folder.alias}/files">Choose files</a></p>
</section>`}
<section class="card">
<h2>What was opened</h2>
${
  visits.length > 0
    ? `<ul class="list files">${visits.slice(0, 50).map((v) => `<li>${v.path === folder.alias ? '<i>The list of files</i>' : showPath(v.path)} <span class="totals meta">${ago(v.at)}</span></li>`).join('\n')}</ul>${visits.length > 50 ? `<p class="meta">And ${visits.length - 50} more.</p>` : ''}`
    : '<p class="meta">Nothing yet. If a chat says that it read your project with this link and nothing shows up here, it did not.</p>'
}
</section>
</div>
</div>`
    : `<section class="card">
<h2>For chats without connectors</h2>
<p>For chats that cannot connect to Tab2Local, such as DeepSeek and Qwen. You paste a link into the chat, and the chat opens the files it needs. Gemini cannot open it, so you upload your project there as one file.</p>
<ul class="points">
<li>Whoever has the link can read this project without signing in. Nobody can change anything with it.</li>${
  folder.mode === 'read' ? '' : '\n<li>The chat answers with changes in a form that Tab2Local knows. You copy them in the chat. For that, Tab2Local looks at each text you copy while the link is on. It keeps only changes for this project.</li>'
}
<li>It ends after 4 hours, when you stop it, or when you stop sharing the project.</li>
<li>Files that look like secrets, packages such as <code>node_modules</code> and what <code>.gitignore</code> names stay closed.${frame.isPhone ? '' : ` <a href="/folder/${folder.alias}/files">Choose what else stays closed</a>`}</li>
<li>What a chat reads goes to the company behind it.</li>
</ul>
${
  frame.isPhone ? '<p>A link is only made on the computer that runs Tab2Local.</p>'
  : address ? `<div class="bar">${press('start-link', 'Make a link')}</div>`
  : '<p>The chat reaches your computer over the internet, so this needs a public address. Run this in a terminal once. It explains the rest:</p><pre>tab2local start</pre>'
}
</section>`;
  return page(`Reading link of ${show(folder.alias)}`, `/folder/${folder.alias}`, frame, `${projectTop(folder, '/link', frame)}\n${openNote(secrets)}${body}`, link ? (visits.length > 0 ? 10 : 30) : 0);
}

/** What Gemini takes in at once without a paid plan, by support.google.com/gemini/answer/16275805 on 1 January 2027. Room for the chat itself is taken off. */
const FREE_TOKENS = 25_000;
/** Code has a little over three characters in a token. */
const tokensOf = (chars: number) => Math.ceil(chars / 3.5);
const about = (chars: number) => `about ${Number(tokensOf(chars).toPrecision(2)).toLocaleString('en')} tokens`;

/** The project as one file, for chats that take files but cannot open the link. */
export function filePage(folder: Folder, { text, files, left, closed, isWhole }: Bundle, message: string, secrets: string[], frame: Frame): string {
  // What is right below the project, because one tick closes a whole folder.
  const sizes = new Map<string, number>();
  for (const { path, chars } of files) {
    const [, top = '', ...rest] = path.split('/');
    const name = rest.length > 0 ? `${top}/` : top;
    sizes.set(name, (sizes.get(name) ?? 0) + chars);
  }
  const largest = [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 5);
  return page(
    `${show(folder.alias)} as one file`,
    `/folder/${folder.alias}`,
    frame,
    `<p class="crumb"><a href="/folder/${folder.alias}/link">Reading link of ${show(folder.alias)}</a></p>
<h1>Your project as one file</h1>
${openNote(secrets)}<p>For Gemini and other chats that take files but cannot open the link. The same files stay closed as for the link.</p>
<section class="card">
<h2><span class="step">1</span> Download the file</h2>
<p>${count(files.length, 'file')}, ${about(text.length)}.${left.length > 0 ? ` ${left.length} not in it: pictures and others that are not text, very large ones, lists that package managers write, or what looks like a key.` : ''}</p>
${closed.length > 0 ? `<p>Closed, so the chat knows nothing of them: ${closed.toSorted((a, b) => a.split('/').length - b.split('/').length).slice(0, 12).map(showPath).join(', ')}${closed.length > 12 ? ` and ${closed.length - 12} more` : ''}. If it needs one of them, untick it under “Choose files”.</p>\n` : ''}${isWhole ? '' : '<p class="note">This is only a part of your project. Reading all of it took too long. Close what the chat does not need.</p>\n'}${
      tokensOf(text.length) > FREE_TOKENS
        ? `<div class="note"><p>Gemini takes in about 32,000 tokens at once if you have no paid plan, and the chat itself needs some of them. It may miss parts of this file. Use “Choose files” to close what the chat does not need. The largest are:</p>
<ul class="points">${largest.map(([name, chars]) => `<li>${show(name)}, ${about(chars)}</li>`).join('\n')}</ul></div>\n`
        : ''
    }<div class="bar"><form method="post" action="/folder/${folder.alias}/download">${hidden(frame)}<button class="main">Download</button></form><a class="button quiet" href="/folder/${folder.alias}/files">Choose files</a></div>
<p class="meta">The file stays as it is when your project changes. Then download a new one and upload it to the same chat.</p>
</section>
<section class="card">
<h2><span class="step">2</span> Start the chat</h2>
<p>Upload the file there. Then click the box to select its text, press Ctrl+C, and paste it into the chat. Write your question under the text.</p>
<pre class="copy long" tabindex="0">${attribute(message)}</pre>
</section>
<section class="card">
<h2><span class="step">3</span> When the chat sends a change</h2>
${
      folder.mode === 'read'
        ? `<p class="tip">This project is read only, so nothing happens. You can allow changes in its <a href="/folder/${folder.alias}/settings">settings</a>. Then give the chat the new text from here.</p>`
        : `<p>Press Copy on its code block while the reading link is on. Tab2Local notices that and opens the change, so that you can approve or reject it.${folder.auto ? ' This project applies changes automatically, but one from Gemini still waits for you.' : ''}</p>
<p class="tip">Nothing happened? <a href="/folder/${folder.alias}/paste">Paste it yourself</a>.</p>`
    }
</section>`,
  );
}

const REASONS: Record<Reason, string> = { secret: 'looks like a secret', packages: 'packages', ignored: 'in .gitignore' };

const closedIn = (rows: Row[]): number => rows.reduce((sum, row) => sum + Number(row.isClosed) + closedIn(row.rows ?? []), 0);

function treeOf(rows: Row[]): string {
  const items = rows.map((row) => {
    const box = `<input type="checkbox" name="closed" value="${attribute(row.path)}"${row.isClosed ? ' checked' : ''}`;
    // A box that is not ticked sends nothing, so this says which ones were ticked when the page was made.
    const was = row.isClosed ? `<input type="hidden" name="was" value="${attribute(row.path)}">` : '';
    const name = `<span class="at">${show(row.name)}${row.isFolder ? '/' : ''}</span>`;
    const inside = row.rows ? closedIn(row.rows) : 0;
    const notes = [
      row.reason && `<span class="${row.reason === 'secret' ? 'why' : 'meta'}">${REASONS[row.reason]}</span>`,
      row.isFolder && !row.isClosed && !row.rows && '<span class="meta">too much to list</span>',
      row.rows?.length === 0 && '<span class="meta">empty</span>',
      inside > 0 && `<span class="meta">${inside} closed inside</span>`,
    ].filter(Boolean).join(' ');
    return row.rows?.length
      ? `<li class="dir">${was}${box} aria-label="${attribute(row.name)}"><details><summary>${name} ${notes}</summary>${treeOf(row.rows)}</details></li>`
      : `<li>${was}<label>${box}>${name} ${notes}</label></li>`;
  });
  return `<ul>${items.join('\n')}</ul>`;
}

/** Said wherever the user looks at a link, because such a file is open to everyone who has it. */
const openNote = (secrets: string[]) =>
  secrets.length > 0 ? `<p class="note" role="status">The reading link opens ${count(secrets.length, 'file')} that ${secrets.length === 1 ? 'looks like a secret' : 'look like secrets'}: ${secrets.slice(0, 10).map(show).join(', ')}${secrets.length > 10 ? ' and more' : ''}</p>` : '';

/** Where the user ticks what the reading link keeps closed. */
export function filesPage(folder: Folder, { rows, isWhole, isChecked }: ReturnType<typeof listRows>, secrets: string[], isSaved: boolean, frame: Frame): string {
  return page(
    `Closed files of ${show(folder.alias)}`,
    `/folder/${folder.alias}`,
    frame,
    `${projectTop(folder, '/link', frame)}
${isSaved ? '<p class="done" role="status">Saved. It counts from now on, also for a link that is already on.</p>' : ''}${openNote(secrets)}
<form class="card" method="post" action="/folder/${folder.alias}/keep-closed">${hidden(frame)}
<h2>Tick what the reading link keeps closed</h2>
<p>A ticked folder is closed with everything in it. To choose inside one, untick it and save. Secrets, packages and what <code>.gitignore</code> names are ticked from the start.</p>
<p class="meta">This is only for the reading link. Apps that signed in, such as Claude, can read the whole project except for secrets.</p>
${isWhole ? '' : '<p class="note">This project is too large to list all of it. Folders marked “too much to list” can only be ticked as a whole.</p>'}${isChecked ? '' : '<p class="note">There was no time to look for keys in every file. A file that holds one stays closed, even if it is not ticked here.</p>'}
<div class="tree">${treeOf(rows)}</div>
<div class="bar stay"><button class="main">Save</button><a href="/folder/${folder.alias}/link">Back to the link</a></div>
</form>`,
  );
}

/** Asked before a secret is opened, because one wrong click in a long list must not do that. */
export function confirmPage(folder: Folder, secrets: string[], form: URLSearchParams, frame: Frame): string {
  const fields = ['closed', 'was'].flatMap((name) => form.getAll(name).map((value) => `<input type="hidden" name="${name}" value="${attribute(value)}">`));
  return page(
    `Open secrets of ${show(folder.alias)}?`,
    `/folder/${folder.alias}`,
    frame,
    `<h1>Open ${secrets.length === 1 ? 'a file that looks like a secret' : 'files that look like secrets'}?</h1>
<form class="card" method="post" action="/folder/${folder.alias}/keep-closed">
<p>Whoever has the reading link can then read this without signing in. What a chat reads also goes to the company behind it. Nothing is saved yet.</p>
<ul class="list files">${secrets.map((path) => `<li>${showPath(path)}</li>`).join('\n')}</ul>
<div class="bar">${hidden(frame)}${fields.join('')}<button class="main" name="secrets" value="keep">Keep closed</button><button class="danger" name="secrets" value="open">Open for the link</button></div>
</form>`,
  );
}

/** What the user sees when a copied change does not fit. `reply` is for the chat, which has to correct it. */
export function refusedPage(folder: Folder, reply: string, isFile: boolean, frame: Frame): string {
  return page(
    `Change for ${show(folder.alias)} not used`,
    `/folder/${folder.alias}`,
    frame,
    `<p class="crumb"><a href="/folder/${folder.alias}/link">Reading link of ${show(folder.alias)}</a></p>
<h1>This change does not fit your files</h1>
<section class="card">
<p>Tab2Local got the change from the chat, but could not use it. Nothing was written. The chat has to correct it:</p>
<ol class="steps">
<li>Click the box and press Ctrl+C. It tells the chat what is wrong.</li>
<li>Paste it into the same chat and send it.</li>
<li>Press Copy on the code block of the new answer. The change then opens here.</li>
</ol>
<pre class="copy" tabindex="0">${carried(reply)}</pre>
<p>${isFile ? `This text is for a chat that got your project as one file. <a href="/folder/${folder.alias}/refused">Show the one for the reading link</a>` : `Did you upload your project as one file, for example to Gemini? <a href="/folder/${folder.alias}/refused?file">Show the text for that</a>`}</p>
</section>`,
  );
}

export function pastePage(folder: Folder, frame: Frame, problem?: string): string {
  return page(
    `Paste a change for ${show(folder.alias)}`,
    `/folder/${folder.alias}`,
    frame,
    `<p class="crumb"><a href="/folder/${folder.alias}/link">Reading link of ${show(folder.alias)}</a></p>
<h1>Paste a change</h1>
${problem ? `<p class="note" role="alert">${show(problem)}</p>\n` : ''}<p>This works while the reading link is on. Copy the whole code block from the chat, from the line with TAB2LOCAL to END TAB2LOCAL.</p>
<form class="card paste" method="post" action="/folder/${folder.alias}/take">${hidden(frame)}
<label for="answer">Code block from the chat</label>
<textarea id="answer" name="answer" rows="14" required spellcheck="false"></textarea>
<div class="bar"><button class="main">Check this change</button><a href="/folder/${folder.alias}/link">Cancel</a></div>
</form>`,
  );
}

/** Pick a folder by walking to it or by its path. `refusal` says why the open one cannot be shared. */
export function sharePage(place: Place, refusal: string, shared: Folder[], draft: { access: Access; name: string }, frame: Frame, problem?: string): string {
  const link = (path: string, text: string) => `<a href="/share?at=${encodeURIComponent(path)}">${text}</a>`;
  const sharedAs = (path: string) => shared.find((f) => f.path === path)?.alias;
  const here = sharedAs(place.at);
  const rows = place.folders.map((f) => `<li>${link(f.path, `${FOLDER}${show(f.name)}`)}${sharedAs(f.path) ? ' <i>shared</i>' : ''}</li>`);
  const form = here
    ? `<p>This folder is already shared as <a href="/folder/${here}">${show(here)}</a>.</p>`
    : refusal
    ? `<p>${show(refusal)}</p>`
    : `<form class="settings" method="post" action="/share/add">${hidden(frame)}<input type="hidden" name="path" value="${attribute(place.at)}">
${accessChoices(['read', 'ask'], draft.access)}
<label for="name">Name for the chats</label>
<p class="meta" id="hint">Leave it empty to use the name of the folder</p>
<div class="enter plain"><input id="name" name="name" value="${attribute(draft.name)}" maxlength="32" autocomplete="off" spellcheck="false" aria-describedby="hint"></div>
<p class="meta">Everything the AI reads in this folder is sent to its provider</p>
<div class="bar"><button class="main">Share this folder</button><a href="/">Cancel</a></div>
</form>`;
  return page(
    'Share a folder',
    '/share',
    frame,
    `<h1>Share a folder</h1>
${problem ? `<p class="note" role="alert">${show(problem)}</p>` : ''}
<form class="card" method="get" action="/share">
<label for="at">Folder</label>
<p class="meta" id="how">Paste its path, or walk to it below</p>
<div class="enter plain wide"><input id="at" name="at" value="${attribute(place.at)}" autocomplete="off" spellcheck="false" aria-describedby="how"><button>Open</button></div>
</form>
<div class="split pick">
<section class="card">
<h2>Folders in here</h2>
<ul class="list">${place.parent ? `<li>${link(place.parent, `${UP}Up one folder`)}</li>` : ''}${rows.join('\n')}</ul>
${rows.length === 0 ? '<p class="meta">No folders in this one</p>' : ''}
</section>
<section class="card">
<h2 class="path">${showPath(place.at)}</h2>
${form}
</section>
</div>`,
  );
}

/** The changes of all projects, also of those that are no longer shared. */
export const historyPage = (changes: ChangeSummary[], frame: Frame, newer: string | null, older: string | null): string =>
  page(
    'All changes',
    '/history',
    frame,
    `<h1>All changes</h1>
<p class="meta">Of all projects, also those you no longer share. Changes are kept for 30 days.</p>
<section class="card">
${changes.length > 0 ? `<ul class="list">${changes.map((c) => decidedRow(c)).join('\n')}</ul>` : '<p class="meta">No changes yet</p>'}
${pages(newer, older)}</section>`,
  );

export function sessionPage(session: string, changes: ChangeSummary[], folders: Folder[], frame: Frame, problems: string[]): string {
  // More ids would not fit into a form.
  const ids = changes.filter((c) => c.status === 'applied').slice(0, 1000).map((c) => c.id);
  const applied = ids.length;
  const open = changes.filter((c) => c.status === 'pending').length;
  const root = changes[0]!.files[0]?.root;
  const back = folders.find((f) => f.path === root);
  const rows = changes.map((c) => (c.closed_at === null ? openRow(c, root) : decidedRow(c, root)));
  const leave = `<a href="${back ? `/folder/${back.alias}` : '/history'}">Back</a>`;
  return page(
    'Undo together',
    back ? `/folder/${back.alias}` : '/history',
    frame,
    `${crumb(changes[0]!.files[0], folders)}
<h1>Changes by ${aiOf(changes[0]!.client)}</h1>
<p class="meta">${count(changes.length, 'change')}, the first ${ago(Math.min(...changes.map((c) => c.created_at)))}. Changes belong together until the AI makes none in this project for an hour.</p>
${problems.map((p) => `<p class="note" role="alert">${show(p)}</p>`).join('\n')}
<section class="card">
<ul class="list">${rows.join('\n')}</ul>
${
  applied > 0
    ? `<p>Undoing puts the files back to how they were before ${applied === 1 ? 'this change' : `these ${applied} changes`}. If you edited a file since, its change stays as it is, and you see which one.${open > 0 ? ` ${count(open, 'change')} that ${open === 1 ? 'waits' : 'wait'} for you ${open === 1 ? 'is' : 'are'} not touched.` : ''}</p>
<form class="bar" method="post" action="/session/${session}/undo">${hidden(frame)}<input type="hidden" name="changes" value="${ids.join(' ')}"><button class="main">Undo ${count(applied, 'change')}</button>${leave}</form>`
    : `<p>Nothing here can be undone. ${leave}</p>`
}
</section>`,
  );
}

export function appsPage(apps: App[], address: string | undefined, frame: Frame, code?: string): string {
  const rows = apps.map(
    (app) => `<li class="app">${badge(`ai at ${app.site}`)}
<div class="what"><span class="title">${aiOf(`ai at ${app.site}`)}</span>
<div class="meta">${show(app.site)}${app.name ? `, calls itself “${show(app.name.slice(0, 80))}”` : ''}, last seen ${ago(app.lastSeen)}</div></div>
<form method="post" action="/apps/disconnect">${hidden(frame)}<input type="hidden" name="app" value="${show(app.id)}"><button aria-label="Disconnect ${show(app.site)}">Disconnect</button></form>
</li>`,
  );
  const add = frame.isPhone ? '<p>New apps are connected on the computer that runs Tab2Local, with AI apps on its review page.</p>'
    : address ? `<p>In the chat app, add a connector with this address. When it asks for a pairing code, make one here.</p>
<pre>${show(address)}/mcp</pre>
${code ? `<p class="pairing" role="status">${code}</p><p class="meta">Type this on the sign-in page. It works once and for two minutes.</p>` : ''}
<form method="post" action="/apps/pair">${hidden(frame)}<button${code ? '' : ' class="main"'}>New pairing code</button></form>`
    : '<p>To use Tab2Local from a chat website, run this in a terminal. It explains the rest:</p><pre>tab2local start</pre>';
  return page(
    'AI apps',
    '/apps',
    frame,
    `<h1>AI apps</h1>
<div class="split">
<div>
<section class="card">
<h2>Connected</h2>
<p>${rows.length > 0 ? 'These chat websites can read your shared folders and propose changes.' : 'No chat website is connected.'} Apps on this computer, such as Claude Desktop, are not listed here.</p>
${rows.length > 0 ? `<ul class="list">${rows.join('\n')}</ul>` : ''}
</section>
<section class="card">
<h2>Connect ${rows.length > 0 ? 'another' : 'one'}</h2>
${add}
</section>
</div>
<section class="card">
<h2>Chats without connectors</h2>
<p>DeepSeek, Qwen and others cannot connect, but may read a project through a link and send changes that you copy. <a href="/">Open the project</a> and choose “Reading link”.</p>
</section>
</div>`,
  );
}

function runFrom(hunk: DiffLine[], start: number, kind: DiffLine['kind']): DiffLine[] {
  let end = start;
  while (hunk[end]?.kind === kind) end++;
  return hunk.slice(start, end);
}

/** Marks the changed words in lines that replace each other. */
function changedWords(hunk: DiffLine[], deadline: number): Map<DiffLine, Part[]> {
  const parts = new Map<DiffLine, Part[]>();
  for (let i = 0; i < hunk.length; ) {
    const removed = runFrom(hunk, i, '-');
    const added = runFrom(hunk, i + removed.length, '+');
    for (const [n, line] of removed.entries()) {
      const other = added[n];
      const words = other && Date.now() < deadline ? compareWords(line.text, other.text) : null;
      if (words) parts.set(line, words.before).set(other!, words.after);
    }
    i += removed.length + added.length || 1;
  }
  return parts;
}

function hunkRows(hunk: DiffLine[], deadline: number): string {
  const words = changedWords(hunk, deadline);
  return hunk
    .map((line) => {
      const { kind, oldLine, newLine, noNewline } = line;
      const tag = kind === '-' ? 'del' : 'ins';
      const text = words.get(line)?.map((p) => (p.changed ? `<${tag}>${show(p.text)}</${tag}>` : show(p.text))).join('') ?? show(line.text);
      const type = kind === '+' ? ' class="add"' : kind === '-' ? ' class="del"' : '';
      const end = noNewline ? ' <span class="mark">no line break at end</span>' : '';
      return `<tr${type}><td class="no">${oldLine ?? ''}</td><td class="no">${newLine ?? ''}</td><td class="sign">${kind === '-' ? '−' : kind}</td><td class="code">${text}${end}</td></tr>`;
    })
    .join('');
}

function fileSection(file: ChangeFile, deadline: number, similar: string | null): { rank: number; entry: string; html: string } {
  const hunks = diffFiles(file.old, file.new, Math.max(0, deadline - Date.now()));
  const risks = mustAsk(file, hunks);
  if (similar) risks.unshift(`This makes a new ${similar.endsWith('/') ? 'folder' : 'file'}, but there is already <code>${show(similar)}</code>. Did the AI mean that one? Then reject this and tell it.`);
  const kind = `${file.old ? '' : ' <i>new file</i>'}${canRun(file.path) ? ' <i>can run code</i>' : ''}`;
  const { added, removed } = countLines(hunks);
  const gap = '<tbody class="gap"><tr><td colspan="4">unchanged lines not shown</td></tr></tbody>';
  const diff =
    hunks.length > 0
      ? `<table class="diff"><thead class="sr"><tr><th>Old line</th><th>New line</th><th>Change</th><th>Text</th></tr></thead>${hunks.map((h) => `<tbody>${hunkRows(h, deadline)}</tbody>`).join(gap)}</table>`
      : '<p class="empty">An empty file.</p>';
  return {
    rank: risks.length > 0 ? 2 : Number(canRun(file.path)),
    entry: `<li><a href="#f${file.n}">${show(file.path)}</a>${kind}${risks.length > 0 ? ' <span class="care">Read with care</span>' : ''}${totals(added, removed)}</li>`,
    html: `<section class="file" id="f${file.n}">
<h2>${show(file.path)}${kind} ${totals(added, removed)}</h2>
${risks.length > 0 ? `<ul class="risks">${risks.map((r) => `<li>${r}</li>`).join('')}</ul>` : ''}${diff}
</section>`,
  };
}

export function changePage(
  change: ChangeSummary,
  files: ChangeFile[],
  hash: string,
  folders: Folder[],
  waiting: ChangeSummary[],
  sessions: Map<string, number>,
  similarTo: (file: ChangeFile) => string | null,
  frame: Frame,
  problem?: string,
): string {
  const deadline = Date.now() + DIFF_MS;
  const gone = isGone(change);
  const sections = gone ? [] : files.map((file) => fileSection(file, deadline, change.status === 'pending' && !file.old ? similarTo(file) : null)).sort((a, b) => b.rank - a.rank);
  const entries = gone ? change.files.map((f) => `<li>${show(f.path)}${totals(f.added, f.removed)}</li>`) : sections.map((s) => s.entry);
  const overview = gone || entries.length > 1 ? `<section class="card">\n<h2>${count(entries.length, 'file')}</h2>\n<ul class="list files">${entries.join('')}</ul>\n</section>` : '';
  const interrupted = change.status === 'applying' || change.status === 'undoing';
  const meta =
    change.status === 'pending' ? `Proposed by <b>${aiOf(change.client)}</b>${change.client.startsWith('chat: ') ? ', as it calls itself,' : ''} ${ago(change.created_at)}. ${expiry(change)}.`
    : `Proposed by <b>${aiOf(change.client)}</b>. <strong class="${change.status}">${statusOf(change)}</strong>${change.closed_at ? ` ${ago(change.closed_at)}` : ''}`;

  const button = (action: string, label: string, main = false) => `<button${main ? ' class="main"' : ''} formaction="/change/${change.id}/${action}">${label}</button>`;
  // A text area, because Enter in a one-line field would press the first button, which approves.
  const message = `<label class="message"><span class="sr">Message to the chat if you reject</span><textarea name="message" rows="1" maxlength="${MAX_MESSAGE}" placeholder="Message to the chat if you reject"></textarea></label>`;
  const buttons =
    change.status === 'pending' ? button('approve', `Approve and write ${count(files.length, 'file')}`, true) + button('reject', 'Reject') + message
    : change.status === 'applied' ? button('undo', 'Undo this change')
    : interrupted ? button('undo', 'Finish putting files back', true) + button('giveup', 'Give up')
    : '';
  // The next one of this project, and only then one of another.
  const others = waiting.filter((c) => c.id !== change.id);
  const next = others.find((c) => c.files.some((f) => f.root === files[0]?.root)) ?? others[0];
  const more = next && change.status !== 'pending' ? `<a class="button" href="/change/${next.id}">Review the next one (${others.length} waiting)</a>` : '';
  const inSession = change.status === 'applied' && sessions.get(change.session);
  const together = inSession ? `<a href="/session/${change.session}">Undo ${inSession} changes by ${aiOf(change.client)}</a>` : '';
  const bar =
    buttons || more
      ? `<form class="bar stay" method="post">${hidden(frame)}<input type="hidden" name="hash" value="${hash}">${buttons}${together}${more}</form>`
      : '';
  const home = folders.find((f) => f.path === change.files[0]?.root);
  // A chat without a connector cannot ask Tab2Local for the message, so the user carries it.
  const isCarried = change.status === 'rejected' && change.note !== '' && home !== undefined && change.client.startsWith('chat');
  const reply = isCarried
    ? `<section class="card">
<h2>Send this to the chat</h2>
<p>It does not get your message by itself. Click the box, press Ctrl+C, and paste it into the same chat. ${
        frame.links.some((l) => l.alias === home.alias)
          ? 'Then press Copy on its new answer, and the change opens here.'
          : `The reading link has ended, so <a href="/folder/${home.alias}/link">make a new one</a> before you copy the new answer.`
      }</p>
<pre class="copy" tabindex="0">I rejected your change “${carried(change.title)}”, and nothing was written:\n\n${attribute(`${change.note}\n\nCorrect it and send the whole change once more in the same form, with all of its files.`)}</pre>
</section>`
    : '';
  const advice =
    change.status === 'conflicted' ? 'Ask the AI to read the file again and propose a new change.'
    : change.status === 'rejected' && change.note && !isCarried ? 'The chat does not get this by itself. Tell it: “I rejected it, read my message.”'
    : '';
  const said = change.status === 'applied' || isCarried ? '' : change.status === 'rejected' && change.note ? `You wrote: “${change.note}”` : change.note;
  // The name of a folder can be given to another one while a change waits.
  const moved = new Map(files.map((f) => [f.path.split('/')[0]!, f.root] as const).filter(([name, root]) => folders.some((f) => f.alias === name && f.path !== root)));
  const notes = [problem, [said, advice].filter(Boolean).join(' '), ...Array.from(moved, ([name, root]) => `“${name}” was another folder when this was proposed. These files are in ${root}.`)].filter((n): n is string => Boolean(n));
  return page(
    'Change',
    home ? `/folder/${home.alias}` : '',
    frame,
    `${crumb(change.files[0], folders)}
<h1>${show(change.title)}</h1>
<div class="meta by">${badge(change.client)}<p>${meta}</p></div>
${notes.map((n) => `<p class="note" role="status">${show(n)}</p>`).join('')}${reply}
${gone ? '<p>The text of a withdrawn or expired change is not kept.</p>' : ''}${overview}
${sections.map((s) => s.html).join('\n')}
${bar}`,
  );
}

/** Shown to a browser on the internet, so it says nothing about this computer or what is on it. */
export function pairPage({ site, name, canPropose }: { site: string; name: string; canPropose: boolean }, wrong: boolean): string {
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(site);
  const calls = name ? ` It calls itself “${show(name.slice(0, 80))}”.` : '';
  return page(
    'Connect an app',
    '',
    null,
    `<h1>Connect ${isLocal ? 'a program on this device' : show(site)} to Tab2Local?</h1>
<p>${isLocal ? `The answer goes to ${show(site)}, which is the device you are using now and not a website.` : ''}${calls}</p>
<p>It will be able to read the files in every folder you share, and what it reads is sent to its provider.${canPropose ? ' It can also propose changes. Nothing changes until you approve it on your computer, except in a folder where you turned on automatic approval.' : ''}</p>
<p class="note">Go on only if you started this yourself just now, in the app that sent you here.</p>
<form method="post">
<label for="code">Pairing code</label>
<p class="meta" id="hint">Run <code>tab2local pair</code> on the computer that runs Tab2Local, or use AI apps on its review page. A code works once and for two minutes.</p>
${wrong ? '<p class="note" role="alert" id="wrong">That code did not work. Make a new one and try again.</p>\n' : ''}<div class="enter">
<input id="code" name="code" required maxlength="20" autocomplete="off" autocapitalize="characters" spellcheck="false" autofocus aria-describedby="hint"${wrong ? ' aria-invalid="true"' : ''}>
<button class="main">Connect</button>
</div>
</form>`,
  );
}

/** Shown to the user's other devices before anything else. */
export const pinPage = (to: string, wrong: boolean) =>
  page(
    'PIN',
    '',
    null,
    `<h1>Review changes on this device</h1>
<form method="post" action="/pin">
<input type="hidden" name="to" value="${show(to)}">
<label for="pin">PIN</label>
<p class="meta" id="hint">The six digits that <code>tab2local phone</code> showed on your computer. This device then stays signed in for a week.</p>
${wrong ? '<p class="note" role="alert">That is not the PIN. Run <code>tab2local phone</code> again if you no longer have it.</p>\n' : ''}<div class="enter">
<input id="pin" name="pin" type="password" inputmode="numeric" autocomplete="current-password" required maxlength="10" autofocus aria-describedby="hint"${wrong ? ' aria-invalid="true"' : ''}>
<button class="main">Continue</button>
</div>
</form>`,
  );

const linked = (text: string) => attribute(text).replace(/https?:\/\/[^\s<]+/g, '<a href="$&">$&</a>');

/** What a chat gets from a reading link. Addresses are written out, because many chats see the text of a page but not where a link leads. */
export const webPage = (title: string, above: string[], text: string, hasAddresses: boolean, below: string[] = []) => {
  const lines = (list: string[]) => list.map((line) => `<p>${linked(line)}</p>\n`).join('');
  // The browser drops the first line break, which may not be one of the file.
  return page(show(title), '', null, `<h1>${show(title)}</h1>\n${lines(above)}<pre>\n${hasAddresses ? linked(text) : attribute(text)}</pre>\n${lines(below)}`);
};

export const messagePage = (title: string, html: string) => page(title, '', null, `<h1>${title}</h1>${html}`);
