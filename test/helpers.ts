import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll } from 'vitest';

const BASE = path.join(import.meta.dirname, '..', '.tmp-test');

const made: string[] = [];
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })));

/** A fresh folder inside the project, because folders in AppData (and so in TEMP) cannot be shared. */
export function tempDir(): string {
  mkdirSync(BASE, { recursive: true });
  const dir = realpathSync.native(mkdtempSync(path.join(BASE, 't-')));
  made.push(dir);
  return dir;
}

export function write(root: string, files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
}
