// Styles, variants and stock by size. A style is entered once; each stocked size x colour pair becomes a variant with
// its own item code (SKU), barcode, price and stock. Opening stock is written to the stock ledger in the same
// transaction, so a style never exists without its stock history.
import { all, get, run, AppError } from '../store/db.ts';
import { inStoreEan13, isValidGtin, shortCode, variantSku, codePart } from '../core/codes.ts';
import { APPAREL_SLAB_2025 } from '../core/apparelGst.ts';
import type { RateRule } from '../core/apparelGst.ts';
import { runCommand } from './commands.ts';
import { audit } from './audit.ts';
import { assertPerm } from './permissions.ts';
import type { Actor, Ctx } from './ctx.ts';

export const MAX_OPENING_QTY = 100_000;
const MAX_PRICE = 100_000_000; // Rs 10 lakh a piece

export interface StyleInput {
  name: string;
  code?: string;
  brand?: string;
  category?: string;
  hsnCode?: string;
  season?: string;
  fabric?: string;
  sizeSetId: string;
  /** Sizes of the set this style comes in; default every size of the set. */
  sizeIds?: string[];
  colourIds: string[];
  /** Paise, tax included unless priceIncludesTax is false. */
  mrp: number;
  /** Selling price, paise; default the MRP. */
  price?: number;
  priceIncludesTax?: boolean;
  gstRule?: 'apparel_slab' | 'fixed';
  fixedRateBp?: number;
  /** Opening pieces per pair, keyed "colourId|sizeId". */
  openingStock?: Record<string, number>;
  /** A brand's own barcode per pair, keyed "colourId|sizeId"; other pairs get an in-store EAN-13. */
  barcodes?: Record<string, string>;
  locationId?: string;
}

export interface CreatedVariant { id: string; sku: string; barcode: string; colourId: string; sizeId: string; opening: number }
export interface CreatedStyle { styleId: string; code: string; variants: CreatedVariant[]; labels: number }

const bad = (field: string, msg: string): never => { throw new AppError('VALIDATION', msg, 400, { fields: { [field]: msg } }); };
const isMoney = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= MAX_PRICE;

export function defaultLocation(ctx: Ctx): string {
  const s = get<{ value: string }>(ctx.db, "SELECT value FROM settings WHERE key='default_location'");
  if (!s) throw new AppError('NOT_SETUP', 'This shop has not been set up yet.', 409);
  return s.value;
}

function nameRow(ctx: Ctx, table: 'brand' | 'category', name: string | undefined): string | null {
  const n = name?.trim().replace(/\s+/g, ' ');
  if (!n) return null;
  const found = get<{ id: string }>(ctx.db, `SELECT id FROM ${table} WHERE name = ?`, n);
  if (found) return found.id;
  const id = ctx.ids.next();
  run(ctx.db, `INSERT INTO ${table}(id, name, created_at) VALUES (?,?,?)`, id, n, ctx.clock.now());
  return id;
}

function uniqueStyleCode(ctx: Ctx, wanted: string | undefined, name: string): string {
  if (wanted?.trim()) {
    const c = codePart(wanted);
    if (!c || c.length > 12) bad('code', 'The style code is 1 to 12 letters or digits.');
    if (get(ctx.db, 'SELECT 1 FROM style WHERE code = ?', c)) bad('code', `The style code ${c} is already used.`);
    return c;
  }
  const base = shortCode(name);
  if (!get(ctx.db, 'SELECT 1 FROM style WHERE code = ?', base)) return base;
  for (let i = 2; i < 10_000; i++) {
    const c = `${base}${i}`;
    if (!get(ctx.db, 'SELECT 1 FROM style WHERE code = ?', c)) return c;
  }
  throw new AppError('CODE_EXHAUSTED', 'Give this style its own code.', 409);
}

function nextBarcode(ctx: Ctx): string {
  for (;;) {
    const n = Number(get<{ value: string }>(ctx.db, "SELECT value FROM settings WHERE key='barcode_next'")!.value);
    run(ctx.db, "UPDATE settings SET value = ? WHERE key='barcode_next'", String(n + 1));
    const code = inStoreEan13(n);
    if (!get(ctx.db, 'SELECT 1 FROM variant WHERE barcode = ?', code)) return code; // skip one a brand already uses
  }
}

