import { redirect } from "next/navigation";
import { AuthFrame } from "@/components/auth/auth-frame";
import { ChangePasswordForm } from "@/components/auth/change-password-form";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.account.changePasswordTitle);

export default async function ChangePasswordPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  return (
    <AuthFrame>
      <ChangePasswordForm csrfToken={session.csrfToken} />
    </AuthFrame>
  );
}
