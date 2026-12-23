import { publicAccountFrame } from "@/components/auth/public-account-frame";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { pageTitle } from "@/lib/page-title";

export const generateMetadata = () => pageTitle((m) => m.login.forgot.title, "public");

export default function ForgotPasswordPage() {
  return publicAccountFrame(<ForgotPasswordForm />);
}
