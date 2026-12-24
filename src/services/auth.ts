// Sign-in with mobile number and PIN, sessions and manager approval. Ported from quickPOS (src/services/auth.ts,
// commit 3fc05ab): scrypt PIN hashes, lockout with back-off after 5 wrong PINs, failure bookkeeping that survives a
// rolled-back transaction, sessions kept as token hashes so a restart does not sign the counter out.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { get, run, AppError } from '../store/db.ts';
import { audit } from './audit.ts';
import { can } from './permissions.ts';
import type { Permission } from './permissions.ts';
import type { Actor, Ctx, Role } from './ctx.ts';

export const validPinFormat = (pin: string): boolean => /^\d{4,6}$/.test(pin);
export const validMobileFormat = (m: string): boolean => /^[6-9]\d{9}$/.test(m);

export function hashPin(pin: string, cost: number): string {
  const salt = randomBytes(16);
  const h = scryptSync(pin, salt, 32, { N: cost, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  return `s1$${cost}$${salt.toString('hex')}$${h.toString('hex')}`;
}
export function verifyPinHash(pin: string, stored: string): boolean {
  const [tag, n, salt, hash] = stored.split('$');
  if (tag !== 's1' || !n || !salt || !hash) return false;
  const h = scryptSync(pin, Buffer.from(salt, 'hex'), 32, { N: Number(n), r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  const expected = Buffer.from(hash, 'hex');
  return h.length === expected.length && timingSafeEqual(h, expected);
}

interface UserRow { id: string; name: string; role: Role; mobile: string | null; pin_hash: string; failed_attempts: number; locked_until: number | null; active: number }
const userRow = (ctx: Ctx, id: string) => get<UserRow>(ctx.db, 'SELECT * FROM app_user WHERE id = ?', id);

const MAX_FAILS = 5;
function recordFailure(ctx: Ctx, u: UserRow): void {
  const fails = u.failed_attempts + 1;
  const lockMs = fails >= MAX_FAILS ? Math.min(15 * 60_000, 30_000 * 2 ** (fails - MAX_FAILS)) : 0;
  run(ctx.db, 'UPDATE app_user SET failed_attempts = ?, locked_until = ? WHERE id = ?', fails, lockMs ? ctx.clock.now() + lockMs : null, u.id);
  audit(ctx, u.id, 'auth.fail', 'user', u.id, { fails, lockedMs: lockMs });
}

function checkPin(ctx: Ctx, u: UserRow | undefined, pin: string, insideTx: boolean): UserRow {
  if (!u || !u.active) throw new AppError('BAD_PIN', 'Incorrect mobile number or PIN.', 401);
  const now = ctx.clock.now();
  if (u.locked_until && u.locked_until > now) {
    throw new AppError('LOCKED', `Too many wrong PINs. Try again in ${Math.ceil((u.locked_until - now) / 1000)} seconds.`, 429, { retryAfterMs: u.locked_until - now });
  }
  if (!validPinFormat(pin) || !verifyPinHash(pin, u.pin_hash)) {
    const err = new AppError('BAD_PIN', 'Incorrect mobile number or PIN.', 401);
    if (insideTx) err.afterRollback = () => recordFailure(ctx, u);
    else recordFailure(ctx, u);
    throw err;
  }
  if (u.failed_attempts > 0 || u.locked_until) run(ctx.db, 'UPDATE app_user SET failed_attempts = 0, locked_until = NULL WHERE id = ?', u.id);
  return u;
}

export interface Override { userId: string; pin: string }

/** Manager or owner approval for what a cashier cannot do alone. Returns who approved. */
export function requireApproval(ctx: Ctx, actor: Actor, perm: Permission, override: Override | undefined | null, insideTx = true): string {
  if (can(actor.role, perm)) return actor.userId;
  if (!override) throw new AppError('APPROVAL_REQUIRED', 'A manager or owner must approve this.', 403, { permission: perm });
  const u = checkPin(ctx, userRow(ctx, override.userId), override.pin, insideTx);
  if (!can(u.role, perm)) throw new AppError('APPROVAL_REQUIRED', 'That person cannot approve this.', 403, { permission: perm });
  audit(ctx, u.id, 'approval.granted', 'user', actor.userId, { permission: perm });
  return u.id;
}

const SAVE_EVERY_MS = 60_000;
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

/** An unknown number gets the same answer as a wrong PIN, so numbers cannot be probed. */
export function loginByMobile(ctx: Ctx, mobile: string, pin: string): { token: string; user: Actor } {
  const u = validMobileFormat(mobile) ? get<UserRow>(ctx.db, 'SELECT * FROM app_user WHERE mobile = ?', mobile) : undefined;
  const ok = checkPin(ctx, u, pin, false);
  const token = randomBytes(32).toString('hex');
  const user: Actor = { userId: ok.id, role: ok.role, name: ok.name };
  const now = ctx.clock.now();
  ctx.sessions.set(token, { ...user, token, lastSeen: now, savedAt: now });
  run(ctx.db, 'INSERT INTO app_session(token_hash, user_id, created_at, last_seen) VALUES (?,?,?,?)', tokenHash(token), ok.id, now, now);
  audit(ctx, ok.id, 'auth.login', 'user', ok.id);
  return { token, user };
}

export function logout(ctx: Ctx, token: string | undefined): void {
  if (!token) return;
  ctx.sessions.delete(token);
  run(ctx.db, 'DELETE FROM app_session WHERE token_hash = ?', tokenHash(token));
}

export function authenticate(ctx: Ctx, token: string | undefined): Actor {
  let s = token ? ctx.sessions.get(token) : undefined;
  if (!s && token) {
    const r = get<{ user_id: string; last_seen: number }>(ctx.db, 'SELECT user_id, last_seen FROM app_session WHERE token_hash = ?', tokenHash(token));
    const u = r ? userRow(ctx, r.user_id) : undefined;
    if (u) { s = { userId: u.id, role: u.role, name: u.name, token, lastSeen: r!.last_seen, savedAt: r!.last_seen }; ctx.sessions.set(token, s); }
  }
  if (!s) throw new AppError('UNAUTHENTICATED', 'Please sign in.', 401);
  const u = userRow(ctx, s.userId);
  if (!u || !u.active) { logout(ctx, s.token); throw new AppError('UNAUTHENTICATED', 'Please sign in.', 401); }
  const now = ctx.clock.now();
  s.lastSeen = now;
  if (now - s.savedAt >= SAVE_EVERY_MS) { s.savedAt = now; run(ctx.db, 'UPDATE app_session SET last_seen = ? WHERE token_hash = ?', now, tokenHash(s.token)); }
  return { userId: u.id, role: u.role, name: u.name };
}
