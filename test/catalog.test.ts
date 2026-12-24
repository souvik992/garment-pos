import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adjustStock, createStyle, findByScan, searchStyles, styleGrid } from '../src/services/catalog.ts';
import { verifyAuditChain } from '../src/services/audit.ts';
import { isValidGtin } from '../src/core/codes.ts';
import { all, run } from '../src/store/db.ts';
import { rid, shop } from './helpers.ts';

const kurta = (extra = {}) => ({
  name: 'Linen kurta', code: 'KRT', brand: 'Sutra', category: 'Men, ethnic', hsnCode: '6205', season: 'Winter 2026',
  sizeSetId: 'ss-adult', colourIds: ['c-sky', 'c-olive', 'c-white'], mrp: 149_900,
  openingStock: { 'c-sky|sz-a-m': 4, 'c-sky|sz-a-l': 2, 'c-olive|sz-a-xl': 1 },
  ...extra,
});

test('a style becomes one variant per size and colour, each with a code and a valid barcode', () => {
  const { ctx, owner } = shop();
  const s = createStyle(ctx, rid(), owner, kurta());
  assert.equal(s.code, 'KRT');
  assert.equal(s.variants.length, 15);
  assert.equal(s.labels, 7);
  assert.equal(new Set(s.variants.map((v) => v.barcode)).size, 15);
  assert.ok(s.variants.every((v) => isValidGtin(v.barcode)));
  assert.ok(s.variants.some((v) => v.sku === 'KRT-SKY-M'));
  assert.ok(verifyAuditChain(ctx.db).ok);
});

test('only the sizes asked for are created', () => {
  const { ctx, owner } = shop();
  const s = createStyle(ctx, rid(), owner, kurta({ sizeIds: ['sz-a-m', 'sz-a-l'], colourIds: ['c-sky'], openingStock: {} }));
  assert.deepEqual(s.variants.map((v) => v.sku), ['KRT-SKY-M', 'KRT-SKY-L']);
});

test('the same request twice creates the style once', () => {
  const { ctx, owner } = shop();
  const id = rid();
  const a = createStyle(ctx, id, owner, kurta());
  const b = createStyle(ctx, id, owner, kurta());
  assert.deepEqual(a, b);
  assert.equal(all(ctx.db, 'SELECT id FROM style').length, 1);
});

test('style codes are made unique when not given', () => {
  const { ctx, owner } = shop();
  const a = createStyle(ctx, rid(), owner, kurta({ code: undefined }));
  const b = createStyle(ctx, rid(), owner, kurta({ code: undefined, name: 'Linen shirt' }));
  assert.equal(a.code, 'LIN');
  assert.equal(b.code, 'LIN2');
  assert.throws(() => createStyle(ctx, rid(), owner, kurta({ code: 'LIN' })), /already used/);
});

test('a cashier cannot create styles', () => {
  const { ctx, cashier } = shop();
  assert.throws(() => createStyle(ctx, rid(), cashier, kurta()), { code: 'FORBIDDEN' });
});

test('bad input is refused with the field named, and nothing is written', () => {
  const { ctx, owner } = shop();
  const cases: Array<[object, string]> = [
    [{ name: ' ' }, 'name'], [{ mrp: 0 }, 'mrp'], [{ price: 200_000 }, 'price'], [{ hsnCode: '62' }, 'hsnCode'],
    [{ colourIds: [] }, 'colourIds'], [{ sizeIds: ['sz-w-32'] }, 'sizeIds'], [{ openingStock: { 'c-sky|sz-a-m': -1 } }, 'openingStock'],
    [{ openingStock: { 'c-red|sz-a-m': 1 } }, 'openingStock'], [{ barcodes: { 'c-sky|sz-a-m': '4006381333932' } }, 'barcodes'],
  ];
  for (const [extra, field] of cases) {
    assert.throws(() => createStyle(ctx, rid(), owner, kurta(extra)), (e: { code: string; details: { fields: Record<string, string> } }) =>
      e.code === 'VALIDATION' && field in e.details.fields, JSON.stringify(extra));
  }
  assert.equal(all(ctx.db, 'SELECT id FROM variant').length, 0);
  assert.equal(all(ctx.db, 'SELECT id FROM stock_move').length, 0);
});

