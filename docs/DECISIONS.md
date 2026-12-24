# Decisions

## D1 (2026-12-24): a new repository, started from quickPOS
quickPOS carries restaurant concepts (kitchen tickets, recipes, modifiers, menu times, kitchen screen) in 32 migrations.
PosiNext Apparel starts a fresh schema at migration 1 and copies only what does not depend on the business:
`src/core/{money,discount,tax,numbering,ids,businessDay,gstin}.ts`, `src/store/db.ts`, `src/services/{commands,audit}.ts`
and the core tests, from pos-backend commit `3fc05ab`. `ctx.ts` and `permissions.ts` are trimmed copies.
These are now copies in four products. Before Phase 3 they move into one shared package (roadmap P3-06).

## D2 (2026-12-24): GST per piece, after discounts
From 22 Sep 2025 readymade garments and footwear are taxed 5% up to ₹2,500 a piece and 18% above. The rate is chosen
for each line from its value per piece after the line discount and its share of the bill discount
(`computeApparelInvoice`), because a discount can move a piece below the threshold.
**Open (P0-03):** for tax-inclusive prices, is ₹2,500 compared with the price less 5% tax (default,
`basis: 'taxable-at-low-rate'`, i.e. up to ₹2,625 inclusive), or with the price itself (`basis: 'price'`)? A CA decides;
the answer becomes the default and is recorded here.

## D3 (2026-12-24): variants, not items
A style holds what is shared (name, brand, HSN, GST rule, prices); a variant is one size in one colour with its own
code, barcode, price and stock. Only stocked pairs become variants. Item code `STYLE-COLOUR-SIZE` (`KRT-SKY-M`).

## D4 (2026-12-24): stock is a ledger by variant and location
`stock_move` is append-only (triggers); on hand is a sum. Every move names a location from day one, so a warehouse or a
second store (Phase 3) needs no migration.

## D5 (2026-12-24): in-store barcodes are EAN-13 with prefix 2
GS1 keeps prefixes 20–29 for use inside one company, so in-store codes never clash with a brand's GS1 barcode. A brand's
own barcode can be stored on a variant instead.

## D6 (2026-12-24): a bill is not stopped by the stock count
A scanned piece is in the customer's hands, so by default a bill is saved even when the ledger shows too few pieces; the
open bill and the saved one list the shortfall (`shortages`), and stock may go below zero until it is counted. Setting
`block_oversell = 1` refuses such bills instead. **To confirm with pilot shops.**

## D7 (2026-12-24): cashier discount limit 10% of the bill
A cashier may give up to `cashier_discount_limit_bp` (default 1000 = 10%) of the bill before discount, item and bill
discounts together, without a manager. Above it, saving needs a manager signed in or a manager's PIN with the request;
who approved is stored on the bill. **The default is a guess; to confirm with pilot shops.**

## D8 (2026-12-24): a return keeps the rate it was sold at
A credit note line is scaled from the bill line, so it carries the GST rate chosen when the piece was sold, even if the
piece's price has changed since. Part returns are proportional; the last return of a line takes exactly what is left.
