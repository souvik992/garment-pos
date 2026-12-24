import { startBackend } from './app.ts';

const port = process.env.POS_PORT ? Number(process.env.POS_PORT) : undefined;
const b = await startBackend({ port });
console.log(`Garment POS backend on http://127.0.0.1:${b.port} (data: ${b.ctx.dataDir})`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { void b.stop().then(() => process.exit(0)); });
