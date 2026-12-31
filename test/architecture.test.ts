import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

const src = path.join(import.meta.dirname, '..', 'src');
const read = (file: string) => readFileSync(path.join(src, file), 'utf8');

/** Every file of ours that `file` can load, also through import(). */
function reach(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const [, target] of read(file).matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
    const next = path.posix.join(path.posix.dirname(file), target!);
    if (existsSync(path.join(src, next))) reach(next, seen);
  }
  return seen;
}

test('nothing that talks to the AI can reach the code that writes files', () => {
  const fromAi = reach('mcp/server.ts');
  expect([...fromAi]).toContain('core/changes.ts');
  for (const file of ['core/apply.ts', 'core/auto.ts', 'core/pick.ts']) expect([...fromAi]).not.toContain(file);
  // The same walk does find it from the review page, so the check above means something.
  expect([...reach('http/review.ts')]).toContain('core/apply.ts');
});

test('the public listener can reach neither the code that writes files nor the review page', () => {
  const fromInternet = [...reach('http/public.ts')];
  expect(fromInternet).toEqual(expect.arrayContaining(['mcp/server.ts', 'auth/provider.ts']));
  for (const file of ['core/apply.ts', 'core/auto.ts', 'core/pick.ts', 'http/review.ts']) expect(fromInternet).not.toContain(file);
  for (const file of fromInternet) expect(read(file), file).not.toMatch(/node:child_process|(?<!\.)\bfetch\(/);
});

test('only apply.ts can write into a shared folder; two others write to the data folder', () => {
  const writers = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && /\b(write|append|rename|rm|rmdir|unlink|mkdir|copyFile|cp|truncate|symlink|link|chmod|createWriteStream)\w*(Sync)?\b.*from 'node:fs/.test(read(f.replaceAll('\\', '/'))))
    .map((f) => f.replaceAll('\\', '/'));
  expect(writers.sort()).toEqual(['core/apply.ts', 'core/audit.ts', 'core/store.ts']);
});

test('the MCP process does not run commands or use the network', () => {
  for (const file of reach('mcp/server.ts')) expect(read(file), file).not.toMatch(/node:(child_process|http|https|net|dgram|tls)|\bfetch\(/);
});
