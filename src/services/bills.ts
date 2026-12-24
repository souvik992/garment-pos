// Bills on the counter (P1-01). A draft is one bill tab: the cashier scans pieces in, changes quantities and sizes,
// gives discounts and adds the customer. Every change is a command with a request id and returns the whole bill,
// priced from the catalogue (pricing.ts). Saving ("finalize") is one transaction: discount approval, payments, the
// next gapless bill number, the invoice with its lines and payments, and a `sale` stock move per line.
// Ported from quickPOS (src/services/invoices.ts and invoiceStore.ts, commit 3fc05ab) for variants and per-piece GST.
import { all, get, run, AppError } from '../store/db.ts';
import { istDay } from '../core/numbering.ts';
import { checkInvariants } from '../core/tax.ts';
import type { DiscountSpec } from '../core/discount.ts';
import { gstinProblem } from '../core/gstin.ts';
import { runCommand } from './commands.ts';
import { audit } from './audit.ts';
import { assertPerm, can } from './permissions.ts';
import { requireApproval, validMobileFormat } from './auth.ts';
import type { Override } from './auth.ts';
import { getDevice } from './ctx.ts';
import type { Actor, Ctx } from './ctx.ts';
import { defaultLocation, findByScan } from './catalog.ts';
import { MAX_LINES, MAX_PIECES, priceBill, sellableVariant, validDiscount } from './pricing.ts';
import type { PricedBill } from './pricing.ts';
import { allocateNumber, insertInvoice, loadInvoice, validatePayments } from './invoiceStore.ts';
import type { PaymentInput } from './invoiceStore.ts';

export const MAX_OPEN_DRAFTS = 9;

interface DraftRow {
  id: string; device_id: string; status: string; customer_mobile: string | null; customer_name: string | null;
  buyer_gstin: string | null; buyer_state: string | null; bill_discount_type: string | null; bill_discount_value: number | null;
  created_by: string; created_at: number; updated_at: number;
}
interface DraftLineRow { id: string; line_no: number; variant_id: string; qty: number; discount_type: string | null; discount_value: number | null }

const specOf = (type: string | null, value: number | null): DiscountSpec | null =>
  type === null || value === null ? null : ({ type, value } as DiscountSpec);

export const setting = (ctx: Ctx, key: string, fallback: string): string =>
  get<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', key)?.value ?? fallback;

function draftRow(ctx: Ctx, id: string): DraftRow {
  const d = get<DraftRow>(ctx.db, 'SELECT * FROM bill_draft WHERE id = ?', id);
  if (!d) throw new AppError('NOT_FOUND', 'This bill is no longer open.', 404);
  return d;
}
function openDraft(ctx: Ctx, id: string): DraftRow {
  const d = draftRow(ctx, id);
  if (d.status === 'billed') throw new AppError('ALREADY_BILLED', 'This bill has already been saved.', 409);
  if (d.status !== 'open') throw new AppError('NOT_FOUND', 'This bill is no longer open.', 404);
  return d;
}
const draftLines = (ctx: Ctx, id: string) =>
  all<DraftLineRow>(ctx.db, 'SELECT id, line_no, variant_id, qty, discount_type, discount_value FROM bill_draft_line WHERE draft_id = ? ORDER BY line_no', id);
const touch = (ctx: Ctx, id: string) => run(ctx.db, 'UPDATE bill_draft SET updated_at = ? WHERE id = ?', ctx.clock.now(), id);

/** discountTotal / grossTotal in basis points, compared exactly. */
export function overDiscountLimit(p: { grossTotal: number; discountTotal: number }, limitBp: number): boolean {
  return BigInt(p.discountTotal) * 10000n > BigInt(limitBp) * BigInt(p.grossTotal);
}
const discountPercentBp = (p: { grossTotal: number; discountTotal: number }) =>
  p.grossTotal === 0 ? 0 : Number((BigInt(p.discountTotal) * 10000n) / BigInt(p.grossTotal));

function onHand(ctx: Ctx, variantId: string, locationId: string): number {
  return get<{ q: number | null }>(ctx.db, 'SELECT sum(qty) q FROM stock_move WHERE variant_id = ? AND location_id = ?', variantId, locationId)?.q ?? 0;
}

