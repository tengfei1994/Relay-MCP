import { parse, type DefaultTreeAdapterMap } from "parse5";
import type { Figure } from "./product-image-import.js";

// Frozen text renderer used when these documents were ingested (html-2).
// The source hash and the complete rendered text must both match before any write.
function decode(value: string): string { return value.replace(/&nbsp;|&#160;|&#xA0;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'"); }

export function legacyHtmlBody(source: string): string {
  let text = source.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<(?:nav|aside|footer|header)[^>]*>[\s\S]*?<\/(?:nav|aside|footer|header)>/gi, "");
  text = text.replace(/<div[^>]*class=["'][^"']*i-page-title-text[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi, "\n# $1\n").replace(/<div[^>]*class=["'][^"']*i-section-heading[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi, "\n## $1\n").replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, d, b) => `\n${"#".repeat(Number(d))} ${b}\n`);
  text = text.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, b) => `\n\n\`\`\`\n${b}\n\`\`\`\n`).replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_m, b) => `\n${b}\n`).replace(/<tr[^>]*>/gi, "\n").replace(/<\/(?:tr)>/gi, "\n").replace(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi, (_m, b) => ` | ${b} `).replace(/<br\s*\/?\s*>/gi, "\n").replace(/<\/(?:p|div|li|td|th)>/gi, "\n").replace(/<[^>]+>/g, "");
  return decode(text).replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/^([#]{1,6})\s*\n\s*([^\n#][^\n]*)/gm, "$1 $2").split("\n").map((line) => line.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

type Image = Pick<Figure, "src" | "caption" | "linked"> & { offset: number };
const decoration = /(?:^|\/)(?:Images-CSS-Skin|GeneratedImages\/Equations|template\/packages)(?:\/|$)|(?:^|\/)(?:thermo_scientific_)?logo(?:[_.-]|$)/i;
const marker = /\uE000relayFig(\d+)\uE001/g;

function sourceImages(source: string) {
  const images: Image[] = [];
  // Most legacy developer pages contain only the vendor logo or template icons.
  const tags = source.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi);
  if (![...tags].some(tag => !decoration.test(tag[1]))) return images;
  function visit(node: DefaultTreeAdapterMap["node"], linked?: string, title?: string) {
    if ("tagName" in node) {
      const attr = (key: string) => node.attrs.find(a => a.name === key)?.value;
      if (["head", "script", "style", "template", "nav", "aside", "footer", "header", "noscript", "pre", "code"].includes(node.tagName)) return;
      if (node.tagName === "a") { linked = attr("href"); title = attr("data-mc-popup-alt"); }
      const src = attr("src"), location = node.sourceCodeLocation;
      if (node.tagName === "img" && location && src && !decoration.test(src) && !/\blogoimage\b/i.test(attr("class") ?? "")) {
        images.push({ src, linked, caption: attr("alt") || attr("title") || title || "", offset: location.endOffset });
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child, linked, title);
  }
  visit(parse(source, { sourceCodeLocationInfo: true }));
  return images.sort((a, b) => a.offset - b.offset);
}

export function legacyHtmlFigures(source: string, body: string): Figure[] {
  if (!body || !/<img\b/i.test(source)) return [];
  if (source.length > 8 * 1024 * 1024 || body.length > 4 * 1024 * 1024 || source.includes("\uE000relayFig")) throw new Error("Unsupported legacy page");
  const images = sourceImages(source);
  if (!images.length) return [];

  // html-2 removed tags before trimming lines. Carry numbered positions through
  // its renderer, then walk the unchanged text in order. This disambiguates
  // repeated instructions without searching by title, caption or file name.
  let annotated = "", offset = 0;
  for (const [i, image] of images.entries()) {
    annotated += source.slice(offset, image.offset) + "\uE000relayFig" + i + "\uE001";
    offset = image.offset;
  }
  const marked = legacyHtmlBody(annotated + source.slice(offset));
  const sections = [{ start: 0, end: body.length, path: "" }];
  const headings: string[] = [];
  for (const heading of body.matchAll(/^(#{1,6})[ \t]+(.+)$/gm)) {
    sections.at(-1)!.end = heading.index;
    headings.length = heading[1].length - 1;
    headings.push(heading[2].trim());
    sections.push({ start: heading.index, end: body.length, path: headings.filter(Boolean).join(" / ").slice(0, 400) });
  }
  let pos = 0, previous = 0, sectionIndex = 0;
  const result: Figure[] = [];
  const advance = (end: number) => {
    for (let i = previous; i < end; i++) {
      if (/\s/.test(marked[i])) continue;
      while (pos < body.length && /\s/.test(body[pos])) pos++;
      if (body[pos++] !== marked[i]) throw new Error("Legacy image position mismatch");
    }
  };
  for (const tag of marked.matchAll(marker)) {
    advance(tag.index);
    previous = tag.index + tag[0].length;
    const { src, linked, caption } = images[Number(tag[1])];
    // An image-only paragraph has no text offset of its own. Anchor it to the
    // preceding step, keeping adjacent images distinct within the same section.
    const start = Math.max(pos - 1, result.at(-1)?.end ?? 0);
    while (sections[sectionIndex].end <= Math.max(0,pos - 1) && sections[sectionIndex + 1]) sectionIndex++;
    const section = sections[sectionIndex];
    result.push({ src, linked, caption, start, end: start + 1, section });
  }
  advance(marked.length);
  if (body.slice(pos).trim()) throw new Error("Incomplete legacy image positions");
  // A trailing gallery may have no whitespace left after html-2 trimmed it.
  // Fit its ordered slots backwards without crossing a heading or changing text.
  let limit = body.length;
  for (let index = result.length - 1; index >= 0; index--) {
    const image = result[index];
    image.end = Math.min(image.end, limit, image.section.end);
    image.start = limit = image.end - 1;
    if (image.start < image.section.start) throw new Error("Ambiguous consecutive legacy figures");
  }
  return result;
}
