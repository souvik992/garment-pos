// Local HTTP API for the billing screens, on 127.0.0.1 only. The request pipeline follows quickPOS (src/http/server.ts,
// commit 3fc05ab): loopback Host headers only (DNS-rebinding defence), an optional launch secret from the desktop app,
// JSON-only writes (forces a CORS preflight that is never approved), a 2 MB body limit, a request id on every change,
// and plain-language errors without stack traces.
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { AppError, all, get } from '../store/db.ts';
import type { Actor, Ctx } from '../services/ctx.ts';
import { authenticate, loginByMobile, logout } from '../services/auth.ts';
import { setupShop } from '../services/setup.ts';
import { adjustStock, createStyle, findByScan, searchStyles, styleGrid, MAX_OPENING_QTY } from '../services/catalog.ts';
import { previewBill, MAX_LINES, MAX_PIECES } from '../services/pricing.ts';
import { assertPerm } from '../services/permissions.ts';
import { addLine, cancelBill, checkPayments, createDraft, discardDraft, finalizeBill, getBill, getDraft, listBills, listOpenDrafts,
  removeLine, setBillDiscount, setCustomer, updateLine } from '../services/bills.ts';
import { createCreditNote, previewReturn, returnable } from '../services/creditNotes.ts';
import { arr, bool, dict, discount, int, nullable, obj, oneOf, opt, override, payment, str } from './validate.ts';
import type { V } from './validate.ts';

interface RC { ctx: Ctx; actor: Actor; params: Record<string, string>; query: URLSearchParams; body: unknown; requestId: string; token: string | undefined }
type Handler = (c: RC) => unknown;
interface Route { method: string; re: RegExp; keys: string[]; auth: boolean; idem: boolean; handler: Handler }

const MAX_BODY = 2_000_000;
const ID = str({ min: 1, max: 64 });
const MONEY = int({ min: 0, max: 100_000_000 });

