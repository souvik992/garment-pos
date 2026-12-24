// Credit notes: pieces brought back from an earlier bill, refunded, and put back into stock (`sale_return`).
// Each returned line keeps the GST rate it was sold at (GST 2.0: the rate was fixed by the piece's value on the bill).
// Amounts are scaled from the original line; the last return of a line takes exactly what is left, so repeated part
// returns never drift by a paisa, and the return that completes the bill also returns its round-off.
// Ported from quickPOS (src/services/invoices.ts computeCredit, commit 3fc05ab). Exchanges and store-credit vouchers
// come in P1-03.
import { all, get, run, AppError } from '../store/db.ts';
import { istDay } from '../core/numbering.ts';
import { mulDivRound, sum } from '../core/money.ts';
import { runCommand } from './commands.ts';
import { audit } from './audit.ts';
import { assertPerm } from './permissions.ts';
import { requireApproval } from './auth.ts';
import type { Override } from './auth.ts';
import type { Actor, Ctx } from './ctx.ts';
import { allocateNumber, insertInvoice, loadInvoice, validatePayments } from './invoiceStore.ts';
import type { LineRecord, PaymentInput } from './invoiceStore.ts';

export interface ReturnLine { invoiceLineId: string; qty: number }

const FIELDS = ['gross', 'discount', 'taxable', 'cgst', 'sgst', 'igst'] as const;
type Amounts = Record<(typeof FIELDS)[number], number>;
interface OrigLine extends Amounts {
  id: string; line_no: number; variant_id: string; sku: string; name: string; colour: string; size: string; hsn_code: string | null;
  qty: number; mrp: number; unit_price: number; price_includes_tax: number; rate_bp: number; line_total: number;
}
interface Orig { id: string; device_id: string; location_id: string; round_off: number; invoice_no: string; customer_mobile: string | null; customer_name: string | null; buyer_gstin: string | null; place_of_supply: string }

function issuedBill(ctx: Ctx, invoiceId: string): Orig {
  const o = get<Orig & { doc_type: string; status: string }>(ctx.db,
    'SELECT id, device_id, location_id, round_off, invoice_no, customer_mobile, customer_name, buyer_gstin, place_of_supply, doc_type, status FROM invoice WHERE id = ?', invoiceId);
  if (!o) throw new AppError('NOT_FOUND', 'Bill not found.', 404);
  if (o.doc_type !== 'TAX_INVOICE') throw new AppError('VALIDATION', 'Pieces can only be returned against a bill, not a credit note.', 409);
  if (o.status !== 'ISSUED') throw new AppError('BILL_CANCELLED', 'This bill was cancelled, so nothing on it can be returned.', 409);
  return o;
}

function priorReturns(ctx: Ctx, invoiceId: string): Map<string, Amounts & { qty: number }> {
  const rows = all<Amounts & { sid: string; qty: number }>(ctx.db, `
    SELECT il.source_line_id sid, sum(il.qty) qty, sum(il.gross) gross, sum(il.discount) discount, sum(il.taxable) taxable,
           sum(il.cgst) cgst, sum(il.sgst) sgst, sum(il.igst) igst
      FROM invoice_line il JOIN invoice i ON i.id = il.invoice_id
     WHERE i.original_invoice_id = ? AND i.doc_type = 'CREDIT_NOTE' AND i.status = 'ISSUED' GROUP BY il.source_line_id`, invoiceId);
  return new Map(rows.map((r) => [r.sid, r]));
}

function computeReturn(ctx: Ctx, orig: Orig, lines: ReturnLine[]) {
  if (!Array.isArray(lines) || lines.length === 0) throw new AppError('VALIDATION', 'Choose at least one piece to return.', 400);
  const origLines = all<OrigLine>(ctx.db, 'SELECT * FROM invoice_line WHERE invoice_id = ? ORDER BY line_no', orig.id);
  const prior = priorReturns(ctx, orig.id);
  const priorRoundOff = get<{ r: number | null }>(ctx.db, "SELECT sum(round_off) r FROM invoice WHERE original_invoice_id = ? AND status = 'ISSUED'", orig.id)?.r ?? 0;
  const want = new Map<string, number>();
  for (const l of lines) {
    if (want.has(l.invoiceLineId)) throw new AppError('VALIDATION', 'A line appears twice.', 400);
    if (!Number.isSafeInteger(l.qty) || l.qty < 1) throw new AppError('VALIDATION', 'Return at least one piece of each line chosen.', 400);
    want.set(l.invoiceLineId, l.qty);
  }
  const items: Array<{ ol: OrigLine; qty: number; amt: Amounts; lineTotal: number }> = [];
  for (const ol of origLines) {
    const q = want.get(ol.id);
    if (q === undefined) continue;
    const p = prior.get(ol.id);
    const left = ol.qty - (p?.qty ?? 0);
    if (q > left) throw new AppError('RETURN_TOO_MANY', `Only ${left} of ${ol.sku} can still be returned from this bill.`, 422, { invoiceLineId: ol.id, left });
    const amt = {} as Amounts;
    for (const f of FIELDS) {
      amt[f] = q === left ? ol[f] - (p?.[f] ?? 0) : mulDivRound(ol[f], q, ol.qty);
      if (amt[f] < 0) throw new AppError('INTERNAL_TOTALS', 'A return amount went below zero. Nothing was saved.', 500);
    }
    items.push({ ol, qty: q, amt, lineTotal: amt.taxable + amt.cgst + amt.sgst + amt.igst });
  }
  if (items.length !== want.size) throw new AppError('VALIDATION', 'Some of those lines are not on this bill.', 400);
  const complete = origLines.every((ol) => (prior.get(ol.id)?.qty ?? 0) + (want.get(ol.id) ?? 0) === ol.qty);
  const roundOff = complete ? orig.round_off - priorRoundOff : 0;
  const total = sum(items.map((x) => x.lineTotal)) + roundOff;
  if (total <= 0) throw new AppError('VALIDATION', 'The refund must be more than ₹0.', 422);
  return { items, roundOff, total };
}

