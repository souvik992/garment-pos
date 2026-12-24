import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createCtx, silentLogger } from '../src/services/ctx.ts';
import type { Ctx } from '../src/services/ctx.ts';
import { createServer, listen } from '../src/http/server.ts';
import { rid } from './helpers.ts';

let ctx: Ctx, server: http.Server, port: number, token = '';

before(async () => {
  ctx = createCtx({ dataDir: '.', dbPath: ':memory:', logger: silentLogger, scryptCost: 1024 });
  server = createServer(ctx);
  port = await listen(server, 0);
});
after(() => new Promise<void>((r) => server.close(() => r())));

interface Res { status: number; body: any }
function call(method: string, path: string, o: { body?: unknown; key?: string | null; auth?: string | null; host?: string; type?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? '' : JSON.stringify(o.body);
    const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}` };
    if (data) { headers['content-type'] = o.type ?? 'application/json'; headers['content-length'] = String(Buffer.byteLength(data)); }
    else if (method !== 'GET') headers['content-length'] = '0';
    const auth = o.auth === undefined ? token : o.auth;
    if (auth) headers.authorization = `Bearer ${auth}`;
    const key = o.key === undefined ? (method === 'GET' ? null : rid('http')) : o.key;
    if (key) headers['idempotency-key'] = key;
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => resolve({ status: res.statusCode!, body: s ? JSON.parse(s) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

const setup = { shopName: 'Sutra Fashions', stateCode: '19', ownerName: 'Souvik', ownerMobile: '9831000001', pin: '1234' };

test('before setup: ping and setup status answer; everything else needs sign-in', async () => {
  assert.equal((await call('GET', '/api/ping', { auth: null })).body.ok, true);
  assert.equal((await call('GET', '/api/setup', { auth: null })).body.setUp, false);
  const r = await call('GET', '/api/me', { auth: null });
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'UNAUTHENTICATED');
});

test('setup creates the shop and signs the owner in', async () => {
  const r = await call('POST', '/api/setup', { body: setup, auth: null });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.token, /^[0-9a-f]{64}$/);
  token = r.body.token;
  assert.equal((await call('GET', '/api/me')).body.role, 'owner');
  assert.equal((await call('POST', '/api/setup', { body: setup, auth: null })).body.error.code, 'ALREADY_SETUP');
});

test('sign-in: right PIN gives a token; a wrong PIN and an unknown number get the same answer', async () => {
  const ok = await call('POST', '/api/login', { body: { mobile: '9831000001', pin: '1234' }, auth: null });
  assert.equal(ok.status, 200);
  const wrong = await call('POST', '/api/login', { body: { mobile: '9831000001', pin: '9999' }, auth: null });
  const unknown = await call('POST', '/api/login', { body: { mobile: '9831999999', pin: '1234' }, auth: null });
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.body, unknown.body);
  const out = await call('POST', '/api/logout', { auth: ok.body.token });
  assert.equal(out.status, 200);
  assert.equal((await call('GET', '/api/me', { auth: ok.body.token })).status, 401);
});

test('five wrong PINs lock the sign-in for a while', async () => {
  ctx.db.exec("INSERT INTO app_user(id, name, mobile, role, pin_hash, created_at, updated_at) SELECT 'u-lock', 'Ravi', '9831000009', 'cashier', pin_hash, 0, 0 FROM app_user LIMIT 1");
  for (let i = 0; i < 5; i++) await call('POST', '/api/login', { body: { mobile: '9831000009', pin: '0000' }, auth: null });
  const r = await call('POST', '/api/login', { body: { mobile: '9831000009', pin: '1234' }, auth: null });
  assert.equal(r.status, 429);
  assert.equal(r.body.error.code, 'LOCKED');
});

let styleId = '', variantM = '', barcodeM = '';

test('size sets and colours are listed', async () => {
  const sets = (await call('GET', '/api/size-sets')).body;
  assert.deepEqual(sets.find((s: any) => s.id === 'ss-adult').sizes.map((z: any) => z.label), ['S', 'M', 'L', 'XL', 'XXL']);
  assert.ok((await call('GET', '/api/colours')).body.some((c: any) => c.code === 'SKY'));
});

test('create a style; replaying the same key returns the same answer', async () => {
  const key = rid('style');
  const input = { name: 'Anarkali set', code: 'ANK', sizeSetId: 'ss-adult', sizeIds: ['sz-a-m', 'sz-a-l'], colourIds: ['c-maroon'], mrp: 329_900, openingStock: { 'c-maroon|sz-a-m': 3 } };
  const a = await call('POST', '/api/styles', { body: input, key });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const b = await call('POST', '/api/styles', { body: input, key });
  assert.deepEqual(a.body, b.body);
  styleId = a.body.styleId;
  const m = a.body.variants.find((v: any) => v.sku === 'ANK-MAR-M');
  variantM = m.id; barcodeM = m.barcode;
});

test('search, scan and the stock grid', async () => {
  assert.equal((await call('GET', '/api/styles?q=anar')).body[0].code, 'ANK');
  const hit = (await call('GET', `/api/scan/${barcodeM}`)).body;
  assert.equal(hit.sku, 'ANK-MAR-M');
  assert.equal(hit.onHand, 3);
  assert.equal((await call('GET', '/api/scan/ank-mar-m')).body.variantId, variantM);
  const miss = await call('GET', '/api/scan/2000000099999');
  assert.equal(miss.status, 404);
  const grid = (await call('GET', `/api/styles/${styleId}/grid`)).body;
  assert.deepEqual(grid.cells, [[3, 0]]);
});

test('bill preview takes prices from the database and picks GST per piece after discounts', async () => {
  const full = (await call('POST', '/api/bills/preview', { body: { lines: [{ variantId: variantM, qty: 1 }] } })).body;
  assert.equal(full.lines[0].rateBp, 1800);
  assert.equal(full.grandTotal, 329_900);
  const off = (await call('POST', '/api/bills/preview', { body: { lines: [{ variantId: variantM, qty: 1, discount: { type: 'percent', value: 2500 } }] } })).body;
  assert.equal(off.lines[0].rateBp, 500);
  const igst = (await call('POST', '/api/bills/preview', { body: { lines: [{ variantId: variantM, qty: 1 }], buyerState: '27' } })).body;
  assert.equal(igst.intraState, false);
  assert.ok(igst.igst > 0 && igst.cgst === 0);
  // a price sent by the screen is not an allowed field
  const r = await call('POST', '/api/bills/preview', { body: { lines: [{ variantId: variantM, qty: 1, price: 100 }] } });
  assert.equal(r.status, 400);
});

test('stock adjust needs a reason and a request id', async () => {
  assert.equal((await call('POST', '/api/stock/adjust', { body: { variantId: variantM, qty: -1, note: 'Damaged' } })).body.onHand, 2);
  assert.equal((await call('POST', '/api/stock/adjust', { body: { variantId: variantM, qty: -1, note: 'x' }, key: null })).body.error.code, 'REQUEST_ID_REQUIRED');
});

test('a bill through the API: open a tab, scan, preview payments, save, list, return a piece', async () => {
  const d = (await call('POST', '/api/drafts', { body: {} })).body;
  assert.ok(d.id);
  const scan = await call('POST', `/api/drafts/${d.id}/lines`, { body: { code: barcodeM } });
  assert.equal(scan.status, 200, JSON.stringify(scan.body));
  assert.equal(scan.body.lines[0].sku, 'ANK-MAR-M');
  const lineId = scan.body.lines[0].id;
  const two = (await call('PATCH', `/api/drafts/${d.id}/lines/${lineId}`, { body: { qty: 2 } })).body;
  assert.equal(two.pieces, 2);
  const disc = (await call('PUT', `/api/drafts/${d.id}/discount`, { body: { discount: { type: 'percent', value: 500 } } })).body;
  assert.equal(disc.needsApproval, false);
  const total = disc.grandTotal;
  const chk = (await call('POST', `/api/drafts/${d.id}/payments/check`, { body: { payments: [{ mode: 'CASH', amount: total, tendered: total + 10_000 }] } })).body;
  assert.deepEqual([chk.ok, chk.changeDue], [true, 10_000]);
  assert.equal((await call('POST', `/api/drafts/${d.id}/finalize`, { body: { payments: [{ mode: 'CASH', amount: total, price: 1 }] } })).status, 400);
  const key = rid('fin');
  const fin = await call('POST', `/api/drafts/${d.id}/finalize`, { body: { payments: [{ mode: 'CASH', amount: total, tendered: total + 10_000 }] }, key });
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  assert.match(fin.body.invoice.invoiceNo, /^A1\/\d{2}-\d{2}\/000001$/);
  assert.equal(fin.body.changeDue, 10_000);
  assert.deepEqual((await call('POST', `/api/drafts/${d.id}/finalize`, { body: { payments: [{ mode: 'CASH', amount: total, tendered: total + 10_000 }] }, key })).body, fin.body);
  assert.equal((await call('GET', '/api/drafts')).body.length, 0);
  const id = fin.body.invoice.id;
  assert.equal((await call('GET', '/api/bills')).body[0].id, id);
  assert.equal((await call('GET', `/api/bills/${id}`)).body.lines[0].qty, 2);
  const ret = (await call('GET', `/api/bills/${id}/returnable`)).body.lines[0];
  const pv = (await call('POST', `/api/bills/${id}/returns/preview`, { body: { lines: [{ invoiceLineId: ret.invoiceLineId, qty: 1 }] } })).body;
  const cn = await call('POST', `/api/bills/${id}/credit-notes`, { body: { lines: [{ invoiceLineId: ret.invoiceLineId, qty: 1 }], reason: 'Too long', refunds: [{ mode: 'CASH', amount: pv.total }] } });
  assert.equal(cn.status, 200, JSON.stringify(cn.body));
  assert.equal(cn.body.invoice.docType, 'CREDIT_NOTE');
  assert.equal((await call('DELETE', `/api/drafts/${d.id}/lines/${lineId}`)).body.error.code, 'ALREADY_BILLED');
});

test('requests are refused: other Host, form posts, bad JSON, unknown fields, unknown paths', async () => {
  assert.equal((await call('GET', '/api/ping', { host: 'evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/stock/adjust', { body: { variantId: variantM, qty: 1, note: 'x' }, type: 'text/plain' })).status, 415);
  assert.equal((await call('POST', '/api/styles', { body: { name: 'X', extra: 1 } })).body.error.code, 'VALIDATION');
  assert.equal((await call('GET', '/api/nothing')).status, 404);
  assert.equal((await call('DELETE', '/api/ping')).status, 405);
  const bad = await new Promise<number>((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/login', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': '5' } },
      (res) => { res.resume(); resolve(res.statusCode!); });
    req.end('{bad}');
  });
  assert.equal(bad, 400);
});

test('a launch secret, when set, is required on every request', async () => {
  const s = createServer(ctx, { secret: 'launch-secret-123' });
  const p = await listen(s, 0);
  const status = (h: Record<string, string>) => new Promise<number>((resolve) => {
    http.get({ host: '127.0.0.1', port: p, path: '/api/ping', headers: { host: `127.0.0.1:${p}`, ...h } }, (res) => { res.resume(); resolve(res.statusCode!); });
  });
  assert.equal(await status({}), 403);
  assert.equal(await status({ 'x-pos-secret': 'wrong' }), 403);
  assert.equal(await status({ 'x-pos-secret': 'launch-secret-123' }), 200);
  await new Promise<void>((r) => s.close(() => r()));
});
