import { redirect } from "next/navigation";
import { AuthFrame } from "@/components/auth/auth-frame";
import { LoginForm } from "@/components/auth/login-form";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { fetchServerMe } from "@/lib/server-api";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.login.title);

export default async function LoginPage() {
  if (await getServerSession()) {
    await fetchServerMe(); // dead API session: clears the cookie and comes back here instead of bouncing to "/"
    redirect("/");
  }
  return (
    <AuthFrame>
      <LoginForm />
    </AuthFrame>
  );
}