function priceDraft(ctx: Ctx, d: DraftRow, lines: DraftLineRow[]): PricedBill {
  return priceBill(ctx, {
    lines: lines.map((l) => ({ variantId: l.variant_id, qty: l.qty, discount: specOf(l.discount_type, l.discount_value) })),
    billDiscount: specOf(d.bill_discount_type, d.bill_discount_value),
    buyerState: d.buyer_state,
  });
}

/**
 * The open bill as the screen shows it: lines with prices and GST, totals, stock shortfalls, approval needed.
 * Edits are strict (a discount bigger than the bill is refused). Reading is not: if a price fell after a discount was
 * given, the bill is still shown, without the discounts that no longer fit, and `problem` says what to fix.
 */
export function draftView(ctx: Ctx, id: string, strict = false) {
  const d = draftRow(ctx, id);
  const rows = draftLines(ctx, id);
  let problem: string | null = null;
  let p: PricedBill;
  try {
    p = priceDraft(ctx, d, rows);
  } catch (e) {
    if (strict || !(e instanceof AppError && e.code === 'DISCOUNT_TOO_BIG')) throw e;
    problem = `${e.message} Change the discount before saving.`;
    p = priceDraft(ctx, { ...d, bill_discount_type: null, bill_discount_value: null }, rows.map((l) => ({ ...l, discount_type: null, discount_value: null })));
  }
  const loc = defaultLocation(ctx);
  const limitBp = Number(setting(ctx, 'cashier_discount_limit_bp', '1000'));
  const pieces = new Map<string, number>(); // the same variant can be on two lines
  for (const l of rows) pieces.set(l.variant_id, (pieces.get(l.variant_id) ?? 0) + l.qty);
  return {
    id: d.id, status: d.status, createdAt: d.created_at, updatedAt: d.updated_at,
    customer: { mobile: d.customer_mobile, name: d.customer_name, gstin: d.buyer_gstin, state: d.buyer_state },
    billDiscount: specOf(d.bill_discount_type, d.bill_discount_value),
    lines: p.lines.map((l, i) => ({ id: rows[i]!.id, lineNo: rows[i]!.line_no, ...l, onHand: onHand(ctx, l.variantId, loc) })),
    pieces: rows.reduce((s, l) => s + l.qty, 0),
    intraState: p.intraState, placeOfSupply: p.placeOfSupply,
    grossTotal: p.grossTotal, discountTotal: p.discountTotal, taxableTotal: p.taxableTotal,
    cgst: p.cgst, sgst: p.sgst, igst: p.igst, roundOff: p.roundOff, grandTotal: p.grandTotal,
    discountPercentBp: discountPercentBp(p),
    problem,
    /** More discount than a cashier may give alone: saving needs a manager's PIN (unless a manager is signed in). */
    needsApproval: overDiscountLimit(p, limitBp),
    shortages: [...pieces].map(([variantId, qty]) => ({ variantId, qty, onHand: onHand(ctx, variantId, loc) }))
      .filter((s) => s.onHand < s.qty).map((s) => ({ ...s, sku: p.lines.find((l) => l.variantId === s.variantId)!.sku })),
  };
}
export type DraftView = ReturnType<typeof draftView>;

export function getDraft(ctx: Ctx, actor: Actor, id: string): DraftView {
  assertPerm(actor, 'bill.read');
  return draftView(ctx, id);
}

export function listOpenDrafts(ctx: Ctx, actor: Actor) {
  assertPerm(actor, 'bill.read');
  return all<{ id: string; created_at: number; customer_name: string | null; customer_mobile: string | null; pieces: number | null }>(ctx.db,
    `SELECT d.id, d.created_at, d.customer_name, d.customer_mobile, (SELECT sum(qty) FROM bill_draft_line WHERE draft_id = d.id) pieces
       FROM bill_draft d WHERE d.status = 'open' ORDER BY d.created_at`)
    .map((r, i) => ({ id: r.id, tab: i + 1, createdAt: r.created_at, customerName: r.customer_name, customerMobile: r.customer_mobile, pieces: r.pieces ?? 0 }));
}