export function buildRoutes(): Route[] {
  const routes: Route[] = [];
  const add = (method: string, path: string, o: { auth?: boolean; idem?: boolean }, handler: Handler) => {
    const keys: string[] = [];
    const re = new RegExp('^' + path.replace(/:([a-zA-Z]+)/g, (_, k: string) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, auth: o.auth !== false, idem: o.idem ?? method !== 'GET', handler });
  };
  const body = <T>(c: RC, v: V<T>): T => v(c.body, '');

  // ---- before sign-in ----
  const boot = crypto.randomUUID();
  add('GET', '/api/ping', { auth: false }, () => ({ ok: true, boot }));
  add('GET', '/api/setup', { auth: false }, (c) => ({ setUp: Boolean(get(c.ctx.db, 'SELECT 1 FROM outlet LIMIT 1')) }));
  add('POST', '/api/setup', { auth: false }, (c) => {
    const input = body(c, obj({ shopName: str({ max: 80 }), stateCode: str({ max: 2 }), gstin: opt(nullable(str({ max: 15 }))),
      ownerName: str({ max: 60 }), ownerMobile: str({ max: 10 }), pin: str({ max: 6 }) }));
    const s = setupShop(c.ctx, c.requestId, input);
    const session = loginByMobile(c.ctx, input.ownerMobile, input.pin);
    return { ...s, token: session.token, user: session.user };
  });
  add('POST', '/api/login', { auth: false, idem: false }, (c) => {
    const { mobile, pin } = body(c, obj({ mobile: str({ max: 10 }), pin: str({ max: 6 }) }));
    return loginByMobile(c.ctx, mobile, pin);
  });

  // ---- signed in ----
  add('POST', '/api/logout', { idem: false }, (c) => { logout(c.ctx, c.token); return { ok: true }; });
  add('GET', '/api/me', {}, (c) => c.actor);

  add('GET', '/api/size-sets', {}, (c) => {
    assertPerm(c.actor, 'catalog.read');
    const sets = all<{ id: string; name: string }>(c.ctx.db, 'SELECT id, name FROM size_set ORDER BY created_at, name');
    const sizes = all<{ id: string; size_set_id: string; label: string }>(c.ctx.db, 'SELECT id, size_set_id, label FROM size ORDER BY sort_order');
    return sets.map((s) => ({ ...s, sizes: sizes.filter((z) => z.size_set_id === s.id).map(({ id, label }) => ({ id, label })) }));
  });
  add('GET', '/api/colours', {}, (c) => {
    assertPerm(c.actor, 'catalog.read');
    return all(c.ctx.db, 'SELECT id, name, code, hex FROM colour ORDER BY name');
  });

  add('GET', '/api/styles', {}, (c) => searchStyles(c.ctx, c.actor, c.query.get('q') ?? '', Number(c.query.get('limit') ?? 8) || 8));
  add('POST', '/api/styles', {}, (c) => createStyle(c.ctx, c.requestId, c.actor, body(c, obj({
    name: str({ max: 80 }), code: opt(str({ max: 12 })), brand: opt(str({ max: 60 })), category: opt(str({ max: 60 })),
    hsnCode: opt(str({ max: 8 })), season: opt(str({ max: 40 })), fabric: opt(str({ max: 40 })),
    sizeSetId: ID, sizeIds: opt(arr(ID, { max: 40 })), colourIds: arr(ID, { max: 40 }),
    mrp: MONEY, price: opt(MONEY), priceIncludesTax: opt(bool), gstRule: opt(oneOf('apparel_slab', 'fixed')), fixedRateBp: opt(int({ min: 0, max: 10000 })),
    openingStock: opt(dict(int({ min: 0, max: MAX_OPENING_QTY }), { max: 1600 })), barcodes: opt(dict(str({ max: 14 }), { max: 1600 })),
    locationId: opt(ID),
  }))));
  add('GET', '/api/styles/:id/grid', {}, (c) => styleGrid(c.ctx, c.actor, c.params.id!, c.query.get('location') ?? undefined));

  add('GET', '/api/scan/:code', {}, (c) => {
    const hit = findByScan(c.ctx, c.actor, c.params.code!, c.query.get('location') ?? undefined);
    if (!hit) throw new AppError('NOT_FOUND', 'No item has this barcode or code. Check the tag, or search by name.', 404);
    return hit;
  });
  add('POST', '/api/stock/adjust', {}, (c) => adjustStock(c.ctx, c.requestId, c.actor, body(c, obj({
    variantId: ID, qty: int({ min: -MAX_OPENING_QTY, max: MAX_OPENING_QTY }), note: str({ max: 200 }), locationId: opt(ID),
  }))));

  add('POST', '/api/bills/preview', { idem: false }, (c) => previewBill(c.ctx, c.actor, body(c, obj({
    lines: arr(obj({ variantId: ID, qty: int({ min: 1, max: MAX_PIECES }), discount: opt(nullable(discount)) }), { max: MAX_LINES }),
    billDiscount: opt(nullable(discount)), buyerState: opt(nullable(str({ max: 2 }))),
  }))));

  // ---- bills (P1-01) ----
  const PAYMENTS = arr(payment, { max: 6 });
  const RETURN_LINES = arr(obj({ invoiceLineId: ID, qty: int({ min: 1, max: MAX_PIECES }) }), { max: MAX_LINES });
  add('GET', '/api/drafts', {}, (c) => listOpenDrafts(c.ctx, c.actor));
  add('POST', '/api/drafts', {}, (c) => { body(c, obj({})); return createDraft(c.ctx, c.requestId, c.actor); });
  add('GET', '/api/drafts/:id', {}, (c) => getDraft(c.ctx, c.actor, c.params.id!));
  add('POST', '/api/drafts/:id/lines', {}, (c) => addLine(c.ctx, c.requestId, c.actor, {
    draftId: c.params.id!, ...body(c, obj({ code: opt(str({ min: 1, max: 32 })), variantId: opt(ID), qty: opt(int({ min: 1, max: MAX_PIECES })) })),
  }));
  add('PATCH', '/api/drafts/:id/lines/:lineId', {}, (c) => updateLine(c.ctx, c.requestId, c.actor, {
    draftId: c.params.id!, lineId: c.params.lineId!,
    ...body(c, obj({ qty: opt(int({ min: 1, max: MAX_PIECES })), discount: opt(nullable(discount)), variantId: opt(ID) })),
  }));
  add('DELETE', '/api/drafts/:id/lines/:lineId', {}, (c) => removeLine(c.ctx, c.requestId, c.actor, { draftId: c.params.id!, lineId: c.params.lineId! }));
  add('PUT', '/api/drafts/:id/discount', {}, (c) => setBillDiscount(c.ctx, c.requestId, c.actor, {
    draftId: c.params.id!, discount: body(c, obj({ discount: nullable(discount) })).discount,
  }));
  add('PUT', '/api/drafts/:id/customer', {}, (c) => setCustomer(c.ctx, c.requestId, c.actor, {
    draftId: c.params.id!, ...body(c, obj({ mobile: opt(nullable(str({ max: 10 }))), name: opt(nullable(str({ max: 80 }))),
      gstin: opt(nullable(str({ max: 15 }))), state: opt(nullable(str({ max: 2 }))) })),
  }));
  add('POST', '/api/drafts/:id/discard', {}, (c) => { body(c, obj({})); return discardDraft(c.ctx, c.requestId, c.actor, { draftId: c.params.id! }); });
  add('POST', '/api/drafts/:id/payments/check', { idem: false }, (c) => checkPayments(c.ctx, c.actor, c.params.id!, body(c, obj({ payments: PAYMENTS })).payments));
  add('POST', '/api/drafts/:id/finalize', {}, (c) => finalizeBill(c.ctx, c.requestId, c.actor, {
    draftId: c.params.id!, ...body(c, obj({ payments: PAYMENTS, override: opt(nullable(override)) })),
  }));

  add('GET', '/api/bills', {}, (c) => listBills(c.ctx, c.actor, {
    day: c.query.get('day') ?? undefined, q: c.query.get('q') ?? undefined, limit: Number(c.query.get('limit') ?? 50) || 50,
  }));
  add('GET', '/api/bills/:id', {}, (c) => getBill(c.ctx, c.actor, c.params.id!));
  add('POST', '/api/bills/:id/cancel', {}, (c) => cancelBill(c.ctx, c.requestId, c.actor, {
    invoiceId: c.params.id!, ...body(c, obj({ reason: str({ max: 200 }), override: opt(nullable(override)) })),
  }));
  add('GET', '/api/bills/:id/returnable', {}, (c) => returnable(c.ctx, c.actor, c.params.id!));
  add('POST', '/api/bills/:id/returns/preview', { idem: false }, (c) => previewReturn(c.ctx, c.actor, c.params.id!, body(c, obj({ lines: RETURN_LINES })).lines));
  add('POST', '/api/bills/:id/credit-notes', {}, (c) => createCreditNote(c.ctx, c.requestId, c.actor, {
    invoiceId: c.params.id!, ...body(c, obj({ lines: RETURN_LINES, reason: str({ max: 200 }), refunds: PAYMENTS, override: opt(nullable(override)) })),
  }));

  return routes;
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = []; let size = 0;
    req.on('data', (d: Buffer) => {
      size += d.length;
      if (size > MAX_BODY) { reject(new AppError('PAYLOAD_TOO_LARGE', 'Request is too large.', 413)); req.destroy(); return; }
      parts.push(d);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch { reject(new AppError('BAD_JSON', 'Request body is not valid JSON.', 400)); }
    });
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(text);
}

