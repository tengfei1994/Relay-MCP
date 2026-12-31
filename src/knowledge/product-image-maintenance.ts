import { replayOrRun } from "./api-replay.js";
import { createHash } from "node:crypto";
import type { KnowledgeStore } from "./store.js";

export type ImageUsage = {
  newFiles: number; reusedFiles: number; storedBytes: number;
  reusedReferences: number; savedBytes: number; changedReferences: number;
};
export type StoredFigure = {
  sha256: string; bytes: number; inserted: boolean; section: string; caption: string; variant: string;
};

const location = (family: string, path: string, language: string) => JSON.stringify([family, language,
  path.replaceAll("\\", "/").replace(/\.expanded-[0-9a-f]{12}\//gi, "/").replace(/(^|\/)v?\d+(?:\.\d+)+(?:[-_ ]+docs?)?\//gi, "$1")]);
const slot = (figure: Pick<StoredFigure, "section" | "caption" | "variant">) =>
  JSON.stringify([figure.section, figure.caption, figure.variant]);

/** Capture the previous edition before the importer updates source bindings.
 * Only count replacements in matching slots, never count an insertion as a change. */
export function imageUsageTracker(store: KnowledgeStore) {
  type Previous = { version: string; id: string; family: string; path: string; language: string };
  type Old = Pick<StoredFigure, "sha256" | "section" | "caption" | "variant">;
  type Edition = { version: string; images: Old[] };
  const previous = new Map<string, Map<string, Edition>>();
  const docs = store.db.prepare(`SELECT p.id, p.document_family_id family,p.version,p.language,p.source_path path,
    i.sha256,i.section_path section,i.caption,i.variant
    FROM knowledge_product_images i CROSS JOIN knowledge_product_documents p ON p.id=i.document_id
    CROSS JOIN knowledge_documents d ON d.id=p.id
    LEFT JOIN knowledge_product_classifications c ON c.document_id=d.id
    WHERE d.lifecycle IN ('approved','verified') AND d.project_id IS NULL
    AND (c.classification IS NULL OR c.classification='product')`).iterate() as Iterable<Previous & Old>;
  for (const doc of docs) {
    const key = location(doc.family, doc.path, doc.language);
    const list = previous.get(key) ?? new Map<string, Edition>();
    const entry = list.get(doc.id) ?? { version: doc.version, images: [] };
    const { sha256, section, caption, variant } = doc;
    entry.images.push({ sha256, section, caption, variant });
    list.set(doc.id, entry);
    previous.set(key, list);
  }
  const result: ImageUsage = { newFiles: 0, reusedFiles: 0, storedBytes: 0, reusedReferences: 0, savedBytes: 0, changedReferences: 0 };
  const distinct = new Set<string>();
  const order = new Intl.Collator("en", { numeric: true });
  return {
    result,
    record(family: string, path: string, language: string, version: string, figures: StoredFigure[]) {
      if (!figures.length) return;
      const editions = [...(previous.get(location(family, path, language))?.values() ?? [])]
        .filter(doc => order.compare(doc.version, version) <= 0).sort((a,b) => order.compare(b.version, a.version));
      const prior = editions[0];
      const slots = new Map<string, string[]>();
      if (prior && prior.version !== editions[1]?.version) {
        for (const old of prior.images) {
          const key = slot(old);
          const hashes = slots.get(key) ?? [];
          hashes.push(old.sha256);
          slots.set(key, hashes);
        }
      }
      const unmatched: string[] = [];
      for (const figure of figures) {
        if (!distinct.has(figure.sha256)) {
          distinct.add(figure.sha256);
          if (figure.inserted) result.newFiles++;
          else result.reusedFiles++;
        }
        if (figure.inserted) result.storedBytes += figure.bytes;
        else { result.reusedReferences++; result.savedBytes += figure.bytes; }
        const key = slot(figure), hashes = slots.get(key);
        if (!hashes) continue;
        const index = hashes.indexOf(figure.sha256);
        if (index >= 0) hashes.splice(index, 1);
        else unmatched.push(key);
      }
      for (const key of unmatched) if (slots.get(key)?.pop()) result.changedReferences++;
    },
  };
}

export type CleanupSummary = { files: number; bytes: number; scan: string };
export class StaleImageScan extends Error {}

/** A scan covers the exact orphan set. Recheck under a writer lock on apply.
 * Even references from unpublished or deprecated documents protect a blob. */
export function orphanImages(store: KnowledgeStore, expected?: string): CleanupSummary {
  const work = store.db.transaction(() => {
    const unused = "NOT EXISTS(SELECT 1 FROM knowledge_product_images i WHERE i.sha256=knowledge_image_blobs.sha256)";
    const rows = store.db.prepare("SELECT sha256,bytes FROM knowledge_image_blobs WHERE " + unused + " ORDER BY sha256").all() as { sha256: string; bytes: number }[];
    const scan = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    if (expected !== undefined) {
      if (scan !== expected) throw new StaleImageScan("The unused images changed. Scan again.");
      const removed = store.db.prepare("DELETE FROM knowledge_image_blobs WHERE " + unused).run();
      if (removed.changes !== rows.length) throw new StaleImageScan("Image references changed. Scan again.");
    }
    return { files: rows.length, bytes: rows.reduce((sum, r) => sum + r.bytes, 0), scan };
  });
  return expected === undefined ? work.deferred() : work.immediate();
}

export function applyImageCleanup(store: KnowledgeStore, actorId: number, input: {action:"apply"; scan:string}, key?: string) {
  return store.db.transaction(() => replayOrRun(store, actorId, "product-images:cleanup", key, () => {
    const removed = orphanImages(store, input.scan);
    store.audit({ actorId, action: "product.images.cleanup", entityType: "product_images", entityId: input.scan,
      details: { files: removed.files, bytes: removed.bytes } });
    return removed;
  }, input)).immediate();
}
