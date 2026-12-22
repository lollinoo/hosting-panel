"use client";

import { useRef, useState } from "react";
import { Image as ImageIcon, Trash2, Upload } from "lucide-react";
import {
  BRANDING_ASSET_SLOTS,
  BRANDING_SLOT_PROPERTY,
  brandingAssetMaxBytes,
  validateBrandingAssetBytes,
  type BrandingAccent,
  type BrandingAssetProblem,
  type BrandingAssetSlot,
} from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { previewAssetUrl, type LocalAsset, type PreviewAssets } from "@/components/shared/brand-mark";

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

/** Validate locally and stage files until the whole form is published. */
export function BrandingAssetsPanel({
  accent,
  assets,
  onAssetChange,
  onReading,
  fieldControls,
  customer,
}: {
  accent: BrandingAccent;
  assets: PreviewAssets;
  onAssetChange: (path: string, value: LocalAsset | null) => void;
  onReading: (reading: boolean) => void;
  customer: boolean;
  fieldControls: (path: string, label: string) => React.ReactNode;
}) {
  const m = useMessages();
  const t = m.admin.branding;
  const fileInputs = useRef<Partial<Record<BrandingAssetSlot, HTMLInputElement | null>>>({});

  const [busySlot, setBusySlot] = useState<BrandingAssetSlot | null>(null);
  const [error, setError] = useState<string | null>(null);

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
    setBusySlot(slot);
    onReading(true);
    try {
      if (file.size > brandingAssetMaxBytes(slot)) return setError(problemText(slot, "file_too_large"));
      const bytes = new Uint8Array(await file.arrayBuffer());
      const check = validateBrandingAssetBytes(slot, bytes);
      if (!check.ok) return setError(problemText(slot, check.problem));
      onAssetChange(`assets.${BRANDING_SLOT_PROPERTY[slot]}`, { ...check, dataBase64: bytesToBase64(bytes) });
    } catch {
      setError(t.assetErrors.invalid_image);
    } finally {
      setBusySlot(null);
      onReading(false);
      const input = fileInputs.current[slot];
      if (input) input.value = "";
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
            const url = previewAssetUrl(meta);
            const path = `assets.${BRANDING_SLOT_PROPERTY[slot]}`;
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

                {fieldControls(path, slotCopy.title)}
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
                      onClick={() => onAssetChange(path, null)}
                    >
                      <Trash2 aria-hidden className="size-3.5" />
                      {customer ? t.hide : t.assetRemove}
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
      </CardContent>
    </Card>
  );
}
