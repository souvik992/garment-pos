// Writing and reading invoices and credit notes. Ported from quickPOS (src/services/invoiceStore.ts, commit 3fc05ab).
import { all, get, run, AppError } from '../store/db.ts';
import { financialYear, formatDocNo } from '../core/numbering.ts';
import type { Ctx } from './ctx.ts';

export const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'OTHER'] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];
export interface PaymentInput { mode: string; amount: number; tendered?: number | null; reference?: string | null }
export const MAX_PAYMENTS = 6;

/** Payments must add up exactly to the total. Cash may be tendered above its amount (the change). */
export function validatePayments(ps: PaymentInput[], total: number): Array<PaymentInput & { mode: PaymentMode }> {
  if (!Array.isArray(ps)) throw new AppError('VALIDATION', 'Payments must be a list.', 400);
  if (total === 0) {
    if (ps.length) throw new AppError('PAYMENT_MISMATCH', 'A bill of ₹0 takes no payment.', 422);
    return [];
  }
  if (ps.length === 0) throw new AppError('PAYMENT_REQUIRED', 'Add a payment.', 422);
  if (ps.length > MAX_PAYMENTS) throw new AppError('VALIDATION', `Up to ${MAX_PAYMENTS} payments on one bill.`, 400);
  let paid = 0;
  for (const p of ps) {
    if (!(PAYMENT_MODES as readonly string[]).includes(p.mode)) throw new AppError('VALIDATION', `Choose cash, UPI, card or other (not "${String(p.mode).slice(0, 10)}").`, 400);
    if (!Number.isSafeInteger(p.amount) || p.amount <= 0) throw new AppError('VALIDATION', 'Each payment is an amount above ₹0.', 400);
    if (p.tendered !== undefined && p.tendered !== null) {
      if (p.mode !== 'CASH') throw new AppError('VALIDATION', 'Only cash has an amount tendered.', 400);
      if (!Number.isSafeInteger(p.tendered) || p.tendered < p.amount) throw new AppError('CASH_TENDERED_TOO_LOW', 'The cash given is less than the cash amount.', 422);
    }
    if (p.reference !== undefined && p.reference !== null && (typeof p.reference !== 'string' || p.reference.length > 60)) {
      throw new AppError('VALIDATION', 'A payment reference is up to 60 characters.', 400);
    }
    paid += p.amount;
  }
  if (paid !== total) throw new AppError('PAYMENT_MISMATCH', 'The payments must add up to the bill total.', 422, { expected: total, got: paid });
  return ps as Array<PaymentInput & { mode: PaymentMode }>;
}

export type DocType = 'TAX_INVOICE' | 'CREDIT_NOTE';

export interface InvoiceRecord {
  id: string; draftId: string | null; deviceId: string; locationId: string; docType: DocType; seriesId: string; seqNo: number;
  invoiceNo: string; issuedAt: number; businessDate: string; customerMobile: string | null; customerName: string | null;
  buyerGstin: string | null; placeOfSupply: string; grossTotal: number; discountTotal: number; taxableTotal: number;
  cgst: number; sgst: number; igst: number; roundOff: number; grandTotal: number; originalInvoiceId: string | null;
  reason: string | null; createdBy: string; approvedBy: string | null;
}
export interface LineRecord {
  id: string; lineNo: number; variantId: string; sourceLineId: string | null; sku: string; name: string; colour: string; size: string;
  hsnCode: string | null; qty: number; mrp: number; unitPrice: number; priceIncludesTax: boolean;
  gross: number; discount: number; taxable: number; rateBp: number; cgst: number; sgst: number; igst: number; lineTotal: number;
}
export interface PaymentRecord { id: string; mode: string; amount: number; tendered: number | null; reference: string | null; createdAt: number }

export function insertInvoice(ctx: Ctx, v: InvoiceRecord, lines: LineRecord[], payments: PaymentRecord[]): void {
  run(ctx.db, `INSERT INTO invoice(id, draft_id, device_id, location_id, doc_type, series_id, seq_no, invoice_no, issued_at, business_date,
      customer_mobile, customer_name, buyer_gstin, place_of_supply, gross_total, discount_total, taxable_total, cgst, sgst, igst,
      round_off, grand_total, original_invoice_id, reason, created_by, approved_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    v.id, v.draftId, v.deviceId, v.locationId, v.docType, v.seriesId, v.seqNo, v.invoiceNo, v.issuedAt, v.businessDate,
    v.customerMobile, v.customerName, v.buyerGstin, v.placeOfSupply, v.grossTotal, v.discountTotal, v.taxableTotal, v.cgst, v.sgst, v.igst,
    v.roundOff, v.grandTotal, v.originalInvoiceId, v.reason, v.createdBy, v.approvedBy);
  for (const l of lines) {
    run(ctx.db, `INSERT INTO invoice_line(id, invoice_id, line_no, variant_id, source_line_id, sku, name, colour, size, hsn_code, qty, mrp, unit_price,
        price_includes_tax, gross, discount, taxable, rate_bp, cgst, sgst, igst, line_total) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      l.id, v.id, l.lineNo, l.variantId, l.sourceLineId, l.sku, l.name, l.colour, l.size, l.hsnCode, l.qty, l.mrp, l.unitPrice,
      l.priceIncludesTax ? 1 : 0, l.gross, l.discount, l.taxable, l.rateBp, l.cgst, l.sgst, l.igst, l.lineTotal);
  }
  for (const p of payments) {
    run(ctx.db, 'INSERT INTO payment(id, invoice_id, mode, amount, tendered, reference, created_at) VALUES (?,?,?,?,?,?,?)',
      p.id, v.id, p.mode, p.amount, p.tendered, p.reference, p.createdAt);
  }
}

