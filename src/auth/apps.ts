import type { DatabaseSync } from 'node:sqlite';
import { sha256 } from './storage.ts';

export interface Db {
  db: DatabaseSync;
}

/** Where an app gets its answers. Its name is only what it says about itself, but this was checked. */
export const siteOf = (redirectUris: readonly string[]) => [...new Set(redirectUris.map((uri) => new URL(uri).hostname))].sort().join(', ');

export interface App {
  id: string;
  site: string;
  name: string;
  /** When it last fetched a token. It does so about once an hour while in use. */
  lastSeen: number;
}

/** The apps that can use Tab2Local over the internet now. */
export function listApps({ db }: Db): App[] {
  const app = db.prepare("SELECT payload FROM auth WHERE model = 'Client' AND key = ?");
  return db
    .prepare(
      `SELECT access.payload ->> '$.clientId' AS id, max(token.payload ->> '$.iat') AS seen
       FROM auth AS token JOIN auth AS access ON access.model = 'Grant' AND access.key = token.grant_id
       WHERE token.model IN ('AccessToken', 'RefreshToken', 'AuthorizationCode') AND token.expires_at > ?
       GROUP BY id`,
    )
    .all(Date.now())
    .flatMap(({ id, seen }) => {
      const row = app.get(sha256(id as string));
      if (!row) return [];
      const { redirect_uris, client_name = '' } = JSON.parse(row.payload as string);
      return { id: id as string, site: siteOf(redirect_uris), name: client_name, lastSeen: Number(seen) * 1000 };
    })
    .sort((a, b) => a.site.localeCompare(b.site) || b.lastSeen - a.lastSeen);
}

/**
 * Ends the access of one app by its id, of every app of a site, or of all apps, at once. Returns how many
 * there were. They stay registered, so that they can ask to connect again.
 */
export function revokeApps(store: Db, which?: string): number {
  const apps = listApps(store).filter((app) => which === undefined || app.id === which || app.site === which);
  if (which === undefined) store.db.exec("DELETE FROM auth WHERE model <> 'Client'");
  for (const app of apps) store.db.prepare("DELETE FROM auth WHERE payload ->> '$.clientId' = ?").run(app.id);
  return apps.length;
}
