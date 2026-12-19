export const BRANDING_ASSET_SLOTS = ["logo_light", "logo_dark", "favicon"] as const;
export type BrandingAssetSlot = (typeof BRANDING_ASSET_SLOTS)[number];

export const BRANDING_LOGO_MIME_TYPES = ["image/png", "image/webp", "image/jpeg"] as const;
export const BRANDING_FAVICON_MIME_TYPES = ["image/png", "image/x-icon", "image/webp"] as const;
export const BRANDING_ASSET_MIME_TYPES = ["image/png", "image/webp", "image/jpeg", "image/x-icon"] as const;

export type BrandingLogoMimeType = (typeof BRANDING_LOGO_MIME_TYPES)[number];
export type BrandingFaviconMimeType = (typeof BRANDING_FAVICON_MIME_TYPES)[number];
export type BrandingAssetMimeType = (typeof BRANDING_ASSET_MIME_TYPES)[number];

export const BRANDING_LOGO_MAX_BYTES = 262_144; // 256 KiB
export const BRANDING_FAVICON_MAX_BYTES = 65_536; // 64 KiB
export const BRANDING_LOGO_MAX_WIDTH = 2048;
export const BRANDING_LOGO_MAX_HEIGHT = 1024;
export const BRANDING_FAVICON_MAX_DIM = 512;

// Upper bound on the base64 payload accepted over JSON API/BFF routes (256 KiB raw -> ~349,528 base64 chars).
export const BRANDING_ASSET_MAX_BASE64_CHARS = 360_000;

export type BrandingAssetProblem =
  | "empty_file"
  | "invalid_base64"
  | "file_too_large"
  | "unsupported_format"
  | "invalid_image"
  | "dimensions_too_large";

export type BrandingAssetValidationResult =
  | {
      readonly ok: true;
      readonly mimeType: BrandingAssetMimeType;
      readonly byteSize: number;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly ok: false;
      readonly problem: BrandingAssetProblem;
    };

export function brandingAssetMaxBytes(slot: BrandingAssetSlot): number {
  return slot === "favicon" ? BRANDING_FAVICON_MAX_BYTES : BRANDING_LOGO_MAX_BYTES;
}

export function brandingAssetAllowedMimeTypes(slot: BrandingAssetSlot): readonly BrandingAssetMimeType[] {
  return slot === "favicon" ? BRANDING_FAVICON_MIME_TYPES : BRANDING_LOGO_MIME_TYPES;
}

const u16be = (b: Uint8Array, o: number): number => ((b[o]! << 8) | b[o + 1]!) >>> 0;
const u16le = (b: Uint8Array, o: number): number => (b[o]! | (b[o + 1]! << 8)) >>> 0;
const u32be = (b: Uint8Array, o: number): number =>
  (((b[o]! << 24) >>> 0) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const u24le = (b: Uint8Array, o: number): number => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16)) >>> 0;

function parsePng(bytes: Uint8Array): { width: number; height: number } | null {
  // 8-byte signature + 4-byte length (13) + 4-byte "IHDR" + 8-byte width/height + rest of IHDR (min 33 bytes)
  if (bytes.byteLength < 33) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  const ihdrLen = u32be(bytes, 8);
  if (ihdrLen !== 13) return null;
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null;
  const width = u32be(bytes, 16);
  const height = u32be(bytes, 20);
  if (width < 1 || height < 1) return null;
  return { width, height };
}

function parseJpeg(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.byteLength) return null;
    const marker = bytes[offset]!;
    offset += 1;
    // Standalone markers without length field (RST0..RST7, SOI, EOI, TEM)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9) break;
      continue;
    }
    if (offset + 2 > bytes.byteLength) return null;
    const segmentLength = u16be(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) return null;
    // Start of Frame markers (excluding DHT 0xC4, JPG 0xC8, DAC 0xCC)
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (segmentLength < 7) return null;
      const height = u16be(bytes, offset + 3);
      const width = u16be(bytes, offset + 5);
      if (width < 1 || height < 1) return null;
      return { width, height };
    }
    offset += segmentLength;
  }
  return null;
}

