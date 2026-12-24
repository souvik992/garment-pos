import { createCtx, silentLogger } from '../src/services/ctx.ts';
import type { Actor, Ctx } from '../src/services/ctx.ts';
import { setupShop } from '../src/services/setup.ts';
import { run } from '../src/store/db.ts';
import { hashPin } from '../src/services/auth.ts';

let seq = 0;
export const rid = (p = 'req') => `${p}-${String(++seq).padStart(8, '0')}`;

/** An in-memory shop with a frozen clock and fixed randomness, set up with an owner and a cashier. */
export function shop(): { ctx: Ctx; owner: Actor; cashier: Actor; locationId: string } {
  let t = Date.UTC(2026, 11, 24, 6, 0, 0);
  let r = 1;
  const ctx = createCtx({
    dataDir: '.', dbPath: ':memory:', logger: silentLogger, scryptCost: 1024,
    clock: { now: () => t++ },
    rng: (n) => Uint8Array.from({ length: n }, () => (r = (r * 73 + 41) % 251)),
  });
  const s = setupShop(ctx, rid('setup'), { shopName: 'Sutra Fashions', stateCode: '19', ownerName: 'Souvik', ownerMobile: '9831000001', pin: '1234' });
  const cashierId = ctx.ids.next();
  run(ctx.db, "INSERT INTO app_user(id, name, mobile, role, pin_hash, created_at, updated_at) VALUES (?,?,?,'cashier',?,0,0)", cashierId, 'Meena', '9831000002', hashPin('1111', ctx.scryptCost));
  return { ctx, owner: s.owner, cashier: { userId: cashierId, role: 'cashier', name: 'Meena' }, locationId: s.locationId };
}
