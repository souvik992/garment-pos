# PosiNext Apparel

An offline-first point of sale for Indian clothing and footwear shops. It runs on the shop's own Windows PC with no
internet needed: style, size and colour catalogue, barcode labels, scan-first billing, exchanges in one bill, and GST
chosen per piece (5% up to ₹2,500, 18% above).

It is built on the quickPOS (pos-backend) core and is licensed through PosiNext Cloud, where the `apparel` product
already exists.

## Quick start

```bash
npm install        # dev dependencies only (TypeScript); no runtime dependencies
npm run typecheck
npm test           # node:test, in-memory SQLite
```

Node 24 or later (runs `.ts` directly, `node:sqlite`).

## Layout

```
src/core/      pure logic, no I/O: money, discounts, GST (tax.ts), apparel GST slab (apparelGst.ts), item codes and
               barcodes (codes.ts), numbering, UUIDv7, GSTIN
src/store/     SQLite: connection, transactions, checksummed migrations (schema.ts)
src/services/  commands: setup, catalogue (styles, variants, scan, search, stock grid, adjustments), audit, permissions
test/          one file per area
docs/          ROADMAP.md (phases and task IDs), DECISIONS.md, mockups/ (clickable UI mock-up)
```

## What is in place

| Area | Status |
| --- | --- |
| Money, discounts, GST maths, numbering, IDs, GSTIN check | Copied from quickPOS with its tests |
| GST per piece after discounts (5% / 18%), fixed-rate styles | Built, tested (threshold basis awaits a CA, P0-03) |
| Style → size × colour variants, item codes, EAN-13 barcodes | Built, tested |
| Stock ledger by variant and location, adjustments, size × colour grid | Built, tested |
| Shop setup, roles, hash-chained audit log, idempotent commands | Built, tested |
| Local HTTP API, billing, exchanges, labels, UI, desktop app | Next (docs/ROADMAP.md) |

Read `RULES.md` before changing anything. `CLAUDE.md` tells Claude Code how to work here.
