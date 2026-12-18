import { createHash } from "node:crypto";

/** A stable hash of what a preview saw, for `--expect`. */
export function previewHash(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
