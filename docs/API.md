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

Discounts: `{ "type": "amount", "value": <paise> }` or `{ "type": "percent", "value": <basis points> }`.
