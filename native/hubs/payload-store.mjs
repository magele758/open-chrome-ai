/**
 * 0600 by-reference payload store and strict <1 MiB UTF-8 frame guard for
 * Chrome Native Messaging frames.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HUB_ERROR_CODES,
  HubError,
  MAX_INLINE_BYTES,
  MAX_NATIVE_FRAME_BYTES,
  PAYLOAD_TTL_MS,
  utf8ByteLength,
} from "./types.mjs";

const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const EXT_RE = /^[a-z0-9]{1,12}$/i;
const MAX_CHUNK_INDEX = 10_000;
const UPLOADS_DIRNAME = ".uploads";

const MIME_TO_EXT = Object.freeze({
  "application/json": "json",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/html": "html",
  "text/csv": "csv",
  "application/xml": "xml",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
});

const TEXT_EXTENSIONS = new Set([".json", ".txt", ".md", ".html", ".htm", ".csv", ".xml", ".log"]);

function sanitizeExt(ext, mime) {
  if (ext !== undefined && ext !== null && String(ext).trim() !== "") {
    const cleaned = String(ext).trim().replace(/^\.+/, "");
    if (!EXT_RE.test(cleaned)) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, `Invalid payload file extension: ${ext}`);
    }
    return cleaned.toLowerCase();
  }
  const baseMime = String(mime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  return MIME_TO_EXT[baseMime] || "bin";
}

function isTextPayload(mime, filePath) {
  const baseMime = String(mime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (baseMime.startsWith("text/") || baseMime === "application/json" || baseMime === "application/xml") {
    return true;
  }
  if (!baseMime) {
    return TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
  }
  return false;
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (typeof data === "string") return Buffer.from(data, "utf8");
  const json = JSON.stringify(data);
  if (typeof json !== "string") {
    throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Payload data is not serializable");
  }
  return Buffer.from(json, "utf8");
}

function ensureDir0700(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort on non-POSIX filesystems */
  }
}

