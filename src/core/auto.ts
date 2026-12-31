/**
 * Applies changes without asking, in folders where the user turned that on. Only the review page runs this.
 * It leads to core/apply, so nothing that talks to the AI may import it; test/architecture.test.ts enforces that.
 */
import { approve } from './apply.ts';
import { audit } from './audit.ts';
import { changeFiles, changeHash, getChange } from './changes.ts';
import { DIFF_MS, diffFiles } from './diff.ts';
import { PeekError } from './pathguard.ts';
import { mustAsk } from './risks.ts';
import type { Store } from './store.ts';

/** Counts for changes proposed from now on. What waits already was meant to be read, so it keeps waiting. */
export function setAuto({ db }: Store, alias: string, on: boolean): void {
  const { changes } = db.prepare("UPDATE folders SET auto = ? WHERE alias = ? AND mode = 'propose'").run(on ? Date.now() : 0, alias);
  if (changes === 0) throw new PeekError(`"${alias}" is not shared, or it is read-only.`);
}

/** Tries each new change once. A note says why one was left for the user, and a change with a note is not tried again. */
export function applyAutomatic(store: Store): void {
  const rows = store.db
    .prepare(
      `SELECT id FROM changes WHERE status = 'pending' AND note = '' AND NOT EXISTS (
         SELECT 1 FROM change_files AS f WHERE f.change_id = changes.id AND NOT EXISTS (
           SELECT 1 FROM folders WHERE folders.path = f.root AND folders.auto > 0 AND folders.auto <= changes.created_at))
       ORDER BY created_at`,
    )
    .all() as { id: string }[];
  for (const { id } of rows) {
    const files = changeFiles(store, id);
    const log = (result: string) => audit(store.dir, { by: 'auto', action: 'approve', on: [id, ...files.map((f) => f.path)], result });
    try {
      const deadline = Date.now() + DIFF_MS;
      for (const file of files) {
        const [reason] = mustAsk(file.path, diffFiles(file.old, file.new, Math.max(0, deadline - Date.now())));
        if (reason) throw new PeekError(`${file.path}: ${reason}`);
      }
      log(approve(store, id, changeHash(files), 'Applied automatically.').status);
    } catch (error) {
      const known = error instanceof PeekError;
      if (!known) console.error('Applying automatically failed:', error);
      const reason = known ? error.message : 'An unexpected error stopped this.';
      if (getChange(store, id).status === 'pending') store.db.prepare('UPDATE changes SET note = ? WHERE id = ?').run(`Not applied automatically. ${reason}`, id);
      log('refused');
    }
  }
}
