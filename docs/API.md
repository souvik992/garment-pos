# Local API

`http://127.0.0.1:4810`. JSON in and out; money in paise, rates in basis points (500 = 5%).

Every request: Host must be `127.0.0.1`, `localhost` or `[::1]`. The desktop app also sends `X-POS-Secret`.
Signed-in requests send `Authorization: Bearer <token>`. Every change sends `Idempotency-Key: <8-128 chars>` (or
`requestId` in the body); sending it again returns the first answer and does nothing more.
Errors: `{ "error": { "code", "message", "details" } }`; `message` is plain words for the screen.

| Method and path | Sign-in | What it does |
| --- | --- | --- |
| `GET /api/ping` | no | Alive check; `boot` changes when the backend restarts |
| `GET /api/setup` | no | `{ setUp }`: has the shop been set up |
| `POST /api/setup` | no | First run: shop, counter, owner, shop floor. Returns a session for the owner |
| `POST /api/login` | no | `{ mobile, pin }` → `{ token, user }`. 401 for a wrong PIN or unknown number, 429 after 5 wrong PINs |
| `POST /api/logout` | yes | Ends this session |
| `GET /api/me` | yes | Who is signed in |
| `GET /api/size-sets` | yes | Size sets with their sizes in order |
| `GET /api/colours` | yes | Colours with code and hex |
| `GET /api/styles?q=` | yes | Styles whose name or code starts with the words typed |
| `POST /api/styles` | yes (manager) | Create a style; every size × colour becomes a variant with code, barcode and opening stock |
| `GET /api/styles/:id/grid` | yes | Stock as size × colour (`cells[colour][size]`, `null` where no variant) |
| `GET /api/scan/:code` | yes | A barcode or item code (`KRT-SKY-M`) → the variant, its stock and GST rule; 404 if none |
| `POST /api/stock/adjust` | yes (manager) | `{ variantId, qty (±), note }`; never below zero |
| `POST /api/bills/preview` | yes | `{ lines: [{ variantId, qty, discount? }], billDiscount?, buyerState? }` → totals with the GST rate chosen per line |

| `GET /api/drafts` | yes | Open bills (tabs 1 to 9) |
| `POST /api/drafts` | yes | Open a new bill. Every draft call below returns the whole bill, priced from the catalogue |
| `GET /api/drafts/:id` | yes | The bill: lines with GST rate per line, totals, `needsApproval`, `shortages`, `problem` |
| `POST /api/drafts/:id/lines` | yes | `{ code }` (barcode or item code) or `{ variantId }`, `qty?`. The same piece again adds to its line |
| `PATCH /api/drafts/:id/lines/:lineId` | yes | `{ qty?, discount? (null clears), variantId? }`; `variantId` changes size or colour within the style (F6) |
| `DELETE /api/drafts/:id/lines/:lineId` | yes | Remove a line |
| `PUT /api/drafts/:id/discount` | yes | `{ discount }` for the whole bill, or `null` |
| `PUT /api/drafts/:id/customer` | yes | `{ mobile?, name?, gstin?, state? }`; a GSTIN sets the buyer's state (IGST when it differs) |
| `POST /api/drafts/:id/discard` | yes | Close the bill without saving |
| `POST /api/drafts/:id/payments/check` | yes | `{ payments }` → `{ total, paid, remaining, changeDue, ok, message }`; writes nothing |
| `POST /api/drafts/:id/finalize` | yes | `{ payments, override? }` → `{ invoice, lines, payments, changeDue, shortages }`. 403 `APPROVAL_REQUIRED` when the discount is over the cashier limit: send again with `override: { userId, pin }` of a manager |
| `GET /api/bills?day=&q=` | yes | Bills and credit notes, newest first; `q` is a bill number or customer mobile |
| `GET /api/bills/:id` | yes | A bill or credit note with lines and payments |
| `POST /api/bills/:id/cancel` | yes (manager or `override`) | `{ reason }`. Today's bills only, and only with no returns; the pieces go back into stock |
| `GET /api/bills/:id/returnable` | yes | Per line: sold, returned, left |
| `POST /api/bills/:id/returns/preview` | yes | `{ lines: [{ invoiceLineId, qty }] }` → refund per line and total; writes nothing |
| `POST /api/bills/:id/credit-notes` | yes (manager or `override`) | `{ lines, reason, refunds }`: credit note `A1C/..`, refund, pieces back into stock |

Discounts: `{ "type": "amount", "value": <paise> }` or `{ "type": "percent", "value": <basis points> }`.
Payments: `{ "mode": "CASH" | "UPI" | "CARD" | "OTHER", "amount", "tendered"? (cash only), "reference"? }`; they must add up
exactly to the total. Bill numbers: `A1/26-27/000001`, gapless per counter and financial year; credit notes `A1C/...`.
