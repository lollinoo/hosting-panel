"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Image as ImageIcon, Trash2, Upload } from "lucide-react";
import {
  BRANDING_ASSET_SLOTS,
  BRANDING_SLOT_PROPERTY,
  brandingAssetMaxBytes,
  brandingAssetUrl,
  validateBrandingAssetBytes,
  type AdminBrandingDto,
  type BrandingAccent,
  type BrandingAssetProblem,
  type BrandingAssetSlot,
  type BrandingAssetsMap,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";

const ACCEPT_BY_SLOT: Readonly<Record<BrandingAssetSlot, string>> = {
  logo_light: "image/png,image/webp,image/jpeg",
  logo_dark: "image/png,image/webp,image/jpeg",
  favicon: "image/png,image/x-icon,image/vnd.microsoft.icon,image/webp",
};

const FORMATS_LABEL: Readonly<Record<BrandingAssetSlot, string>> = {
  logo_light: "PNG, WebP, JPEG",
  logo_dark: "PNG, WebP, JPEG",
  favicon: "PNG, ICO, WebP",
};

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Uploads and removes validated raster logos (`logo_light`, `logo_dark`) and `favicon`.
 * Validates magic bytes and dimensions client-side before sending base64 JSON to the BFF.
 */
export function BrandingAssetsPanel({
  csrfToken,
  accent,
  assets,
  onAssetsChange,
}: {
  csrfToken: string;
  accent: BrandingAccent;
  assets: BrandingAssetsMap;
  onAssetsChange: (next: BrandingAssetsMap) => void;
}) {
  const m = useMessages();
  const t = m.admin.branding;
  const router = useRouter();
  const fileInputs = useRef<Partial<Record<BrandingAssetSlot, HTMLInputElement | null>>>({});

  const [busySlot, setBusySlot] = useState<BrandingAssetSlot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function problemText(slot: BrandingAssetSlot, problem: BrandingAssetProblem): string {
    const template = t.assetErrors[problem];
    return format(template, {
      maxKb: Math.round(brandingAssetMaxBytes(slot) / 1024),
      formats: FORMATS_LABEL[slot],
    });
  }

  async function handleFile(slot: BrandingAssetSlot, file: File | undefined) {
    if (!file || busySlot !== null) return;
    setError(null);
    setNotice(null);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const check = validateBrandingAssetBytes(slot, bytes);
    if (!check.ok) {
      setError(problemText(slot, check.problem));
      return;
    }

    setBusySlot(slot);
    try {
      const res = await fetch(`/api/admin/branding/assets/${slot}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ dataBase64: bytesToBase64(bytes) }),
      });
      const json = (await res.json().catch(() => null)) as
        | { data?: AdminBrandingDto; error?: { code?: string; details?: Array<{ reason?: string }> } }
        | null;
      if (res.ok && json?.data) {
        onAssetsChange(json.data.assets);
        setNotice(t.assetUploaded);
        router.refresh();
        return;
      }
      const reason = json?.error?.details?.[0]?.reason as BrandingAssetProblem | undefined;
      if (reason && reason in t.assetErrors) {
        setError(problemText(slot, reason));
      } else {
        setError(errorMessage(m, refusalCode(json?.error?.code, reason)));
      }
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusySlot(null);
      const input = fileInputs.current[slot];
      if (input) input.value = "";
    }
  }

  async function handleDelete(slot: BrandingAssetSlot) {
    if (busySlot !== null) return;
    setError(null);
    setNotice(null);
    setBusySlot(slot);
    try {
      const res = await fetch(`/api/admin/branding/assets/${slot}`, {
        method: "DELETE",
        headers: { "X-CSRF-Token": csrfToken },
      });
      const json = (await res.json().catch(() => null)) as
        | { data?: AdminBrandingDto; error?: { code?: string; details?: Array<{ reason?: string }> } }
        | null;
      if (res.ok && json?.data) {
        onAssetsChange(json.data.assets);
        setNotice(t.assetRemoved);
        router.refresh();
        return;
      }
      setError(errorMessage(m, refusalCode(json?.error?.code, json?.error?.details?.[0]?.reason)));
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusySlot(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.assetsTitle}</CardTitle>
        <CardDescription>{t.assetsHelp}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 md:grid-cols-3">
          {BRANDING_ASSET_SLOTS.map((slot) => {
            const meta = assets[BRANDING_SLOT_PROPERTY[slot]];
            const url = brandingAssetUrl(meta);
            const slotCopy = t.assetSlots[slot];
            const isBusy = busySlot === slot;
            const boxTheme = slot === "logo_dark" ? "dark" : "light";

            return (
              <div key={slot} className="flex flex-col justify-between gap-3 rounded-lg border border-border bg-surface p-4">
                <div className="space-y-2.5">
                  <div>
                    <p className="text-body font-medium text-foreground">{slotCopy.title}</p>
                    <p className="mt-0.5 text-caption text-muted">{slotCopy.help}</p>
                  </div>

                  <div
                    data-theme={boxTheme}
                    data-accent={accent}
                    className="flex h-20 items-center justify-center rounded-md border border-border bg-bg p-3"
                  >
                    {url ? (
                      <img
                        src={url}
                        alt={slotCopy.title}
                        className={slot === "favicon" ? "size-10 object-contain" : "max-h-12 max-w-full object-contain"}
                      />
                    ) : (
                      <div className="flex flex-col items-center gap-1 text-caption text-muted-2">
                        <ImageIcon aria-hidden className="size-5 text-faint" />
                        <span>{t.assetEmpty}</span>
                      </div>
                    )}
                  </div>

                  {meta ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Tag>{`${meta.width}×${meta.height}`}</Tag>
                      <Tag>{`${Math.max(1, Math.round(meta.byteSize / 1024))} KB`}</Tag>
                    </div>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <input
                    ref={(el) => {
                      fileInputs.current[slot] = el;
                    }}
                    type="file"
                    accept={ACCEPT_BY_SLOT[slot]}
                    className="sr-only"
                    aria-label={slotCopy.title}
                    disabled={busySlot !== null}
                    onChange={(e) => {
                      void handleFile(slot, e.target.files?.[0]);
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busySlot !== null}
                    onClick={() => fileInputs.current[slot]?.click()}
                  >
                    <Upload aria-hidden className="size-3.5" />
                    {isBusy ? t.assetUploading : meta ? t.assetReplace : t.assetUpload}
                  </Button>
                  {meta ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busySlot !== null}
                      onClick={() => void handleDelete(slot)}
                    >
                      <Trash2 aria-hidden className="size-3.5" />
                      {t.assetRemove}
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

        {error ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {notice ? (
          <Alert variant="ok" role="status">
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}
