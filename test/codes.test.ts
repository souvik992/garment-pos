import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gtinCheckDigit, inStoreEan13, isValidGtin, shortCode, variantSku } from '../src/core/codes.ts';

test('GTIN check digits match published examples', () => {
  assert.equal(gtinCheckDigit('400638133393'), 1); // EAN-13 4006381333931
  assert.ok(isValidGtin('4006381333931'));
  assert.ok(isValidGtin('036000291452')); // UPC-A
  assert.ok(!isValidGtin('4006381333932'));
  assert.ok(!isValidGtin('40063813339'));
});

test('in-store barcodes are valid EAN-13 in the restricted range 2', () => {
  for (const n of [1, 2, 999, 123_456_789, 99_999_999_999]) {
    const b = inStoreEan13(n);
    assert.equal(b.length, 13);
    assert.equal(b[0], '2');
    assert.ok(isValidGtin(b), b);
  }
  assert.throws(() => inStoreEan13(0));
});

test('item codes read STYLE-COLOUR-SIZE', () => {
  assert.equal(variantSku('KRT', 'SKY', 'M'), 'KRT-SKY-M');
  assert.equal(variantSku('LOF', 'TAN', 'UK 8'), 'LOF-TAN-UK8');
  assert.equal(variantSku('frk', 'pnk', '4-5Y'), 'FRK-PNK-45Y');
  assert.equal(shortCode('Linen kurta'), 'LIN');
  assert.throws(() => shortCode('—'));
});
