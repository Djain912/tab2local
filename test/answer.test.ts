import { readFileSync } from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fileMessageFor, messageFor, problemOf, takeAnswer } from '../src/core/answer.ts';
import { approve, undo } from '../src/core/apply.ts';
import { setAccess, setChoices, setPaused, startLink, stopLink } from '../src/core/auto.ts';
import { changeFiles, changeHash, closePending, getChange, listHistory, listWaiting } from '../src/core/changes.ts';
import { listFolders, shareFolder } from '../src/core/folders.ts';
import { LINK_MS, listLinks } from '../src/core/link.ts';
import { createPin } from '../src/core/phone.ts';
import { openStore, setMeta, type Store } from '../src/core/store.ts';
import { createLogin, startReview } from '../src/http/review.ts';
import { tempDir, write } from './helpers.ts';

let base: string;
let store: Store;

beforeEach(() => {
  base = tempDir();
  write(path.join(base, 'work'), { 'a.txt': 'one\ntwo\nthree\n', 'src/cart.js': 'const a = 1;\nif (a) {\n  run();\n}\nif (b) {\n  stop();\n}\n', '.env': 'KEY=top-secret-1' });
  write(path.join(base, 'other'), { 'b.txt': 'other project\n' });
  store = openStore(path.join(base, 'data'));
  shareFolder(store, path.join(base, 'work'), 'shop', 'propose');
  shareFolder(store, path.join(base, 'other'), 'other', 'propose');
  startLink(store, 'shop');
});
afterEach(() => {
  vi.useRealTimers();
  store.db.close();
});

const message = (alias = 'shop') => messageFor(store, listFolders(store).find((f) => f.alias === alias)!, 'https://pc.example.net/read/x');
const code = (alias = 'shop') => /^TAB2LOCAL (\w+)$/m.exec(message(alias))![1]!;
const block = (search: string, replace: string) => `<<<<<<< SEARCH\n${search}${search && '\n'}=======\n${replace}${replace && '\n'}>>>>>>> REPLACE\n`;
const answer = (body: string, head = 'BY DeepSeek\nTITLE A small change\n') => `TAB2LOCAL ${code()}\n${head}${body}END TAB2LOCAL`;
const edit = (file: string, search: string, replace: string) => answer(`FILE ${file}\n${block(search, replace)}`);
const waiting = () => listWaiting(store);
/** What the files of the only waiting change would hold. */
const result = () => {
  expect(waiting()).toHaveLength(1);
  return Object.fromEntries(changeFiles(store, waiting()[0]!.id).map((f) => [f.path, f.new.toString()]));
};
const onDisk = (name: string) => readFileSync(path.join(base, 'work', name), 'utf8');
/** Expects that nothing is proposed, and returns what the chat should hear. */
const refusal = (text: string) => {
  expect(takeAnswer(store, text), text).toEqual({ alias: 'shop', id: null });
  expect(waiting()).toEqual([]);
  return problemOf(store, 'shop');
};