/**
 * Gapless numbering: taken inside the same transaction as the invoice insert, so a rollback gives the number back and a
 * crash can never leave a gap or a duplicate. Bills A1/26-27/000001, credit notes A1C/26-27/000001.
 */
export function allocateNumber(ctx: Ctx, deviceId: string, docType: DocType, now: number) {
  const fy = financialYear(now);
  let series = get<{ id: string; prefix: string; next_no: number }>(ctx.db, 'SELECT id, prefix, next_no FROM invoice_series WHERE device_id = ? AND doc_type = ? AND fy = ?', deviceId, docType, fy);
  if (!series) {
    const dev = get<{ series_prefix: string }>(ctx.db, 'SELECT series_prefix FROM device WHERE id = ?', deviceId)!;
    const id = ctx.ids.next();
    const prefix = docType === 'CREDIT_NOTE' ? `${dev.series_prefix}C` : dev.series_prefix;
    run(ctx.db, 'INSERT INTO invoice_series(id, device_id, doc_type, fy, prefix, next_no) VALUES (?,?,?,?,?,1)', id, deviceId, docType, fy, prefix);
    series = { id, prefix, next_no: 1 };
  }
  const seq = series.next_no;
  const r = run(ctx.db, 'UPDATE invoice_series SET next_no = next_no + 1 WHERE id = ? AND next_no = ?', series.id, seq);
  if (Number(r.changes) !== 1) throw new AppError('NUMBERING_CONFLICT', 'Two bills took the same number. Nothing was saved; please try again.', 409);
  return { seriesId: series.id, seqNo: seq, invoiceNo: formatDocNo(series.prefix, fy, seq) };
}

export interface InvoiceLineView {
  id: string; lineNo: number; variantId: string; sourceLineId: string | null; sku: string; name: string; colour: string; size: string;
  hsnCode: string | null; qty: number; mrp: number; unitPrice: number; priceIncludesTax: boolean; gross: number; discount: number;
  taxable: number; rateBp: number; cgst: number; sgst: number; igst: number; lineTotal: number;
}

/** A saved bill or credit note with its lines and payments, in the API's shape. */
export function loadInvoice(ctx: Ctx, id: string) {
  const r = get<Record<string, string | number | null>>(ctx.db, 'SELECT * FROM invoice WHERE id = ?', id);
  if (!r) throw new AppError('NOT_FOUND', 'Bill not found.', 404);
  const invoice = {
    id: r.id as string, docType: r.doc_type as DocType, invoiceNo: r.invoice_no as string, issuedAt: r.issued_at as number,
    businessDate: r.business_date as string, status: r.status as 'ISSUED' | 'CANCELLED', locationId: r.location_id as string,
    customerMobile: r.customer_mobile as string | null, customerName: r.customer_name as string | null, buyerGstin: r.buyer_gstin as string | null,
    placeOfSupply: r.place_of_supply as string, grossTotal: r.gross_total as number, discountTotal: r.discount_total as number,
    taxableTotal: r.taxable_total as number, cgst: r.cgst as number, sgst: r.sgst as number, igst: r.igst as number,
    roundOff: r.round_off as number, grandTotal: r.grand_total as number, originalInvoiceId: r.original_invoice_id as string | null,
    reason: r.reason as string | null, createdBy: r.created_by as string, approvedBy: r.approved_by as string | null,
    cancelReason: r.cancel_reason as string | null, cancelledAt: r.cancelled_at as number | null, cancelledBy: r.cancelled_by as string | null,
  };
  const lines = all<Omit<InvoiceLineView, 'priceIncludesTax'> & { priceIncludesTax: number }>(ctx.db, `SELECT id, line_no lineNo, variant_id variantId, source_line_id sourceLineId, sku, name, colour, size, hsn_code hsnCode,
      qty, mrp, unit_price unitPrice, price_includes_tax = 1 priceIncludesTax, gross, discount, taxable, rate_bp rateBp, cgst, sgst, igst, line_total lineTotal
    FROM invoice_line WHERE invoice_id = ? ORDER BY line_no`, id).map((l): InvoiceLineView => ({ ...l, priceIncludesTax: l.priceIncludesTax === 1 }));
  const payments = all<{ id: string; mode: PaymentMode; amount: number; tendered: number | null; reference: string | null }>(ctx.db, 'SELECT id, mode, amount, tendered, reference FROM payment WHERE invoice_id = ? ORDER BY created_at, rowid', id);
  return { invoice, lines, payments };
}