/** Draft commands log only the draft id; a replay returns the bill as it is now. */
function draftCmd(ctx: Ctx, requestId: string, name: string, actor: Actor, fn: () => string): DraftView {
  return runCommand(ctx, requestId, name, actor, () => draftView(ctx, fn(), true), {
    compact: (v) => ({ draftId: v.id }),
    expand: (st) => draftView(ctx, (st as { draftId: string }).draftId),
  });
}

export function createDraft(ctx: Ctx, requestId: string, actor: Actor): DraftView {
  assertPerm(actor, 'bill.write');
  return draftCmd(ctx, requestId, 'bill.draft.create', actor, () => {
    const open = get<{ n: number }>(ctx.db, "SELECT count(*) n FROM bill_draft WHERE status = 'open'")!.n;
    if (open >= MAX_OPEN_DRAFTS) throw new AppError('TOO_MANY_BILLS', `Up to ${MAX_OPEN_DRAFTS} bills can be open at once. Save or close one first.`, 409);
    const id = ctx.ids.next();
    const now = ctx.clock.now();
    run(ctx.db, 'INSERT INTO bill_draft(id, device_id, created_by, created_at, updated_at) VALUES (?,?,?,?,?)', id, getDevice(ctx).id, actor.userId, now, now);
    return id;
  });
}

export interface AddLineInput { draftId: string; code?: string; variantId?: string; qty?: number }

/** Scan or pick a piece. The same piece scanned again adds to its line (unless that line has its own discount). */
export function addLine(ctx: Ctx, requestId: string, actor: Actor, input: AddLineInput): DraftView {
  assertPerm(actor, 'bill.write');
  const qty = input.qty ?? 1;
  if (!Number.isSafeInteger(qty) || qty < 1 || qty > MAX_PIECES) throw new AppError('VALIDATION', `The quantity is 1 to ${MAX_PIECES} pieces.`, 400);
  if (!input.code === !input.variantId) throw new AppError('VALIDATION', 'Scan a barcode or choose an item.', 400);
  return draftCmd(ctx, requestId, 'bill.line.add', actor, () => {
    openDraft(ctx, input.draftId);
    let variantId = input.variantId;
    if (input.code) {
      const hit = findByScan(ctx, actor, input.code);
      if (!hit) throw new AppError('NOT_FOUND', 'No item has this barcode or code. Check the tag, or search by name.', 404);
      variantId = hit.variantId;
    }
    sellableVariant(ctx, variantId!);
    const lines = draftLines(ctx, input.draftId);
    const same = lines.find((l) => l.variant_id === variantId && l.discount_type === null);
    if (same) {
      if (same.qty + qty > MAX_PIECES) throw new AppError('VALIDATION', `A line can have up to ${MAX_PIECES} pieces.`, 400);
      run(ctx.db, 'UPDATE bill_draft_line SET qty = qty + ? WHERE id = ?', qty, same.id);
    } else {
      if (lines.length >= MAX_LINES) throw new AppError('VALIDATION', `A bill can have up to ${MAX_LINES} lines.`, 400);
      const no = (lines.at(-1)?.line_no ?? 0) + 1;
      run(ctx.db, 'INSERT INTO bill_draft_line(id, draft_id, line_no, variant_id, qty, created_at) VALUES (?,?,?,?,?,?)',
        ctx.ids.next(), input.draftId, no, variantId!, qty, ctx.clock.now());
    }
    touch(ctx, input.draftId);
    return input.draftId;
  });
}

export interface UpdateLineInput {
  draftId: string; lineId: string; qty?: number;
  /** null removes the line's discount. */
  discount?: DiscountSpec | null;
  /** Another size or colour of the same style (F6). */
  variantId?: string;
}

