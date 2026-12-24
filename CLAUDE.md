# CLAUDE.md: PosiNext Apparel

Offline-first POS for Indian clothing and footwear shops, built on the quickPOS core (`../../pos-backend`).

## Read first
1. `RULES.md` (non-negotiable).
2. `docs/ROADMAP.md`: find the task by its ID (P0-04, P1-02 ...) and its acceptance criteria.
3. `docs/DECISIONS.md` before touching GST, numbering or the stock ledger.

## Code
- TypeScript strict, ESM, Node 24 type stripping (`erasableSyntaxOnly`: no enums, no parameter properties).
- Zero runtime dependencies: `node:sqlite`, `node:http`, `node:crypto` only.
- Services take `(ctx, requestId, actor, input)` for writes and wrap the work in `runCommand`; reads take `(ctx, actor, ...)`.
- Errors: `throw new AppError(code, plainMessage, status, { fields })`.
- Tests: `node:test`, in-memory database from `test/helpers.ts` (`shop()`). Every command: happy path, refusal, replay.

## Definition of done
- `npm run check` passes (typecheck + tests).
- The roadmap task is ticked with the date, and docs are updated when behaviour changed.

## When unsure
Ask before changing tax rules, rounding, anything printed on a bill, bill numbering, or an applied migration.
