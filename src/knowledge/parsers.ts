/** Parsers used by the Product/Solution ingestion boundary. */
import { PDFParse } from "pdf-parse";
import { productTextIssue } from "./product-text.js";
import { renderProductHtml } from "./html-markdown.js";
export interface ParsedHelpHtml { text: string; title?: string; stableIdentifiers: Record<string, string>; links: string[]; images: string[]; sourceFormat: "madcap-html" | "innovasys-html" | "html"; }

function decode(value: string): string { return value.replace(/&nbsp;|&#160;|&#xA0;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'"); }
export function parseHelpHtml(source: string): ParsedHelpHtml {
  const value=renderProductHtml(source);
  return {text:value.markdown,title:value.title,stableIdentifiers:value.stableIdentifiers,links:value.links,images:value.images,sourceFormat:value.sourceFormat};
}

export function parseToc(source: string): Array<{ title: string; path: string; href?: string }> {
  const result: Array<{ title: string; path: string; href?: string }> = [];
  for (const match of source.matchAll(/\{"id"\s*:\s*"[^"]+"\s*,\s*"t"\s*:\s*"([^"]+)"\s*,\s*"u"\s*:\s*"([^"]+)"/g)) result.push({ title: decode(match[1]), path: match[2], href: match[2] });
  for (const match of source.matchAll(/(?:title|text|name)\s*[:=]\s*["']([^"']+)["'][\s\S]{0,300}?(?:url|href|link)\s*[:=]\s*["']([^"']+)["']/gi)) result.push({ title: match[1], path: match[2], href: match[2] });
  return result;
}

export function parseChmExtractedHtml(source: string): ParsedHelpHtml { return { ...parseHelpHtml(source), sourceFormat: "html" }; }

export async function parsePdfBytes(bytes: Uint8Array): Promise<string> {
  const parser = new PDFParse({ data: bytes });
  try {
    const result = await parser.getText();
    // The combined text can contain synthetic page counters even for scans.
    if (!result.pages.some(page => /[\p{L}\p{N}]/u.test(page.text))) {
      throw new Error("PDF contains no extractable text; OCR is required before import");
    }
    const body = result.text.trim();
    const issue = productTextIssue(body);
    if (issue) throw new Error("Invalid PDF extraction: " + issue);
    return body;
  } finally { await parser.destroy(); }
}
