// First run: the shop, this PC, the owner and the main store location, in one transaction.
import { scryptSync, randomBytes } from 'node:crypto';
import { get, run, AppError } from '../store/db.ts';
import { gstinProblem } from '../core/gstin.ts';
import { runCommand } from './commands.ts';
import { audit } from './audit.ts';
import type { Actor, Ctx } from './ctx.ts';

export interface SetupInput {
  shopName: string;
  stateCode: string; // 2 digits, e.g. "19" for West Bengal
  gstin?: string | null;
  ownerName: string;
  ownerMobile: string;
  pin: string;
}

export function hashPin(ctx: Ctx, pin: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(pin, salt, 32, { N: ctx.scryptCost });
  return `scrypt$${ctx.scryptCost}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export function setupShop(ctx: Ctx, requestId: string, input: SetupInput): { outletId: string; deviceId: string; owner: Actor; locationId: string } {
  const name = input.shopName?.trim();
  if (!name) throw new AppError('VALIDATION', 'Enter the shop name.', 400, { fields: { shopName: 'Required.' } });
  if (!/^\d{2}$/.test(input.stateCode ?? '')) throw new AppError('VALIDATION', 'Choose the state the shop is in.', 400, { fields: { stateCode: 'Two digits.' } });
  const gstin = input.gstin?.trim() || null;
  if (gstin) {
    const p = gstinProblem(gstin);
    if (p) throw new AppError('VALIDATION', p, 400, { fields: { gstin: p } });
    if (gstin.slice(0, 2) !== input.stateCode) throw new AppError('VALIDATION', 'The GSTIN is from another state than the shop.', 400, { fields: { gstin: 'State does not match.' } });
  }
  if (!/^[6-9]\d{9}$/.test(input.ownerMobile ?? '')) throw new AppError('VALIDATION', 'Enter the owner’s 10-digit mobile number.', 400, { fields: { ownerMobile: '10 digits.' } });
  if (!/^\d{4,6}$/.test(input.pin ?? '')) throw new AppError('VALIDATION', 'The PIN is 4 to 6 digits.', 400, { fields: { pin: '4 to 6 digits.' } });
  if (!input.ownerName?.trim()) throw new AppError('VALIDATION', 'Enter the owner’s name.', 400, { fields: { ownerName: 'Required.' } });

  return runCommand(ctx, requestId, 'setup', null, () => {
    if (get(ctx.db, 'SELECT 1 FROM outlet LIMIT 1')) throw new AppError('ALREADY_SETUP', 'This shop is already set up.', 409);
    const now = ctx.clock.now();
    const outletId = ctx.ids.next(), deviceId = ctx.ids.next(), userId = ctx.ids.next(), locationId = ctx.ids.next();
    run(ctx.db, 'INSERT INTO outlet(id, name, gstin, state_code, created_at) VALUES (?,?,?,?,?)', outletId, name, gstin, input.stateCode, now);
    run(ctx.db, "INSERT INTO device(id, outlet_id, name, kind, series_prefix, created_at) VALUES (?,?,?,'master','A1',?)", deviceId, outletId, 'Main counter', now);
    run(ctx.db, "INSERT INTO app_user(id, name, mobile, role, pin_hash, created_at, updated_at) VALUES (?,?,?,'owner',?,?,?)",
      userId, input.ownerName.trim(), input.ownerMobile, hashPin(ctx, input.pin), now, now);
    run(ctx.db, "INSERT INTO location(id, name, kind, outlet_id, created_at) VALUES (?,?, 'store', ?, ?)", locationId, 'Shop floor', outletId, now);
    run(ctx.db, "INSERT INTO settings(key, value) VALUES ('default_location', ?)", locationId);
    audit(ctx, userId, 'shop.setup', 'outlet', outletId, { name });
    return { outletId, deviceId, owner: { userId, role: 'owner' as const, name: input.ownerName.trim() }, locationId };
  });
}
