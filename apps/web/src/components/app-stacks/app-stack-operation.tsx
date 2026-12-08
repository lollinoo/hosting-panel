"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import type { OperationDto } from "@hosting-panel/contracts";
import { AppStackProgress } from "./app-stack-progress";

/**
 * The progress panel of an application's layout. An operation that ends in failure leaves `activeOperationId` at the refresh,
 * so the panel would go with the reason it points to: this keeps the failed one in view, with its text and its link, until the
 * person moves to another page or another operation starts. It remembers one operation of this application and nothing else:
 * no request and no storage.
 */
export function AppStackOperation({
  orgId,
  stackId,
  operationId,
  tasksHref,
}: {
  orgId: string;
  stackId: string;
  operationId: string | null;
  tasksHref: string;
}) {
  const pathname = usePathname();
  const [failed, setFailed] = useState<{ operation: OperationDto; pathname: string; stackId: string } | null>(null);
  useEffect(() => {
    if (operationId !== null) setFailed(null);
  }, [operationId]);
  // The layout stays mounted from page to page: leaving the page drops the failure, so coming back does not show it again.
  useEffect(() => {
    setFailed((f) => (f && f.pathname !== pathname ? null : f));
  }, [pathname]);

  if (operationId !== null) {
    return (
      <AppStackProgress
        orgId={orgId}
        operationId={operationId}
        tasksHref={tasksHref}
        onFailed={(operation) => setFailed({ operation, pathname, stackId })}
      />
    );
  }
  if (failed && failed.pathname === pathname && failed.stackId === stackId) {
    return <AppStackProgress orgId={orgId} operationId={failed.operation.id} tasksHref={tasksHref} frozen={failed.operation} />;
  }
  return null;
}
