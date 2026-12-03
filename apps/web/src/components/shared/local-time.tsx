"use client";

import { useEffect, useState } from "react";
import type { Locale } from "@/i18n";

/** A date and time with its zone's short name. `zone` is an IANA name; without it, the reader's own zone. */
export function formatTime(iso: string, locale: Locale, zone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone: zone,
  }).format(at);
}

/** The short name of the reader's zone at that instant, as the browser words it ("CET", "GMT+1"); empty when it has none. */
export function zoneName(iso: string, locale: Locale, zone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return new Intl.DateTimeFormat(locale, { timeZoneName: "short", timeZone: zone }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "";
}

/**
 * The server does not know the reader's zone. Until the page is mounted in the browser, a time is shown in UTC and
 * marked as such, the same text on the server and in the browser's first render; after that, in the reader's zone.
 */
export function useReaderZone(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}

/** The zone to show a time in: UTC until the page is mounted, then `zone` (the reader's own when there is none). */
export const zoneShown = (mounted: boolean, zone?: string): string | undefined => (mounted ? zone : "UTC");

/** The text of a time for a sentence or an attribute, with the same rule as <LocalTime>. */
export function useTimeText(locale: Locale, zone?: string): (iso: string) => string {
  const mounted = useReaderZone();
  return (iso) => formatTime(iso, locale, zoneShown(mounted, zone));
}

/**
 * `sentence` holds `{time}`: the text around the time stays inside the same <time> element.
 * `zone` replaces the reader's zone (tests and fixed-zone callers).
 */
export function LocalTime({ iso, locale, sentence, zone }: { iso: string; locale: Locale; sentence?: string; zone?: string }) {
  const text = useTimeText(locale, zone)(iso);
  return <time dateTime={iso}>{sentence === undefined ? text : sentence.replace("{time}", text)}</time>;
}
