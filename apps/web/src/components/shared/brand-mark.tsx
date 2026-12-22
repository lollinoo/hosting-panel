"use client";

import { brandingAssetUrl, type BrandingAssetMeta, type BrandingAssetsMap } from "@hosting-panel/contracts";
import { useBranding } from "@/branding/provider";
import { brandMark } from "@/lib/initials";
import { cn } from "@/lib/utils";

export type LocalAsset = Pick<BrandingAssetMeta, "byteSize" | "width" | "height" | "mimeType"> & { dataBase64: string };
export type PreviewAssets = { [K in keyof BrandingAssetsMap]: BrandingAssetsMap[K] | LocalAsset };

export function previewAssetUrl(asset: PreviewAssets[keyof PreviewAssets]): string | null {
  return asset && "dataBase64" in asset
    ? `data:${asset.mimeType};base64,${asset.dataBase64}`
    : brandingAssetUrl(asset);
}

/**
 * Renders the uploaded custom panel logo (light/dark aware via CSS variables) or falls back to
 * the panel's initials square when no logo has been uploaded.
 */
export function BrandLogo({
  name,
  assets,
  size = "sm",
  decorative = true,
  className,
}: {
  name: string;
  assets: PreviewAssets;
  size?: "sm" | "md";
  decorative?: boolean;
  className?: string;
}) {
  const lightUrl = previewAssetUrl(assets.logoLight);
  const darkUrl = previewAssetUrl(assets.logoDark);
  const imgClass =
    size === "md"
      ? "max-h-10 max-w-48 w-auto object-contain shrink-0"
      : "max-h-8 max-w-36 w-auto object-contain shrink-0";

  if (!lightUrl && !darkUrl) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-md bg-accent text-on-accent text-label font-semibold",
          className,
        )}
      >
        {brandMark(name)}
      </span>
    );
  }

  const alt = decorative ? "" : name;
  const hidden = decorative ? true : undefined;

  if (lightUrl && darkUrl) {
    return (
      <>
        <img src={lightUrl} alt={alt} aria-hidden={hidden} className={cn("hp-logo-light", imgClass, className)} />
        <img src={darkUrl} alt={alt} aria-hidden={hidden} className={cn("hp-logo-dark", imgClass, className)} />
      </>
    );
  }

  return <img src={(lightUrl ?? darkUrl)!} alt={alt} aria-hidden={hidden} className={cn(imgClass, className)} />;
}

/**
 * Provider brand header placed at the top of the customer sidebar when a custom logo has been uploaded.
 * Renders nothing when no custom logo is set so default customer chrome stays unchanged.
 */
export function CustomerBrandHeader() {
  const { name, assets, hideNameWithLogo } = useBranding();
  if (!assets.logoLight && !assets.logoDark) return null;

  return (
    <div className="mb-1.5 flex min-w-0 items-center gap-2 border-b border-border-soft px-1.5 pb-2">
      <BrandLogo name={name} assets={assets} size="sm" decorative={!hideNameWithLogo} />
      {hideNameWithLogo ? (
        <span className="sr-only">{name}</span>
      ) : (
        <p title={name} className="min-w-0 truncate text-caption font-semibold text-foreground">
          {name}
        </p>
      )}
    </div>
  );
}
