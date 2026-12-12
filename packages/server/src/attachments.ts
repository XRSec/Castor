/**
 * Purpose: Secure local attachment path validation, MIME inference, and base64 loading.
 * Context: Used by @castor/server daemon and inlineFiles to enforce path and size limits.
 * Exports: validateSafeLocalPath, inferMimeType, loadAndValidateAttachments, AttachmentError.
 * Prerequisites: Node >= 22.18 ESM; limits imported from @castor/shared.
 */
import fs from "node:fs";
import path from "node:path";
import {
  MAX_ATTACHMENTS_TOTAL_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_ATTACHMENT_FILE_BYTES,
  type EncodedAttachment,
} from "@castor/shared";

export interface SafeLocalPathInfo {
  realPath: string;
  basename: string;
  ext: string;
  sizeBytes: number;
}

export interface LoadAttachmentsResult {
  encoded: EncodedAttachment[];
  displayNames: string[];
}

export class AttachmentError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AttachmentError";
    this.code = code;
  }
}

const SENSITIVE_SEGMENTS = new Set([
  ".ssh", ".aws", ".gnupg", ".kube", "id_rsa", "id_ed25519", "id_ecdsa",
  ".git-credentials", ".netrc", ".npmrc", "credentials.json",
]);

const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx"];

const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
  ".exe", ".dll", ".msi", ".dmg", ".pkg", ".bat", ".cmd", ".com", ".scr",
]);

const MIME_MAP: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".bmp": "image/bmp", ".ico": "image/x-icon", ".tif": "image/tiff",
  ".tiff": "image/tiff", ".avif": "image/avif", ".pdf": "application/pdf",
  ".md": "text/markdown", ".markdown": "text/markdown", ".mdx": "text/markdown",
  ".json": "application/json", ".jsonl": "application/json", ".jsonc": "application/json",
  ".yaml": "application/yaml", ".yml": "application/yaml",
  ".csv": "text/csv", ".tsv": "text/tab-separated-values",
  ".html": "text/html", ".htm": "text/html", ".xml": "application/xml",
  ".zip": "application/zip", ".gz": "application/gzip",
  ".gzip": "application/gzip", ".tar": "application/x-tar",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const TEXT_CODE_EXTENSIONS = new Set(
  ".txt .log .ts .tsx .mts .cts .js .jsx .mjs .cjs .py .rb .go .rs .java .kt .kts .swift .c .cpp .cc .h .hpp .cs .php .sh .bash .zsh .sql .css .scss .less .toml .ini .cfg .conf .graphql .proto .vue .svelte .astro .r .lua .pl .ex .exs".split(
    " ",
  ),
);

function isSensitivePathString(candidatePath: string): boolean {
  const normalized = candidatePath.replace(/\\/g, "/").toLowerCase();
  if (
    normalized === "/etc/shadow" ||
    normalized === "/etc/passwd" ||
    normalized.endsWith("/etc/shadow") ||
    normalized.endsWith("/etc/passwd")
  ) {
    return true;
  }

  const segments = normalized.split("/").filter((s) => s.length > 0);
  for (const seg of segments) {
    if (seg === ".env" || seg.startsWith(".env.") || SENSITIVE_SEGMENTS.has(seg)) {
      return true;
    }
  }

  const base = segments[segments.length - 1] ?? "";
  return SENSITIVE_EXTENSIONS.some((ext) => base.endsWith(ext));
}

