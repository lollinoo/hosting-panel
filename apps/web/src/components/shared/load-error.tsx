import type { Messages } from "@/i18n";
import { ErrorState } from "@/components/ui/states";

/** Shown when the panel could not load data: says what happened and what to do next. */
export function LoadError({ m }: { m: Messages }) {
  return <ErrorState title={m.shell.loadErrorTitle} body={m.shell.loadErrorBody} />;
}
