import Link from "next/link";
import type { AdminAppTemplateSummaryDto, AdminSiteTemplateSummaryDto } from "@hosting-panel/contracts";
import { Badge, Tag } from "@/components/ui/badge";
import { FOCUS_RING } from "@/components/ui/focus";
import { Panel } from "@/components/ui/panel";
import { EmptyState } from "@/components/ui/states";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { APP_TEMPLATE_STATE_TONE } from "@/components/admin/app-template-list";
import { TemplateStatusLabel, groupByModule, templateStatusKeys } from "@/components/admin/site-template-list";
import { format, type Messages } from "@/i18n";
import { cn } from "@/lib/utils";

export type TemplateCatalogRow =
  | { kind: "site"; template: AdminSiteTemplateSummaryDto }
  | { kind: "app"; template: AdminAppTemplateSummaryDto };

/** WordPress templates first (groupByModule order: built-in, live by name, archived), then application templates (by name, archived last). */
export function templateCatalogRows(
  sites: readonly AdminSiteTemplateSummaryDto[],
  apps: readonly AdminAppTemplateSummaryDto[],
): TemplateCatalogRow[] {
  const archived = (t: AdminAppTemplateSummaryDto) => Number(t.state === "archived");
  return [
    ...groupByModule(sites).flatMap((g) => g.templates.map((template) => ({ kind: "site" as const, template }))),
    ...[...apps]
      .sort((a, b) => archived(a) - archived(b) || a.name.localeCompare(b.name))
      .map((template) => ({ kind: "app" as const, template })),
  ];
}

/**
 * Both template kinds in one table, in one panel. Server-compatible: it holds no state and takes the messages as a prop.
 * A name links to its page, so the table has no actions column. Below `sm` it keeps the name and the status.
 */
export function TemplateCatalog({ sites, apps, m }: { sites: AdminSiteTemplateSummaryDto[]; apps: AdminAppTemplateSummaryDto[]; m: Messages }) {
  const t = m.admin.templates;
  const a = m.admin.appTemplates;
  const rows = templateCatalogRows(sites, apps);
  if (rows.length === 0) return <EmptyState title={t.empty} />;
  const moduleNames = t.modules as Record<string, string>;
  return (
    <Panel title={t.catalog} description={t.catalogNote}>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t.col.name}</TableHead>
            <TableHead className="hidden sm:table-cell">{t.col.kind}</TableHead>
            <TableHead>{t.col.status}</TableHead>
            <TableHead className="hidden md:table-cell">{t.col.defaultVersion}</TableHead>
            <TableHead className="hidden text-right sm:table-cell">{t.col.sites}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) =>
            row.kind === "site" ? (
              <TableRow key={row.template.id} className={row.template.archivedAt !== null ? "opacity-60" : undefined}>
                <TableCell className="font-medium">
                  <Link href={`/admin/templates/${encodeURIComponent(row.template.id)}`} className={cn("hover:underline", FOCUS_RING)}>{row.template.name}</Link>
                </TableCell>
                <TableCell className="hidden sm:table-cell">{moduleNames[row.template.module] ?? row.template.module}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {templateStatusKeys(row.template).map((key) => (
                      <TemplateStatusLabel key={key} statusKey={key}>{t.status[key]}</TemplateStatusLabel>
                    ))}
                  </div>
                </TableCell>
                <TableCell className="hidden md:table-cell">{format(t.versionLabel, { version: row.template.defaultVersionNumber })}</TableCell>
                <TableCell className="hidden text-right tabular-nums sm:table-cell">{row.template.siteCount}</TableCell>
              </TableRow>
            ) : (
              <TableRow key={row.template.id} className={row.template.state === "archived" ? "opacity-60" : undefined}>
                <TableCell className="font-medium">
                  <Link href={`/admin/templates/apps/${encodeURIComponent(row.template.id)}`} className={cn("hover:underline", FOCUS_RING)}>{row.template.name}</Link>
                </TableCell>
                <TableCell className="hidden sm:table-cell">{a.tabs.apps}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    <Badge variant={APP_TEMPLATE_STATE_TONE[row.template.state]}>{a.state[row.template.state]}</Badge>
                    {row.template.builtIn && <Tag>{a.builtIn}</Tag>}
                  </div>
                </TableCell>
                <TableCell className="hidden md:table-cell">
                  {row.template.defaultVersionNumber === null ? a.noVersion : format(a.versionLabel, { n: row.template.defaultVersionNumber })}
                </TableCell>
                <TableCell className="hidden text-right tabular-nums sm:table-cell">{row.template.installations}</TableCell>
              </TableRow>
            ),
          )}
        </TableBody>
      </Table>
    </Panel>
  );
}
