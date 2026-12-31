import { createHash } from 'node:crypto';

export interface Text {
  /** Without a BOM. Line ends are "\n" unless `eol` is "mixed", in which case they are untouched. */
  text: string;
  bom: boolean;
  eol: 'lf' | 'crlf' | 'mixed';
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Returns null when the bytes are not UTF-8 text. */
export function decodeText(bytes: Uint8Array): Text | null {
  if (bytes.includes(0)) return null;
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return null;
  }
  const bom = text.startsWith('\uFEFF');
  if (bom) text = text.slice(1);
  if (!text.includes('\r')) return { text, bom, eol: 'lf' };
  if (/\r(?!\n)|(?<!\r)\n/.test(text)) return { text, bom, eol: 'mixed' };
  return { text: text.replaceAll('\r\n', '\n'), bom, eol: 'crlf' };
}

/** Encodes text with the BOM and line ends of `like`. */
export function encodeText(text: string, like: Pick<Text, 'bom' | 'eol'>): Buffer {
  let out = text.replace(/^\uFEFF/, '');
  if (like.eol !== 'mixed') out = out.replaceAll('\r\n', '\n');
  if (like.eol === 'crlf') out = out.replaceAll('\n', '\r\n');
  return Buffer.from((like.bom ? '\uFEFF' : '') + out, 'utf8');
}

export const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