function sameSecret(got: string | string[] | undefined, want: Buffer): boolean {
  if (typeof got !== 'string') return false;
  const g = Buffer.from(got);
  return g.length === want.length && timingSafeEqual(g, want);
}

export interface ServerOptions { /** The desktop app sends this in X-POS-Secret on every request. */ secret?: string }

export function createServer(ctx: Ctx, opts: ServerOptions = {}): http.Server {
  const routes = buildRoutes();
  const secret = opts.secret ? Buffer.from(opts.secret) : null;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const host = (req.headers.host ?? '').replace(/:\d+$/, '');
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) throw new AppError('BAD_HOST', 'Unexpected Host header.', 403);
      if (secret && !sameSecret(req.headers['x-pos-secret'], secret)) throw new AppError('BAD_LAUNCH_SECRET', 'Open the POS from its desktop app.', 403);
      let route: Route | undefined; let params: Record<string, string> = {}; let pathMatched = false;
      for (const r of routes) {
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        pathMatched = true;
        if (r.method !== req.method) continue;
        route = r; params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)]));
        break;
      }
      if (!route) throw new AppError(pathMatched ? 'METHOD_NOT_ALLOWED' : 'NOT_FOUND', pathMatched ? 'Method not allowed.' : 'No such endpoint.', pathMatched ? 405 : 404);
      const mutating = req.method !== 'GET' && req.method !== 'HEAD';
      if (mutating && req.headers['content-length'] !== '0' && !(req.headers['content-type'] ?? '').startsWith('application/json')) {
        throw new AppError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.', 415);
      }
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      const actor = route.auth ? authenticate(ctx, token) : (null as unknown as Actor);
      const raw = mutating ? await readBody(req) : {};
      let requestId = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : '';
      let bodyObj = raw;
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'requestId' in raw) {
        const { requestId: rb, ...rest } = raw as Record<string, unknown>;
        if (typeof rb === 'string') requestId = rb;
        bodyObj = rest;
      }
      if (route.idem && !requestId) throw new AppError('REQUEST_ID_REQUIRED', 'Send an Idempotency-Key header (or requestId in the body) with every change.', 400);
      const out = route.handler({ ctx, actor, params, query: url.searchParams, body: bodyObj, requestId, token });
      send(res, 200, out === undefined ? { ok: true } : out);
    } catch (e) {
      if (e instanceof AppError) return send(res, e.status, { error: { code: e.code, message: e.message, details: e.details } });
      if (e instanceof RangeError) return send(res, 422, { error: { code: 'INVALID_AMOUNT', message: e.message } });
      ctx.logger.error('unhandled error', { message: String((e as Error).message), stack: (e as Error).stack });
      send(res, 500, { error: { code: 'INTERNAL', message: 'Something went wrong. Your data is safe; please try again.' } });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return server;
}

export function listen(server: http.Server, port: number, host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve((server.address() as { port: number }).port));
  });
}
