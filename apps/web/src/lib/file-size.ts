import { SITE_FILE_CHUNK_BYTES } from "@hosting-panel/contracts";

export const EDITOR_MAX_BYTES = SITE_FILE_CHUNK_BYTES;

export function formatSize(bytes: number, locale: string): string {
  const safe = Math.max(0, bytes);
  if (safe < 1024) {
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "byte",
      unitDisplay: "short",
      maximumFractionDigits: 0,
    }).format(safe);
  }
  if (safe < 1024 * 1024) {
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "kilobyte",
      unitDisplay: "short",
      maximumFractionDigits: 1,
    }).format(safe / 1024);
  }
  if (safe < 1024 * 1024 * 1024) {
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "megabyte",
      unitDisplay: "short",
      maximumFractionDigits: 1,
    }).format(safe / (1024 * 1024));
  }
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "gigabyte",
    unitDisplay: "short",
    maximumFractionDigits: 2,
  }).format(safe / (1024 * 1024 * 1024));
}