/** What can still be returned from a bill, line by line. */
export function returnable(ctx: Ctx, actor: Actor, invoiceId: string) {
  assertPerm(actor, 'bill.read');
  const orig = issuedBill(ctx, invoiceId);
  const prior = priorReturns(ctx, orig.id);
  return {
    invoiceId: orig.id, invoiceNo: orig.invoice_no,
    lines: all<OrigLine>(ctx.db, 'SELECT * FROM invoice_line WHERE invoice_id = ? ORDER BY line_no', orig.id).map((l) => ({
      invoiceLineId: l.id, sku: l.sku, name: l.name, colour: l.colour, size: l.size, rateBp: l.rate_bp,
      sold: l.qty, returned: prior.get(l.id)?.qty ?? 0, left: l.qty - (prior.get(l.id)?.qty ?? 0), lineTotal: l.line_total,
    })),
  };
}

/** The refund, worked out exactly as the credit note will be. Writes nothing. */
export function previewReturn(ctx: Ctx, actor: Actor, invoiceId: string, lines: ReturnLine[]) {
  assertPerm(actor, 'bill.read');
  const c = computeReturn(ctx, issuedBill(ctx, invoiceId), lines);
  return { lines: c.items.map((x) => ({ invoiceLineId: x.ol.id, sku: x.ol.sku, qty: x.qty, rateBp: x.ol.rate_bp, amount: x.lineTotal })), roundOff: c.roundOff, total: c.total };
}

export interface CreditNoteInput { invoiceId: string; lines: ReturnLine[]; reason: string; refunds: PaymentInput[]; override?: Override | null }

export function createCreditNote(ctx: Ctx, requestId: string, actor: Actor, input: CreditNoteInput) {
  const reason = input.reason?.trim() ?? '';
  if (!reason || reason.length > 200) throw new AppError('VALIDATION', 'Say why the pieces came back (up to 200 characters).', 400, { fields: { reason: 'Required.' } });
  return runCommand(ctx, requestId, 'creditnote.create', actor, () => {
    const approver = requireApproval(ctx, actor, 'creditnote.create', input.override);
    const orig = issuedBill(ctx, input.invoiceId);
    const c = computeReturn(ctx, orig, input.lines);
    const refunds = validatePayments(input.refunds, c.total);
    if (refunds.some((r) => r.tendered !== undefined && r.tendered !== null)) throw new AppError('VALIDATION', 'A refund has no amount tendered.', 400);
    const now = ctx.clock.now();
    const num = allocateNumber(ctx, orig.device_id, 'CREDIT_NOTE', now);
    const id = ctx.ids.next();
    const lrecs: LineRecord[] = c.items.map((it, i) => ({
      id: ctx.ids.next(), lineNo: i + 1, variantId: it.ol.variant_id, sourceLineId: it.ol.id, sku: it.ol.sku, name: it.ol.name,
      colour: it.ol.colour, size: it.ol.size, hsnCode: it.ol.hsn_code, qty: it.qty, mrp: it.ol.mrp, unitPrice: it.ol.unit_price,
      priceIncludesTax: it.ol.price_includes_tax === 1, ...it.amt, rateBp: it.ol.rate_bp, lineTotal: it.lineTotal,
    }));
    insertInvoice(ctx, {
      id, draftId: null, deviceId: orig.device_id, locationId: orig.location_id, docType: 'CREDIT_NOTE', seriesId: num.seriesId, seqNo: num.seqNo,
      invoiceNo: num.invoiceNo, issuedAt: now, businessDate: istDay(now), customerMobile: orig.customer_mobile, customerName: orig.customer_name,
      buyerGstin: orig.buyer_gstin, placeOfSupply: orig.place_of_supply,
      grossTotal: sum(lrecs.map((l) => l.gross)), discountTotal: sum(lrecs.map((l) => l.discount)), taxableTotal: sum(lrecs.map((l) => l.taxable)),
      cgst: sum(lrecs.map((l) => l.cgst)), sgst: sum(lrecs.map((l) => l.sgst)), igst: sum(lrecs.map((l) => l.igst)),
      roundOff: c.roundOff, grandTotal: c.total, originalInvoiceId: orig.id, reason, createdBy: actor.userId, approvedBy: approver,
    }, lrecs, refunds.map((r) => ({ id: ctx.ids.next(), mode: r.mode, amount: r.amount, tendered: null, reference: r.reference ?? null, createdAt: now })));
    for (const l of lrecs) {
      run(ctx.db, "INSERT INTO stock_move(id, variant_id, location_id, qty, reason, ref_type, ref_id, user_id, created_at) VALUES (?,?,?,?,'sale_return','credit_note',?,?,?)",
        ctx.ids.next(), l.variantId, orig.location_id, l.qty, id, actor.userId, now);
    }
    audit(ctx, actor.userId, 'creditnote.create', 'invoice', id, { against: orig.invoice_no, creditNoteNo: num.invoiceNo, total: c.total, reason, approver });
    return loadInvoice(ctx, id);
  }, { compact: (r) => ({ invoiceId: r.invoice.id }), expand: (st) => loadInvoice(ctx, (st as { invoiceId: string }).invoiceId) });
}
