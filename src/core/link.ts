/**
 * Reading links: temporary addresses where a chat that cannot sign in reads one project. Whoever has the
 * address can read, so it is as secret as a password. Only core/auto makes and ends them.
 */
import { timingSafeEqual } from 'node:crypto';
import type { Store } from './store.ts';

export const LINK_MS = 4 * 60 * 60 * 1000;

export interface ReadingLink {
  alias: string;
  secret: string;
  expires_at: number;
}

/** The links that work now. One that expires later than it should was made before the clock moved back. */
export function listLinks({ db }: Store): ReadingLink[] {
  const now = Date.now();
  return db.prepare('SELECT alias, secret, expires_at FROM links WHERE expires_at > ? AND expires_at <= ? ORDER BY alias').all(now, now + LINK_MS) as unknown as ReadingLink[];
}

export const findLink = (store: Store, secret: string): ReadingLink | undefined =>
  listLinks(store).find((link) => link.secret.length === secret.length && timingSafeEqual(Buffer.from(link.secret), Buffer.from(secret)));

/** Keeps when each file was opened last, so the user can see whether a chat really did. Does nothing when the link has just ended. */
export function noteVisit({ db }: Store, secret: string, path: string): void {
  db.prepare('INSERT INTO visits SELECT alias, ?, ? FROM links WHERE secret = ? ON CONFLICT (alias, path) DO UPDATE SET at = excluded.at').run(path, Date.now(), secret);
}

export function listVisits({ db }: Store, alias: string): { path: string; at: number }[] {
  return db.prepare('SELECT path, at FROM visits WHERE alias = ? ORDER BY at DESC, path').all(alias) as unknown as { path: string; at: number }[];
}
