import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { type Adapter, type AdapterPayload, errors } from 'oidc-provider';

/** An app that the user has not connected is forgotten after this. */
const APP_TTL = 30 * 24 * 60 * 60 * 1000;
/** An app that lost the answer, or that asked twice at once, may use a refresh token again for this many seconds. */
const REUSE = 60;
/** Anyone on the internet can create these, so only the newest ones of each kind are kept. */
const FROM_STRANGERS = ['Client', 'Interaction', 'Session'];
const MAX_UNUSED = 10_000;

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Keeps what the sign-in library asks for. Ids are stored as hashes, because the id of a token is the token. */
export class Storage implements Adapter {
  readonly model: string;
  readonly db: DatabaseSync;
  constructor(model: string, db: DatabaseSync) {
    this.model = model;
    this.db = db;
  }

  async upsert(id: string, { jti, ...payload }: AdapterPayload, expiresIn?: number): Promise<void> {
    const now = Date.now();
    const expires = now + (expiresIn === undefined ? APP_TTL : expiresIn * 1000);
    this.db.prepare('DELETE FROM auth WHERE model = ? AND expires_at <= ?').run(this.model, now);
    this.db
      .prepare('INSERT OR REPLACE INTO auth VALUES (?, ?, ?, ?, ?, ?)')
      .run(this.model, sha256(id), JSON.stringify(payload), payload.grantId ? sha256(payload.grantId) : null, payload.uid ?? null, expires);
    // Longer than the connection, so that it never counts as an app that the user has not connected.
    if (this.model === 'Grant') this.db.prepare("UPDATE auth SET expires_at = ? WHERE model = 'Client' AND key = ?").run(expires + APP_TTL, sha256(payload.clientId!));
    if (FROM_STRANGERS.includes(this.model)) {
      this.db
        .prepare('DELETE FROM auth WHERE model = ?1 AND key IN (SELECT key FROM auth WHERE model = ?1 AND expires_at <= ?2 ORDER BY expires_at DESC LIMIT -1 OFFSET ?3)')
        .run(this.model, now + APP_TTL, MAX_UNUSED);
    }
  }

  async find(id: string): Promise<AdapterPayload | undefined> {
    const row = this.db.prepare('SELECT payload FROM auth WHERE model = ? AND key = ? AND expires_at > ?').get(this.model, sha256(id), Date.now());
    if (!row) return undefined;
    const payload: AdapterPayload = { ...JSON.parse(row.payload as string), ...(this.model !== 'Client' && { jti: id }) };
    // The library ends the whole connection when it sees a used token, so it only gets to see that later.
    if (this.model === 'RefreshToken' && Math.abs(Date.now() / 1000 - Number(payload.consumed)) < REUSE) delete payload.consumed;
    return payload;
  }

  async findByUid(uid: string): Promise<AdapterPayload | undefined> {
    const row = this.db.prepare('SELECT payload FROM auth WHERE model = ? AND uid = ? AND expires_at > ?').get(this.model, uid, Date.now());
    return row && JSON.parse(row.payload as string);
  }

  /** Only for sign-in by device, which is off. */
  async findByUserCode(): Promise<undefined> {}

  async consume(id: string): Promise<void> {
    // The other tokens of the connection count as used too: only one line of renewals may go on.
    const used = this.db
      .prepare(
        `UPDATE auth SET payload = json_set(payload, '$.consumed', ?1) WHERE model = ?2 AND payload ->> '$.consumed' IS NULL
         AND grant_id = (SELECT grant_id FROM auth WHERE model = ?2 AND key = ?3 AND payload ->> '$.consumed' IS NULL)`,
      )
      .run(Math.floor(Date.now() / 1000), this.model, sha256(id));
    if (used.changes > 0) return;
    const again = await this.find(id);
    if (!again || again.consumed) throw new errors.InvalidGrant('already used');
  }

  async destroy(id: string): Promise<void> {
    this.db.prepare('DELETE FROM auth WHERE model = ? AND key = ?').run(this.model, sha256(id));
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    this.db.prepare('DELETE FROM auth WHERE model = ? AND grant_id = ?').run(this.model, sha256(grantId));
  }
}
