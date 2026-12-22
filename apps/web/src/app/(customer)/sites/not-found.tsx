import Link from "@/components/customer/visit-path";
import { ErrorState } from "@/components/ui/states";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";

const Back = ACTION_ICON.back;

// Renders inside the shared customer layout (its <main> and the support banner); the root page would drop both.
export default async function SitesNotFound() {
  const t = getMessages(await getRequestLocale()).notFound;
  return (
    <div className="mx-auto max-w-md">
      <ErrorState
        title={t.title}
        heading
        body={t.body}
        action={
          <Button asChild variant="outline">
            <Link href="/apps">
              <Back aria-hidden />
              {t.back}
            </Link>
          </Button>
        }
      />
    </div>
  );
}
