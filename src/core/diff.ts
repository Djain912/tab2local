import { structuredPatch } from 'diff';
import { decodeText } from './text.ts';

export interface DiffLine {
  kind: ' ' | '+' | '-';
  oldLine?: number;
  newLine?: number;
  text: string;
  noNewline?: true;
}

const split = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** How long all files of one change together may take to compare. */
export const DIFF_MS = 2000;

/** Compares two versions of a text file. `old` is null for a new file. Each inner array is one hunk. */
export function diffFiles(old: Uint8Array | null, next: Uint8Array, timeout = DIFF_MS): DiffLine[][] {
  const [before, after] = [decodeText(old ?? new Uint8Array()), decodeText(next)];
  if (!before || !after) throw new Error('only text can be compared');
  // Line ends and BOM are kept by PeekFile. Where they do differ, show the raw characters.
  const sameEnds = old === null ? after.eol !== 'mixed' : before.eol === after.eol;
  const raw = (bytes: Uint8Array | null) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes ?? new Uint8Array());
  let a = sameEnds ? before.text : raw(old).replace(/^\uFEFF/, '');
  let b = sameEnds ? after.text : raw(next).replace(/^\uFEFF/, '');
  if (before.bom !== after.bom) {
    if (before.bom) a = `\uFEFF${a}`;
    if (after.bom) b = `\uFEFF${b}`;
  }

  const patch = structuredPatch('', '', a, b, '', '', { context: 3, timeout });
  if (!patch) {
    // Too different to line up in time: show everything as replaced, never a partial diff.
    const whole = (text: string, kind: '+' | '-', key: 'oldLine' | 'newLine') =>
      split(text).map((line, i): DiffLine => ({ kind, [key]: i + 1, text: line.replace(/\n$/, ''), ...(!line.endsWith('\n') && { noNewline: true }) }));
    return [[...whole(a, '-', 'oldLine'), ...whole(b, '+', 'newLine')]];
  }
  return patch.hunks.map((hunk) => {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    const lines: DiffLine[] = [];
    for (const line of hunk.lines) {
      const [kind, text] = [line[0], line.slice(1)];
      if (kind === '\\') lines.at(-1)!.noNewline = true;
      else if (kind === '-') lines.push({ kind, oldLine: oldLine++, text });
      else if (kind === '+') lines.push({ kind, newLine: newLine++, text });
      else lines.push({ kind: ' ', oldLine: oldLine++, newLine: newLine++, text });
    }
    return lines;
  });
}

export function countLines(hunks: DiffLine[][]) {
  const lines = hunks.flat();
  return {
    added: lines.filter((l) => l.kind === '+').length,
    removed: lines.filter((l) => l.kind === '-').length,
    chars: lines.reduce((sum, l) => sum + l.text.length, 0),
  };
}
