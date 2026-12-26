import type { KnowledgeStore } from "./store.js";
import { productImageLookup, type ProductImage } from "./product-images.js";
import { comparePixels, imageSignatures } from "./product-image-similarity.js";
import { MigrationController } from "./migration-control.js";

type Status = "added" | "removed" | "unchanged" | "moved" | "modified" | "similar";
export interface ImageChange {
  status: Status;
  left?: ProductImage;
  right?: ProductImage;
  hashDistance?: number;
  changedRegions?: number[];
}

function figures(store: KnowledgeStore, documentId: string) {
  const lookup = productImageLookup(store);
  const result: ProductImage[] = [];
  for (;;) {
    const page = lookup({ documentId }, { imageOffset: result.length });
    result.push(...page.images);
    if (result.length >= page.imageCount) return result;
  }
}

// Match exact files across the entire document before considering changed
// slots. An inserted screenshot must not shift every subsequent comparison.
export async function compareDocumentImages(store: KnowledgeStore, leftId: string, rightId: string): Promise<ImageChange[]> {
  const read = store.db.transaction(() => {
    if (new MigrationController(store).activeProductProvider() !== "relay_local") throw new Error("Product provider changed during comparison");
    const allowed = store.db.prepare(`SELECT 1 FROM knowledge_documents d JOIN knowledge_product_classifications c ON c.document_id=d.id
      WHERE d.id=? AND d.kind='product_document' AND d.lifecycle IN ('approved','verified') AND c.classification='product'`);
    if (!allowed.get(leftId) || !allowed.get(rightId)) throw new Error("Product document not found or access denied");
    return [figures(store, leftId), figures(store, rightId)];
  });
  const [left, right] = read();
  const pairs = new Map<ProductImage, ProductImage>();
  const unused = new Set(right);
  function pair(matches: (a: ProductImage, b: ProductImage) => boolean) {
    for (const a of left) {
      if (pairs.has(a)) continue;
      for (const b of unused) if (a.variant === b.variant && matches(a, b)) {
        pairs.set(a, b);
        unused.delete(b);
        break;
      }
    }
  }
  const sameSlot = (a: ProductImage, b: ProductImage) => a.sectionPath === b.sectionPath && a.caption === b.caption;
  pair((a,b) => a.sha256 === b.sha256 && sameSlot(a,b));
  pair((a,b) => a.sha256 === b.sha256);
  const signatures = await imageSignatures(store, [...left.filter(a => !pairs.has(a)), ...unused]);
  pair((a,b) => !!comparePixels(a,b,signatures,true)?.similar && sameSlot(a,b));
  pair((a,b) => !!comparePixels(a,b,signatures,true)?.similar);
  pair(sameSlot);
  // Verify both publication and occurrence identity after asynchronous decode.
  if (JSON.stringify(read()) !== JSON.stringify([left,right])) throw new Error("Product images changed during comparison");
  const changes = left.map((a): ImageChange => {
    const b = pairs.get(a);
    if (!b) return { status: "removed", left: a };
    if (a.sha256 === b.sha256) return { status: sameSlot(a,b) ? "unchanged" : "moved", left: a, right: b };
    const pixels = comparePixels(a,b,signatures);
    return { status: pixels?.similar ? "similar" : "modified", left: a, right: b,
      hashDistance: pixels?.hashDistance, changedRegions: pixels?.changedRegions };
  });
  for (const b of unused) changes.push({ status: "added", right: b });
  return changes;
}