export function createStyle(ctx: Ctx, requestId: string, actor: Actor, input: StyleInput): CreatedStyle {
  assertPerm(actor, 'catalog.write');
  const name = input.name?.trim().replace(/\s+/g, ' ');
  if (!name) bad('name', 'Enter the style name.');
  if (name!.length > 80) bad('name', 'Keep the style name under 80 characters.');
  if (!isMoney(input.mrp) || input.mrp === 0) bad('mrp', 'Enter the MRP.');
  const price = input.price ?? input.mrp;
  if (!isMoney(price)) bad('price', 'Enter the selling price.');
  if (price > input.mrp) bad('price', 'The selling price cannot be more than the MRP.');
  if (input.hsnCode && !/^\d{4}(\d{2}){0,2}$/.test(input.hsnCode)) bad('hsnCode', 'HSN is 4, 6 or 8 digits.');
  const gstRule = input.gstRule ?? 'apparel_slab';
  if (gstRule === 'fixed' && !(Number.isSafeInteger(input.fixedRateBp) && input.fixedRateBp! >= 0 && input.fixedRateBp! <= 10000)) bad('fixedRateBp', 'Choose the GST rate.');
  if (!Array.isArray(input.colourIds) || !input.colourIds.length) bad('colourIds', 'Pick at least one colour.');
  if (new Set(input.colourIds).size !== input.colourIds.length) bad('colourIds', 'A colour is picked twice.');

  return runCommand(ctx, requestId, 'catalog.createStyle', actor, () => {
    if (!get(ctx.db, 'SELECT 1 FROM size_set WHERE id = ?', input.sizeSetId)) bad('sizeSetId', 'Choose a size set.');
    const setSizes = all<{ id: string; label: string }>(ctx.db, 'SELECT id, label FROM size WHERE size_set_id = ? ORDER BY sort_order', input.sizeSetId);
    const sizes = input.sizeIds ? setSizes.filter((s) => input.sizeIds!.includes(s.id)) : setSizes;
    if (input.sizeIds && sizes.length !== new Set(input.sizeIds).size) bad('sizeIds', 'A size does not belong to this size set.');
    if (!sizes.length) bad('sizeIds', 'Pick at least one size.');
    const colours = input.colourIds.map((id) => get<{ id: string; code: string }>(ctx.db, 'SELECT id, code FROM colour WHERE id = ?', id) ?? bad('colourIds', 'A colour no longer exists.'));
    const locationId = input.locationId ?? defaultLocation(ctx);
    if (!get(ctx.db, 'SELECT 1 FROM location WHERE id = ?', locationId)) bad('locationId', 'Choose where the stock is.');

    const keys = new Set(colours.flatMap((c) => sizes.map((s) => `${c.id}|${s.id}`)));
    for (const [k, q] of Object.entries(input.openingStock ?? {})) {
      if (!keys.has(k)) bad('openingStock', 'Opening stock was given for a size or colour this style does not have.');
      if (!Number.isSafeInteger(q) || q < 0 || q > MAX_OPENING_QTY) bad('openingStock', `Opening stock is a whole number from 0 to ${MAX_OPENING_QTY}.`);
    }
    const seen = new Set<string>();
    for (const [k, b] of Object.entries(input.barcodes ?? {})) {
      if (!keys.has(k)) bad('barcodes', 'A barcode was given for a size or colour this style does not have.');
      if (!isValidGtin(b)) bad('barcodes', `${b} is not a valid barcode (check digit).`);
      if (seen.has(b) || get(ctx.db, 'SELECT 1 FROM variant WHERE barcode = ?', b)) bad('barcodes', `The barcode ${b} is already used.`);
      seen.add(b);
    }

    const now = ctx.clock.now();
    const code = uniqueStyleCode(ctx, input.code, name!);
    const styleId = ctx.ids.next();
    run(ctx.db, `INSERT INTO style(id, code, name, brand_id, category_id, hsn_code, size_set_id, season, fabric, gst_rule, fixed_rate_bp,
      price_includes_tax, mrp, price, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      styleId, code, name!, nameRow(ctx, 'brand', input.brand), nameRow(ctx, 'category', input.category), input.hsnCode ?? null,
      input.sizeSetId, input.season?.trim() || null, input.fabric?.trim() || null, gstRule, gstRule === 'fixed' ? input.fixedRateBp! : null,
      input.priceIncludesTax === false ? 0 : 1, input.mrp, price, now, now);

    const variants: CreatedVariant[] = [];
    for (const c of colours) for (const s of sizes) {
      const key = `${c.id}|${s.id}`;
      const id = ctx.ids.next();
      const sku = variantSku(code, c.code, s.label);
      if (get(ctx.db, 'SELECT 1 FROM variant WHERE sku = ?', sku)) throw new AppError('SKU_TAKEN', `The item code ${sku} is already used.`, 409);
      const barcode = input.barcodes?.[key] ?? nextBarcode(ctx);
      run(ctx.db, 'INSERT INTO variant(id, style_id, colour_id, size_id, sku, barcode, mrp, price, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        id, styleId, c.id, s.id, sku, barcode, input.mrp, price, now, now);
      const opening = input.openingStock?.[key] ?? 0;
      if (opening > 0) {
        run(ctx.db, "INSERT INTO stock_move(id, variant_id, location_id, qty, reason, ref_type, ref_id, user_id, created_at) VALUES (?,?,?,?, 'opening', 'style', ?, ?, ?)",
          ctx.ids.next(), id, locationId, opening, styleId, actor.userId, now);
      }
      variants.push({ id, sku, barcode, colourId: c.id, sizeId: s.id, opening });
    }
    audit(ctx, actor.userId, 'style.create', 'style', styleId, { code, variants: variants.length });
    return { styleId, code, variants, labels: variants.reduce((a, v) => a + v.opening, 0) };
  });
}

export interface ScanHit {
  variantId: string; styleId: string; styleCode: string; name: string; sku: string; barcode: string;
  colour: string; size: string; mrp: number; price: number; priceIncludesTax: boolean; hsnCode: string | null;
  rate: RateRule; onHand: number;
}

export function rateRuleOf(row: { gst_rule: string; fixed_rate_bp: number | null }): RateRule {
  return row.gst_rule === 'fixed' ? { kind: 'fixed', rateBp: row.fixed_rate_bp! } : { kind: 'slab', rule: APPAREL_SLAB_2025 };
}

/** A scanned barcode or a typed item code. null when nothing matches. */
export function findByScan(ctx: Ctx, actor: Actor, text: string, locationId?: string): ScanHit | null {
  assertPerm(actor, 'catalog.read');
  const t = text.trim().toUpperCase();
  if (!t || t.length > 32) return null;
  const loc = locationId ?? defaultLocation(ctx);
  const r = get<{ vid: string; sid: string; code: string; name: string; sku: string; barcode: string; colour: string; size: string; mrp: number;
    price: number; pit: number; hsn: string | null; gst_rule: string; fixed_rate_bp: number | null; on_hand: number | null }>(ctx.db,
    `SELECT v.id vid, s.id sid, s.code, s.name, v.sku, v.barcode, c.name colour, z.label size, v.mrp, v.price, s.price_includes_tax pit,
       s.hsn_code hsn, s.gst_rule, s.fixed_rate_bp,
       (SELECT SUM(qty) FROM stock_move m WHERE m.variant_id = v.id AND m.location_id = ?) on_hand
     FROM variant v JOIN style s ON s.id = v.style_id JOIN colour c ON c.id = v.colour_id JOIN size z ON z.id = v.size_id
     WHERE (v.barcode = ? OR v.sku = ?) AND v.active = 1 AND s.active = 1`, loc, t, t);
  if (!r) return null;
  return { variantId: r.vid, styleId: r.sid, styleCode: r.code, name: r.name, sku: r.sku, barcode: r.barcode, colour: r.colour, size: r.size,
    mrp: r.mrp, price: r.price, priceIncludesTax: r.pit === 1, hsnCode: r.hsn, rate: rateRuleOf(r), onHand: r.on_hand ?? 0 };
}

/** Styles whose name or code starts with the words typed, for the search list under the scan box. */
export function searchStyles(ctx: Ctx, actor: Actor, q: string, limit = 8): Array<{ styleId: string; code: string; name: string; price: number }> {
  assertPerm(actor, 'catalog.read');
  const words = q.normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 5);
  if (!words.length) return [];
  const match = words.map((w) => `"${w}"*`).join(' ');
  return all<{ styleId: string; code: string; name: string; price: number }>(ctx.db,
    `SELECT s.id styleId, s.code, s.name, s.price FROM style_fts f JOIN style s ON s.id = f.style_id
     WHERE style_fts MATCH ? AND s.active = 1 ORDER BY rank LIMIT ?`, match, Math.min(50, Math.max(1, limit)));
}

export interface StyleGrid {
  styleId: string; code: string; name: string;
  sizes: Array<{ id: string; label: string }>;
  colours: Array<{ id: string; name: string; hex: string | null }>;
  /** cells[colour][size]: pieces on hand, or null where the style has no such variant. */
  cells: Array<Array<number | null>>;
  total: number;
}

/** Stock of one style as a size x colour grid, the way shop staff read it. */
export function styleGrid(ctx: Ctx, actor: Actor, styleId: string, locationId?: string): StyleGrid {
  assertPerm(actor, 'stock.read');
  const s = get<{ id: string; code: string; name: string }>(ctx.db, 'SELECT id, code, name FROM style WHERE id = ?', styleId);
  if (!s) throw new AppError('NOT_FOUND', 'This style no longer exists.', 404);
  const loc = locationId ?? defaultLocation(ctx);
  const rows = all<{ colour_id: string; cname: string; hex: string | null; size_id: string; label: string; ord: number; qty: number | null }>(ctx.db,
    `SELECT v.colour_id, c.name cname, c.hex, v.size_id, z.label, z.sort_order ord,
       (SELECT SUM(qty) FROM stock_move m WHERE m.variant_id = v.id AND m.location_id = ?) qty
     FROM variant v JOIN colour c ON c.id = v.colour_id JOIN size z ON z.id = v.size_id
     WHERE v.style_id = ? ORDER BY v.created_at, z.sort_order`, loc, styleId);
  const sizes: StyleGrid['sizes'] = [], colours: StyleGrid['colours'] = [];
  for (const r of [...rows].sort((a, b) => a.ord - b.ord)) if (!sizes.some((x) => x.id === r.size_id)) sizes.push({ id: r.size_id, label: r.label });
  for (const r of rows) if (!colours.some((x) => x.id === r.colour_id)) colours.push({ id: r.colour_id, name: r.cname, hex: r.hex });
  const cells = colours.map((c) => sizes.map((z) => {
    const r = rows.find((x) => x.colour_id === c.id && x.size_id === z.id);
    return r ? r.qty ?? 0 : null;
  }));
  return { styleId: s.id, code: s.code, name: s.name, sizes, colours, cells, total: cells.flat().reduce<number>((a, n) => a + (n ?? 0), 0) };
}

/** A stock correction with a reason (damage, found, count). Never edits a past move. */
export function adjustStock(ctx: Ctx, requestId: string, actor: Actor, input: { variantId: string; qty: number; note: string; locationId?: string }): { onHand: number } {
  assertPerm(actor, 'stock.write');
  if (!Number.isSafeInteger(input.qty) || input.qty === 0 || Math.abs(input.qty) > MAX_OPENING_QTY) bad('qty', 'Enter the number of pieces to add or take away.');
  const note = input.note?.trim();
  if (!note) bad('note', 'Say why the stock changes, for example "damaged" or "found in the back room".');
  return runCommand(ctx, requestId, 'stock.adjust', actor, () => {
    if (!get(ctx.db, 'SELECT 1 FROM variant WHERE id = ?', input.variantId)) throw new AppError('NOT_FOUND', 'This item no longer exists.', 404);
    const loc = input.locationId ?? defaultLocation(ctx);
    const before = get<{ q: number | null }>(ctx.db, 'SELECT SUM(qty) q FROM stock_move WHERE variant_id = ? AND location_id = ?', input.variantId, loc)!.q ?? 0;
    if (before + input.qty < 0) bad('qty', `Only ${before} in stock: you cannot take away ${-input.qty}.`);
    run(ctx.db, "INSERT INTO stock_move(id, variant_id, location_id, qty, reason, note, user_id, created_at) VALUES (?,?,?,?, 'adjust', ?, ?, ?)",
      ctx.ids.next(), input.variantId, loc, input.qty, note!, actor.userId, ctx.clock.now());
    audit(ctx, actor.userId, 'stock.adjust', 'variant', input.variantId, { qty: input.qty, note });
    return { onHand: before + input.qty };
  });
}