export function updateLine(ctx: Ctx, requestId: string, actor: Actor, input: UpdateLineInput): DraftView {
  assertPerm(actor, 'bill.write');
  return draftCmd(ctx, requestId, 'bill.line.update', actor, () => {
    openDraft(ctx, input.draftId);
    const line = draftLines(ctx, input.draftId).find((l) => l.id === input.lineId);
    if (!line) throw new AppError('NOT_FOUND', 'This line is no longer on the bill.', 404);
    if (input.qty !== undefined) {
      if (!Number.isSafeInteger(input.qty) || input.qty < 1 || input.qty > MAX_PIECES) throw new AppError('VALIDATION', `The quantity is 1 to ${MAX_PIECES} pieces.`, 400);
      run(ctx.db, 'UPDATE bill_draft_line SET qty = ? WHERE id = ?', input.qty, line.id);
    }
    if (input.discount !== undefined) {
      const d = validDiscount(input.discount, 'Item discount');
      run(ctx.db, 'UPDATE bill_draft_line SET discount_type = ?, discount_value = ? WHERE id = ?', d?.type ?? null, d?.value ?? null, line.id);
    }
    if (input.variantId !== undefined && input.variantId !== line.variant_id) {
      const from = sellableVariant(ctx, line.variant_id);
      const to = sellableVariant(ctx, input.variantId);
      if (to.style_id !== from.style_id) throw new AppError('VALIDATION', 'Choose another size or colour of the same item, or scan the new item.', 400);
      run(ctx.db, 'UPDATE bill_draft_line SET variant_id = ? WHERE id = ?', to.id, line.id);
    }
    touch(ctx, input.draftId);
    return input.draftId;
  });
}

export function removeLine(ctx: Ctx, requestId: string, actor: Actor, input: { draftId: string; lineId: string }): DraftView {
  assertPerm(actor, 'bill.write');
  return draftCmd(ctx, requestId, 'bill.line.remove', actor, () => {
    openDraft(ctx, input.draftId);
    const r = run(ctx.db, 'DELETE FROM bill_draft_line WHERE id = ? AND draft_id = ?', input.lineId, input.draftId);
    if (Number(r.changes) !== 1) throw new AppError('NOT_FOUND', 'This line is no longer on the bill.', 404);
    touch(ctx, input.draftId);
    return input.draftId;
  });
}

export function setBillDiscount(ctx: Ctx, requestId: string, actor: Actor, input: { draftId: string; discount: DiscountSpec | null }): DraftView {
  assertPerm(actor, 'bill.write');
  return draftCmd(ctx, requestId, 'bill.discount.set', actor, () => {
    openDraft(ctx, input.draftId);
    const d = validDiscount(input.discount, 'Bill discount');
    run(ctx.db, 'UPDATE bill_draft SET bill_discount_type = ?, bill_discount_value = ? WHERE id = ?', d?.type ?? null, d?.value ?? null, input.draftId);
    touch(ctx, input.draftId);
    return input.draftId;
  });
}

export interface CustomerInput { draftId: string; mobile?: string | null; name?: string | null; gstin?: string | null; state?: string | null }

/** The customer on the bill. A GSTIN makes it a B2B bill and sets the buyer's state from its first two digits. */
export function setCustomer(ctx: Ctx, requestId: string, actor: Actor, input: CustomerInput): DraftView {
  assertPerm(actor, 'bill.write');
  const mobile = input.mobile?.trim() || null;
  if (mobile && !validMobileFormat(mobile)) throw new AppError('VALIDATION', 'Enter a 10-digit mobile number.', 400, { fields: { mobile: '10 digits.' } });
  const name = input.name?.trim().replace(/\s+/g, ' ') || null;
  if (name && name.length > 80) throw new AppError('VALIDATION', 'Keep the name under 80 characters.', 400, { fields: { name: 'Too long.' } });
  const gstin = input.gstin?.trim().toUpperCase() || null;
  if (gstin) {
    const p = gstinProblem(gstin);
    if (p) throw new AppError('VALIDATION', p, 400, { fields: { gstin: p } });
  }
  let state = input.state?.trim() || null;
  if (state && !/^\d{2}$/.test(state)) throw new AppError('VALIDATION', 'The state is a 2-digit state code.', 400, { fields: { state: 'Two digits.' } });
  if (gstin) {
    if (state && state !== gstin.slice(0, 2)) throw new AppError('VALIDATION', 'The state does not match the GSTIN.', 400, { fields: { state: 'Does not match the GSTIN.' } });
    state = gstin.slice(0, 2);
  }
  return draftCmd(ctx, requestId, 'bill.customer.set', actor, () => {
    openDraft(ctx, input.draftId);
    run(ctx.db, 'UPDATE bill_draft SET customer_mobile = ?, customer_name = ?, buyer_gstin = ?, buyer_state = ? WHERE id = ?', mobile, name, gstin, state, input.draftId);
    touch(ctx, input.draftId);
    return input.draftId;
  });
}

