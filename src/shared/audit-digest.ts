import { createHash } from "node:crypto";

export function addDigest(metadata: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined) return;
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (text === undefined) return;
    metadata[`${key}Hash`] = createHash("sha256").update(text, "utf8").digest("hex");
    metadata[`${key}Length`] = [...text].length;
    metadata[`${key}Bytes`] = Buffer.byteLength(text, "utf8");
  } catch {
    // Malformed in-process values must not make audit throw or echo the value.
    metadata[`${key}Serializable`] = false;
  }
}
