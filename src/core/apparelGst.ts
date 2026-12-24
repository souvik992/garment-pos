// GST on clothing and footwear is chosen PER PIECE by its value (GST 2.0, from 22 Sep 2025):
// up to Rs 2,500 a piece 5%, above it 18%. The rate is chosen after the line discount and the bill discount share,
// because a discount can move a piece below the threshold. Each piece is judged on its own, never the bill total.
//
// OPEN QUESTION (roadmap P0-03, needs a CA): is the threshold tested on the value before tax, and how, when the shop's
// prices include tax? The default basis "taxable-at-low-rate" takes the price without the 5% tax out of an inclusive
// price; "price" compares the inclusive price itself. Both are here so the CA's answer is a setting, not a rewrite.
import { computeInvoice } from './tax.ts';
import type { ComputeOptions, InvoiceComputation, TaxableLineInput } from './tax.ts';

export type SlabBasis = 'taxable-at-low-rate' | 'price';

export interface SlabRule {
  /** Paise per piece. */
  thresholdPaise: number;
  lowBp: number;
  highBp: number;
  basis: SlabBasis;
}

export const APPAREL_SLAB_2025: SlabRule = { thresholdPaise: 250_000, lowBp: 500, highBp: 1800, basis: 'taxable-at-low-rate' };

export type RateRule = { kind: 'fixed'; rateBp: number } | { kind: 'slab'; rule: SlabRule };

export interface ApparelLineInput extends Omit<TaxableLineInput, 'rateBp' | 'cessBp'> {
  rate: RateRule;
}

/**
 * The slab rate for `net` paise over `qtyMilli` (thousandths of a piece). Exact: compared with BigInt cross-multiplication,
 * never by rounding a per-piece value.
 */
export function slabRateBp(net: number, qtyMilli: number, inclusive: boolean, rule: SlabRule): number {
  if (qtyMilli <= 0) throw new RangeError('quantity must be positive');
  // per piece value v = net * 1000 / qtyMilli; test v' <= threshold where v' is the compared value.
  const lhs = BigInt(net) * 1000n;
  const limit = BigInt(rule.thresholdPaise) * BigInt(qtyMilli);
  if (!inclusive || rule.basis === 'price') return lhs <= limit ? rule.lowBp : rule.highBp;
  // taxable at the low rate = v * 10000 / (10000 + low)
  return lhs * 10000n <= limit * BigInt(10000 + rule.lowBp) ? rule.lowBp : rule.highBp;
}

/**
 * computeInvoice with each line's GST rate decided from its own value after discounts. Discounts do not depend on the
 * rate, so the first pass (rate 0) gives every line's value after discount, and the second pass taxes it.
 */
export function computeApparelInvoice(lines: readonly ApparelLineInput[], opts: ComputeOptions): InvoiceComputation & { rates: number[] } {
  const zero = computeInvoice(lines.map((l) => ({ ...l, rateBp: 0, cessBp: 0 })), { ...opts, roundToRupee: false });
  const rates = lines.map((l, i) => {
    if (l.rate.kind === 'fixed') return l.rate.rateBp;
    const c = zero.lines[i]!;
    return slabRateBp(c.gross - c.discount, l.qtyMilli, l.priceIncludesTax, l.rate.rule);
  });
  const out = computeInvoice(lines.map((l, i) => ({ ...l, rateBp: rates[i]!, cessBp: 0 })), opts);
  return { ...out, rates };
}