function resolveAllowedRoot(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

function isWithinAllowedRoots(realPath: string, allowedRoots: string[]): boolean {
  for (const rawRoot of allowedRoots) {
    const root = resolveAllowedRoot(rawRoot);
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (realPath === root || realPath.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export function validateSafeLocalPath(
  filePath: string,
  options?: { allowedRoots?: string[] },
): SafeLocalPathInfo {
  if (!filePath || filePath.trim().length === 0) {
    throw new AttachmentError("ATTACHMENT_FORBIDDEN", "File path must not be empty");
  }
  if (filePath.includes("\0")) {
    throw new AttachmentError(
      "ATTACHMENT_FORBIDDEN",
      "File path contains invalid null byte",
    );
  }

  const resolvedInput = path.resolve(filePath);
  if (isSensitivePathString(filePath) || isSensitivePathString(resolvedInput)) {
    throw new AttachmentError(
      "ATTACHMENT_FORBIDDEN",
      `ATTACHMENT_FORBIDDEN: Access to sensitive credential path is blocked (${path.basename(resolvedInput)})`,
    );
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(resolvedInput);
  } catch {
    throw new AttachmentError(
      "ATTACHMENT_NOT_FOUND",
      `File does not exist or cannot be resolved: ${path.basename(resolvedInput)}`,
    );
  }

  if (isSensitivePathString(realPath)) {
    throw new AttachmentError(
      "ATTACHMENT_FORBIDDEN",
      `ATTACHMENT_FORBIDDEN: Access to sensitive credential path is blocked (${path.basename(realPath)})`,
    );
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    throw new AttachmentError(
      "ATTACHMENT_NOT_FOUND",
      `Unable to stat file: ${path.basename(realPath)}`,
    );
  }
  if (!stat.isFile()) {
    throw new AttachmentError(
      "ATTACHMENT_FORBIDDEN",
      `ATTACHMENT_FORBIDDEN: Path is not a regular file (${path.basename(realPath)})`,
    );
  }

  const allowedRoots = options?.allowedRoots;
  if (allowedRoots && allowedRoots.length > 0 && !isWithinAllowedRoots(realPath, allowedRoots)) {
    throw new AttachmentError(
      "PATH_NOT_ALLOWED",
      `PATH_NOT_ALLOWED: File is outside configured attachment roots (${path.basename(realPath)})`,
    );
  }

  const basename = path.basename(realPath);
  const ext = path.extname(basename).toLowerCase();
  return {
    realPath,
    basename,
    ext,
    sizeBytes: stat.size,
  };
}

export function inferMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  if (BLOCKED_EXECUTABLE_EXTENSIONS.has(ext)) {
    throw new AttachmentError(
      "ATTACHMENT_FORBIDDEN",
      `ATTACHMENT_FORBIDDEN: Executable file type is not allowed (${ext})`,
    );
  }
  if (MIME_MAP[ext]) {
    return MIME_MAP[ext];
  }
  if (TEXT_CODE_EXTENSIONS.has(ext)) {
    return "text/plain";
  }
  return "application/octet-stream";
}

export function loadAndValidateAttachments(
  paths: string[],
  options?: {
    allowedRoots?: string[];
    maxCount?: number;
    maxFileBytes?: number;
    maxTotalBytes?: number;
  },
): LoadAttachmentsResult {
  const maxCount = options?.maxCount ?? MAX_ATTACHMENT_COUNT;
  const maxFileBytes = options?.maxFileBytes ?? MAX_ATTACHMENT_FILE_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_ATTACHMENTS_TOTAL_BYTES;

  if (paths.length > maxCount) {
    throw new AttachmentError(
      "ATTACHMENT_LIMIT_EXCEEDED",
      `Too many attachments: ${paths.length} exceeds limit of ${maxCount}`,
    );
  }

  const encoded: EncodedAttachment[] = [];
  const displayNames: string[] = [];
  let totalBytes = 0;

  for (const filePath of paths) {
    const info = validateSafeLocalPath(filePath, {
      allowedRoots: options?.allowedRoots,
    });
    const mimeType = inferMimeType(info.basename);

    if (info.sizeBytes <= 0) {
      throw new AttachmentError(
        "ATTACHMENT_EMPTY",
        `Attachment file must not be empty (${info.basename})`,
      );
    }
    if (info.sizeBytes > maxFileBytes) {
      throw new AttachmentError(
        "ATTACHMENT_TOO_LARGE",
        `Attachment ${info.basename} (${info.sizeBytes} bytes) exceeds limit of ${maxFileBytes} bytes`,
      );
    }
    if (totalBytes + info.sizeBytes > maxTotalBytes) {
      throw new AttachmentError(
        "ATTACHMENT_TOTAL_TOO_LARGE",
        `Total attachments size exceeds limit of ${maxTotalBytes} bytes`,
      );
    }

    const buffer = fs.readFileSync(info.realPath);
    if (buffer.byteLength <= 0 || buffer.byteLength > maxFileBytes) {
      throw new AttachmentError(
        "ATTACHMENT_INVALID_SIZE",
        `Attachment ${info.basename} size (${buffer.byteLength} bytes) is out of bounds`,
      );
    }

    totalBytes += buffer.byteLength;
    const safeName = info.basename.slice(0, 255);
    encoded.push({
      name: safeName,
      mimeType,
      base64: buffer.toString("base64"),
      sizeBytes: buffer.byteLength,
    });
    displayNames.push(safeName);
  }

  return { encoded, displayNames };
}
