import type { App } from '../auth/apps.ts';
import { type ChangeFile, type ChangeSummary, EXPIRES_MS, type Status } from '../core/changes.ts';
import { compareWords, countLines, DIFF_MS, type DiffLine, diffFiles, type Part } from '../core/diff.ts';
import { ACCESS, type Access, accessOf, type Place } from '../core/folders.ts';
import type { Folder } from '../core/pathguard.ts';
import { canRun, HIDDEN, mustAsk } from '../core/risks.ts';
import { type Run, stateOf } from '../core/runs.ts';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** For the value of a field, which has to come back exactly as it is. What people read goes through `show`. */
const attribute = (text: string) => text.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

/** Makes any text safe in HTML and marks characters the reader could not see. Every value from outside goes through here. */
export const show = (text: string) =>
  attribute(text)
    .replace(HIDDEN, (c) => `<span class="mark">U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}</span>`);

// The same drawing as docs/logo/logo.svg.
const LOGO = '<svg width="28" height="28" viewBox="0 0 64 64" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="5" d="M3.5 60.5V33.425A29.925 29.925 0 0 1 33.425 3.5H60.5V30.575A29.925 29.925 0 0 1 30.575 60.5ZM13 51V32.95A19.95 19.95 0 0 1 32.95 13H51V31.05A19.95 19.95 0 0 1 31.05 51Z"/><path fill="currentColor" d="M25.5 22H34L40 28V40.5a1.5 1.5 0 0 1-1.5 1.5H25.5a1.5 1.5 0 0 1-1.5-1.5V23.5a1.5 1.5 0 0 1 1.5-1.5Z"/></svg>';
// Two rings blur in a browser tab, so its icon has one.
const ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><style>path{fill:#000}.r{fill:none;stroke:#000}@media(prefers-color-scheme:dark){path{fill:#fff}.r{fill:none;stroke:#fff}}</style><path class="r" stroke-width="8" d="M4 60V34A30 30 0 0 1 34 4H60V30A30 30 0 0 1 30 60Z"/><path d="M20 16H36L44 24V48H20Z"/></svg>')}`;

// Both are in the page, and the styles show the one that changes something: only the browser knows what "follow the system" means now.
const THEME = `<form class="theme" method="post" action="/theme">
<button name="theme" value="dark"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M6.2 1.2a6 6 0 0 0 8.6 8.6A7.1 7.1 0 1 1 6.2 1.2Z"/></svg>Dark mode</button>
<button name="theme" value="light"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3.4" fill="currentColor"/><path stroke="currentColor" stroke-width="1.6" d="M8 0v2.4M8 13.6V16M0 8h2.4M13.6 8H16M2.3 2.3 4 4M12 12l1.7 1.7M2.3 13.7 4 12M12 4l1.7-1.7"/></svg>Light mode</button>
</form>`;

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

function page(title: string, here: 'waiting' | 'history' | 'apps' | null, waiting: number | null, body: string, refresh = 0): string {
  const link = (href: string, name: string, current: boolean) => `<a href="${href}"${current ? ' aria-current="true"' : ''}>${name}</a>`;
  const nav =
    waiting === null ? '' : `<nav>${link('/', waiting > 0 ? `Waiting <b>${waiting}</b>` : 'Waiting', here === 'waiting')}${link('/history', 'History', here === 'history')}${link('/apps', 'Apps', here === 'apps')}</nav>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh ? `<meta http-equiv="refresh" content="${refresh}">\n` : ''}<title>${waiting ? `(${waiting}) ` : ''}${title} · PeekFile</title>
<link rel="icon" href="${ICON}">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header class="top"><div>${waiting === null ? `<span class="name">${LOGO}PeekFile</span>` : `<a class="name" href="/">${LOGO}PeekFile</a>${nav}${THEME}`}</div></header>
<main>
${body}
</main>
</body>
</html>
`;
}

const expiry = (change: ChangeSummary) => `Expires in ${count(Math.max(1, Math.round((change.created_at + EXPIRES_MS - Date.now()) / 3_600_000)), 'hour')}`;

function row(change: ChangeSummary, status: string, time: string, button = ''): string {
  const [first, ...rest] = change.files;
  const sum = (key: 'added' | 'removed') => change.files.reduce((n, f) => n + f[key], 0);
  return `<li class="row">
<div class="what"><a class="title" href="/change/${change.id}">${show(change.title)}</a>
<div class="path">${show(first?.path ?? '')}${first?.is_new ? ' <i>new</i>' : ''}${rest.length > 0 ? ` <i>and ${count(rest.length, 'more file')}</i>` : ''}</div>${change.status === 'pending' && change.note ? `<div class="why">${show(change.note)}</div>` : change.status === 'rejected' && change.note ? `<div class="said">You wrote: ${show(change.note)}</div>` : ''}</div>
<div class="meta"><span>${status}</span> <span>${time}</span></div>
${totals(sum('added'), sum('removed'))}${button}
</li>`;
}

const decided = (change: ChangeSummary) => row(change, `<strong class="${change.status}">${statusOf(change)}</strong>`, ago(change.closed_at!));

/** The app that proposed a change, as the user knows it. */
const appOf = (change: ChangeSummary) => show(change.client.replace(/^ai( at )?/, '') || 'an app on this computer');

/** Long paths break after a slash. */
const showPath = (path: string) => path.split(/(?<=[\\/])/).map(show).join('<wbr>');

export function waitingPage(changes: ChangeSummary[], recent: ChangeSummary[], folders: Folder[], apps: App[], sessions: Map<string, number>, isPhone: boolean): string {
  const title = changes.length === 0 ? (folders.length > 0 ? 'Nothing is waiting' : 'Share a folder to start') : `${count(changes.length, 'change')} ${changes.length === 1 ? 'waits' : 'wait'} for you`;
  const waiting = changes.map((c) =>
    row(c, c.status === 'pending' ? ago(c.created_at) : `<strong>${STATUS[c.status]}</strong>`, c.status === 'pending' ? expiry(c) : ago(c.created_at), '<span class="button" aria-hidden="true">Review</span>'),
  );
  const empty = folders.length > 0
    ? '<p>When a chat proposes a change, it shows up here by itself.</p>'
    : isPhone ? '<p>Folders are shared on the computer that runs PeekFile.</p>'
    : '<p>Choose the project that your AI may read. Nothing else on this computer is open to it.</p><p><a class="button" href="/share">Choose a folder</a></p><p>Then connect your AI app. This prints how:</p><pre>peekfile connect</pre>';
  const shared = folders.map((f) => `<li><div class="head"><b>${show(f.alias)}</b><a href="/folder/${f.alias}" aria-label="Settings of ${show(f.alias)}">Settings</a></div><div class="path">${showPath(f.path)}</div><div class="meta">${f.auto ? '<span class="care">Applies changes automatically</span>' : f.mode === 'propose' ? 'Asks you before each change' : 'Read only'}</div></li>`);
  const chats = apps.map((app) => `<li><b>${show(app.site)}</b><div class="meta">last seen ${ago(app.lastSeen)}</div></li>`);
  const last = recent[0];
  const together = last && sessions.get(last.session);
  const body = `<div class="home">
<div>
<h1>${title}</h1>
${waiting.length > 0 ? `<ul class="list waiting">${waiting.join('\n')}</ul>` : `<div class="empty">${empty}</div>`}
${recent.length > 0 ? `<div class="head"><h2>Recent</h2><a href="/history">All history</a></div>\n<ul class="list">${recent.map(decided).join('\n')}</ul>${together ? `\n<p><a href="/session/${last.session}">Undo ${together} changes from ${appOf(last)} together</a></p>` : ''}` : ''}
</div>
<aside>
<div class="head"><h2>Shared folders</h2>${isPhone ? '' : '<a href="/share">Share one</a>'}</div>
${shared.length > 0 ? `<ul class="list">${shared.join('\n')}</ul>` : '<p class="meta">None yet.</p>'}
<div class="head"><h2>Chat websites</h2><a href="/apps">${apps.length > 0 ? 'Manage' : 'Connect one'}</a></div>
${chats.length > 0 ? `<ul class="list">${chats.join('\n')}</ul>` : '<p class="meta">None connected.</p>'}
</aside>
</div>`;
  return page('Waiting', 'waiting', changes.length, body, changes.length === 0 ? 3 : 30);
}

const CHOICES: Record<Access, [name: string, text: string]> = {
  read: ['Only read', 'The AI can look at the files. It cannot propose changes.'],
  ask: ['Ask me before each change', 'You read every changed line, then approve or reject it. Nothing is written before that.'],
  auto: ['Apply changes automatically', 'Files change right away, without you looking. You find each change in History and can undo it there.'],
};

function accessChoices(options: Access[], chosen: Access, disabled: Access[] = []): string {
  const rows = options.map((value) => {
    const [name, text] = CHOICES[value];
    const off = disabled.includes(value);
    return `<label class="choice"><input type="radio" name="access" value="${value}"${value === chosen ? ' checked' : ''}${off ? ' disabled' : ''}><span><b>${name}</b> <span class="meta">${text}${off ? ' You can only choose this at the computer.' : ''}</span></span></label>`;
  });
  return `<fieldset>\n<legend>What the AI may do here</legend>\n${rows.join('\n')}\n</fieldset>`;
}

export function folderPage(folder: Folder, runs: Run[], waiting: number, token: string, isPhone: boolean): string {
  const now = accessOf(folder);
  const hidden = `<input type="hidden" name="token" value="${token}">`;
  const results = runs.map((run) => {
    const state = stateOf(run);
    return `<li><div class="path">${show(run.command)}</div><div class="meta"><strong class="${state}">${{ succeeded: 'Succeeded', failed: `Failed with exit code ${run.exit_code}`, running: 'Still running', stopped: 'Stopped' }[state]}</strong> ${ago(run.ended_at ?? run.started_at)}</div></li>`;
  });
  return page(
    folder.alias,
    null,
    waiting,
    `<h1>${show(folder.alias)}</h1>
<p class="path">${showPath(folder.path)}</p>
<form class="settings" method="post" action="/folder/${folder.alias}/access">${hidden}
${accessChoices(ACCESS, now, isPhone ? ACCESS.slice(ACCESS.indexOf(now) + 1) : [])}
<h2>Before you choose automatic</h2>
<ul class="points">
<li>Every connected chat can then change this folder. Code it writes can run at once, for example when a dev server reloads or your editor checks it.</li>
<li>Text that the AI reads can try to talk it into a bad change. Use this for a project you can restore, for example with Git.</li>
<li>Some changes still wait for you: hidden characters, what looks like a key, and known files that make other tools run code, such as <code>package.json</code> or <code>.vscode</code>. That list cannot be complete.</li>
<li>It starts with the next change. What waits now keeps waiting.</li>
</ul>
<div class="bar"><button class="main">Save</button><a href="/">Cancel</a></div>
</form>
<section class="part">
<h2>Test results the chats can read</h2>
${
  results.length > 0
    ? `<ul class="list">${results.join('\n')}</ul>
<form method="post" action="/folder/${folder.alias}/forget">${hidden}<button>Delete these results</button></form>`
    : '<p>Put <code>peekfile run</code> in front of a command in this folder, and the chats can read what it prints. Results are deleted after 24 hours.</p><pre>peekfile run npm test</pre>'
}
</section>
<section class="part">
<h2>Stop sharing</h2>
<p>The AI can no longer open this folder. Your files stay as they are. Changes that still wait for it can no longer be approved.</p>
<form method="post" action="/folder/${folder.alias}/unshare">${hidden}<button>Stop sharing ${show(folder.alias)}</button></form>
</section>`,
  );
}

/** Pick a folder by walking to it or by its path. `refusal` says why the open one cannot be shared. */
export function sharePage(place: Place, refusal: string, shared: Folder[], waiting: number, token: string, draft: { access: Access; name: string }, problem?: string): string {
  const link = (path: string, text: string) => `<a href="/share?at=${encodeURIComponent(path)}">${text}</a>`;
  const sharedAs = (path: string) => shared.find((f) => f.path === path)?.alias;
  const here = sharedAs(place.at);
  const rows = place.folders.map((f) => `<li>${link(f.path, show(f.name))}${sharedAs(f.path) ? ' <i>shared</i>' : ''}</li>`);
  const form = here
    ? `<p>This folder is already shared as <a href="/folder/${here}">${show(here)}</a>.</p>`
    : refusal
    ? `<p>${show(refusal)}</p>`
    : `<form class="settings" method="post" action="/share/add"><input type="hidden" name="token" value="${token}"><input type="hidden" name="path" value="${attribute(place.at)}">
${accessChoices(['read', 'ask'], draft.access)}
<label for="name">Name for the chats</label>
<p class="meta" id="hint">Leave it empty to use the name of the folder.</p>
<div class="enter plain"><input id="name" name="name" value="${attribute(draft.name)}" maxlength="32" autocomplete="off" spellcheck="false" aria-describedby="hint"></div>
<p class="meta">Everything the AI reads in this folder is sent to its provider.</p>
<div class="bar"><button class="main">Share this folder</button><a href="/">Cancel</a></div>
</form>`;
  return page(
    'Share a folder',
    null,
    waiting,
    `<h1>Share a folder</h1>
${problem ? `<p class="note" role="alert">${show(problem)}</p>` : ''}
<form method="get" action="/share">
<label for="at">Folder</label>
<p class="meta" id="how">Paste its path, or walk to it below.</p>
<div class="enter plain wide"><input id="at" name="at" value="${attribute(place.at)}" autocomplete="off" spellcheck="false" aria-describedby="how"><button>Open</button></div>
</form>
<div class="pick">
<section>
<h2>Folders in here</h2>
<ul class="list">${place.parent ? `<li>${link(place.parent, 'Up one folder')}</li>` : ''}${rows.join('\n')}</ul>
${rows.length === 0 ? '<p class="meta">There are no folders in this one.</p>' : ''}
</section>
<section>
<h2 class="path">${showPath(place.at)}</h2>
${form}
</section>
</div>`,
  );
}

export function historyPage(changes: ChangeSummary[], sessions: Map<string, number>, waiting: number, newer: string | null, older: string | null): string {
  // Changes that can be undone together stand under one heading, the others in between.
  const groups: { session: string; changes: ChangeSummary[] }[] = [];
  for (const change of changes) {
    const session = sessions.has(change.session) ? change.session : '';
    if (groups.at(-1)?.session !== session) groups.push({ session, changes: [] });
    groups.at(-1)!.changes.push(change);
  }
  const list = groups
    .map(({ session, changes }) => {
      const head = session && `<div class="head group"><h2>Session with ${appOf(changes[0]!)}</h2><a href="/session/${session}">Undo ${sessions.get(session)} together</a></div>\n`;
      return `${head}<ul class="list">${changes.map(decided).join('\n')}</ul>`;
    })
    .join('\n') || '<p>Nothing here yet. Decided changes are kept for 30 days.</p>';
  const pages = [newer && `<a href="${newer}">Newer</a>`, older && `<a href="${older}">Older</a>`].filter(Boolean).join(' ');
  return page('History', 'history', waiting, `<h1>History</h1>${list}${pages && `<p class="pages">${pages}</p>`}`);
}

export function sessionPage(session: string, changes: ChangeSummary[], waiting: number, token: string, problems: string[]): string {
  // More ids would not fit into a form.
  const ids = changes.filter((c) => c.status === 'applied').slice(0, 1000).map((c) => c.id);
  const applied = ids.length;
  const open = changes.filter((c) => c.status === 'pending').length;
  const rows = changes.map((c) => (c.closed_at === null ? row(c, `<strong>${STATUS[c.status]}</strong>`, ago(c.created_at)) : decided(c)));
  return page(
    'Session',
    'history',
    waiting,
    `<h1>Session with ${appOf(changes[0]!)}</h1>
<p class="meta">${count(changes.length, 'change')}, the first ${ago(Math.min(...changes.map((c) => c.created_at)))}. A session ends when the chat makes no change for an hour.</p>
${problems.map((p) => `<p class="note" role="alert">${show(p)}</p>`).join('\n')}
<ul class="list">${rows.join('\n')}</ul>
${
  applied > 0
    ? `<p>Undoing puts the files back to how they were before ${applied === 1 ? 'this change' : `these ${applied} changes`}. If you edited a file since, its change stays as it is, and you see which one.${open > 0 ? ` ${count(open, 'change')} that ${open === 1 ? 'waits' : 'wait'} for you ${open === 1 ? 'is' : 'are'} not touched.` : ''}</p>
<form class="bar" method="post" action="/session/${session}/undo"><input type="hidden" name="token" value="${token}"><input type="hidden" name="changes" value="${ids.join(' ')}"><button class="main">Undo ${count(applied, 'change')}</button><a href="/history">Back to history</a></form>`
    : '<p>Nothing here can be undone. <a href="/history">Back to history</a></p>'
}`,
  );
}

export function appsPage(apps: App[], waiting: number, token: string, address: string | undefined, isPhone: boolean, code?: string): string {
  const hidden = `<input type="hidden" name="token" value="${token}">`;
  const rows = apps.map(
    (app) => `<li class="app">
<div><span class="title">${show(app.site)}</span>
<div class="meta">${app.name ? `calls itself “${show(app.name.slice(0, 80))}”, ` : ''}last seen ${ago(app.lastSeen)}</div></div>
<form method="post" action="/apps/disconnect">${hidden}<input type="hidden" name="app" value="${show(app.id)}"><button aria-label="Disconnect ${show(app.site)}">Disconnect</button></form>
</li>`,
  );
  const add = isPhone ? '<p>New apps are connected on the computer that runs PeekFile, with Apps on its review page.</p>'
    : address ? `<p>In the chat app, add a connector with this address. When it asks for a pairing code, make one here.</p>
<pre>${show(address)}/mcp</pre>
${code ? `<p class="pairing" role="status">${code}</p><p class="meta">Type this on the sign-in page. It works once and for two minutes.</p>` : ''}
<form method="post" action="/apps/pair">${hidden}<button${code ? '' : ' class="main"'}>New pairing code</button></form>`
    : '<p>To use PeekFile from a chat website, run this in a terminal. It explains the rest:</p><pre>peekfile start</pre>';
  return page(
    'Apps',
    'apps',
    waiting,
    `<h1>Apps</h1>
<p>${rows.length > 0 ? 'These chat websites can read your shared folders and propose changes.' : 'No chat website is connected.'} Apps on this computer, such as Claude Desktop, are not listed here.</p>
${rows.length > 0 ? `<ul class="list">${rows.join('\n')}</ul>` : ''}
<h2>Connect ${rows.length > 0 ? 'another' : 'one'}</h2>
${add}`,
  );
}

/** Marks the changed words in lines that replace each other. */
function changedWords(hunk: DiffLine[], deadline: number): Map<DiffLine, Part[]> {
  const parts = new Map<DiffLine, Part[]>();
  const runFrom = (start: number, kind: DiffLine['kind']) => {
    let end = start;
    while (hunk[end]?.kind === kind) end++;
    return hunk.slice(start, end);
  };
  for (let i = 0; i < hunk.length; ) {
    const removed = runFrom(i, '-');
    const added = runFrom(i + removed.length, '+');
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

function fileSection(file: ChangeFile, deadline: number): { rank: number; entry: string; html: string } {
  const hunks = diffFiles(file.old, file.new, Math.max(0, deadline - Date.now()));
  const risks = mustAsk(file, hunks);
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
  form: { token: string; hash: string },
  folders: Folder[],
  waiting: ChangeSummary[],
  sessions: Map<string, number>,
  problem?: string,
): string {
  const deadline = Date.now() + DIFF_MS;
  // The text of these is deleted, so there is nothing to compare.
  const isGone = change.status === 'discarded' || change.status === 'expired';
  const sections = isGone ? [] : files.map((file) => fileSection(file, deadline)).sort((a, b) => b.rank - a.rank);
  const entries = isGone ? change.files.map((f) => `<li>${show(f.path)}${totals(f.added, f.removed)}</li>`) : sections.map((s) => s.entry);
  const overview = isGone || entries.length > 1 ? `<ul class="list files">${entries.join('')}</ul>` : '';
  const interrupted = change.status === 'applying' || change.status === 'undoing';
  const meta =
    change.status === 'pending' ? `Proposed ${ago(change.created_at)}. ${expiry(change)}.`
    : change.closed_at ? `<strong class="${change.status}">${statusOf(change)}</strong> ${ago(change.closed_at)}`
    : `<strong>${STATUS[change.status]}</strong>`;

  const button = (action: string, label: string, main = false) => `<button${main ? ' class="main"' : ''} formaction="/change/${change.id}/${action}">${label}</button>`;
  // A text area, because Enter in a one-line field would press the first button, which approves.
  const message = `<label class="message"><span class="sr">Message to the chat if you reject</span><textarea name="message" rows="1" maxlength="${MAX_MESSAGE}" placeholder="Message to the chat if you reject"></textarea></label>`;
  const buttons =
    change.status === 'pending' ? button('approve', `Approve and write ${count(files.length, 'file')}`, true) + button('reject', 'Reject') + message
    : change.status === 'applied' ? button('undo', 'Undo this change')
    : interrupted ? button('undo', 'Finish putting files back', true) + button('giveup', 'Give up')
    : '';
  const next = waiting.find((c) => c.id !== change.id);
  const more = next && change.status !== 'pending' ? `<a href="/change/${next.id}">Review the next one (${waiting.filter((c) => c.id !== change.id).length} waiting)</a>` : '';
  const others = change.status === 'applied' && sessions.get(change.session);
  const together = others ? `<a href="/session/${change.session}">Undo ${others} changes of this session</a>` : '';
  const bar =
    buttons || more
      ? `<form class="bar stay" method="post"><input type="hidden" name="token" value="${form.token}"><input type="hidden" name="hash" value="${form.hash}">${buttons}${together}${more}</form>`
      : '';
  const advice =
    change.status === 'conflicted' ? 'Ask the AI to read the file again and propose a new change.'
    : change.status === 'rejected' && change.note ? 'The chat does not get this by itself. Tell it: “I rejected it, read my message.”'
    : '';
  const said = change.status === 'applied' ? '' : change.status === 'rejected' && change.note ? `You wrote: “${change.note}”` : change.note;
  // The name of a folder can be given to another one while a change waits.
  const moved = new Map(files.map((f) => [f.path.split('/')[0]!, f.root] as const).filter(([name, root]) => folders.some((f) => f.alias === name && f.path !== root)));
  const notes = [problem, [said, advice].filter(Boolean).join(' '), ...Array.from(moved, ([name, root]) => `“${name}” was another folder when this was proposed. These files are in ${root}.`)].filter((n): n is string => Boolean(n));
  return page(
    'Change',
    change.status === 'pending' || interrupted ? 'waiting' : 'history',
    waiting.length,
    `<h1>${show(change.title)}</h1>
<p class="meta">${meta}</p>
${notes.map((n) => `<p class="note" role="status">${show(n)}</p>`).join('')}
${isGone ? '<p>The text of a withdrawn or expired change is not kept.</p>' : ''}${overview}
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
    null,
    null,
    `<h1>Connect ${isLocal ? 'a program on this device' : show(site)} to PeekFile?</h1>
<p>${isLocal ? `The answer goes to ${show(site)}, which is the device you are using now and not a website.` : ''}${calls}</p>
<p>It will be able to read the files in every folder you share, and what it reads is sent to its provider.${canPropose ? ' It can also propose changes. Nothing changes until you approve it on your computer, except in a folder where you turned on automatic approval.' : ''}</p>
<p class="note">Go on only if you started this yourself just now, in the app that sent you here.</p>
<form method="post">
<label for="code">Pairing code</label>
<p class="meta" id="hint">Run <code>peekfile pair</code> on the computer that runs PeekFile, or use Apps on its review page. A code works once and for two minutes.</p>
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
    null,
    null,
    `<h1>Review changes on this device</h1>
<form method="post" action="/pin">
<input type="hidden" name="to" value="${show(to)}">
<label for="pin">PIN</label>
<p class="meta" id="hint">The six digits that <code>peekfile phone</code> showed on your computer. This device then stays signed in for a week.</p>
${wrong ? '<p class="note" role="alert">That is not the PIN. Run <code>peekfile phone</code> again if you no longer have it.</p>\n' : ''}<div class="enter">
<input id="pin" name="pin" type="password" inputmode="numeric" autocomplete="current-password" required maxlength="10" autofocus aria-describedby="hint"${wrong ? ' aria-invalid="true"' : ''}>
<button class="main">Continue</button>
</div>
</form>`,
  );

export const messagePage = (title: string, html: string) => page(title, null, null, `<h1>${title}</h1>${html}`);