test('a brand barcode is kept, and cannot be used twice', () => {
  const { ctx, owner } = shop();
  const s = createStyle(ctx, rid(), owner, kurta({ barcodes: { 'c-sky|sz-a-m': '4006381333931' } }));
  assert.equal(s.variants.find((v) => v.sku === 'KRT-SKY-M')!.barcode, '4006381333931');
  assert.throws(() => createStyle(ctx, rid(), owner, kurta({ code: 'K2', barcodes: { 'c-sky|sz-a-m': '4006381333931' } })), /already used/);
});

test('scanning a barcode or typing the item code finds the variant with its stock and GST rule', () => {
  const { ctx, owner, cashier } = shop();
  const s = createStyle(ctx, rid(), owner, kurta());
  const m = s.variants.find((v) => v.sku === 'KRT-SKY-M')!;
  const byBarcode = findByScan(ctx, cashier, m.barcode)!;
  assert.equal(byBarcode.sku, 'KRT-SKY-M');
  assert.equal(byBarcode.onHand, 4);
  assert.equal(byBarcode.size, 'M');
  assert.equal(byBarcode.colour, 'Sky blue');
  assert.equal(byBarcode.rate.kind, 'slab');
  assert.equal(findByScan(ctx, cashier, ' krt-sky-m ')!.variantId, m.id);
  assert.equal(findByScan(ctx, cashier, '2999999999999'), null);
});

test('search finds styles by the start of a word', () => {
  const { ctx, owner, cashier } = shop();
  createStyle(ctx, rid(), owner, kurta());
  createStyle(ctx, rid(), owner, kurta({ name: 'Slim fit jeans', code: 'JNS', sizeSetId: 'ss-waist', colourIds: ['c-indigo'], openingStock: {} }));
  assert.deepEqual(searchStyles(ctx, cashier, 'kur').map((x) => x.code), ['KRT']);
  assert.deepEqual(searchStyles(ctx, cashier, 'slim je').map((x) => x.code), ['JNS']);
  assert.deepEqual(searchStyles(ctx, cashier, '"; DROP'), []);
});

test('the stock grid reads size by colour, in size order', () => {
  const { ctx, owner, cashier } = shop();
  const s = createStyle(ctx, rid(), owner, kurta());
  const g = styleGrid(ctx, cashier, s.styleId);
  assert.deepEqual(g.sizes.map((z) => z.label), ['S', 'M', 'L', 'XL', 'XXL']);
  assert.deepEqual(g.colours.map((c) => c.name), ['Sky blue', 'Olive', 'White']);
  assert.deepEqual(g.cells[0], [0, 4, 2, 0, 0]);
  assert.deepEqual(g.cells[1], [0, 0, 0, 1, 0]);
  assert.equal(g.total, 7);
});

test('stock corrections add a move with a reason and never go below zero', () => {
  const { ctx, owner, cashier } = shop();
  const s = createStyle(ctx, rid(), owner, kurta());
  const m = s.variants.find((v) => v.sku === 'KRT-SKY-M')!;
  assert.equal(adjustStock(ctx, rid(), owner, { variantId: m.id, qty: -1, note: 'Damaged on display' }).onHand, 3);
  assert.throws(() => adjustStock(ctx, rid(), owner, { variantId: m.id, qty: -4, note: 'x' }), /Only 3 in stock/);
  assert.throws(() => adjustStock(ctx, rid(), owner, { variantId: m.id, qty: 1, note: ' ' }), { code: 'VALIDATION' });
  assert.throws(() => adjustStock(ctx, rid(), cashier, { variantId: m.id, qty: 1, note: 'found' }), { code: 'FORBIDDEN' });
});

test('the stock ledger and the audit log cannot be edited or deleted', () => {
  const { ctx, owner } = shop();
  createStyle(ctx, rid(), owner, kurta());
  assert.throws(() => run(ctx.db, 'UPDATE stock_move SET qty = 100'), /append-only/);
  assert.throws(() => run(ctx.db, 'DELETE FROM stock_move'), /append-only/);
  assert.throws(() => run(ctx.db, 'DELETE FROM audit_log'), /append-only/);
});
