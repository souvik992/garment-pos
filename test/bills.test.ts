import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStyle } from '../src/services/catalog.ts';
import { addLine, cancelBill, checkPayments, createDraft, discardDraft, finalizeBill, getDraft, listBills, listOpenDrafts,
  removeLine, setBillDiscount, setCustomer, updateLine, MAX_OPEN_DRAFTS } from '../src/services/bills.ts';
import { createCreditNote, previewReturn, returnable } from '../src/services/creditNotes.ts';
import { verifyAuditChain } from '../src/services/audit.ts';
import { gstinCheckChar } from '../src/core/gstin.ts';
import { all, get, run, AppError } from '../src/store/db.ts';
import { rid, shop } from './helpers.ts';

/** A shop with a kurta (₹1,499, 5%) and a saree (₹2,999 incl. tax: 18% at full price, 5% after a 20% discount). */
function store() {
  const s = shop();
  const kurta = createStyle(s.ctx, rid(), s.owner, {
    name: 'Linen kurta', code: 'KRT', hsnCode: '6205', sizeSetId: 'ss-adult', sizeIds: ['sz-a-m', 'sz-a-l'], colourIds: ['c-sky', 'c-olive'],
    mrp: 149_900, openingStock: { 'c-sky|sz-a-m': 5, 'c-sky|sz-a-l': 2, 'c-olive|sz-a-m': 1 },
  });
  const saree = createStyle(s.ctx, rid(), s.owner, {
    name: 'Silk saree', code: 'SAR', hsnCode: '5007', sizeSetId: 'ss-free', colourIds: ['c-maroon'], mrp: 299_900, openingStock: { 'c-maroon|sz-free': 3 },
  });
  const v = (sku: string) => [...kurta.variants, ...saree.variants].find((x) => x.sku === sku)!;
  const onHand = (sku: string) => get<{ q: number }>(s.ctx.db, 'SELECT coalesce(sum(qty),0) q FROM stock_move WHERE variant_id = ?', v(sku).id)!.q;
  const ownerPin = { userId: s.owner.userId, pin: '1234' };
  return { ...s, v, onHand, ownerPin };
}

const code = (e: unknown) => (e instanceof AppError ? e.code : String(e));
function throwsCode(fn: () => unknown, c: string) {
  assert.throws(fn, (e) => { assert.equal(code(e), c, (e as Error).message); return true; });
}

test('scanning the same piece again adds to its line; a line with its own discount stays separate', () => {
  const { ctx, cashier, v } = store();
  const d = createDraft(ctx, rid(), cashier);
  addLine(ctx, rid(), cashier, { draftId: d.id, code: v('KRT-SKY-M').barcode });
  let b = addLine(ctx, rid(), cashier, { draftId: d.id, code: 'krt-sky-m' });
  assert.equal(b.lines.length, 1);
  assert.equal(b.lines[0]!.qty, 2);
  b = updateLine(ctx, rid(), cashier, { draftId: d.id, lineId: b.lines[0]!.id, discount: { type: 'amount', value: 10_000 } });
  b = addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('KRT-SKY-M').id });
  assert.deepEqual(b.lines.map((l) => l.qty), [2, 1]);
  assert.equal(b.pieces, 3);
  throwsCode(() => addLine(ctx, rid(), cashier, { draftId: d.id, code: '2999999999999' }), 'NOT_FOUND');
});

