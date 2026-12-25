import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readPublicProduct } from "./product-search-v2.js";
import type { ProductImage } from "./product-images.js";
import { MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS } from "./product-image-import.js";
import type { KnowledgeStore } from "./store.js";

type Product = Awaited<ReturnType<typeof readPublicProduct>>;
class ImageUnavailable extends Error {}
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const fileName = (image: ProductImage) => image.imageId + (image.mimeType === "image/png" ? ".png" : ".jpg");

function assertDeliveryEnabled(mode: "PREVIEW" | "DOWNLOAD") {
  const value = process.env[`KNOWLEDGE_IMAGE_${mode}_ENABLED`];
  if (value !== undefined && !/^(true|1)$/i.test(value.trim())) throw new Error("Product image delivery disabled");
}

function binding(doc: Product): string {
  return hash(JSON.stringify([doc.documentId, doc.chunkId, "externalDocumentId" in doc ? doc.externalDocumentId : null,
    doc.sourceSha256, doc.version, hash(String(doc.body)), doc.images?.map(image => image.imageId)]));
}

function original(store: KnowledgeStore, image: ProductImage): Buffer {
  const row = store.db.prepare(
    "SELECT b.content FROM knowledge_product_images i JOIN knowledge_image_blobs b ON b.sha256=i.sha256 " +
    "WHERE i.id=? AND b.sha256=? AND b.bytes<=?"
  ).get(image.imageId, image.sha256, MAX_IMAGE_BYTES) as { content: Buffer } | undefined;
  if (!row || row.content.length !== image.bytes || hash(row.content) !== image.sha256) throw new ImageUnavailable("Product image unavailable");
  return row.content;
}

async function preview(bytes: Buffer) {
  try {
    const { default: sharp } = await import("sharp");
    const pipeline = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" });
    const info = await pipeline.metadata();
    if (!["jpeg", "png"].includes(info.format) || (info.pages ?? 1) > 1) throw new Error();
    const resized = pipeline.rotate().resize(1280, 1280, { fit: "inside", withoutEnlargement: true });
    const png = await resized.clone().png().toBuffer();
    if (png.length <= 1_500_000) return { type: "image" as const, mimeType: "image/png", data: png.toString("base64") };
    const jpg = await resized.flatten({ background: "white" }).jpeg({ quality: 85 }).toBuffer();
    if (jpg.length > 1_500_000) throw new Error();
    return { type: "image" as const, mimeType: "image/jpeg", data: jpg.toString("base64") };
  } catch { throw new ImageUnavailable("Product image cannot be decoded within preview limits"); }
}

/** Preserve input slots for failed images. Access and source checks apply to the entire selection. */
export async function previewProductImages(store: KnowledgeStore, doc: Product) {
  assertDeliveryEnabled("PREVIEW");
  const images = doc.images ?? [];
  const blocks: (Awaited<ReturnType<typeof preview>> | null)[] = [];
  for (const image of images) {
    try { blocks.push(await preview(original(store, image))); }
    catch (error) {
      if (!(error instanceof ImageUnavailable)) throw error;
      blocks.push(null);
    }
  }
  if (images.length) {
    const current = await readPublicProduct(store, { documentId: String(doc.documentId), chunkId: doc.chunkId as string | undefined,
      imageMode: "refs", imageIds: images.map(item => item.imageId) });
    if (binding(current) !== binding(doc)) throw new Error("Product image source changed");
  }
  return blocks;
}

/** Single-image consumers must never send a substitute image to a provider or browser. */
export async function previewProductImage(store: KnowledgeStore, doc: Product) {
  if (doc.images?.length !== 1) throw new Error("Choose exactly one product image");
  const [block] = await previewProductImages(store, doc);
  if (!block) throw new ImageUnavailable("Product image preview unavailable");
  return block;
}

export function issueImageDownload(store: KnowledgeStore, actor: { id: number; tokenDbId?: number }, doc: Product) {
  assertDeliveryEnabled("DOWNLOAD");
  if (!actor.tokenDbId || doc.images?.length !== 1) throw new Error("A current MCP token and one product image are required");
  const image = doc.images[0];
  const id = randomUUID(), token = randomBytes(32).toString("base64url");
  const now = Date.now(), expiresAt = now + 5 * 60 * 1000;
  store.db.prepare("DELETE FROM knowledge_image_downloads WHERE expires_at<=?").run(now);
  store.db.prepare("INSERT INTO knowledge_image_downloads(id,token_hash,expires_at,user_id,mcp_token_id,image_id,document_id,chunk_id,binding) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(id, hash(token), expiresAt, actor.id, actor.tokenDbId, image.imageId, doc.documentId, doc.chunkId ?? null, binding(doc));
  const base = (process.env.RELAY_PUBLIC_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  return { downloadUrl: `${base}/api/downloads/knowledge-images/${id}`, token, tokenHeader: "X-Relay-Download-Token",
    expiresAt: new Date(expiresAt).toISOString(), fileName: fileName(image), imageId: image.imageId,
    sha256: image.sha256, bytes: image.bytes, contentType: image.mimeType };
}

/** The download secret is short-lived and never authorizes a different current publication. */
export async function downloadProductImage(store: KnowledgeStore, id: string, token: string, authorize: (userId: number, tokenId: number) => void) {
  assertDeliveryEnabled("DOWNLOAD");
  const session = store.db.prepare("SELECT * FROM knowledge_image_downloads WHERE id=? AND expires_at>?").get(id, Date.now()) as
    { token_hash: string; user_id: number; mcp_token_id: number; image_id: string; document_id: string; chunk_id: string | null; binding: string } | undefined;
  if (!session || !timingSafeEqual(Buffer.from(session.token_hash), Buffer.from(hash(token)))) throw new Error("Image download denied");
  authorize(session.user_id, session.mcp_token_id);
  const doc = await readPublicProduct(store, { documentId: session.document_id, chunkId: session.chunk_id ?? undefined,
    imageMode: "refs", imageIds: [session.image_id] });
  const image = doc.images?.[0];
  if (!image || binding(doc) !== session.binding) throw new Error("Image source changed");
  const bytes = original(store, image);
  // Verify that the full original decodes, including for callers who skipped preview.
  await preview(bytes);
  const current = await readPublicProduct(store, { documentId: session.document_id, chunkId: session.chunk_id ?? undefined,
    imageMode: "refs", imageIds: [session.image_id] });
  authorize(session.user_id, session.mcp_token_id);
  const active = store.db.prepare("SELECT 1 FROM knowledge_image_downloads WHERE id=? AND token_hash=? AND expires_at>?")
    .get(id, session.token_hash, Date.now());
  if (!active || binding(current) !== session.binding) throw new Error("Image download expired");
  store.audit({ actorId: session.user_id, action: "knowledge.image.download", entityType: "product_image", entityId: image.imageId, details: { bytes: bytes.length } });
  return { bytes, mimeType: image.mimeType, sha256: image.sha256, fileName: fileName(image) };
}
