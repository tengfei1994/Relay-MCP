import test from "node:test";
import assert from "node:assert/strict";
import { retryOptions } from "../src/knowledge/import-history.js";

test("retry uses the recorded root and explicit key and preserves the source project", () => {
  const metadata = {
    classification: "project", sourceProjectId: 73, product: "LIMS", sampleManagerVersion: "21.3",
    documentFamilyId: "guide", manifestPath: "manifest.json", root: "ignored", idempotencyKey: "old",
  };
  const options = retryOptions({source_root: "original", batch_metadata_json: JSON.stringify(metadata)}, "new");
  assert.deepEqual(JSON.parse(JSON.stringify(options)), {
    ...metadata, sourceProjectId: "73", root: "original", idempotencyKey: "new",
  });
});

test("missing and legacy metadata do not acquire a public classification during retry", () => {
  for (const batch_metadata_json of [undefined, "{", '{"classification":"pending"}']) {
    const options = retryOptions({source_root: "original", batch_metadata_json}, "key");
    assert.equal(options.classification, undefined);
    assert.equal(options.sampleManagerVersion, "");
  }
});