export function discardDraft(ctx: Ctx, requestId: string, actor: Actor, input: { draftId: string }): { id: string; status: 'discarded' } {
  assertPerm(actor, 'bill.write');
  return runCommand(ctx, requestId, 'bill.draft.discard', actor, () => {
    const d = openDraft(ctx, input.draftId);
    const n = draftLines(ctx, d.id).length;
    run(ctx.db, "UPDATE bill_draft SET status = 'discarded', updated_at = ? WHERE id = ?", ctx.clock.now(), d.id);
    if (n > 0) audit(ctx, actor.userId, 'bill.draft.discard', 'bill_draft', d.id, { lines: n });
    return { id: d.id, status: 'discarded' as const };
  });
}

/** What is left to pay and the change, for the payment panel. Writes nothing; the screen never adds money itself. */
export function checkPayments(ctx: Ctx, actor: Actor, draftId: string, payments: PaymentInput[]) {
  assertPerm(actor, 'bill.read');
  const total = draftView(ctx, draftId).grandTotal;
  let paid = 0, changeDue = 0;
  for (const p of payments) {
    if (Number.isSafeInteger(p.amount) && p.amount > 0) paid += p.amount;
    if (p.mode === 'CASH' && typeof p.tendered === 'number' && Number.isSafeInteger(p.tendered) && p.tendered > p.amount) changeDue += p.tendered - p.amount;
  }
  const remaining = total - paid;
  let message: string | null = null;
  if (total > 0 && payments.length === 0) message = 'Add a payment.';
  else if (remaining < 0) message = 'The payments are more than the bill. Reduce one of them.';
  else {
    try { validatePayments(payments, total); } catch (e) {
      if (!(e instanceof AppError && e.code === 'PAYMENT_MISMATCH' && remaining > 0)) message = e instanceof AppError ? e.message : 'Check the payments.';
    }
  }
  return { total, paid, remaining, changeDue, ok: message === null && remaining === 0, message };
}

export interface FinalizeInput { draftId: string; payments: PaymentInput[]; override?: Override | null }

