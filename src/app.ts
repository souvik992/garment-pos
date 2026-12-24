// Starts the backend: opens the database (running migrations), then the local API. Used by `npm start` and, later,
// the desktop app.
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createCtx } from './services/ctx.ts';
import type { Ctx, CtxOptions } from './services/ctx.ts';
import { createServer, listen } from './http/server.ts';
import { quickCheck } from './store/db.ts';
import type http from 'node:http';

export interface Backend { ctx: Ctx; server: http.Server; port: number; stop(): Promise<void> }

export const DEFAULT_PORT = 4810;
export const defaultDataDir = () => process.env.POS_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'GarmentPOS');

export async function startBackend(o: Partial<CtxOptions> & { port?: number; secret?: string } = {}): Promise<Backend> {
  const ctx = createCtx({ dataDir: o.dataDir ?? defaultDataDir(), ...o });
  const check = quickCheck(ctx.db);
  if (!check.ok) {
    ctx.db.close();
    throw new Error(`The database is damaged (${check.messages.slice(0, 3).join('; ')}). Restore a backup before billing.`);
  }
  const server = createServer(ctx, { secret: o.secret });
  const port = await listen(server, o.port ?? DEFAULT_PORT);
  return {
    ctx, server, port,
    stop: () => new Promise((resolve) => server.close(() => { ctx.db.close(); resolve(); })),
  };
}
