import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import type { ImageAttachment } from "./types.ts";

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MiB

export const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
};

const MEDIA_FILE_RE = /^[a-z0-9][a-z0-9_-]{0,80}\.(png|jpe?g|webp|gif|svg|avif)$/i;

export function mimeForImagePath(filePath: string): string | null {
  const clean = filePath.split("?")[0].split("#")[0];
  const ext = extname(clean).toLowerCase();
  return IMAGE_MIME_BY_EXT[ext] ?? null;
}

export function normalizeImageMime(mimeType?: string | null, base64?: string): string | null {
  const normalized = (mimeType || "").split(";")[0].trim().toLowerCase();
  if (normalized && EXT_BY_MIME[normalized]) {
    return normalized === "image/jpg" ? "image/jpeg" : normalized;
  }
  if (base64) {
    if (base64.startsWith("iVBORw0KGgo")) return "image/png";
    if (base64.startsWith("/9j/")) return "image/jpeg";
    if (base64.startsWith("R0lGOD")) return "image/gif";
    if (base64.startsWith("UklGR")) return "image/webp";
    if (base64.startsWith("PHN2Zy") || base64.startsWith("PD94bWw")) return "image/svg+xml";
  }
  return null;
}

export function decodeImageBase64(
  input: string,
  fallbackMime?: string | null
): {
  bytes: Uint8Array;
  mimeType: string;
} {
  let raw = input.trim();
  let declaredMime = fallbackMime || null;

  const dataUrlMatch = raw.match(/^data:([^;,]+);base64,([\s\S]+)$/i);
  if (dataUrlMatch) {
    declaredMime = dataUrlMatch[1].trim();
    raw = dataUrlMatch[2];
  }

  const cleanB64 = raw.replace(/\s+/g, "");
  if (!cleanB64) {
    throw new Error("Empty image payload");
  }

  // Approximate decoded size before allocating buffer
  const estBytes = Math.floor((cleanB64.length * 3) / 4);
  if (estBytes > MAX_IMAGE_BYTES + 1024) {
    throw new Error(`Image exceeds ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB limit`);
  }

  const mimeType = normalizeImageMime(declaredMime, cleanB64);
  if (!mimeType) {
    throw new Error(`Unsupported image type: ${declaredMime || "unknown"}`);
  }

  const buf = Buffer.from(cleanB64, "base64");
  if (buf.byteLength === 0) {
    throw new Error("Invalid base64 image payload");
  }
  if (buf.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(`Image exceeds ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB limit`);
  }

  return { bytes: new Uint8Array(buf), mimeType };
}

export function defaultMediaDir(dbPath?: string): string | null {
  if (dbPath === ":memory:") return null;
  if (dbPath) return join(dirname(dbPath), "media");
  return join(homedir(), ".cache", "sbx-web", "media");
}

function sanitizeDeterministicStem(key: string): string {
  const cleaned = key
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 72);
  return cleaned || "img";
}

export class MediaStore {
  private readonly dir: string | null;
  private readonly memory = new Map<string, { bytes: Uint8Array; mimeType: string }>();

  constructor(dir: string | null) {
    this.dir = dir;
    if (this.dir) {
      mkdirSync(this.dir, { recursive: true });
    }
  }

  saveBytes(opts: {
    sandboxName: string;
    bytes: Uint8Array;
    mimeType: string;
    alt?: string;
    path?: string;
    deterministicKey?: string;
  }): ImageAttachment {
    const mimeType = normalizeImageMime(opts.mimeType);
    if (!mimeType) {
      throw new Error(`Unsupported image MIME type: ${opts.mimeType}`);
    }
    if (opts.bytes.byteLength === 0 || opts.bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(`Image size out of bounds (${opts.bytes.byteLength} bytes)`);
    }

    const ext = EXT_BY_MIME[mimeType] || ".png";
    const filename = opts.deterministicKey
      ? `${sanitizeDeterministicStem(opts.deterministicKey)}${ext}`
      : `${crypto.randomUUID()}${ext}`;
    const key = `${opts.sandboxName}/${filename}`;

    if (this.dir) {
      const sbxDir = join(this.dir, opts.sandboxName);
      const target = join(sbxDir, filename);
      if (!opts.deterministicKey || !existsSync(target)) {
        mkdirSync(sbxDir, { recursive: true });
        writeFileSync(target, opts.bytes);
      }
    } else if (!opts.deterministicKey || !this.memory.has(key)) {
      this.memory.set(key, { bytes: new Uint8Array(opts.bytes), mimeType });
    }

    return {
      url: `/api/sandboxes/${encodeURIComponent(opts.sandboxName)}/media/${encodeURIComponent(filename)}`,
      mimeType,
      ...(opts.alt ? { alt: opts.alt } : {}),
      ...(opts.path ? { path: opts.path } : {}),
    };
  }

  saveBase64(opts: {
    sandboxName: string;
    data: string;
    mimeType?: string | null;
    alt?: string;
    path?: string;
    deterministicKey?: string;
  }): ImageAttachment {
    const { bytes, mimeType } = decodeImageBase64(opts.data, opts.mimeType);
    return this.saveBytes({
      sandboxName: opts.sandboxName,
      bytes,
      mimeType,
      alt: opts.alt,
      path: opts.path,
      deterministicKey: opts.deterministicKey,
    });
  }

  read(sandboxName: string, filename: string): { bytes: Uint8Array; mimeType: string } | null {
    if (!MEDIA_FILE_RE.test(filename)) return null;
    const mimeType = mimeForImagePath(filename);
    if (!mimeType) return null;

    if (this.dir) {
      const sbxDir = resolve(this.dir, sandboxName);
      const fullPath = resolve(sbxDir, filename);
      if (!fullPath.startsWith(sbxDir + "/")) return null;
      if (!existsSync(fullPath)) return null;
      return { bytes: new Uint8Array(readFileSync(fullPath)), mimeType };
    }

    return this.memory.get(`${sandboxName}/${filename}`) ?? null;
  }

  deleteSandbox(sandboxName: string): void {
    if (this.dir) {
      const sbxDir = resolve(this.dir, sandboxName);
      if (sbxDir.startsWith(resolve(this.dir) + "/")) {
        rmSync(sbxDir, { recursive: true, force: true });
      }
    } else {
      const prefix = `${sandboxName}/`;
      for (const key of this.memory.keys()) {
        if (key.startsWith(prefix)) this.memory.delete(key);
      }
    }
  }
}
