import { createHash } from "node:crypto";
import type { KnowledgeStore } from "./store.js";
import type { ProductImage } from "./product-images.js";
import { MAX_IMAGE_PIXELS } from "./product-image-import.js";

interface Signature {
  pixels: Buffer;
  hash: Uint8Array;
  detail: number;
}
type Signatures = Map<string, Signature>;
const caches = new WeakMap<KnowledgeStore, Signatures>();
const side = 32;

// Keep a small colour thumbnail alongside the horizontal difference hash.
// A flat image, or two dialogs with the same outline, can share a dHash.
async function fingerprint(bytes: Buffer): Promise<Signature> {
  const { default: sharp } = await import("sharp");
  const pixels = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" })
    .flatten({ background: "white" }).resize(side, side, { fit: "fill" }).toColourspace("srgb").removeAlpha().raw().toBuffer();
  const hash = new Uint8Array(16 * 16);
  const gray = (i: number) => (pixels[i] + 2 * pixels[i + 1] + pixels[i + 2]) / 4;
  let detail = 0;
  for (let y = 0; y < side; y += 2) for (let x = 0; x < side; x += 2) {
    const i = (y * side + x) * 3;
    const d = gray(i) - gray(i + 3);
    if (Math.abs(d) >= 4) detail++;
    hash[(y * side / 4) + x / 2] = d > 2 ? 1 : 0;
  }
  return { pixels, hash, detail };
}

// Call only after productImageLookup has verified the source. The cache holds
// no IDs, permissions or captions. Limit cold reads even on large galleries.
export async function imageSignatures(store: KnowledgeStore, images: ProductImage[]): Promise<Signatures> {
  const results: Signatures = new Map();
  if (new Set(images.map(image => image.sha256)).size < 2) return results;
  const cache = caches.get(store) ?? new Map<string, Signature>();
  caches.set(store, cache);
  const read = store.db.prepare("SELECT b.content FROM knowledge_product_images i JOIN knowledge_image_blobs b ON b.sha256=i.sha256 WHERE i.id=? AND i.sha256=?");
  let bytes = 48 * 1024 * 1024, pixels = 64_000_000, remaining = 96;
  for (const image of images) {
    if (results.has(image.sha256)) continue;
    let value = cache.get(image.sha256);
    if (!value) {
      if (!remaining || image.bytes > bytes || image.width * image.height > pixels) continue;
      remaining--;
      bytes -= image.bytes;
      pixels -= image.width * image.height;
      const row = read.get(image.imageId, image.sha256) as { content: Buffer } | undefined;
      if (!row || createHash("sha256").update(row.content).digest("hex") !== image.sha256) continue;
      try { value = await fingerprint(row.content); } catch { continue; }
      if (cache.size >= 2048) cache.delete(cache.keys().next().value!);
      cache.set(image.sha256, value);
    }
    results.set(image.sha256, value);
  }
  return results;
}

export function comparePixels(left: ProductImage, right: ProductImage, signatures: Signatures, similarOnly = false) {
  const a = signatures.get(left.sha256), b = signatures.get(right.sha256);
  if (!a || !b) return;
  const sameShape = Math.abs(left.width * right.height / (left.height * right.width) - 1) <= 0.02;
  const detailed = Math.min(a.detail, b.detail) >= 8;
  if (similarOnly && (!sameShape || !detailed)) return;
  let distance = 0, error = 0, peak = 0;
  for (let i = 0; i < a.hash.length; i++) {
    if (a.hash[i] !== b.hash[i]) distance++;
    if (similarOnly && distance > 10) return;
  }
  const zones = new Array<number>(9).fill(0);
  for (let i = 0; i < a.pixels.length; i += 3) {
    const delta = Math.max(Math.abs(a.pixels[i] - b.pixels[i]), Math.abs(a.pixels[i+1] - b.pixels[i+1]), Math.abs(a.pixels[i+2] - b.pixels[i+2]));
    if (similarOnly && delta > 24) return;
    error += delta;
    peak = Math.max(peak, delta);
    const col = Math.floor((i / 3 % side) * 3 / side), row = Math.floor(Math.floor(i / 3 / side) * 3 / side);
    if (delta >= 12) zones[row * 3 + col]++;
  }
  const similar = sameShape && detailed && distance <= 10 && error / (side * side) <= 2 && peak <= 24;
  return { similar, hashDistance: distance, changedRegions: zones.flatMap((n, i) => n >= 3 ? [i] : []) };
}

// Suppression affects search previews only. Keep every citation and imageCount,
// even when all the pictures from a later reference have already been shown.
export function uniqueSearchImages(refs: { images?: ProductImage[] }[], signatures: Signatures) {
  const seen = new Set<string>();
  const prior: ProductImage[] = [];
  for (const ref of refs) {
    if (!ref.images) continue;
    const selected: ProductImage[] = [];
    for (const image of ref.images) {
      if (seen.has(image.sha256)) continue;
      seen.add(image.sha256);
      if (prior.some(other => comparePixels(other, image, signatures, true)?.similar)) continue;
      selected.push(image);
      if (selected.length === 3) break;
    }
    ref.images = selected;
    prior.push(...selected);
  }
}