function writeFileAtomic0600(targetPath, buf, timestampMs) {
  const dir = path.dirname(targetPath);
  ensureDir0700(dir);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  try {
    fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    if (typeof timestampMs === "number" && Number.isFinite(timestampMs)) {
      const ts = new Date(timestampMs);
      fs.utimesSync(tmpPath, ts, ts);
    }
    fs.renameSync(tmpPath, targetPath);
    fs.chmodSync(targetPath, 0o600);
    if (typeof timestampMs === "number" && Number.isFinite(timestampMs)) {
      const ts = new Date(timestampMs);
      fs.utimesSync(targetPath, ts, ts);
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * Throws HubError(PAYLOAD_TOO_LARGE) if UTF-8 JSON size >= maxBytes (strictly < 1 MiB).
 */
export function assertWithinNativeFrame(obj, maxBytes = MAX_NATIVE_FRAME_BYTES) {
  const json = JSON.stringify(obj);
  if (typeof json !== "string") {
    throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Frame is not JSON-serializable");
  }
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes >= maxBytes) {
    throw new HubError(
      HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
      `Native frame exceeds limit (${bytes} bytes >= ${maxBytes} bytes)`,
      {
        retryable: false,
        hint: "Externalize large payloads via payloadStore (>512 KiB) or chunked upload.",
        details: { bytes, maxBytes },
      },
    );
  }
  return bytes;
}

export function createPayloadStore({
  rootDir = path.join(os.homedir(), ".pagelens", "hub-payloads"),
  ttlMs = PAYLOAD_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const resolvedRoot = path.resolve(rootDir);

  function ensureRoot() {
    ensureDir0700(resolvedRoot);
    return fs.realpathSync(resolvedRoot);
  }

  function resolveConfinedPath(candidatePath) {
    if (typeof candidatePath !== "string" || !candidatePath.trim() || candidatePath.includes("\0")) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Invalid payload path");
    }
    const realRoot = ensureRoot();
    const rawTarget = path.isAbsolute(candidatePath)
      ? path.resolve(candidatePath)
      : path.resolve(resolvedRoot, candidatePath);
    const lexicalPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    const realPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;

    // Reject lexical escapes before touching filesystem
    const insideLexical = rawTarget.startsWith(lexicalPrefix) || rawTarget.startsWith(realPrefix);
    if (!insideLexical || rawTarget === resolvedRoot || rawTarget === realRoot) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Payload path escapes store root");
    }

    // Disallow reading internal staging directory directly
    const relFromRoot = rawTarget.startsWith(realPrefix)
      ? rawTarget.slice(realPrefix.length)
      : rawTarget.slice(lexicalPrefix.length);
    const firstSeg = relFromRoot.split(path.sep)[0];
    if (firstSeg === UPLOADS_DIRNAME || firstSeg.startsWith(".tmp-")) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Payload path points to internal staging area");
    }

    let lst;
    try {
      lst = fs.lstatSync(rawTarget);
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw new HubError(HUB_ERROR_CODES.TARGET_NOT_FOUND, `Payload not found: ${path.basename(rawTarget)}`);
      }
      throw err;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Payload path must be a regular non-symlink file");
    }

    const realTarget = fs.realpathSync(rawTarget);
    if (!realTarget.startsWith(realPrefix)) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Payload realpath escapes store root");
    }
    return realTarget;
  }

  function validateUploadId(uploadId) {
    if (typeof uploadId !== "string" || !UPLOAD_ID_RE.test(uploadId)) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Invalid uploadId");
    }
    return uploadId;
  }

  function uploadDirFor(uploadId) {
    const id = validateUploadId(uploadId);
    const uploadsRoot = path.join(ensureRoot(), UPLOADS_DIRNAME);
    ensureDir0700(uploadsRoot);
    const dir = path.join(uploadsRoot, id);
    const prefix = uploadsRoot.endsWith(path.sep) ? uploadsRoot : uploadsRoot + path.sep;
    if (!dir.startsWith(prefix)) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Invalid upload directory");
    }
    return dir;
  }

  function put(data, { mime = "application/octet-stream", ext } = {}) {
    const buf = toBuffer(data);
    const safeExt = sanitizeExt(ext, mime);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const realRoot = ensureRoot();
    const createdAt = now();
    const filePath = path.join(realRoot, `${sha256}.${safeExt}`);
    writeFileAtomic0600(filePath, buf, createdAt);
    return {
      sha256,
      bytes: buf.length,
      mime: String(mime || "application/octet-stream"),
      path: filePath,
      createdAt,
    };
  }

  function writeChunk({ uploadId, chunkIndex, base64Data, totalChunks } = {}) {
    validateUploadId(uploadId);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= MAX_CHUNK_INDEX) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, `Invalid chunkIndex: ${chunkIndex}`);
    }
    if (totalChunks !== undefined && totalChunks !== null) {
      if (!Number.isInteger(totalChunks) || totalChunks <= 0 || totalChunks > MAX_CHUNK_INDEX || chunkIndex >= totalChunks) {
        throw new HubError(HUB_ERROR_CODES.BAD_ARGS, `Invalid totalChunks: ${totalChunks}`);
      }
    }
    if (typeof base64Data !== "string") {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "base64Data must be a string");
    }

    const buf = Buffer.from(base64Data, "base64");
    const dir = uploadDirFor(uploadId);
    const ts = now();
    ensureDir0700(dir);
    const chunkPath = path.join(dir, `chunk-${String(chunkIndex).padStart(6, "0")}.bin`);
    writeFileAtomic0600(chunkPath, buf, ts);

    if (totalChunks !== undefined && totalChunks !== null) {
      const metaPath = path.join(dir, "meta.json");
      writeFileAtomic0600(metaPath, Buffer.from(JSON.stringify({ totalChunks, updatedAt: ts }), "utf8"), ts);
    }

    try {
      const d = new Date(ts);
      fs.utimesSync(dir, d, d);
    } catch {
      /* best effort */
    }

    return {
      ok: true,
      uploadId,
      chunkIndex,
      bytes: buf.length,
      ...(totalChunks !== undefined && totalChunks !== null ? { totalChunks } : {}),
    };
  }

  function commitUpload({ uploadId, mime = "application/octet-stream", ext, totalChunks } = {}) {
    validateUploadId(uploadId);
    const uploadsRoot = path.join(ensureRoot(), UPLOADS_DIRNAME);
    const dir = path.join(uploadsRoot, uploadId);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new HubError(HUB_ERROR_CODES.TARGET_NOT_FOUND, `Upload not found: ${uploadId}`);
    }

    let expectedTotal = totalChunks;
    const metaPath = path.join(dir, "meta.json");
    if (expectedTotal === undefined && fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (Number.isInteger(meta?.totalChunks)) expectedTotal = meta.totalChunks;
      } catch {
        /* ignore corrupt meta */
      }
    }

    const entries = fs
      .readdirSync(dir)
      .filter((name) => /^chunk-\d{6}\.bin$/.test(name))
      .sort();

    if (entries.length === 0) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, `Upload has no chunks: ${uploadId}`);
    }

    const count = expectedTotal !== undefined && expectedTotal !== null ? expectedTotal : entries.length;
    if (!Number.isInteger(count) || count <= 0 || entries.length !== count) {
      throw new HubError(
        HUB_ERROR_CODES.BAD_ARGS,
        `Upload chunk count mismatch for ${uploadId}: expected ${count}, got ${entries.length}`,
      );
    }

    const parts = [];
    for (let i = 0; i < count; i += 1) {
      const expectedName = `chunk-${String(i).padStart(6, "0")}.bin`;
      if (entries[i] !== expectedName) {
        throw new HubError(HUB_ERROR_CODES.BAD_ARGS, `Missing chunk ${i} for upload ${uploadId}`);
      }
      parts.push(fs.readFileSync(path.join(dir, expectedName)));
    }

    const ref = put(Buffer.concat(parts), { mime, ext });
    fs.rmSync(dir, { recursive: true, force: true });
    return ref;
  }

  function get(ref) {
    const spec = typeof ref === "string" ? { path: ref } : ref && typeof ref === "object" ? ref : null;
    if (!spec || !spec.path) {
      throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Payload ref with path is required");
    }
    const realTarget = resolveConfinedPath(spec.path);
    const data = fs.readFileSync(realTarget);
    const actualSha256 = crypto.createHash("sha256").update(data).digest("hex");

    if (spec.sha256 !== undefined && spec.sha256 !== null && String(spec.sha256).trim() !== "") {
      const expected = String(spec.sha256).trim().toLowerCase();
      const a = Buffer.from(expected, "utf8");
      const b = Buffer.from(actualSha256, "utf8");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Payload sha256 verification failed", {
          details: { expected, actual: actualSha256 },
        });
      }
    }

    const out = {
      data,
      sha256: actualSha256,
      bytes: data.length,
    };
    if (spec.mime) out.mime = String(spec.mime);
    if (isTextPayload(spec.mime, realTarget)) {
      out.text = data.toString("utf8");
    }
    return out;
  }

  function cleanupExpired(nowOverride) {
    const currentNow = typeof nowOverride === "number" && Number.isFinite(nowOverride) ? nowOverride : now();
    if (!fs.existsSync(resolvedRoot)) {
      return { removed: 0 };
    }
    let removed = 0;
    const entries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
    for (const ent of entries) {
      const fullPath = path.join(resolvedRoot, ent.name);
      if (ent.name === UPLOADS_DIRNAME && ent.isDirectory()) {
        try {
          const uploadDirs = fs.readdirSync(fullPath, { withFileTypes: true });
          for (const up of uploadDirs) {
            const upPath = path.join(fullPath, up.name);
            try {
              const st = fs.lstatSync(upPath);
              if (currentNow - st.mtimeMs >= ttlMs) {
                fs.rmSync(upPath, { recursive: true, force: true });
              }
            } catch {
              /* ignore racing cleanup */
            }
          }
        } catch {
          /* ignore */
        }
        continue;
      }
      if (!ent.isFile()) continue;
      try {
        const st = fs.lstatSync(fullPath);
        if (currentNow - st.mtimeMs >= ttlMs) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        /* ignore racing cleanup */
      }
    }
    return { removed };
  }

  function maybeExternalize(value, { inlineLimit = MAX_INLINE_BYTES, mime = "application/json", ext } = {}) {
    const bytes = utf8ByteLength(value);
    const isBinary = Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
    if (!isBinary && bytes <= inlineLimit) {
      return { inline: value };
    }
    const payloadRef = put(value, { mime, ext });
    return { payloadRef };
  }

  return {
    rootDir: resolvedRoot,
    put,
    writeChunk,
    commitUpload,
    get,
    cleanupExpired,
    maybeExternalize,
    assertWithinNativeFrame,
  };
}
