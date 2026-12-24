import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APPAREL_SLAB_2025, computeApparelInvoice, slabRateBp } from '../src/core/apparelGst.ts';
import type { ApparelLineInput } from '../src/core/apparelGst.ts';
import { checkInvariants } from '../src/core/tax.ts';

const R = APPAREL_SLAB_2025;
const slab = { kind: 'slab', rule: R } as const;
const line = (id: string, rupees: number, pieces = 1, discount?: ApparelLineInput['discount']): ApparelLineInput =>
  ({ id, qtyMilli: pieces * 1000, unitPrice: rupees * 100, discount, priceIncludesTax: true, rate: slab });
const opts = { intraState: true, roundToRupee: true };

test('inclusive price: 5% up to Rs 2,625 (Rs 2,500 before 5% tax), 18% above', () => {
  assert.equal(slabRateBp(262_500, 1000, true, R), 500);
  assert.equal(slabRateBp(262_501, 1000, true, R), 1800);
  assert.equal(slabRateBp(149_900, 1000, true, R), 500);
  assert.equal(slabRateBp(680_000, 1000, true, R), 1800);
});

test('prices without tax compare the price itself', () => {
  assert.equal(slabRateBp(250_000, 1000, false, R), 500);
  assert.equal(slabRateBp(250_001, 1000, false, R), 1800);
});

test('the "price" basis compares the inclusive price with Rs 2,500', () => {
  const p = { ...R, basis: 'price' as const };
  assert.equal(slabRateBp(250_000, 1000, true, p), 500);
  assert.equal(slabRateBp(262_500, 1000, true, p), 1800);
});

test('the rate is per piece, never per line or per bill', () => {
  // 4 polos at Rs 899 make Rs 3,596 on one line: each piece is still under the threshold.
  assert.equal(slabRateBp(359_600, 4000, true, R), 500);
  const c = computeApparelInvoice([line('a', 899, 4), line('b', 1499, 3)], opts);
  assert.deepEqual(c.rates, [500, 500]);
});

test('a line discount can move a piece from 18% to 5%', () => {
  const full = computeApparelInvoice([line('a', 3299)], opts);
  assert.deepEqual(full.rates, [1800]);
  const off25 = computeApparelInvoice([line('a', 3299, 1, { type: 'percent', value: 2500 })], opts);
  assert.deepEqual(off25.rates, [500]);
});

test('a bill discount share also counts, line by line', () => {
  const lines = [line('kurta', 1499), line('anarkali', 3299, 1, { type: 'amount', value: 66_000 }), line('polo', 899, 2)];
  assert.deepEqual(computeApparelInvoice(lines, opts).rates, [500, 1800, 500]);
  const c = computeApparelInvoice(lines, { ...opts, billDiscount: { type: 'percent', value: 1000 } });
  assert.deepEqual(c.rates, [500, 500, 500]);
  assert.deepEqual(checkInvariants(c), []);
});

test('a fixed-rate style ignores the slab', () => {
  const c = computeApparelInvoice([{ ...line('belt', 3000), rate: { kind: 'fixed', rateBp: 1200 } }], opts);
  assert.deepEqual(c.rates, [1200]);
});

test('inclusive prices: the customer pays the price; tax is taken out of it', () => {
  const c = computeApparelInvoice([line('kurta', 1499)], opts);
  assert.equal(c.grandTotal, 149_900);
  assert.equal(c.taxableTotal + c.cgst + c.sgst, 149_900);
  assert.equal(c.cgst + c.sgst, 7138); // 1499 - 1499/1.05 = 71.38
});

test('1,000 random bills stay internally consistent', () => {
  let s = 7;
  const rnd = (n: number) => (s = (s * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 1000; i++) {
    const lines = Array.from({ length: 1 + rnd(6) }, (_, k) => line(`l${k}`, 200 + rnd(8000), 1 + rnd(4), rnd(3) ? undefined : { type: 'percent', value: rnd(5000) }));
    const c = computeApparelInvoice(lines, { ...opts, billDiscount: rnd(2) ? { type: 'amount', value: rnd(20_000) } : null });
    assert.deepEqual(checkInvariants(c), [], `bill ${i}`);
    c.lines.forEach((l, k) => assert.equal(c.rates[k], slabRateBp(l.gross - l.discount, l.qtyMilli, true, R)));
  }
});
