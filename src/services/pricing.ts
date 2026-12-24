// What a bill comes to: prices and GST rules come from the database (never from the screen), and each line's GST rate
// is chosen per piece after discounts. One function, priceBill, serves the preview, the open bill on the counter and
// the saved invoice, so the screen can never show a different total from the one that is saved.
import { get, AppError } from '../store/db.ts';
import { computeApparelInvoice } from '../core/apparelGst.ts';
import type { ApparelLineInput } from '../core/apparelGst.ts';
import type { DiscountSpec } from '../core/discount.ts';
import { rateRuleOf } from './catalog.ts';
import { assertPerm } from './permissions.ts';
import type { Actor, Ctx } from './ctx.ts';

export const MAX_LINES = 200;
export const MAX_PIECES = 1000;

export interface PriceLineInput { variantId: string; qty: number; discount?: DiscountSpec | null }
export interface PreviewInput {
  lines: PriceLineInput[];
  billDiscount?: DiscountSpec | null;
  /** The buyer's state code; another state than the shop's makes the bill IGST. */
  buyerState?: string | null;
}

export interface VariantRow {
  id: string; sku: string; name: string; colour: string; size: string; hsn: string | null; price: number; mrp: number;
  pit: number; gst_rule: string; fixed_rate_bp: number | null; style_id: string;
}

export interface PricedLine {
  variantId: string; styleId: string; sku: string; name: string; colour: string; size: string; hsnCode: string | null;
  qty: number; mrp: number; unitPrice: number; priceIncludesTax: boolean; lineDiscount: DiscountSpec | null;
  gross: number; discount: number; taxable: number; rateBp: number; cgst: number; sgst: number; igst: number; total: number;
}
export interface PricedBill {
  intraState: boolean; placeOfSupply: string; lines: PricedLine[];
  grossTotal: number; discountTotal: number; taxableTotal: number; cgst: number; sgst: number; igst: number;
  roundOff: number; grandTotal: number;
}

export function shopState(ctx: Ctx): string {
  const s = get<{ state_code: string }>(ctx.db, 'SELECT state_code FROM outlet LIMIT 1')?.state_code;
  if (!s) throw new AppError('NOT_SETUP', 'This shop has not been set up yet.', 409);
  return s;
}

export function validDiscount(d: DiscountSpec | null | undefined, what: string): DiscountSpec | null {
  if (d === undefined || d === null) return null;
  if ((d.type !== 'amount' && d.type !== 'percent') || !Number.isSafeInteger(d.value) || d.value < 0) {
    throw new AppError('VALIDATION', `${what}: enter an amount or a percentage.`, 400);
  }
  if (d.type === 'percent' && d.value > 10000) throw new AppError('VALIDATION', `${what}: a discount cannot be more than 100%.`, 400);
  return d.value === 0 ? null : d;
}

const VARIANT_SQL = `SELECT v.id, v.sku, s.name, c.name colour, z.label size, s.hsn_code hsn, v.price, v.mrp, s.price_includes_tax pit,
    s.gst_rule, s.fixed_rate_bp, s.id style_id
  FROM variant v JOIN style s ON s.id = v.style_id JOIN colour c ON c.id = v.colour_id JOIN size z ON z.id = v.size_id
  WHERE v.id = ? AND v.active = 1 AND s.active = 1`;

export function sellableVariant(ctx: Ctx, variantId: string, where = 'This item'): VariantRow {
  const v = get<VariantRow>(ctx.db, VARIANT_SQL, variantId);
  if (!v) throw new AppError('NOT_FOUND', `${where} is no longer sold.`, 404);
  return v;
}

const EMPTY = { grossTotal: 0, discountTotal: 0, taxableTotal: 0, cgst: 0, sgst: 0, igst: 0, roundOff: 0, grandTotal: 0 };

/** No permission check: callers check (preview, draft view, finalize). */
export function priceBill(ctx: Ctx, input: PreviewInput): PricedBill {
  if (input.lines.length > MAX_LINES) throw new AppError('VALIDATION', `A bill can have up to ${MAX_LINES} lines.`, 400);
  const home = shopState(ctx);
  const buyer = input.buyerState ?? null;
  if (buyer !== null && !/^\d{2}$/.test(buyer)) throw new AppError('VALIDATION', 'The buyer’s state is a 2-digit state code.', 400);
  const intraState = buyer === null || buyer === home;
  const placeOfSupply = buyer ?? home;
  const billDiscount = validDiscount(input.billDiscount, 'Bill discount');
  const rows = input.lines.map((l, i) => {
    if (!Number.isSafeInteger(l.qty) || l.qty < 1 || l.qty > MAX_PIECES) throw new AppError('VALIDATION', `Line ${i + 1}: the quantity is 1 to ${MAX_PIECES} pieces.`, 400);
    return sellableVariant(ctx, l.variantId, `Line ${i + 1}: this item`);
  });
  const discounts = input.lines.map((l, i) => validDiscount(l.discount, `Line ${i + 1}`));
  if (rows.length === 0) return { intraState, placeOfSupply, lines: [], ...EMPTY };
  rows.forEach((v, i) => {
    const d = discounts[i];
    if (d?.type === 'amount' && d.value > v.price * input.lines[i]!.qty) {
      throw new AppError('DISCOUNT_TOO_BIG', `Line ${i + 1}: the discount is more than the line (${v.sku}).`, 422);
    }
  });
  const lines: ApparelLineInput[] = rows.map((v, i) => ({
    id: String(i), qtyMilli: input.lines[i]!.qty * 1000, unitPrice: v.price, discount: discounts[i], priceIncludesTax: v.pit === 1, rate: rateRuleOf(v),
  }));
  let c;
  try {
    c = computeApparelInvoice(lines, { billDiscount, intraState, roundToRupee: true });
  } catch (e) {
    if (e instanceof RangeError) throw new AppError('DISCOUNT_TOO_BIG', 'The bill discount is more than the bill.', 422);
    throw e;
  }
  return {
    intraState, placeOfSupply,
    lines: c.lines.map((l, i) => {
      const v = rows[i]!;
      return {
        variantId: v.id, styleId: v.style_id, sku: v.sku, name: v.name, colour: v.colour, size: v.size, hsnCode: v.hsn,
        qty: input.lines[i]!.qty, mrp: v.mrp, unitPrice: l.unitPrice, priceIncludesTax: v.pit === 1, lineDiscount: discounts[i] ?? null,
        gross: l.gross, discount: l.discount, taxable: l.taxable, rateBp: c.rates[i]!, cgst: l.cgst, sgst: l.sgst, igst: l.igst, total: l.lineTotal,
      };
    }),
    grossTotal: c.grossTotal, discountTotal: c.discountTotal, taxableTotal: c.taxableTotal,
    cgst: c.cgst, sgst: c.sgst, igst: c.igst, roundOff: c.roundOff, grandTotal: c.grandTotal,
  };
}

export function previewBill(ctx: Ctx, actor: Actor, input: PreviewInput) {
  assertPerm(actor, 'bill.read');
  const p = priceBill(ctx, input);
  return { ...p, lines: p.lines.map(({ styleId: _s, priceIncludesTax: _p, lineDiscount: _d, ...l }) => l) };
}