test('the open bill is priced from the catalogue, with GST chosen per piece after the bill discount', () => {
  const { ctx, cashier, v } = store();
  const d = createDraft(ctx, rid(), cashier);
  let b = addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('SAR-MAR-FREE').id });
  assert.equal(b.lines[0]!.rateBp, 1800);
  assert.equal(b.grandTotal, 299_900);
  b = setBillDiscount(ctx, rid(), cashier, { draftId: d.id, discount: { type: 'percent', value: 1000 } });
  assert.equal(b.lines[0]!.rateBp, 1800, '₹2,699 is still above ₹2,625');
  b = setBillDiscount(ctx, rid(), cashier, { draftId: d.id, discount: { type: 'percent', value: 2000 } });
  assert.equal(b.lines[0]!.rateBp, 500, '₹2,399 is below');
  assert.equal(b.grandTotal, 239_900);
  assert.equal(b.discountPercentBp, 2000);
  assert.equal(b.needsApproval, true);
  throwsCode(() => setBillDiscount(ctx, rid(), cashier, { draftId: d.id, discount: { type: 'percent', value: 10_001 } }), 'VALIDATION');
  throwsCode(() => setBillDiscount(ctx, rid(), cashier, { draftId: d.id, discount: { type: 'amount', value: 400_000 } }), 'DISCOUNT_TOO_BIG');
  assert.equal(getDraft(ctx, cashier, d.id).discountPercentBp, 2000, 'the refused discount was not kept');
  // the price drops below an amount discount already given: the bill still opens, and says what to fix
  setBillDiscount(ctx, rid(), cashier, { draftId: d.id, discount: { type: 'amount', value: 200_000 } });
  run(ctx.db, "UPDATE variant SET price = 150000 WHERE sku = 'SAR-MAR-FREE'");
  const shown = getDraft(ctx, cashier, d.id);
  assert.match(shown.problem!, /more than the bill/);
  assert.equal(shown.grandTotal, 150_000);
  throwsCode(() => finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: [{ mode: 'CASH', amount: 150_000 }] }), 'DISCOUNT_TOO_BIG');
});

test('F6 changes the size or colour of a line, only within the same style', () => {
  const { ctx, cashier, v } = store();
  const d = createDraft(ctx, rid(), cashier);
  const b = addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('KRT-SKY-M').id });
  const c = updateLine(ctx, rid(), cashier, { draftId: d.id, lineId: b.lines[0]!.id, variantId: v('KRT-OLV-M').id });
  assert.equal(c.lines[0]!.sku, 'KRT-OLV-M');
  throwsCode(() => updateLine(ctx, rid(), cashier, { draftId: d.id, lineId: b.lines[0]!.id, variantId: v('SAR-MAR-FREE').id }), 'VALIDATION');
  assert.equal(removeLine(ctx, rid(), cashier, { draftId: d.id, lineId: b.lines[0]!.id }).lines.length, 0);
});

test('saving a bill: gapless number, payments, change, a sale stock move per line, and the tab closes', () => {
  const { ctx, cashier, v, onHand } = store();
  const d = createDraft(ctx, rid(), cashier);
  addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('KRT-SKY-M').id, qty: 2 });
  addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('SAR-MAR-FREE').id });
  const total = getDraft(ctx, cashier, d.id).grandTotal;
  assert.equal(total, 2 * 149_900 + 299_900);
  const check = checkPayments(ctx, cashier, d.id, [{ mode: 'UPI', amount: 300_000 }, { mode: 'CASH', amount: 100_000, tendered: 200_000 }]);
  assert.deepEqual({ remaining: check.remaining, changeDue: check.changeDue, ok: check.ok }, { remaining: total - 400_000, changeDue: 100_000, ok: false });

  throwsCode(() => finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: [{ mode: 'CASH', amount: 100 }] }), 'PAYMENT_MISMATCH');
  const key = rid();
  const pays = [{ mode: 'UPI', amount: 300_000, reference: 'UTR 4411' }, { mode: 'CASH', amount: total - 300_000, tendered: 300_000 }];
  const r = finalizeBill(ctx, key, cashier, { draftId: d.id, payments: pays });
  assert.equal(r.invoice.invoiceNo, 'A1/26-27/000001', 'the failed attempt did not use up a number');
  assert.equal(r.changeDue, 300_000 - (total - 300_000));
  assert.deepEqual(r.lines.map((l) => [l.sku, l.qty, l.rateBp]), [['KRT-SKY-M', 2, 500], ['SAR-MAR-FREE', 1, 1800]]);
  assert.equal(r.payments.length, 2);
  assert.equal(onHand('KRT-SKY-M'), 3);
  assert.equal(onHand('SAR-MAR-FREE'), 2);
  assert.equal(listOpenDrafts(ctx, cashier).length, 0);

  assert.deepEqual(finalizeBill(ctx, key, cashier, { draftId: d.id, payments: pays }), r, 'a replay returns the same bill');
  assert.equal(onHand('KRT-SKY-M'), 3, 'and moves no stock');
  throwsCode(() => finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: pays }), 'ALREADY_BILLED');
  throwsCode(() => addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('KRT-SKY-M').id }), 'ALREADY_BILLED');

  const d2 = createDraft(ctx, rid(), cashier);
  addLine(ctx, rid(), cashier, { draftId: d2.id, variantId: v('KRT-SKY-L').id });
  assert.equal(finalizeBill(ctx, rid(), cashier, { draftId: d2.id, payments: [{ mode: 'CARD', amount: 149_900 }] }).invoice.invoiceNo, 'A1/26-27/000002');
  assert.equal(listBills(ctx, cashier, { day: '2026-12-24' }).length, 2);
  assert.ok(verifyAuditChain(ctx.db).ok);
});

