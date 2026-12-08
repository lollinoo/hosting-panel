import Link from "next/link";
import { ErrorState } from "@/components/ui/states";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";

const Back = ACTION_ICON.back;

export default async function NotFoundPage() {
  const t = getMessages(await getRequestLocale()).notFound;
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-background px-4">
      <div className="w-full max-w-md">
        <ErrorState
          title={t.title}
          heading
          body={t.body}
          action={
            <Button asChild variant="outline">
              <Link href="/">
                <Back aria-hidden />
                {t.back}
              </Link>
            </Button>
          }
        />
      </div>
    </main>
  );
}
