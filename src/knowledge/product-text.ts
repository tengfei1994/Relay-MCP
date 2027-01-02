import { isUtf8 } from "node:buffer";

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

/** Only remove a broken separator from undecodable prose. Preserve valid
 * UTF-8 literals and leave code-bearing pages untouched when in doubt. */
export function cleanChmText(body: string, raw: Buffer): string {
  if (!body.includes("\ufffd") || isUtf8(raw)) return body;
  // The legacy Windows bullet (0x95) between spaces is the only known
  // separator. An arbitrary invalid byte may instead be a unit or operator.
  const repaired = Buffer.from(raw.toString("latin1").replace(/(?<=[ \t])\x95(?=[ \t])/g," "),"latin1");
  if (!isUtf8(repaired) || raw.includes("\ufffd") ||
      /<\s*(?:pre|code|kbd|samp|textarea)\b|codeSnippetBody|&#(?:65533|xfffd);/i.test(raw.toString("utf8")) ||
      /\x60|^ {0,3}~~~|^(?: {4}|\t)/m.test(body)) throw new Error("Unrecognized CHM text encoding");
  return body.replace(/(?<=[ \t])\ufffd(?=[ \t])/g, "");
}
