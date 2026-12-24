import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCtx, silentLogger, getDevice } from '../src/services/ctx.ts';
import { setupShop } from '../src/services/setup.ts';
import { openDb, get } from '../src/store/db.ts';
import { rid } from './helpers.ts';

const fresh = () => createCtx({ dataDir: '.', dbPath: ':memory:', logger: silentLogger, scryptCost: 1024 });
const input = { shopName: 'Sutra Fashions', stateCode: '19', ownerName: 'Souvik', ownerMobile: '9831000001', pin: '1234' };

test('first run creates the shop, the counter, the owner and the shop floor', () => {
  const ctx = fresh();
  const s = setupShop(ctx, rid(), input);
  assert.equal(getDevice(ctx).id, s.deviceId);
  assert.equal(get<{ role: string }>(ctx.db, 'SELECT role FROM app_user')!.role, 'owner');
  assert.equal(get<{ value: string }>(ctx.db, "SELECT value FROM settings WHERE key='default_location'")!.value, s.locationId);
});

test('setup runs once', () => {
  const ctx = fresh();
  setupShop(ctx, rid(), input);
  assert.throws(() => setupShop(ctx, rid(), input), { code: 'ALREADY_SETUP' });
});

test('setup checks the GSTIN and its state', () => {
  const ctx = fresh();
  assert.throws(() => setupShop(ctx, rid(), { ...input, gstin: '19AAAAA0000A1Z0' }), { code: 'VALIDATION' });
  assert.throws(() => setupShop(ctx, rid(), { ...input, ownerMobile: '12345' }), { code: 'VALIDATION' });
  assert.throws(() => setupShop(ctx, rid(), { ...input, pin: '12' }), { code: 'VALIDATION' });
});

test('a fresh database gets the starting size sets and colours', () => {
  const db = openDb(':memory:');
  assert.equal(get<{ n: number }>(db, "SELECT count(*) n FROM size WHERE size_set_id='ss-adult'")!.n, 5);
  assert.ok(get<{ n: number }>(db, 'SELECT count(*) n FROM colour')!.n >= 18);
});
