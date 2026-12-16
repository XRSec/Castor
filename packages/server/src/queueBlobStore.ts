/**
 * Purpose: Atomic binary blob storage for queued prompt attachments in .castor-queue-blobs/.
 * Context: Used by QueueStore to keep .castor-queues.json metadata-only while persisting attachments.
 * Exports: QueueBlobStore.
 * Prerequisites: Node >= 22.18 ESM; @castor/shared attachment limits and renameSyncWithRetry.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  MAX_ATTACHMENTS_TOTAL_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_ATTACHMENT_FILE_BYTES,
  type EncodedAttachment,
  type QueuedAttachmentMeta,
} from "@castor/shared";
import {
  renameSyncWithRetry,
  type AtomicRenameRetryOptions,
} from "./chatHistoryStore.js";

const SAFE_BLOB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

interface DecodedBlobEntry {
  id: string;
  name: string;
  mimeType: string;
  buffer: Buffer;
}

function assertSafeBlobId(id: string): string {
  const trimmed = id.trim();
  if (!SAFE_BLOB_ID_RE.test(trimmed)) {
    throw new Error(`Invalid queue attachment blob id: "${id}"`);
  }
  return trimmed;
}

function decodeAndValidateAttachments(
  attachments: readonly EncodedAttachment[],
): DecodedBlobEntry[] {
  if (attachments.length > MAX_ATTACHMENT_COUNT) {
    throw new Error(
      `Attachment count ${attachments.length} exceeds limit (${MAX_ATTACHMENT_COUNT})`,
    );
  }
  let totalBytes = 0;
  const entries: DecodedBlobEntry[] = [];
  for (const att of attachments) {
    const name = att.name.trim();
    const mimeType = att.mimeType.trim();
    if (!name || !mimeType) {
      throw new Error("Attachment name and mimeType must not be empty");
    }
    const buffer = Buffer.from(att.base64, "base64");
    if (buffer.length <= 0) {
      throw new Error(`Attachment "${name}" decoded to 0 bytes`);
    }
    if (buffer.length > MAX_ATTACHMENT_FILE_BYTES) {
      throw new Error(
        `Attachment "${name}" exceeds max file size (${MAX_ATTACHMENT_FILE_BYTES} bytes)`,
      );
    }
    totalBytes += buffer.length;
    if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
      throw new Error(
        `Total attachments size exceeds limit (${MAX_ATTACHMENTS_TOTAL_BYTES} bytes)`,
      );
    }
    entries.push({ id: crypto.randomUUID(), name, mimeType, buffer });
  }
  return entries;
}

function removeFileQuietly(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
    }
  } catch {
    // Ignore cleanup failures.
  }
}

export class QueueBlobStore {
  private readonly blobDir: string;
  private readonly renameOptions?: AtomicRenameRetryOptions;

  constructor(blobDir: string, renameOptions?: AtomicRenameRetryOptions) {
    this.blobDir = path.resolve(blobDir);
    this.renameOptions = renameOptions;
  }

  getBlobDir(): string {
    return this.blobDir;
  }

  private resolveBlobPath(id: string): string {
    const safeId = assertSafeBlobId(id);
    const resolved = path.resolve(this.blobDir, safeId);
    const expectedPrefix = `${this.blobDir}${path.sep}`;
    if (!resolved.startsWith(expectedPrefix)) {
      throw new Error(`Unsafe blob path resolved for id "${id}"`);
    }
    return resolved;
  }

  saveBatch(attachments: readonly EncodedAttachment[]): QueuedAttachmentMeta[] {
    if (attachments.length === 0) {
      return [];
    }
    const decoded = decodeAndValidateAttachments(attachments);
    fs.mkdirSync(this.blobDir, { recursive: true });

    const writtenPaths: string[] = [];
    const metas: QueuedAttachmentMeta[] = [];
    try {
      for (const entry of decoded) {
        const blobPath = this.resolveBlobPath(entry.id);
        const tmpPath = path.join(
          this.blobDir,
          `.${entry.id}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        );
        try {
          fs.writeFileSync(tmpPath, entry.buffer);
          renameSyncWithRetry(tmpPath, blobPath, this.renameOptions);
        } catch (err) {
          removeFileQuietly(tmpPath);
          throw err;
        }
        writtenPaths.push(blobPath);
        metas.push({
          id: entry.id,
          name: entry.name,
          mimeType: entry.mimeType,
          sizeBytes: entry.buffer.length,
        });
      }
      return metas;
    } catch (err) {
      for (const written of writtenPaths) {
        removeFileQuietly(written);
      }
      throw err;
    }
  }

  loadBatch(metas: readonly QueuedAttachmentMeta[]): EncodedAttachment[] {
    return metas.map((meta) => {
      const blobPath = this.resolveBlobPath(meta.id);
      if (!fs.existsSync(blobPath)) {
        throw new Error(
          `Queue attachment blob missing for "${meta.name}" (id: ${meta.id})`,
        );
      }
      const buf = fs.readFileSync(blobPath);
      if (buf.length <= 0) {
        throw new Error(
          `Queue attachment blob is empty for "${meta.name}" (id: ${meta.id})`,
        );
      }
      return {
        name: meta.name,
        mimeType: meta.mimeType,
        base64: buf.toString("base64"),
        sizeBytes: buf.length,
      };
    });
  }

  deleteBlobs(ids: Iterable<string>): number {
    let deleted = 0;
    for (const id of ids) {
      const blobPath = this.resolveBlobPath(id);
      if (fs.existsSync(blobPath)) {
        fs.rmSync(blobPath, { force: true });
        deleted += 1;
      }
    }
    return deleted;
  }

  sweepOrphans(referencedIds: ReadonlySet<string>): number {
    if (!fs.existsSync(this.blobDir)) {
      return 0;
    }
    let deleted = 0;
    const entries = fs.readdirSync(this.blobDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      if (!referencedIds.has(entry.name)) {
        removeFileQuietly(path.join(this.blobDir, entry.name));
        deleted += 1;
      }
    }
    return deleted;
  }
}
