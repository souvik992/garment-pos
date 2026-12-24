// What a bill would come to, before it is saved: prices and GST rules come from the database (never from the screen),
// and each line's GST rate is chosen per piece after discounts. The billing screen calls this on every change; P1-01
// finalizes the same computation inside the bill transaction.
import { get, AppError } from '../store/db.ts';
import { computeApparelInvoice } from '../core/apparelGst.ts';
import type { ApparelLineInput } from '../core/apparelGst.ts';
import type { DiscountSpec } from '../core/discount.ts';
import { rateRuleOf } from './catalog.ts';
import { assertPerm } from './permissions.ts';
import type { Actor, Ctx } from './ctx.ts';

export const MAX_LINES = 200;
export const MAX_PIECES = 1000;

export interface PreviewInput {
  lines: Array<{ variantId: string; qty: number; discount?: DiscountSpec | null }>;
  billDiscount?: DiscountSpec | null;
  /** The buyer's state code; another state than the shop's makes the bill IGST. */
  buyerState?: string | null;
}

export function previewBill(ctx: Ctx, actor: Actor, input: PreviewInput) {
  assertPerm(actor, 'bill.read');
  if (input.lines.length > MAX_LINES) throw new AppError('VALIDATION', `A bill can have up to ${MAX_LINES} lines.`, 400);
  const shopState = get<{ state_code: string }>(ctx.db, 'SELECT state_code FROM outlet LIMIT 1')?.state_code;
  if (!shopState) throw new AppError('NOT_SETUP', 'This shop has not been set up yet.', 409);
  const rows = input.lines.map((l, i) => {
    if (!Number.isSafeInteger(l.qty) || l.qty < 1 || l.qty > MAX_PIECES) throw new AppError('VALIDATION', `Line ${i + 1}: the quantity is 1 to ${MAX_PIECES} pieces.`, 400);
    const v = get<{ id: string; sku: string; name: string; colour: string; size: string; hsn: string | null; price: number; mrp: number; pit: number; gst_rule: string; fixed_rate_bp: number | null }>(ctx.db,
      `SELECT v.id, v.sku, s.name, c.name colour, z.label size, s.hsn_code hsn, v.price, v.mrp, s.price_includes_tax pit, s.gst_rule, s.fixed_rate_bp
       FROM variant v JOIN style s ON s.id = v.style_id JOIN colour c ON c.id = v.colour_id JOIN size z ON z.id = v.size_id
       WHERE v.id = ? AND v.active = 1 AND s.active = 1`, l.variantId);
    if (!v) throw new AppError('NOT_FOUND', `Line ${i + 1}: this item is no longer sold.`, 404);
    return v;
  });
  const lines: ApparelLineInput[] = rows.map((v, i) => ({
    id: String(i), qtyMilli: input.lines[i]!.qty * 1000, unitPrice: v.price, discount: input.lines[i]!.discount ?? null,
    priceIncludesTax: v.pit === 1, rate: rateRuleOf(v),
  }));
  const intraState = !input.buyerState || input.buyerState === shopState;
  const c = computeApparelInvoice(lines, { billDiscount: input.billDiscount ?? null, intraState, roundToRupee: true });
  return {
    intraState,
    lines: c.lines.map((l, i) => ({
      variantId: rows[i]!.id, sku: rows[i]!.sku, name: rows[i]!.name, colour: rows[i]!.colour, size: rows[i]!.size, hsnCode: rows[i]!.hsn,
      qty: input.lines[i]!.qty, mrp: rows[i]!.mrp, unitPrice: l.unitPrice, gross: l.gross, discount: l.discount, taxable: l.taxable,
      rateBp: c.rates[i]!, cgst: l.cgst, sgst: l.sgst, igst: l.igst, total: l.lineTotal,
    })),
    grossTotal: c.grossTotal, discountTotal: c.discountTotal, taxableTotal: c.taxableTotal,
    cgst: c.cgst, sgst: c.sgst, igst: c.igst, roundOff: c.roundOff, grandTotal: c.grandTotal,
  };
}