export function finalizeBill(ctx: Ctx, requestId: string, actor: Actor, input: FinalizeInput) {
  assertPerm(actor, 'bill.write');
  return runCommand(ctx, requestId, 'bill.finalize', actor, () => {
    const d = openDraft(ctx, input.draftId);
    const rows = draftLines(ctx, d.id);
    if (rows.length === 0) throw new AppError('EMPTY_BILL', 'Scan at least one item.', 422);
    const p = priceDraft(ctx, d, rows);
    const bad = checkInvariants({ ...p, cess: 0, lines: p.lines.map((l, i) => ({ id: String(i), qtyMilli: l.qty * 1000, unitPrice: l.unitPrice, gross: l.gross, discount: l.discount, taxable: l.taxable, rateBp: l.rateBp, cgst: l.cgst, sgst: l.sgst, igst: l.igst, cess: 0, lineTotal: l.total })) });
    if (bad.length) throw new AppError('INTERNAL_TOTALS', 'The bill totals failed a self-check. Nothing was saved; please try again.', 500, { problem: bad[0] });

    // Discount over the cashier's limit: a manager signed in, or a manager's PIN with this request.
    const limitBp = Number(setting(ctx, 'cashier_discount_limit_bp', '1000'));
    let approvedBy: string | null = null;
    if (overDiscountLimit(p, limitBp)) {
      approvedBy = can(actor.role, 'discount.over_limit') ? actor.userId : requireApproval(ctx, actor, 'discount.over_limit', input.override);
      audit(ctx, actor.userId, 'discount.approved', 'bill_draft', d.id, { discountPercentBp: discountPercentBp(p), approver: approvedBy });
    }

    const loc = defaultLocation(ctx);
    const need = new Map<string, number>();
    for (const l of p.lines) need.set(l.variantId, (need.get(l.variantId) ?? 0) + l.qty);
    const shortages = [...need].map(([variantId, qty]) => ({ variantId, qty, onHand: onHand(ctx, variantId, loc) })).filter((s) => s.onHand < s.qty)
      .map((s) => ({ ...s, sku: p.lines.find((l) => l.variantId === s.variantId)!.sku }));
    if (shortages.length && setting(ctx, 'block_oversell', '0') === '1') {
      throw new AppError('OUT_OF_STOCK', `Not enough stock of ${shortages.map((s) => s.sku).join(', ')}. Count the stock, or ask the owner to allow selling below zero.`, 409, { shortages });
    }

    const pays = validatePayments(input.payments, p.grandTotal);
    const now = ctx.clock.now();
    const device = getDevice(ctx);
    const num = allocateNumber(ctx, device.id, 'TAX_INVOICE', now);
    const invoiceId = ctx.ids.next();
    insertInvoice(ctx, {
      id: invoiceId, draftId: d.id, deviceId: device.id, locationId: loc, docType: 'TAX_INVOICE', seriesId: num.seriesId, seqNo: num.seqNo,
      invoiceNo: num.invoiceNo, issuedAt: now, businessDate: istDay(now), customerMobile: d.customer_mobile, customerName: d.customer_name,
      buyerGstin: d.buyer_gstin, placeOfSupply: p.placeOfSupply, grossTotal: p.grossTotal, discountTotal: p.discountTotal, taxableTotal: p.taxableTotal,
      cgst: p.cgst, sgst: p.sgst, igst: p.igst, roundOff: p.roundOff, grandTotal: p.grandTotal, originalInvoiceId: null, reason: null,
      createdBy: actor.userId, approvedBy,
    }, p.lines.map((l, i) => ({
      id: ctx.ids.next(), lineNo: i + 1, variantId: l.variantId, sourceLineId: null, sku: l.sku, name: l.name, colour: l.colour, size: l.size,
      hsnCode: l.hsnCode, qty: l.qty, mrp: l.mrp, unitPrice: l.unitPrice, priceIncludesTax: l.priceIncludesTax,
      gross: l.gross, discount: l.discount, taxable: l.taxable, rateBp: l.rateBp, cgst: l.cgst, sgst: l.sgst, igst: l.igst, lineTotal: l.total,
    })), pays.map((x) => ({ id: ctx.ids.next(), mode: x.mode, amount: x.amount, tendered: x.tendered ?? null, reference: x.reference ?? null, createdAt: now })));

    for (const l of p.lines) {
      run(ctx.db, "INSERT INTO stock_move(id, variant_id, location_id, qty, reason, ref_type, ref_id, user_id, created_at) VALUES (?,?,?,?,'sale','invoice',?,?,?)",
        ctx.ids.next(), l.variantId, loc, -l.qty, invoiceId, actor.userId, now);
    }
    run(ctx.db, "UPDATE bill_draft SET status = 'billed', updated_at = ? WHERE id = ?", now, d.id);
    audit(ctx, actor.userId, 'bill.finalize', 'invoice', invoiceId, { invoiceNo: num.invoiceNo, total: p.grandTotal, approver: approvedBy });
    const changeDue = pays.reduce((s, x) => s + (x.mode === 'CASH' && x.tendered ? x.tendered - x.amount : 0), 0);
    return { ...loadInvoice(ctx, invoiceId), changeDue, shortages };
  }, {
    compact: (r) => ({ invoiceId: r.invoice.id, changeDue: r.changeDue, shortages: r.shortages }),
    expand: (st) => {
      const s = st as { invoiceId: string; changeDue: number; shortages: Array<{ variantId: string; qty: number; onHand: number; sku: string }> };
      return { ...loadInvoice(ctx, s.invoiceId), changeDue: s.changeDue, shortages: s.shortages };
    },
  });
}

