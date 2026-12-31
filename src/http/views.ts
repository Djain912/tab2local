import type { App } from '../auth/apps.ts';
import { type ChangeFile, type ChangeSummary, EXPIRES_MS, type Status } from '../core/changes.ts';
import { countLines, DIFF_MS, type DiffLine, diffFiles } from '../core/diff.ts';
import type { Folder } from '../core/pathguard.ts';
import { HIDDEN, risksOf } from '../core/risks.ts';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Makes any text safe in HTML and marks characters the reader could not see. Every value from outside goes through here. */
export const show = (text: string) =>
  text
    .replace(/[&<>"']/g, (c) => ENTITIES[c]!)
    .replace(HIDDEN, (c) => `<span class="mark">U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}</span>`);

// The same drawing as docs/logo/logo.svg.
const LOGO = '<svg width="28" height="28" viewBox="0 0 64 64" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="5" d="M3.5 60.5V33.425A29.925 29.925 0 0 1 33.425 3.5H60.5V30.575A29.925 29.925 0 0 1 30.575 60.5ZM13 51V32.95A19.95 19.95 0 0 1 32.95 13H51V31.05A19.95 19.95 0 0 1 31.05 51Z"/><path fill="currentColor" d="M25.5 22H34L40 28V40.5a1.5 1.5 0 0 1-1.5 1.5H25.5a1.5 1.5 0 0 1-1.5-1.5V23.5a1.5 1.5 0 0 1 1.5-1.5Z"/></svg>';
// Two rings blur in a browser tab, so its icon has one.
const ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><style>path{fill:#000}.r{fill:none;stroke:#000}@media(prefers-color-scheme:dark){path{fill:#fff}.r{fill:none;stroke:#fff}}</style><path class="r" stroke-width="8" d="M4 60V34A30 30 0 0 1 34 4H60V30A30 30 0 0 1 30 60Z"/><path d="M20 16H36L44 24V48H20Z"/></svg>')}`;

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
<header class="top"><span class="name">${LOGO}PeekFile</span>${nav}</header>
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
<div class="path">${show(first?.path ?? '')}${first?.is_new ? ' <i>new</i>' : ''}${rest.length > 0 ? ` <i>and ${count(rest.length, 'more file')}</i>` : ''}</div></div>
<div class="meta"><span>${status}</span> <span>${time}</span></div>
${totals(sum('added'), sum('removed'))}${button}
</li>`;
}

const decided = (change: ChangeSummary) => row(change, `<strong class="${change.status}">${STATUS[change.status]}</strong>`, ago(change.closed_at!));

export function waitingPage(changes: ChangeSummary[], recent: ChangeSummary[], folders: Folder[], apps: App[]): string {
  const title = changes.length === 0 ? (folders.length > 0 ? 'Nothing is waiting' : 'Share a folder to start') : `${count(changes.length, 'change')} ${changes.length === 1 ? 'is' : 'are'} waiting for you`;
  const waiting = changes.map((c) =>
    row(c, c.status === 'pending' ? ago(c.created_at) : `<strong>${STATUS[c.status]}</strong>`, c.status === 'pending' ? expiry(c) : ago(c.created_at), '<span class="button" aria-hidden="true">Review</span>'),
  );
  const empty = folders.length > 0
    ? '<p>When the AI proposes a change, it shows up here by itself.</p>'
    : '<p>Run this in a terminal, with the folder the AI may read:</p><pre>peekfile share C:\\path\\to\\folder --propose</pre><p>Then connect your AI app. This prints how:</p><pre>peekfile connect</pre>';
  const shared = folders.map((f) => `<li><div class="head"><b>${show(f.alias)}</b><span class="meta">${f.mode === 'propose' ? 'Read and propose' : 'Read only'}</span></div><div class="path">${f.path.split(/(?<=[\\/])/).map(show).join('<wbr>')}</div></li>`);
  const chats = apps.map((app) => `<li><b>${show(app.site)}</b><div class="meta">last seen ${ago(app.lastSeen)}</div></li>`);
  const body = `<div class="home">
<div>
<h1>${title}</h1>
${waiting.length > 0 ? `<ul class="list">${waiting.join('\n')}</ul>` : `<div class="list empty">${empty}</div>`}
${recent.length > 0 ? `<div class="head"><h2>Recent</h2><a href="/history">All history</a></div>\n<ul class="list">${recent.map(decided).join('\n')}</ul>` : ''}
</div>
<aside>
<h2>Shared folders</h2>
${shared.length > 0 ? `<ul class="list">${shared.join('\n')}</ul>\n<p class="meta">To share another, run <code>peekfile share</code>.</p>` : '<p class="meta">None yet.</p>'}
<div class="head"><h2>Chat websites</h2><a href="/apps">${apps.length > 0 ? 'Manage' : 'Connect one'}</a></div>
${chats.length > 0 ? `<ul class="list">${chats.join('\n')}</ul>` : '<p class="meta">None connected.</p>'}
</aside>
</div>`;
  return page('Waiting', 'waiting', changes.length, body, changes.length === 0 ? 3 : 30);
}

export function historyPage(changes: ChangeSummary[], waiting: number, newer: string | null, older: string | null): string {
  const list = changes.length > 0 ? `<ul class="list">${changes.map(decided).join('\n')}</ul>` : '<p>Nothing here yet. Decided changes are kept for 30 days.</p>';
  const pages = [newer && `<a href="${newer}">Newer</a>`, older && `<a href="${older}">Older</a>`].filter(Boolean).join(' ');
  return page('History', 'history', waiting, `<h1>History</h1>${list}${pages && `<p class="pages">${pages}</p>`}`);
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

function hunkRows(hunk: DiffLine[]): string {
  return hunk
    .map(({ kind, oldLine, newLine, text, noNewline }) => {
      const type = kind === '+' ? ' class="add"' : kind === '-' ? ' class="del"' : '';
      const end = noNewline ? ' <span class="mark">no line break at end</span>' : '';
      return `<tr${type}><td class="no">${oldLine ?? ''}</td><td class="no">${newLine ?? ''}</td><td class="sign">${kind === '-' ? '−' : kind}</td><td class="code">${show(text)}${end}</td></tr>`;
    })
    .join('');
}

function fileSection(file: ChangeFile, deadline: number): { risky: boolean; entry: string; html: string } {
  const hunks = diffFiles(file.old, file.new, Math.max(0, deadline - Date.now()));
  const risks = risksOf(file.path, hunks);
  const { added, removed } = countLines(hunks);
  const gap = '<tbody class="gap"><tr><td colspan="4">unchanged lines not shown</td></tr></tbody>';
  const diff =
    hunks.length > 0
      ? `<table class="diff"><thead class="sr"><tr><th>Old line</th><th>New line</th><th>Change</th><th>Text</th></tr></thead>${hunks.map((h) => `<tbody>${hunkRows(h)}</tbody>`).join(gap)}</table>`
      : '<p class="empty">An empty file.</p>';
  return {
    risky: risks.length > 0,
    entry: `<li><a href="#f${file.n}">${show(file.path)}</a>${file.old ? '' : ' <i>new</i>'}${risks.length > 0 ? ' <span class="care">Read with care</span>' : ''}${totals(added, removed)}</li>`,
    html: `<section class="file" id="f${file.n}">
<h2>${show(file.path)}${file.old ? '' : ' <i>new file</i>'} ${totals(added, removed)}</h2>
${risks.length > 0 ? `<ul class="risks">${risks.map((r) => `<li>${r}</li>`).join('')}</ul>` : ''}${diff}
</section>`,
  };
}

export function changePage(
  change: ChangeSummary,
  files: ChangeFile[],
  form: { token: string; hash: string },
  waiting: ChangeSummary[],
  problem?: string,
): string {
  const deadline = Date.now() + DIFF_MS;
  // The text of these is deleted, so there is nothing to compare.
  const isGone = change.status === 'discarded' || change.status === 'expired';
  const sections = isGone ? [] : files.map((file) => fileSection(file, deadline)).sort((a, b) => Number(b.risky) - Number(a.risky));
  const entries = isGone ? change.files.map((f) => `<li>${show(f.path)}${totals(f.added, f.removed)}</li>`) : sections.map((s) => s.entry);
  const overview = isGone || entries.length > 1 ? `<ul class="list files">${entries.join('')}</ul>` : '';
  const interrupted = change.status === 'applying' || change.status === 'undoing';
  const meta =
    change.status === 'pending' ? `Proposed ${ago(change.created_at)}. ${expiry(change)}.`
    : change.closed_at ? `<strong class="${change.status}">${STATUS[change.status]}</strong> ${ago(change.closed_at)}`
    : `<strong>${STATUS[change.status]}</strong>`;

  const button = (action: string, label: string, main = false) => `<button${main ? ' class="main"' : ''} formaction="/change/${change.id}/${action}">${label}</button>`;
  const buttons =
    change.status === 'pending' ? button('approve', `Approve and write ${count(files.length, 'file')}`, true) + button('reject', 'Reject')
    : change.status === 'applied' ? button('undo', 'Undo this change')
    : interrupted ? button('undo', 'Finish putting files back', true) + button('giveup', 'Give up')
    : '';
  const next = waiting.find((c) => c.id !== change.id);
  const more = next && change.status !== 'pending' ? `<a href="/change/${next.id}">Review the next one (${waiting.filter((c) => c.id !== change.id).length} waiting)</a>` : '';
  const bar =
    buttons || more
      ? `<form class="bar" method="post"><input type="hidden" name="token" value="${form.token}"><input type="hidden" name="hash" value="${form.hash}">${buttons}${more}</form>`
      : '';
  const advice = change.status === 'conflicted' ? 'Ask the AI to read the file again and propose a new change.' : '';
  const notes = [problem, [change.note, advice].filter(Boolean).join(' ')].filter((n): n is string => Boolean(n));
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
<p>It will be able to read the files in every folder you share, and what it reads is sent to its provider.${canPropose ? ' It can also propose changes. Nothing changes until you approve it on your computer.' : ''}</p>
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
