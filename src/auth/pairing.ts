import { createHash, randomInt } from 'node:crypto';
import type { Db } from './apps.ts';

/** Without I, L, O, 0 and 1, which look alike. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const LENGTH = 8;
const VALID_MS = 2 * 60 * 1000;

const hash = (code: string) => createHash('sha256').update(`pairing:${code}`).digest('hex');

/** Makes the code that lets one app connect. It replaces the previous one. */
export function createPairingCode({ db }: Db): string {
  const code = Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  db.prepare("INSERT OR REPLACE INTO meta VALUES ('pairing', ?)").run(JSON.stringify({ hash: hash(code), expires: Date.now() + VALID_MS }));
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * True once for the right code. Wrong ones are not counted, because then a stranger could use up the tries.
 * There are 852 billion codes, so guessing one within its two minutes is hopeless.
 */
export function usePairingCode({ db }: Db, typed: string): boolean {
  const now = Date.now();
  return (
    db
      // A code that expires later than it should was made before the clock moved back.
      .prepare("DELETE FROM meta WHERE key = 'pairing' AND value ->> '$.hash' = ? AND value ->> '$.expires' > ? AND value ->> '$.expires' <= ?")
      .run(hash(typed.toUpperCase().replace(/[^A-Z0-9]/g, '')), now, now + VALID_MS).changes === 1
  );
}
