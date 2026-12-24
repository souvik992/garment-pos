# Garment POS

An offline-first point of sale for Indian clothing and footwear shops. It runs on the shop's own Windows PC with no
internet needed: style, size and colour catalogue, barcode labels, scan-first billing, exchanges in one bill, and GST
chosen per piece (5% up to ₹2,500, 18% above).

It is built on the quickPOS (pos-backend) core. Repository: `souvik992/garment-pos` (a separate, earlier
`souvik992/posinext-apparel` repository is a fork of Tiffin POS and is not this code).

## Quick start

```bash
npm install        # dev dependencies only (TypeScript); no runtime dependencies
npm run typecheck
npm test           # node:test, in-memory SQLite
npm start          # local API on http://127.0.0.1:4810 (POS_DATA_DIR, POS_PORT to override)
```

Data lives in `%LOCALAPPDATA%\GarmentPOS` (`apparel.db`). The API is described in `docs/API.md`.

Node 24 or later (runs `.ts` directly, `node:sqlite`).

## Layout

```
src/core/      pure logic, no I/O: money, discounts, GST (tax.ts), apparel GST slab (apparelGst.ts), item codes and
               barcodes (codes.ts), numbering, UUIDv7, GSTIN
src/store/     SQLite: connection, transactions, checksummed migrations (schema.ts)
src/services/  commands: setup, sign-in (auth), catalogue (styles, variants, scan, search, stock grid, adjustments),
               pricing, bills, credit notes, invoice store (numbers, payments), audit, permissions
src/http/      local API: routes, request checks, input validation
src/app.ts     startBackend(), used by `npm start` (src/main.ts)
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
| Local HTTP API, sign-in with mobile and PIN, bill preview with per-piece GST | Built, tested |
| Bills: open bill tabs, scan, discounts with approval, split payment, gapless numbers, cancel, credit notes | Built, tested |
| Exchanges, labels, receipts, UI, desktop app | Next (docs/ROADMAP.md) |

Read `RULES.md` before changing anything. `CLAUDE.md` tells Claude Code how to work here.
