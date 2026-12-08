import type { CustomerSiteTypeDto } from "@hosting-panel/contracts";
import { CatalogCard } from "@/components/app-stacks/catalog-card";
import type { SiteLimit } from "@/components/customer/new-site";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { format, type Messages } from "@/i18n";

export function SiteTypeCards({
  m,
  types,
  limit,
}: {
  m: Messages;
  /** null = the offered types could not be read: one generic WordPress choice. */
  types: readonly (CustomerSiteTypeDto | null)[];
  limit: SiteLimit | null;
}) {
  return (
    <section className="space-y-3">
      {limit && (
        <p className="text-body text-muted" data-site-usage>
          {format(m.site.create.usage, limit)}
        </p>
      )}
      {limit !== null && limit.used >= limit.max ? (
        <Alert variant="warning" role="status">
          <AlertDescription>{format(m.site.create.limitReached, { max: limit.max })}</AlertDescription>
        </Alert>
      ) : (
        <div className="grid gap-5 sm:grid-cols-2">
          {types.map((type) => {
            const name = type?.name ?? m.apps.list.wordpress;
            return (
              <CatalogCard
                key={type?.id ?? ""}
                href={type ? `/sites/new?type=${encodeURIComponent(type.id)}` : "/sites/new"}
                label={format(m.apps.catalog.chooseNamed, { name })}
                title={name}
                tag={m.apps.list.wordpress}
                description={type?.description}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}