test('an empty bill cannot be saved', () => {
  const { ctx, cashier } = store();
  const d = createDraft(ctx, rid(), cashier);
  throwsCode(() => finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: [] }), 'EMPTY_BILL');
});

test('more discount than the cashier limit needs a manager PIN; a wrong PIN is counted', () => {
  const { ctx, cashier, owner, v, ownerPin } = store();
  const d = createDraft(ctx, rid(), cashier);
  addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('KRT-SKY-M').id });
  const b = setBillDiscount(ctx, rid(), cashier, { draftId: d.id, discount: { type: 'percent', value: 1500 } });
  const pays = [{ mode: 'CASH', amount: b.grandTotal }];
  throwsCode(() => finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: pays }), 'APPROVAL_REQUIRED');
  throwsCode(() => finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: pays, override: { ...ownerPin, pin: '9999' } }), 'BAD_PIN');
  assert.equal(get<{ n: number }>(ctx.db, 'SELECT failed_attempts n FROM app_user WHERE id = ?', owner.userId)!.n, 1, 'kept after the rollback');
  const r = finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: pays, override: ownerPin });
  assert.equal(r.invoice.approvedBy, owner.userId);
  assert.equal(r.invoice.invoiceNo, 'A1/26-27/000001');

  // within the limit, or a manager at the counter: no PIN asked
  const d2 = createDraft(ctx, rid(), owner);
  addLine(ctx, rid(), owner, { draftId: d2.id, variantId: v('KRT-SKY-M').id });
  const b2 = setBillDiscount(ctx, rid(), owner, { draftId: d2.id, discount: { type: 'percent', value: 3000 } });
  assert.equal(finalizeBill(ctx, rid(), owner, { draftId: d2.id, payments: [{ mode: 'UPI', amount: b2.grandTotal }] }).invoice.approvedBy, owner.userId);
});

test('a buyer GSTIN from another state makes the bill IGST and is printed on it', () => {
  const { ctx, cashier, v } = store();
  const first14 = '27AAPFU0939F1Z';
  const gstin = first14 + gstinCheckChar(first14);
  const d = createDraft(ctx, rid(), cashier);
  addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('KRT-SKY-M').id });
  const b = setCustomer(ctx, rid(), cashier, { draftId: d.id, mobile: '9830012345', name: ' Riya  Sen ', gstin });
  assert.equal(b.customer.name, 'Riya Sen');
  assert.equal(b.customer.state, '27');
  assert.equal(b.intraState, false);
  assert.ok(b.igst > 0 && b.cgst === 0);
  throwsCode(() => setCustomer(ctx, rid(), cashier, { draftId: d.id, gstin: first14 + 'Q' }), 'VALIDATION');
  throwsCode(() => setCustomer(ctx, rid(), cashier, { draftId: d.id, mobile: '12345' }), 'VALIDATION');
  const r = finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: [{ mode: 'CARD', amount: b.grandTotal }] });
  assert.equal(r.invoice.buyerGstin, gstin);
  assert.equal(r.invoice.placeOfSupply, '27');
  assert.equal(listBills(ctx, cashier, { q: '9830012345' }).length, 1);
});

test('selling more than the ledger shows goes through and is reported, unless the shop blocks it', () => {
  const { ctx, cashier, v, onHand } = store();
  const d = createDraft(ctx, rid(), cashier);
  const b = addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('KRT-OLV-M').id, qty: 2 });
  assert.deepEqual(b.shortages.map((s) => [s.sku, s.qty, s.onHand]), [['KRT-OLV-M', 2, 1]]);
  run(ctx.db, "UPDATE settings SET value = '1' WHERE key = 'block_oversell'");
  throwsCode(() => finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: [{ mode: 'CASH', amount: b.grandTotal }] }), 'OUT_OF_STOCK');
  run(ctx.db, "UPDATE settings SET value = '0' WHERE key = 'block_oversell'");
  const r = finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: [{ mode: 'CASH', amount: b.grandTotal }] });
  assert.equal(r.shortages.length, 1);
  assert.equal(onHand('KRT-OLV-M'), -1);
});

