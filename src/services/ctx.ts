// Copied from quickPOS (pos-backend src/services/ctx.ts, commit 3fc05ab) and trimmed: no counters on the shop network yet.
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createIdGenerator } from '../core/ids.ts';
import type { Clock, IdGenerator, Rng } from '../core/ids.ts';
import { openDb, get, AppError } from '../store/db.ts';

export type Role = 'owner' | 'manager' | 'cashier';
export interface Actor { userId: string; role: Role; name: string }
export interface Session extends Actor { token: string; lastSeen: number; savedAt: number }
export interface Logger { info(msg: string, meta?: unknown): void; warn(msg: string, meta?: unknown): void; error(msg: string, meta?: unknown): void }

export interface Ctx {
  db: DatabaseSync;
  dbPath: string;
  dataDir: string;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
  events: EventEmitter;
  sessions: Map<string, Session>;
  scryptCost: number;
  deviceCache: { id: string; outletId: string } | null;
}

export const consoleLogger: Logger = {
  info: (m, meta) => console.log(JSON.stringify({ level: 'info', m, meta })),
  warn: (m, meta) => console.warn(JSON.stringify({ level: 'warn', m, meta })),
  error: (m, meta) => console.error(JSON.stringify({ level: 'error', m, meta })),
};
export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export interface CtxOptions {
  dataDir: string;
  dbPath?: string;
  clock?: Clock;
  rng?: Rng;
  logger?: Logger;
  scryptCost?: number;
}

export function createCtx(o: CtxOptions): Ctx {
  const dbPath = o.dbPath ?? join(o.dataDir, 'apparel.db');
  if (dbPath !== ':memory:') mkdirSync(o.dataDir, { recursive: true });
  const clock = o.clock ?? { now: () => Date.now() };
  const rng: Rng = o.rng ?? ((n) => new Uint8Array(randomBytes(n)));
  return {
    db: openDb(dbPath, { now: () => clock.now() }),
    dbPath,
    dataDir: o.dataDir,
    clock,
    ids: createIdGenerator(clock, rng),
    logger: o.logger ?? consoleLogger,
    events: new EventEmitter(),
    sessions: new Map(),
    scryptCost: o.scryptCost ?? 16384,
    deviceCache: null,
  };
}

export function getDevice(ctx: Ctx): { id: string; outletId: string } {
  if (ctx.deviceCache) return ctx.deviceCache;
  const d = get<{ id: string; outlet_id: string }>(ctx.db, "SELECT id, outlet_id FROM device WHERE kind = 'master' ORDER BY created_at LIMIT 1");
  if (!d) throw new AppError('NOT_SETUP', 'This shop has not been set up yet.', 409);
  ctx.deviceCache = { id: d.id, outletId: d.outlet_id };
  return ctx.deviceCache;
}
