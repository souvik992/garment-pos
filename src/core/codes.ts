// Item codes and barcodes for apparel variants.
// SKU: STYLE-COLOUR-SIZE, e.g. "KRT-SKY-M", printed on the label and typed when a tag will not scan.
// Barcode: EAN-13 in the restricted-circulation range (prefix 2, for use inside one company, GS1), so in-store codes can
// never clash with a brand's own GS1 barcode. A brand's barcode can be stored instead when the goods arrive with one.

/** EAN-13 / EAN-8 / UPC check digit for the digits before it. */
export function gtinCheckDigit(body: string): number {
  if (!/^\d+$/.test(body)) throw new RangeError('barcode body must be digits');
  let sum = 0;
  // weights 3,1,3,1... from the rightmost body digit
  for (let i = 0; i < body.length; i++) {
    const d = Number(body[body.length - 1 - i]);
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10;
}

export function isValidGtin(code: string): boolean {
  if (!/^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(code)) return false;
  return gtinCheckDigit(code.slice(0, -1)) === Number(code.at(-1));
}

/** In-store EAN-13 for sequence n: "2" + 11-digit n + check digit. */
export function inStoreEan13(n: number): string {
  if (!Number.isSafeInteger(n) || n < 1 || n > 99_999_999_999) throw new RangeError('barcode sequence out of range');
  const body = '2' + String(n).padStart(11, '0');
  return body + gtinCheckDigit(body);
}

/** A code part: capitals and digits only, e.g. "Sky blue" -> "SKYBLUE"; "UK 8" -> "UK8". */
export function codePart(s: string): string {
  return s.normalize('NFKD').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** A starting code from a name: its first `len` letters and digits ("Linen kurta" -> "LIN"). The caller makes it unique. */
export function shortCode(name: string, len = 3): string {
  const c = codePart(name).slice(0, len);
  if (!c) throw new RangeError('name has no letters or digits');
  return c;
}

export const SKU = /^[A-Z0-9]{1,12}(-[A-Z0-9]{1,12}){2}$/;

export function variantSku(styleCode: string, colourCode: string, sizeLabel: string): string {
  const sku = `${codePart(styleCode)}-${codePart(colourCode)}-${codePart(sizeLabel)}`;
  if (!SKU.test(sku)) throw new RangeError(`cannot make an item code from "${styleCode}", "${colourCode}", "${sizeLabel}"`);
  return sku;
}