test('saved bills, lines and payments cannot be changed or deleted', () => {
  const { ctx, cashier, v } = store();
  const d = createDraft(ctx, rid(), cashier);
  addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('KRT-SKY-M').id });
  const r = finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: [{ mode: 'CASH', amount: 149_900 }] });
  assert.throws(() => run(ctx.db, 'UPDATE invoice SET grand_total = 1 WHERE id = ?', r.invoice.id), /immutable/);
  assert.throws(() => run(ctx.db, 'DELETE FROM invoice WHERE id = ?', r.invoice.id), /cannot be deleted/);
  assert.throws(() => run(ctx.db, 'UPDATE invoice_line SET qty = 9'), /immutable/);
  assert.throws(() => run(ctx.db, 'DELETE FROM payment'), /cannot be deleted/);
});

test('cancelling: same day, by a manager, with a reason; the pieces go back into stock', () => {
  const { ctx, cashier, owner, v, onHand, ownerPin } = store();
  const d = createDraft(ctx, rid(), cashier);
  addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('KRT-SKY-M').id, qty: 2 });
  const r = finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: [{ mode: 'CASH', amount: 299_800 }] });
  assert.equal(onHand('KRT-SKY-M'), 3);
  throwsCode(() => cancelBill(ctx, rid(), cashier, { invoiceId: r.invoice.id, reason: 'Wrong size' }), 'APPROVAL_REQUIRED');
  throwsCode(() => cancelBill(ctx, rid(), cashier, { invoiceId: r.invoice.id, reason: ' ', override: ownerPin }), 'VALIDATION');
  const c = cancelBill(ctx, rid(), cashier, { invoiceId: r.invoice.id, reason: 'Customer changed mind', override: ownerPin });
  assert.equal(c.invoice.status, 'CANCELLED');
  assert.equal(c.invoice.cancelledBy, owner.userId);
  assert.equal(onHand('KRT-SKY-M'), 5);
  throwsCode(() => cancelBill(ctx, rid(), owner, { invoiceId: r.invoice.id, reason: 'again' }), 'ALREADY_CANCELLED');
  throwsCode(() => returnable(ctx, owner, r.invoice.id), 'BILL_CANCELLED');
  assert.throws(() => run(ctx.db, "UPDATE invoice SET status = 'ISSUED' WHERE id = ?", r.invoice.id), /reinstated/);

  // yesterday's bill: use a credit note
  const d2 = createDraft(ctx, rid(), cashier);
  addLine(ctx, rid(), cashier, { draftId: d2.id, variantId: v('KRT-SKY-M').id });
  const r2 = finalizeBill(ctx, rid(), cashier, { draftId: d2.id, payments: [{ mode: 'CASH', amount: 149_900 }] });
  const later = Date.UTC(2026, 11, 25, 6, 0, 0);
  let t = later; ctx.clock.now = () => t++;
  throwsCode(() => cancelBill(ctx, rid(), owner, { invoiceId: r2.invoice.id, reason: 'late' }), 'USE_CREDIT_NOTE');
});

