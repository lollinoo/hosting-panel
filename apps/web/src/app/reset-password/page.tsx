import { publicAccountFrame } from "@/components/auth/public-account-frame";
import { ResetPasswordForm } from "@/components/auth/reset-password-form";
import { pageTitle } from "@/lib/page-title";

export const generateMetadata = () => pageTitle((m) => m.login.reset.title, "public");

export default function ResetPasswordPage() {
  return publicAccountFrame(<ResetPasswordForm />);
}