describe('a change that was copied out of a chat', () => {
  test('cannot touch what the link keeps closed, nor learn from the answer what is in it', () => {
    setChoices(store, listFolders(store).find((f) => f.alias === 'shop')!.path, new Map([['a.txt', 'closed'], ['src', 'closed']]));
    for (const text of [edit('shop/a.txt', 'one\n2', 'x'), edit('shop/A.TXT', 'two', 'x'), edit('shop/src/cart.js', 'stop();', 'x'), edit('shop/src/new.js', '', 'x')]) {
      const told = refusal(text);
      expect(told).toMatch(process.platform === 'linux' ? /is closed|A\.TXT does not exist/ : /is closed/);
      expect(told).not.toMatch(/two|three|stop\(\)|const a/);
    }
  });

  test('waits like any other, and can be approved and undone', () => {
    const taken = takeAnswer(store, edit('shop/a.txt', 'two', 'TWO\nand a half'));
    expect(taken).toEqual({ alias: 'shop', id: waiting()[0]!.id });
    expect(waiting()).toMatchObject([{ title: 'A small change', client: 'chat: DeepSeek', status: 'pending', files: [{ path: 'shop/a.txt', added: 2, removed: 1 }] }]);
    expect(onDisk('a.txt'), 'nothing is written before the approval').toBe('one\ntwo\nthree\n');
    approve(store, taken!.id!, changeHash(changeFiles(store, taken!.id!)));
    expect(onDisk('a.txt')).toBe('one\nTWO\nand a half\nthree\n');
    undo(store, taken!.id!);
    expect(onDisk('a.txt')).toBe('one\ntwo\nthree\n');
    const log = readFileSync(path.join(store.dir, 'audit.log'), 'utf8');
    expect(log).toMatch(/"by":"chat: DeepSeek","action":"propose"/);
    expect(log, 'neither the text nor the code').not.toMatch(new RegExp(`and a half|${code()}`));
  });

  test('can change several places and files, and make new ones', () => {
    takeAnswer(store, answer(`FILE shop/a.txt\n${block('three', '')}${block('one', 'ONE')}FILE shop/src/cart.js\n${block('if (b) {\n  stop();\n}', '')}FILE shop/docs/new.md\n${block('', '# New\n\n```js\n=== not a mark\n```')}`));
    expect(result()).toEqual({
      'shop/a.txt': 'ONE\ntwo\n',
      'shop/src/cart.js': 'const a = 1;\nif (a) {\n  run();\n}\n',
      'shop/docs/new.md': '# New\n\n```js\n=== not a mark\n```\n',
    });
  });

  test('is found in a whole message, with Windows line ends, other text and code fences', () => {
    const first = edit('shop/a.txt', 'one', 'ONE');
    const second = edit('shop/a.txt', 'three', 'THREE').replace('A small change', 'Another name');
    takeAnswer(store, `Sure! Here it is:\n\n\`\`\`\`text\n${first}\n\`\`\`\`\n\nAnd the second part:\n\n\`\`\`\`text\n${second}\n\`\`\`\`\nDone.`.replaceAll('\n', '\r\n'));
    expect(result()).toEqual({ 'shop/a.txt': 'ONE\ntwo\nTHREE\n' });
    expect(waiting()[0]!.title).toBe('A small change');
  });

  test('keeps the line ends, the BOM and the missing last line break of a file', () => {
    write(path.join(base, 'work'), { 'win.txt': '\uFEFFone\r\ntwo\r\nthree', 'mixed.txt': 'one\r\ntwo\nthree\r\n' });
    takeAnswer(store, answer(`FILE shop/win.txt\n${block('two\nthree', 'zwei\ndrei')}FILE shop/mixed.txt\n${block('two', 'zwei')}`));
    expect(result()).toEqual({ 'shop/win.txt': '\uFEFFone\r\nzwei\r\ndrei', 'shop/mixed.txt': 'one\r\nzwei\nthree\r\n' });
  });

  test('may lack what web tools drop: spaces at line ends and the name of the project', () => {
    write(path.join(base, 'work'), { 'notes.md': 'first  \nsecond\t\nthird\n' });
    takeAnswer(store, edit('notes.md', 'first\nsecond', 'both'));
    expect(result()).toEqual({ 'shop/notes.md': 'both\nthird\n' });
  });

  test('can fill an empty file', () => {
    write(path.join(base, 'work'), { 'empty.txt': '' });
    takeAnswer(store, edit('shop/empty.txt', '', 'hello'));
    expect(result()).toEqual({ 'shop/empty.txt': 'hello\n' });
  });

  test('is only taken with its code, while its link is on and changes are allowed', () => {
    const good = edit('shop/a.txt', 'two', 'TWO');
    const isIgnored = (why: string, text = good) => {
      expect(takeAnswer(store, text), why).toBeNull();
      expect(waiting(), why).toEqual([]);
    };
    isIgnored('ordinary text', 'hello TAB2LOCAL ');
    isIgnored('a wrong code', good.replace(code(), 'ABCDEF012345'));
    isIgnored('a code in other words', `The code is ${code()}, TAB2LOCAL x`);
    isIgnored('the text for the chat, which shows the form', message());
    isIgnored('the text for a chat that gets the file', fileMessageFor(store, listFolders(store).find((f) => f.alias === 'shop')!));
    isIgnored('the same with other line ends', `${message().replaceAll('\n', '\r\n')}\r\n\r\nAdd a button.`);
    isIgnored('the code of a project without a link', good.replace(code(), code('other')));
    isIgnored('far too much', `${good}\n${'x'.repeat(3_000_001)}`);
    setPaused(store, true);
    isIgnored('paused');
    setPaused(store, false);
    setAccess(store, 'shop', 'read');
    isIgnored('read only');
    expect(message(), 'then the chat is not told how').not.toContain('TAB2LOCAL');
    setAccess(store, 'shop', 'ask');
    stopLink(store, 'shop');
    isIgnored('stopped');
    startLink(store, 'shop');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + LINK_MS + 1000 });
    isIgnored('expired');
    vi.useRealTimers();
    startLink(store, 'shop');
    expect(takeAnswer(store, good)!.id, 'a chat can go on after the user renewed the link').not.toBeNull();
  });

  test('is refused as a whole, with a reason that helps the chat', () => {
    const two = `FILE shop/a.txt\n${block('two', 'TWO')}`;
    expect(refusal(answer(two).replace('END TAB2LOCAL', ''))).toMatch(/END TAB2LOCAL/);
    expect(refusal(`TAB2LOCAL ${code()}\nFILE shop/a.txt\n<<<<<<< SEARCH\ntwo\n=======\nTW`)).toMatch(/END TAB2LOCAL/);
    expect(refusal(`TAB2LOCAL ${code()}\n${answer(two)}`)).toMatch(/END TAB2LOCAL/);
    expect(refusal(answer(''))).toMatch(/FILE/);
    expect(refusal(answer(block('two', 'TWO')))).toMatch(/FILE/);
    expect(refusal(answer(`FILE shop/a.txt\n`))).toMatch(/shop\/a\.txt.*SEARCH/);
    expect(refusal(answer(`${two}Now the second file:\n${two}`))).toContain('Now the second file:');
    expect(refusal(edit('shop/a.txt', 'four', '4'))).toMatch(/shop\/a\.txt, block 1: .*not in the file/);
    expect(refusal(edit('shop/a.txt', 'tw', 'TW')), 'a part of a line').toMatch(/not in the file/);
    expect(refusal(edit('shop/src/cart.js', '}', '};'))).toMatch(/more than once/);
    expect(refusal(edit('shop/src/cart.js', 'if (b) {\n  stop()\n}', 'x')), 'from where they differ').toContain('SEARCH has:\n  stop()\n}\nThe file has:\n  stop();\n}');
    expect(refusal(edit('shop/src/cart.js', '\nif (b) {\n  stop();', 'x'))).toMatch(/starts with an empty line/);
    expect(refusal(edit('shop/src/cart.js', '```js\nif (b) {\n  stop();', 'x')), 'a fence inside').toContain('SEARCH has:\n```js\nif (b) {\n  stop();\nThe file has:\nif (b) {');
    expect(refusal(edit('shop/a.txt', 'unlike anything', 'x')), 'nothing similar').not.toContain('The file has');
    expect(refusal(answer(`FILE shop/a.txt\n${block('one\ntwo', 'x')}${block('two\nthree', 'y')}`))).toMatch(/overlap/);
    expect(refusal(edit('shop/a.txt', '', 'new text'))).toMatch(/already exists/);
    expect(refusal(answer(`FILE shop/a.txt\n${block('two', 'TWO')}${block('', 'x')}`))).toMatch(/block 2: SEARCH is empty/);
    expect(refusal(edit('shop/none.txt', 'x', 'y'))).toMatch(/does not exist/);
    expect(refusal(edit('shop/a.txt', 'two\n=======\nx', 'y'))).toMatch(/=======/);
    expect(refusal(edit('shop/a.txt', 'two', 'two'))).toMatch(/exactly as it is/);
    expect(refusal(answer(`${two}FILE shop/none.txt\n${block('x', 'y')}`)), 'one wrong file stops all').toMatch(/none\.txt/);
    expect(refusal(answer(Array.from({ length: 11 }, (_, i) => `FILE shop/n${i}.txt\n${block('', 'x')}`).join('')))).toMatch(/10 files/);
    expect(takeAnswer(store, answer(two))!.id).not.toBeNull();
    expect(problemOf(store, 'shop'), 'forgotten after the next good one').toBe('');
  });

  test('never reaches secrets or anything outside its project', () => {
    for (const file of ['shop/.env', 'shop/.ENV', '.env', 'shop/../other/b.txt', '../other/b.txt', 'shop/..\\other\\b.txt', 'C:/Windows/win.ini', '/etc/hosts', 'shop/.env.local', 'shop/a.txt::$DATA', 'shop/CON']) {
      const said = refusal(edit(file, '', 'x'));
      expect(said, file).not.toMatch(/top-secret/);
      expect(said, file).not.toContain(base.split(path.sep).at(-1));
    }
    takeAnswer(store, edit('other/b.txt', '', 'x'));
    expect(result(), 'it only knows its own project').toEqual({ 'shop/other/b.txt': 'x\n' });
  });

  test('counts once, however often it is copied, until it was decided', () => {
    const text = edit('shop/a.txt', 'two', 'two\nmore');
    const { id } = takeAnswer(store, text)!;
    expect(takeAnswer(store, `Again:\n${text}`)).toEqual({ alias: 'shop', id });
    expect(waiting()).toHaveLength(1);
    approve(store, id!, changeHash(changeFiles(store, id!)));
    expect(takeAnswer(store, text), 'applied: a second time would add the line twice').toEqual({ alias: 'shop', id });
    expect(waiting()).toEqual([]);
    undo(store, id!);
    const again = takeAnswer(store, text)!.id!;
    expect(again).not.toBe(id);
    closePending(store, again, 'rejected');
    expect(takeAnswer(store, text)!.id).not.toBe(again);
  });

  test('says who it is from only in plain words', () => {
    const from = (head: string) => {
      const { id } = takeAnswer(store, answer(`FILE shop/a.txt\n${block('two', head)}`, head))!;
      const { client, title } = getChange(store, id!);
      closePending(store, id!, 'rejected');
      return [client, title];
    };
    expect(from('BY Qwen3-Max\nTITLE Fix\n')).toEqual(['chat: Qwen3-Max', 'Fix']);
    expect(from('')).toEqual(['chat: Web chat', 'Change from a chat']);
    expect(from('BY your name, such as DeepSeek or Qwen\n')).toEqual(['chat: Web chat', 'Change from a chat']);
    expect(from(`BY <b>x</b>\nTITLE ${'t'.repeat(300)}\n`)).toEqual(['chat: Web chat', 't'.repeat(200)]);
  });

  test('the website it was copied from counts more than what the chat calls itself', () => {
    const from = (site: string) => {
      const { id } = takeAnswer(store, edit('shop/a.txt', 'two', site), site)!;
      closePending(store, id!, 'rejected');
      return getChange(store, id!).client;
    };
    expect(from('chat.qwen.ai')).toBe('chat at chat.qwen.ai');
    expect(from('')).toBe('chat: DeepSeek');
    for (const site of ['?', 'evil.example.', 'a_b.evil.example', 'dhdgffkkebhmkfjojejmpbldmpobfkfo', 'x.y/<b>', 'chat.qwen.ai\nx']) expect(from(site), site).toBe('chat at unknown website');
  });

  test('many blocks do not keep the review page busy', () => {
    write(path.join(base, 'work'), { 'big.txt': Array.from({ length: 60_000 }, (_, i) => `line ${i} of a file`).join('\n') });
    const started = performance.now();
    expect(refusal(answer(`FILE shop/big.txt\n${block('line 59999 of a file', 'x').repeat(201)}`))).toContain('up to 200 blocks');
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('on the review page', () => {
  let review: http.Server;
  let local: string;
  let cookie: string;
  let copy: ((text: string, site?: string) => void) | null;
  let opened: string[];
  beforeEach(async () => {
    copy = null;
    opened = [];
    setMeta(store, 'public_url', 'https://pc.example.net');
    const clipboard = { watch: (onText: (text: string, site: string) => void) => ((copy = (text, site = '') => onText(text, site)), () => void (copy = null)), open: (page: string) => void opened.push(page) };
    ({ server: review, origin: local } = await startReview(store, 0, clipboard));
    cookie = (await fetch(local + createLogin(store), { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
  });
  afterEach(() => {
    review.closeAllConnections();
    review.close();
  });
  const get = (url: string) => fetch(local + url, { headers: { cookie } }).then((r) => r.text());
  const press = async (action: string, form: Record<string, string> = {}) => {
    const token = /name="token" value="([^"]+)"/.exec(await get('/apps'))![1]!;
    return fetch(`${local}/folder/shop/${action}`, { method: 'POST', redirect: 'manual', headers: { cookie, origin: local }, body: new URLSearchParams({ token, ...form }) });
  };

  test('copies are only looked at while they can matter', async () => {
    await vi.waitFor(() => expect(copy).not.toBeNull());
    for (const [off, on] of [[() => setPaused(store, true), () => setPaused(store, false)], [() => setAccess(store, 'shop', 'read'), () => setAccess(store, 'shop', 'ask')], [() => stopLink(store, 'shop'), () => startLink(store, 'shop')]] as const) {
      off();
      await vi.waitFor(() => expect(copy).toBeNull());
      on();
      await vi.waitFor(() => expect(copy).not.toBeNull());
    }
    review.close();
    await vi.waitFor(() => expect(copy).toBeNull());
  });

  test('a copied change opens, and one that cannot be used opens with words for the chat', async () => {
    await vi.waitFor(() => expect(copy).not.toBeNull());
    copy!('something else');
    copy!(message());
    expect(opened).toEqual([]);
    const mine = answer(`FILE shop/a.txt\n${block('two', 'TWO')}`, 'BY ChatGPT\n');
    copy!(mine, 'chat.deepseek.com');
    expect(opened).toEqual([`/change/${waiting()[0]!.id}`]);
    expect(await get(opened[0]!)).toMatch(/Proposed by <b>DeepSeek<\/b>/);
    copy!(edit('shop/<b>.txt', 'four', '4'));
    expect(opened[1]).toBe('/folder/shop/refused');
    expect(await get('/folder/shop/link')).toContain('href="/folder/shop/refused"');
    const page = await get('/folder/shop/refused');
    expect(page).toContain('does not fit');
    expect(page).toContain('shop/&lt;b&gt;.txt');
    expect(page).toMatch(/read\/[0-9a-f]{32}\?v=\w+/);
    const forFile = await get('/folder/shop/refused?file');
    expect(forFile).toContain('shop/&lt;b&gt;.txt');
    expect(forFile).toContain('newest file I attached');
    expect(forFile, 'Gemini answers only that it cannot open the link').not.toMatch(/\/read\//);
  });

  test('a folder with automatic approval changes at once, and no page opens', async () => {
    setAccess(store, 'shop', 'auto');
    await vi.waitFor(() => expect(copy).not.toBeNull());
    copy!(edit('shop/a.txt', 'two', 'TWO'), 'chat.qwen.ai');
    expect(onDisk('a.txt')).toBe('one\nTWO\nthree\n');
    copy!(edit('shop/a.txt', 'two', 'TWO'), 'chat.qwen.ai');
    expect(opened).toEqual([]);
    copy!(edit('shop/package.json', '', '{}'), 'chat.qwen.ai');
    expect(opened, 'this kind always waits').toEqual([`/change/${waiting()[0]!.id}`]);
  });

  test('a folder with automatic approval still asks about a copy from anywhere but a known chat', async () => {
    setAccess(store, 'shop', 'auto');
    await vi.waitFor(() => expect(copy).not.toBeNull());
    const before = onDisk('a.txt');
    for (const [i, site] of ['', 'evil.example', 'evil.example.', 'notqwen.ai', 'chat.qwen.ai.evil.example'].entries()) {
      copy!(answer(`FILE shop/a.txt\n${block('two', `two ${i}`)}`, 'BY Claude\n'), site);
      expect(opened, site).toHaveLength(i + 1);
      expect(await get(opened[i]!), site).toContain('The browser did not say');
    }
    expect(onDisk('a.txt')).toBe(before);
    copy!(edit('shop/a.txt', 'three', '3'), 'gemini.google.com');
    expect(await get(`/change/${waiting().find((c) => c.client === 'chat at gemini.google.com')!.id}`)).toMatch(/Proposed by <b>Gemini<\/b>/);
    expect(onDisk('a.txt'), 'Gemini is not on the list that the user agreed to').toBe(before);
    expect(await get(opened[0]!), 'its own word for it').toContain('<b>Claude</b>, as it calls itself,');
    copy!(answer(`FILE shop/a.txt\n${block('two', 'six')}`));
    expect(opened, 'no more than five pages in a minute').toHaveLength(5);
    expect(waiting()).toHaveLength(7);
  });

  test('what the user carries back to the chat shows what was invisible, and needs a link that works', async () => {
    await vi.waitFor(() => expect(copy).not.toBeNull());
    copy!(answer(`FILE shop/a.txt\n${block('two\u{E0041}\u200B', '2')}`));
    expect(await get('/folder/shop/refused')).toContain('two[U+E0041][U+200B]\n');
    copy!(answer(`FILE shop/a.txt\n${block('two', '2')}`, 'TITLE Fix\u{E0041}\n'));
    const { id } = waiting()[0]!;
    closePending(store, id, 'rejected', 'No');
    expect(await get(`/change/${id}`)).toContain('I rejected your change “Fix[U+E0041]”');
    copy!(edit('shop/a.txt', 'four', '4'));
    store.db.prepare('UPDATE links SET expires_at = 1').run();
    const ended = await fetch(`${local}/folder/shop/refused`, { redirect: 'manual', headers: { cookie } });
    expect([ended.status, ended.headers.get('location')]).toEqual([303, '/folder/shop/link']);
  });

  test('an answer can be pasted by hand, as text only', async () => {
    const good = edit('shop/a.txt', 'two', `TWO ${'ü'.repeat(20_000)}`);
    expect((await fetch(`${local}/folder/shop/take`, { method: 'POST', headers: { cookie, origin: local }, body: new URLSearchParams({ answer: good }) })).status, 'no token').toBe(403);
    expect(waiting()).toEqual([]);
    const made = await press('take', { answer: good });
    expect([made.status, made.headers.get('location')]).toEqual([303, `/change/${waiting()[0]!.id}`]);
    expect((await press('take', { answer: edit('shop/a.txt', 'four', '4') })).headers.get('location')).toBe('/folder/shop/refused');
    await press('take', { answer: edit('shop/a.txt', 'one', 'ONE') });
    const over = await fetch(`${local}/folder/shop/refused`, { redirect: 'manual', headers: { cookie } });
    expect(over.headers.get('location'), 'a good change ends the problem').toBe('/folder/shop/link');
    const wrong = await press('take', { answer: 'hello <script>' });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).not.toContain('<script>');
  });

  test('the page shows the whole text for the chat, and only what fits the rights of the project', async () => {
    const page = await get('/folder/shop/link');
    expect(page).toContain(`TAB2LOCAL ${code()}`);
    expect(page).toContain('&lt;&lt;&lt;&lt;&lt;&lt;&lt; SEARCH\n');
    setAccess(store, 'shop', 'read');
    const later = await get('/folder/shop/link');
    expect(later).not.toContain('TAB2LOCAL');
    for (const text of ['which needs no sign-in:', 'My files changed since you read them. Open']) {
      const addressIn = (body: string) => body.split(text)[1]!.trim().split(' ')[0]!.split('\n')[0]!;
      expect(addressIn(page)).toMatch(/\/read\/[0-9a-f]{32}\?v=\w+$/);
      expect(addressIn(later), 'new each time, because some chats keep what they opened').not.toBe(addressIn(page));
    }
    expect(await get('/folder/shop/paste')).toContain('<textarea');
  });

  test('the phone neither sees the code nor pastes a change', async () => {
    const host = 'my-pc.example.ts.net:8443';
    createPin(store, `https://${host}`);
    expect(listLinks(store)).toHaveLength(1);
    // The phone's own pages are in phone.test.ts. This is the same page as it is drawn for one.
    const { linkPage } = await import('../src/http/views.ts');
    const folder = listFolders(store).find((f) => f.alias === 'shop')!;
    const html = linkPage(folder, 'https://pc.example.net', message(), 'update', false, [], [], { waiting: 0, projects: [], token: 't', isPaused: false, isPhone: true, links: listLinks(store) });
    expect(html).not.toMatch(new RegExp(`${code()}|textarea|update`));
  });

  test('a page opens signed in, without signing out the ones that are open', async () => {
    const open = (to: string, headers: Record<string, string> = {}) => fetch(`${local}${createLogin(store)}&to=${encodeURIComponent(to)}`, { redirect: 'manual', headers });
    const known = await open('/folder/shop/link', { cookie });
    expect([known.status, known.headers.get('location'), known.headers.get('set-cookie')]).toEqual([303, '/folder/shop/link', null]);
    const fresh = await open('/folder/shop/link');
    expect(fresh.headers.get('set-cookie')).toMatch(/^tab2local=/);
    for (const to of ['https://evil.example', '//evil.example', '/change/../apps', 'javascript:alert(1)']) expect((await open(to, { cookie })).headers.get('location'), to).toBe('/');
    expect(listHistory(store, 0, 1)).toEqual([]);
  });
});
