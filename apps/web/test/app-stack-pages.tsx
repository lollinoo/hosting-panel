// An application's pages as the one page they used to be, for the tests that read what the application shows as a whole.
import { createElement as h, Fragment } from "react";
import AppStackLayout from "@/app/(customer)/apps/[stackId]/layout";
import AppStackDataPage from "@/app/(customer)/apps/[stackId]/data/page";
import AppStackDomainsPage from "@/app/(customer)/apps/[stackId]/domains/page";
import AppStackLogsPage from "@/app/(customer)/apps/[stackId]/logs/page";
import AppStackPage from "@/app/(customer)/apps/[stackId]/page";
import AppStackSettingsPage from "@/app/(customer)/apps/[stackId]/settings/page";
import AppStackTasksPage from "@/app/(customer)/apps/[stackId]/tasks/page";
import { inOneRequest } from "./request-cache";

type Props = { params: Promise<{ stackId: string }> };

/** The layout around every page, each one read in turn. A layout that fails or throws answers for all of them, as it does in the panel. */
export default async function AppStackAllPages(props: Props) {
  const pages = [AppStackPage, AppStackLogsPage, AppStackDomainsPage, AppStackDataPage, AppStackTasksPage, AppStackSettingsPage];
  return inOneRequest(async () => {
    const children = await Promise.all(pages.map((page) => page(props)));
    return AppStackLayout({ ...props, children: h(Fragment, null, ...children) });
  });
}
