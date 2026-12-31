import assert from "node:assert/strict";
import test from "node:test";
import { formatBytes } from "../frontend/src/lib/formatBytes.js";
import { addDigest } from "../src/shared/audit-digest.js";

test("project file sizes preserve missing, zero and binary unit boundaries", () => {
  assert.deepEqual([undefined, 0, 1023, 1024, 1536, 2 ** 20, 2 ** 30].map(formatBytes),
    ["", "0 B", "1023 B", "1.0 KB", "1.5 KB", "1.0 MB", "1.0 GB"]);
});

test("audit digests distinguish Unicode length from bytes and never echo malformed input", () => {
  const metadata: Record<string, unknown> = {};
  addDigest(metadata, "empty", undefined);
  addDigest(metadata, "text", "字😀");
  addDigest(metadata, "bad", { secret: "private", id: 1n });
  assert.match(String(metadata.textHash), /^[a-f0-9]{64}$/);
  assert.deepEqual(metadata, {textLength: 2, textBytes: 7, textHash: metadata.textHash, badSerializable: false});
});
