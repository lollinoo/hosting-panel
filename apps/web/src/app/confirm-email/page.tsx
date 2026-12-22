import { AuthFrame } from "@/components/auth/auth-frame";
import { ConfirmEmailForm } from "@/components/auth/confirm-email-form";
import { pageTitle } from "@/lib/page-title";

export const generateMetadata = () => pageTitle((m) => m.account.details.confirmTitle);

export default function ConfirmEmailPage() {
  return (
    <AuthFrame>
      <ConfirmEmailForm />
    </AuthFrame>
  );
}