function parseWebp(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 30) return null;
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return null;
  }
  const c0 = bytes[12]!;
  const c1 = bytes[13]!;
  const c2 = bytes[14]!;
  const c3 = bytes[15]!;
  // Extended WebP ("VP8X")
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
    const width = u24le(bytes, 24) + 1;
    const height = u24le(bytes, 27) + 1;
    return width >= 1 && height >= 1 ? { width, height } : null;
  }
  // Lossless WebP ("VP8L")
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c) {
    if (bytes[20] !== 0x2f) return null;
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = (((b1 & 0x3f) << 8) | b0) + 1;
    const height = (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) + 1;
    return width >= 1 && height >= 1 ? { width, height } : null;
  }
  // Lossy WebP ("VP8 ")
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20) {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = u16le(bytes, 26) & 0x3fff;
    const height = u16le(bytes, 28) & 0x3fff;
    return width >= 1 && height >= 1 ? { width, height } : null;
  }
  return null;
}

function parseIco(bytes: Uint8Array): { width: number; height: number } | null {
  // ICONDIR (6 bytes): reserved=0, type=1, count>=1; each ICONDIRENTRY is 16 bytes
  if (bytes.byteLength < 22) return null;
  if (bytes[0] !== 0x00 || bytes[1] !== 0x00 || bytes[2] !== 0x01 || bytes[3] !== 0x00) return null;
  const count = u16le(bytes, 4);
  if (count < 1 || count > 32 || 6 + count * 16 > bytes.byteLength) return null;
  let maxW = 0;
  let maxH = 0;
  for (let i = 0; i < count; i += 1) {
    const entry = 6 + i * 16;
    const w = bytes[entry]! === 0 ? 256 : bytes[entry]!;
    const h = bytes[entry + 1]! === 0 ? 256 : bytes[entry + 1]!;
    const imgSize =
      ((bytes[entry + 8]! |
        (bytes[entry + 9]! << 8) |
        (bytes[entry + 10]! << 16) |
        (bytes[entry + 11]! << 24)) >>>
        0);
    const imgOffset =
      ((bytes[entry + 12]! |
        (bytes[entry + 13]! << 8) |
        (bytes[entry + 14]! << 16) |
        (bytes[entry + 15]! << 24)) >>>
        0);
    if (imgSize === 0 || imgOffset < 6 + count * 16 || imgOffset + imgSize > bytes.byteLength) return null;
    if (w > maxW) maxW = w;
    if (h > maxH) maxH = h;
  }
  return maxW >= 1 && maxH >= 1 ? { width: maxW, height: maxH } : null;
}

function detectMagicMime(bytes: Uint8Array): BrandingAssetMimeType | null {
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return "image/x-icon";
  }
  return null;
}

/**
 * Decodes a strict base64 string (standard alphabet, no whitespace or data-URL prefix) to bytes,
 * working in both Node.js and browser runtimes.
 */
export function decodeBrandingAssetBase64(dataBase64: string): Uint8Array | null {
  if (dataBase64.length === 0 || dataBase64.length > BRANDING_ASSET_MAX_BASE64_CHARS || dataBase64.length % 4 !== 0) {
    return null;
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) return null;
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(dataBase64, "base64");
    return buf.byteLength > 0 ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : null;
  }
  if (typeof atob === "function") {
    const bin = atob(dataBase64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out.byteLength > 0 ? out : null;
  }
  return null;
}

/**
 * Validates raw uploaded image bytes for a branding slot strictly by magic bytes, byte size,
 * and parsed header dimensions (zero external dependencies; rejects SVG and unknown formats).
 */
export function validateBrandingAssetBytes(slot: BrandingAssetSlot, bytes: Uint8Array): BrandingAssetValidationResult {
  if (bytes.byteLength === 0) return { ok: false, problem: "empty_file" };
  if (bytes.byteLength > brandingAssetMaxBytes(slot)) return { ok: false, problem: "file_too_large" };

  const mimeType = detectMagicMime(bytes);
  if (mimeType === null || !brandingAssetAllowedMimeTypes(slot).includes(mimeType)) {
    return { ok: false, problem: "unsupported_format" };
  }

  const dims =
    mimeType === "image/png"
      ? parsePng(bytes)
      : mimeType === "image/jpeg"
        ? parseJpeg(bytes)
        : mimeType === "image/webp"
          ? parseWebp(bytes)
          : parseIco(bytes);

  if (dims === null) return { ok: false, problem: "invalid_image" };

  const maxW = slot === "favicon" ? BRANDING_FAVICON_MAX_DIM : BRANDING_LOGO_MAX_WIDTH;
  const maxH = slot === "favicon" ? BRANDING_FAVICON_MAX_DIM : BRANDING_LOGO_MAX_HEIGHT;
  if (dims.width > maxW || dims.height > maxH) {
    return { ok: false, problem: "dimensions_too_large" };
  }

  return { ok: true, mimeType, byteSize: bytes.byteLength, width: dims.width, height: dims.height };
}