/** Same-day cancellation by a manager: the bill stays on record as CANCELLED and its pieces go back into stock. */
export function cancelBill(ctx: Ctx, requestId: string, actor: Actor, input: { invoiceId: string; reason: string; override?: Override | null }) {
  const reason = input.reason?.trim() ?? '';
  if (!reason || reason.length > 200) throw new AppError('VALIDATION', 'Say why the bill is cancelled (up to 200 characters).', 400, { fields: { reason: 'Required.' } });
  return runCommand(ctx, requestId, 'bill.cancel', actor, () => {
    const approver = requireApproval(ctx, actor, 'bill.cancel', input.override);
    const iv = get<{ id: string; doc_type: string; status: string; business_date: string; invoice_no: string; location_id: string }>(ctx.db,
      'SELECT id, doc_type, status, business_date, invoice_no, location_id FROM invoice WHERE id = ?', input.invoiceId);
    if (!iv) throw new AppError('NOT_FOUND', 'Bill not found.', 404);
    if (iv.doc_type !== 'TAX_INVOICE') throw new AppError('VALIDATION', 'Only a bill can be cancelled. A credit note stays as it is.', 409);
    if (iv.status === 'CANCELLED') throw new AppError('ALREADY_CANCELLED', 'This bill is already cancelled.', 409);
    const now = ctx.clock.now();
    if (istDay(now) !== iv.business_date) throw new AppError('USE_CREDIT_NOTE', 'Only today’s bills can be cancelled. Take the pieces back with a credit note instead.', 409);
    if (get(ctx.db, "SELECT 1 FROM invoice WHERE original_invoice_id = ? AND status = 'ISSUED'", iv.id)) {
      throw new AppError('HAS_CREDIT_NOTES', 'Pieces from this bill were already returned, so it cannot be cancelled.', 409);
    }
    run(ctx.db, "UPDATE invoice SET status = 'CANCELLED', cancel_reason = ?, cancelled_at = ?, cancelled_by = ? WHERE id = ? AND status = 'ISSUED'", reason, now, approver, iv.id);
    for (const l of all<{ variant_id: string; qty: number }>(ctx.db, 'SELECT variant_id, qty FROM invoice_line WHERE invoice_id = ?', iv.id)) {
      run(ctx.db, "INSERT INTO stock_move(id, variant_id, location_id, qty, reason, ref_type, ref_id, note, user_id, created_at) VALUES (?,?,?,?,'sale_return','invoice_cancel',?,?,?,?)",
        ctx.ids.next(), l.variant_id, iv.location_id, l.qty, iv.id, 'Bill cancelled', approver, now);
    }
    audit(ctx, actor.userId, 'bill.cancel', 'invoice', iv.id, { invoiceNo: iv.invoice_no, reason, approver });
    return loadInvoice(ctx, iv.id);
  }, { compact: (r) => ({ invoiceId: r.invoice.id }), expand: (st) => loadInvoice(ctx, (st as { invoiceId: string }).invoiceId) });
}

export function getBill(ctx: Ctx, actor: Actor, id: string) {
  assertPerm(actor, 'bill.read');
  return loadInvoice(ctx, id);
}

export interface BillFilter { day?: string; q?: string; limit?: number }

/** Bills and credit notes, newest first: by day, or by bill number or customer mobile. */
export function listBills(ctx: Ctx, actor: Actor, f: BillFilter = {}) {
  assertPerm(actor, 'bill.read');
  const where: string[] = []; const args: Array<string | number> = [];
  if (f.day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.day)) throw new AppError('VALIDATION', 'The day is YYYY-MM-DD.', 400);
    where.push('business_date = ?'); args.push(f.day);
  }
  const q = f.q?.trim();
  if (q) { where.push('(invoice_no LIKE ? OR customer_mobile = ?)'); args.push(`%${q.replace(/[%_\\]/g, '')}%`, q); }
  const limit = Math.min(Math.max(Math.trunc(f.limit ?? 50) || 50, 1), 200);
  return all(ctx.db, `SELECT id, doc_type docType, invoice_no invoiceNo, issued_at issuedAt, business_date businessDate, customer_name customerName,
      customer_mobile customerMobile, grand_total grandTotal, status, original_invoice_id originalInvoiceId
    FROM invoice ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY issued_at DESC, seq_no DESC LIMIT ?`, ...args, limit);
}
