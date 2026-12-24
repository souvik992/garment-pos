# Roadmap (implement top to bottom)

The full product roadmap, with market research, is the "Clothing store POS roadmap" doc. This file is the build list.
Each phase ends at a gate; the next phase starts only when it is met.

## Phase 0: Foundation (Jan 2027)
- [x] **P0-01 Repository from the quickPOS core** (2026-12-24): core, store, command pipeline, audit, permissions; core tests pass.
- [x] **P0-02 Apparel schema and catalogue** (2026-12-24): size sets, colours, styles, variants, item codes, EAN-13 barcodes,
  stock ledger by variant and location, scan, search, size × colour stock grid, stock adjustments. Accept: tests in `test/catalog.test.ts`.
- [~] **P0-03 GST per piece after discounts** (built 2026-12-24, `src/core/apparelGst.ts`): 5% / 18% by piece value, fixed-rate
  styles. Accept: a CA signs off the threshold basis and the sample bills (`docs/DECISIONS.md` D2). **Gate 0.**
- [x] **P0-04 Local HTTP API** (2026-12-24, `src/http/server.ts`, `docs/API.md`): setup, sign-in, catalogue, scan, search, stock
  grid, stock adjust, bill preview. quickPOS request checks (loopback Host, launch secret, JSON-only writes, request id, 2 MB).
  Accept: `test/http.test.ts`.
- [~] **P0-05 Sign-in and sessions** (built 2026-12-24, `src/services/auth.ts`): mobile + PIN, lockout with back-off, sessions
  kept as token hashes, manager approval. Still to come: staff management routes, lock button, PIN reset.
- [ ] **P0-06 Licence and trial** against the `apparel` product in PosiNext Cloud (copy the quickPOS licence client).
- [ ] **P0-07 UI shell** (React + Vite) from `docs/mockups/pos-ui-mockup.html`: header, screens, keyboard map.
- [ ] **P0-08 Windows desktop app** (Electron host and installer, from quickPOS `desktop/`).

## Phase 1: Single-store MVP (Feb–Apr 2027)
- [x] **P1-01 Bills** (2026-12-24, `src/services/bills.ts`, `creditNotes.ts`, `invoiceStore.ts`): open bills on the server
  (up to 9 tabs), scan to add, change quantity and size, item and bill discounts with manager approval over the cashier limit,
  customer and buyer GSTIN (IGST), split payment with change, gapless numbers, saving in one transaction with a `sale` stock
  move per line, same-day cancel, credit notes with refunds. Accept: `test/bills.test.ts`, `test/http.test.ts`.
  Needs a human review (RULES 10: tax, numbering, payments). Store credit instead of a refund comes with P1-03.
- [ ] **P1-02 Billing screen**: keyboard-first layout from the mock-up (F2–F12, Ctrl+P/M/T/W), bill tabs, size picker, F6 change size.
- [ ] **P1-03 Exchange in one bill**: return lines + new lines, pay or refund the difference, credit-note voucher, return window.
- [ ] **P1-04 Barcode labels**: label designer, TSPL and ZPL printers, print from a style or a GRN, PDF fallback.
- [ ] **P1-05 Receipts**: ESC/POS bill with per-line GST rate, HSN summary, WhatsApp e-bill (quickPOS printing and cloud).
- [ ] **P1-06 Purchasing**: supplier, PO and GRN in a size × colour grid, purchase returns, average cost per variant (from DinePOS).
- [ ] **P1-07 Stock count by scanning**, low stock per size.
- [ ] **P1-08 Customers**: mobile on the bill, history and sizes bought, loyalty points, coupons.
- [ ] **P1-09 Reports**: sales by style, size, colour, brand and salesperson; stock by size; shift Z-report.
- [ ] **P1-10 Excel import** of styles with sizes in columns, and Vyapar item import.
- [ ] **P1-11 Card and UPI machines** (DinePOS `addons/edc`).
- [ ] **P1-12 Backups, journal and restore** (quickPOS).
- Gate 1: 5 pilot shops bill only on PosiNext Apparel for 30 days with no lost bills.

## Phase 2: Grow the shop (May–Jul 2027)
Accounts from BahiWorks (party ledgers, udhaar, Payment-In/Out, cheques, P&L), GSTR-1 and GSTR-3B, Tally export,
promotions engine, alterations, salesperson commission, ageing and sell-through, Android floor billing. Gate 2: 50 paying shops.

## Phase 3: Multi-store (Aug–Oct 2027)
LAN counters, store sync through PosiNext Cloud, transfers, warehouse, cross-store returns, e-invoice and e-way bill,
**P3-06 shared money, GST and printing package across PosiNext products**. Gate 3: 3 chains on 2 or more stores.

## Phase 4: Omnichannel (Nov 2027–Feb 2028)
Shopify and WooCommerce sync, pick up in store, WhatsApp campaigns, size-curve replenishment, owner dashboard.
