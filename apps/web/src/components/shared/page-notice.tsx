import type { ReactNode } from "react";
import type { Messages } from "@/i18n";
import { LoadError } from "@/components/shared/load-error";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";

/**
 * A page whose feature is off (DESIGN.md, "A feature that is off"): the page's own header first, so the heading and the tab
 * still say where the person is, then one sentence in a `warn` alert, announced as a status. It draws no control of the page. A page under a header of its own (a site's) leaves the title out, so it has one `h1`.
 */
export function FeatureOff({ title, children }: { title?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-6">
      {title === undefined ? null : <PageHeader title={title} />}
      <Alert variant="warn" role="status">
        <AlertDescription>{children}</AlertDescription>
      </Alert>
    </div>
  );
}

/** A page whose data could not be read: its header, so the page is still named, then the error state (see "LoadError"). */
export function PageLoadError({ title, m }: { title: ReactNode; m: Messages }) {
  return (
    <div className="space-y-6">
      <PageHeader title={title} />
      <LoadError m={m} />
    </div>
  );
}
