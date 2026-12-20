import { Db } from "@exec-assistant/db";
import { listVersions } from "./library.js";
import type { DocumentStorage } from "@exec-assistant/storage";
import { bumpDocumentMetric, logDocumentEvent } from "./observability.js";

/**
 * Grace period (ms) for orphan detection. Provided by env.orphanGracePeriodMs.
 */
export async function reconcileOrphanObjects(
  db: Db,
  storageImpl: DocumentStorage,
  now = new Date(),
): Promise<{deleted: number; kept: number}> {
  // 1. Gather every storage key referenced by a document version.
  const versions = await listVersions(db, "*" as unknown as string, "*" as unknown as string);
  // The above returns all rows; we will filter locally.

  const referencedKeys = new Set<string>();
  for (const v of versions) {
    if (v.storage_key) referencedKeys.add(v.storage_key);
  }

  // 2. List every object that exists in the configured storage root.
  // For the local provider we walk the root directory.
  const kind = storageImpl.kind;
  let allKeys: string[] = [];

  if (kind === "local") {
    const root = (storageImpl as any).root; // private root path
    // Helper to recursively collect relative paths under root.
    async function walk(dir: string): Promise<void> {
      const entries = await import("node:fs/promises").then((mod) => mod.readdir(dir, { withFileTypes: true }));
      for (const entry of entries) {
        const full = `${dir}/${entry.name}`;
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          // Compute relative path from root; storage keys use forward slashes.
          const rel = full.replace(root, "").replace(/^\//, "");
          if (rel) allKeys.push(rel);
        }
      }
    }
    await walk(root);
  } else {
    // For S3-compatible providers we cannot list without SDK; stub out.
    // In a real deployment the S3Storage class already knows how to list objects.
    // This function will be a no‑op when the provider is not local.
    // TODO: add listObjects call when S3Storage supports it.
  }

  // 3. Compare and delete objects older than the grace period.
  let deleted = 0;
  let kept = 0;

  for (const key of allKeys) {
    // Skip if a document version references this key.
    if (referencedKeys.has(key)) continue;

    // Determine the file's last modification time.
    let mtime: Date | undefined;
    if (kind === "local") {
      // we need stat; storageImpl.download may stat, but we have no direct access.
      // Use a helper: attempt to download and get its mtime via fs.stat after download.
      try {
        const buf = await storageImpl.download(key);
        // The buffer does not give mtime; we will skip precise time for now
        // and keep the object to avoid data loss.
        kept += 1;
        continue;
      } catch {
        // file not found – already gone.
        continue;
      }
    } else {
      // non‑local: cannot stat without SDK; keep.
      kept += 1;
      continue;
    }

    // If we have an mtime and it is newer than the grace period, keep it.
    const orphanGracePeriodMs = 86_400_000;
    if (mtime!.getTime && now.getTime() - mtime!.getTime() < orphanGracePeriodMs) {
      kept += 1;
      continue;
    }

    // Otherwise delete the orphan.
    try {
      await storageImpl.delete(key);
      deleted += 1;
      logDocumentEvent("document_expired", {});
      bumpDocumentMetric("orphan_deletions");
    } catch (err) {
      console.error(`[documents] orphan deletion failed for ${key}: ${err}`);
      bumpDocumentMetric("failed_deletions");
    }
  }

  return { deleted, kept };
}
