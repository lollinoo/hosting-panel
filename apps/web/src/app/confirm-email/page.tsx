import { publicAccountFrame } from "@/components/auth/public-account-frame";
import { ConfirmEmailForm } from "@/components/auth/confirm-email-form";
import { pageTitle } from "@/lib/page-title";

export const generateMetadata = () => pageTitle((m) => m.account.details.confirmTitle, "public");

export default function ConfirmEmailPage() {
  return publicAccountFrame(<ConfirmEmailForm />);
}
