# Non-negotiable rules (read before changing anything)

Carried over from quickPOS, plus the apparel rules at the end.

1. **Money is integer paise. Rates are basis points. Apparel stock is whole pieces.** Never use floating point for amounts. Multiply with `mulDivRound` (BigInt).
2. **The UI never calculates money or GST.** Totals and rates come from `src/core`. One source of truth.
3. **Every state-changing command goes through `runCommand` with a `requestId`.** Replays return the original result and do no work. Side effects that leave the database go in `h.after(...)`.
4. **Finalizing a bill is one transaction.** No I/O, network calls or `await` inside it. Bill numbers are allocated inside it.
5. **Finalized documents are immutable** (database triggers). Corrections are cancellations, credit notes or exchanges. Never edit or delete bills, lines, payments, stock moves or audit rows.
6. **Parameterised SQL only.** Never build SQL from user input (the only interpolated identifiers are whitelisted table or column names).
7. **Never trust client values for price, tax or totals.** Resolve them from the database.
8. **Permissions are checked in the service layer** (`assertPerm`), not only in HTTP routes.
9. **No personal data in logs.** Errors shown to users are plain language with one action; never stack traces.
10. **Every feature ships with tests**, including the failure path. Anything touching tax, numbering, payments, backup/restore or auth needs a human reviewer.
11. **Never weaken**: the immutability triggers, `synchronous=FULL`, the audit hash chain.
12. **Schema changes are new migrations** in `src/store/schema.ts`. Never edit an applied one; checksums refuse to start.

## Apparel rules

13. **GST is chosen per piece, after discounts** (`computeApparelInvoice`). Never pick a rate per bill, per line total or from the MRP alone. Any change to `src/core/apparelGst.ts` needs a CA's sign-off recorded in `docs/DECISIONS.md`.
14. **Stock is the sum of `stock_move` rows**, keyed by variant and location. Never store an on-hand number that can drift from the ledger.
15. **A variant is one size in one colour of one style.** Bill lines, stock moves and labels point at a variant, never at a style.
16. **In-store barcodes are EAN-13 starting with 2** (GS1 restricted circulation), so they cannot clash with a brand's barcode.
17. **No vendor copying.** Layouts and workflows may follow common POS practice; names, icons, colours, assets and wording are our own.