test('credit notes: part returns keep the sale rate, never drift, and the last one returns the round-off', () => {
  const { ctx, cashier, owner, v, onHand, ownerPin } = store();
  const d = createDraft(ctx, rid(), cashier);
  addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('KRT-SKY-M').id, qty: 3 });
  addLine(ctx, rid(), cashier, { draftId: d.id, variantId: v('SAR-MAR-FREE').id });
  const b = setBillDiscount(ctx, rid(), cashier, { draftId: d.id, discount: { type: 'amount', value: 3_333 } });
  const sale = finalizeBill(ctx, rid(), cashier, { draftId: d.id, payments: [{ mode: 'CASH', amount: b.grandTotal }] });
  const [kl, sl] = sale.lines as [typeof sale.lines[0], typeof sale.lines[0]];
  assert.notEqual(sale.invoice.roundOff, 0, 'this bill must have a round-off for the test to mean anything');
  assert.equal(previewReturn(ctx, cashier, sale.invoice.id, [{ invoiceLineId: kl.id, qty: 1 }]).roundOff, 0);
  assert.equal(onHand('KRT-SKY-M'), 2);

  const preview = previewReturn(ctx, cashier, sale.invoice.id, [{ invoiceLineId: kl.id, qty: 1 }]);
  throwsCode(() => createCreditNote(ctx, rid(), cashier, { invoiceId: sale.invoice.id, lines: [{ invoiceLineId: kl.id, qty: 1 }], reason: 'Too tight', refunds: [{ mode: 'CASH', amount: preview.total }] }), 'APPROVAL_REQUIRED');
  throwsCode(() => createCreditNote(ctx, rid(), owner, { invoiceId: sale.invoice.id, lines: [{ invoiceLineId: kl.id, qty: 1 }], reason: 'Too tight', refunds: [{ mode: 'CASH', amount: preview.total - 1 }] }), 'PAYMENT_MISMATCH');
  const key = rid();
  const cn1 = createCreditNote(ctx, key, cashier, { invoiceId: sale.invoice.id, lines: [{ invoiceLineId: kl.id, qty: 1 }], reason: 'Too tight', refunds: [{ mode: 'CASH', amount: preview.total }], override: ownerPin });
  assert.equal(cn1.invoice.invoiceNo, 'A1C/26-27/000001');
  assert.equal(cn1.invoice.grandTotal, preview.total);
  assert.equal(cn1.lines[0]!.rateBp, kl.rateBp);
  assert.equal(onHand('KRT-SKY-M'), 3);
  assert.deepEqual(createCreditNote(ctx, key, cashier, { invoiceId: sale.invoice.id, lines: [{ invoiceLineId: kl.id, qty: 1 }], reason: 'Too tight', refunds: [{ mode: 'CASH', amount: preview.total }], override: ownerPin }), cn1);
  assert.equal(onHand('KRT-SKY-M'), 3, 'a replay moves no stock');

  throwsCode(() => previewReturn(ctx, owner, sale.invoice.id, [{ invoiceLineId: kl.id, qty: 3 }]), 'RETURN_TOO_MANY');
  const rest = previewReturn(ctx, owner, sale.invoice.id, [{ invoiceLineId: kl.id, qty: 2 }, { invoiceLineId: sl.id, qty: 1 }]);
  const cn2 = createCreditNote(ctx, rid(), owner, { invoiceId: sale.invoice.id, lines: [{ invoiceLineId: kl.id, qty: 2 }, { invoiceLineId: sl.id, qty: 1 }], reason: 'Returned', refunds: [{ mode: 'UPI', amount: rest.total }] });
  assert.equal(cn1.invoice.grandTotal + cn2.invoice.grandTotal, sale.invoice.grandTotal, 'everything returned = the bill, to the paisa');
  for (const f of ['taxableTotal', 'cgst', 'sgst', 'discountTotal'] as const) assert.equal(cn1.invoice[f] + cn2.invoice[f], sale.invoice[f], f);
  assert.ok(returnable(ctx, owner, sale.invoice.id).lines.every((l) => l.left === 0));
  throwsCode(() => cancelBill(ctx, rid(), owner, { invoiceId: sale.invoice.id, reason: 'x' }), 'HAS_CREDIT_NOTES');
  throwsCode(() => returnable(ctx, owner, cn1.invoice.id), 'VALIDATION');
  assert.equal(all(ctx.db, "SELECT 1 FROM stock_move WHERE reason = 'sale_return'").length, 3);
  assert.ok(verifyAuditChain(ctx.db).ok);
});

test('bill tabs: up to nine open bills; a discarded one closes', () => {
  const { ctx, cashier } = store();
  const ids = Array.from({ length: MAX_OPEN_DRAFTS }, () => createDraft(ctx, rid(), cashier).id);
  throwsCode(() => createDraft(ctx, rid(), cashier), 'TOO_MANY_BILLS');
  assert.deepEqual(listOpenDrafts(ctx, cashier).map((d) => d.tab), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  discardDraft(ctx, rid(), cashier, { draftId: ids[0]! });
  assert.equal(listOpenDrafts(ctx, cashier).length, 8);
  throwsCode(() => getDraft(ctx, cashier, 'nope'), 'NOT_FOUND');
});
