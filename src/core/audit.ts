import { appendFileSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 5 * 1024 * 1024;

/** Adds one line to audit.log. Pass names, paths and outcomes only: never file content, search text or tokens. */
export function audit(dir: string, entry: { by: string; action: string; on: string[]; result: string }): void {
  const file = path.join(dir, 'audit.log');
  try {
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) renameSync(file, path.join(dir, 'audit.old.log'));
    appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), ...entry, on: entry.on.map((s) => s.slice(0, 300)) })}\n`);
  } catch (error) {
    console.error('Tab2Local could not write its audit log:', error);
  }
}
