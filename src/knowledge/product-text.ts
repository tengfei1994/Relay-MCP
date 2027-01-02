/** Extracted PDF text has its own revision identity. A historical html-2 label
 * alone does not prove a binary source was decoded successfully. */
export const PDF_PARSER_VERSION = "pdf-parse-1";

export function productTextIssue(body: string): string | undefined {
  if (!body.trim()) return "empty text";
  if (/^\s*\[(?:CHM archive:|PDF source:)/i.test(body)) return "archive placeholder";
  if (/^\s*%PDF-\d|^ITSF\x03|[\x00-\x08\x0b\x0e-\x1f]/.test(body)) return "binary data";
  if (body.includes("\ufffd") && (body.match(/\ufffd/g)?.length ?? 0) * 100 > body.length) return "damaged text";
  return undefined;
}

/** Some compiled help has an undecodable separator between words. Keep the
 * gap, without guessing at missing code or changing the original source. */
export function cleanChmText(body: string): string {
  return body.replace(/(?<=[ \t])\ufffd(?=[ \t])/g, "");
}
