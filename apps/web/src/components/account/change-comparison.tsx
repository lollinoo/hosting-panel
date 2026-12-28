import { Facts } from "@/components/ui/facts";
import { useMessages } from "@/i18n/provider";

export function ChangeComparison({ previousValue, value }: { previousValue: string; value: string }) {
  const t = useMessages().account.requests;
  return (
    <div className="wrap-anywhere rounded-lg border">
      <Facts items={[{ label: t.previous, value: previousValue }, { label: t.next, value }]} />
    </div>
  );
}
