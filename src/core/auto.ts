/**
 * Applies changes without asking, in folders where the user turned that on. Only the review page runs this.
 * It leads to core/apply, so nothing that talks to the AI may import it; test/architecture.test.ts enforces that.
 */
import { randomBytes } from 'node:crypto';
import { approve } from './apply.ts';
import { audit } from './audit.ts';
import { changeFiles, changeHash, getChange } from './changes.ts';
import { type Choice, spell } from './closed.ts';
import { diffFiles } from './diff.ts';
import { type Access, isPaused, listFolders } from './folders.ts';
import { LINK_MS } from './link.ts';
import { UserError } from './pathguard.ts';
import { mustAsk } from './risks.ts';
import { similarTo } from './search.ts';
import { setMeta, type Store, transaction } from './store.ts';

/** While a comparison runs, the review page does not answer. After this long, every line counts as new, which only makes the check stricter. */
const CHECK_MS = 200;
/** Websites whose copies are taken for the words of an AI. Any other website can put a change on the clipboard too, so what comes from there waits for the user. */
const KNOWN_CHAT = /^chat at (claude\.(ai|com)|chatgpt\.com|(\w+\.)?(deepseek\.com|qwen\.ai|kimi\.(com|ai)))$/;

/** Counts for changes proposed from now on. What waits already was meant to be read, so it gets a note and keeps waiting. */
export function setAuto(store: Store, alias: string, on: boolean): void {
  transaction(store, () => {
    if (on) {
      store.db
        .prepare(
          `UPDATE changes SET note = 'Proposed before automatic approval was turned on.' WHERE status = 'pending' AND note = '' AND id IN (
             SELECT change_id FROM change_files WHERE root = (SELECT path FROM folders WHERE alias = ? AND auto = 0))`,
        )
        .run(alias);
    }
    const { changes } = store.db.prepare("UPDATE folders SET auto = ? WHERE alias = ? AND mode = 'propose'").run(Number(on), alias);
    if (changes === 0) throw new UserError(`"${alias}" is not shared, or it is read-only.`);
  });
}

/** What a chat may do in a shared folder. */
export function setAccess(store: Store, alias: string, access: Access): void {
  if (access === 'read') store.db.prepare("UPDATE folders SET mode = 'read', auto = 0 WHERE alias = ?").run(alias);
  else {
    store.db.prepare("UPDATE folders SET mode = 'propose' WHERE alias = ?").run(alias);
    setAuto(store, alias, access === 'auto');
  }
}

export const setPaused = (store: Store, on: boolean): void => setMeta(store, 'paused', on ? 'yes' : 'no');

/** Lets everyone who gets the link read this folder. It replaces an earlier link, and with it the list of what was opened. */
export function startLink(store: Store, alias: string): void {
  transaction(store, () => {
    stopLink(store, alias);
    store.db.prepare('INSERT INTO links (alias, secret, expires_at) VALUES (?, ?, ?)').run(alias, randomBytes(16).toString('hex'), Date.now() + LINK_MS);
  });
}

export function stopLink({ db }: Store, alias: string): void {
  db.prepare('DELETE FROM links WHERE alias = ?').run(alias);
}

/** What the user ticked and unticked for the reading link of a folder. It is remembered by the place of the folder, so it also counts when that is shared again. */
export function setChoices(store: Store, root: string, choices: Map<string, Choice>): void {
  transaction(store, () => {
    const set = store.db.prepare('INSERT INTO link_choices VALUES (?, ?, ?) ON CONFLICT (root, path) DO UPDATE SET choice = excluded.choice');
    for (const [path, choice] of choices) set.run(root, spell(path), choice);
  });
}

export const stopAllLinks = ({ db }: Store): void => db.exec('DELETE FROM links');

/** Tries the oldest new change, once. Only one, so that the review page can answer in between, also to turn this off. A note says why one was left for the user, and a change with a note is not tried again. */
export function applyAutomatic(store: Store): void {
  if (isPaused(store)) return;
  const row = store.db
    .prepare(
      `SELECT id, client FROM changes WHERE status = 'pending' AND note = '' AND NOT EXISTS (
         SELECT 1 FROM change_files AS f WHERE f.change_id = changes.id AND NOT EXISTS (
           SELECT 1 FROM folders WHERE folders.path = f.root AND folders.auto > 0))
       ORDER BY created_at LIMIT 1`,
    )
    .get() as { id: string; client: string } | undefined;
  if (!row) return;
  const { id, client } = row;
  const files = changeFiles(store, id);
  const log = (result: string) => audit(store.dir, { by: 'auto', action: 'approve', on: [id, ...files.map((f) => f.path)], result });
  try {
    if (client.startsWith('chat') && !KNOWN_CHAT.test(client)) throw new UserError('The browser did not say that it was copied from a chat website that Tab2Local knows.');
    const deadline = Date.now() + CHECK_MS;
    for (const file of files) {
      const [reason] = mustAsk(file, diffFiles(file.old, file.new, Math.max(0, deadline - Date.now())));
      if (reason) throw new UserError(`${file.path}: ${reason}`);
      if (!file.old && similarTo(listFolders(store), file)) throw new UserError(`${file.path}: The name is new, but nearly the same as one that is already there.`);
    }
    log(approve(store, id, changeHash(files), true).status);
  } catch (error) {
    const known = error instanceof UserError;
    if (!known) console.error('Applying automatically failed:', error);
    const reason = known ? error.message : 'An unexpected error stopped this.';
    if (getChange(store, id).status === 'pending') store.db.prepare('UPDATE changes SET note = ? WHERE id = ?').run(`Not applied automatically. ${reason}`, id);
    log('refused');
  }
}
