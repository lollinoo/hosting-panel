"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { EmailChangeConfirmSchema } from "@hosting-panel/contracts";
import { LanguageSwitch } from "@/components/shared/language-switch";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { errorMessage } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { takeFragmentToken } from "./reset-password-form";

export function ConfirmEmailForm() {
  const m = useMessages();
  const t = m.account.details;
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<"completed" | "partial" | "awaitingReview" | null>(null);

  useEffect(() => {
    const fragment = takeFragmentToken(EmailChangeConfirmSchema.shape.token);
    setToken((prior) => prior ?? fragment);
    // Opening the other mailbox link in the same tab changes only the fragment.
    const reopen = () => window.location.reload();
    window.addEventListener("hashchange", reopen);
    return () => window.removeEventListener("hashchange", reopen);
  }, []);

  async function confirm() {
    if (!token || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/session/email-change/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && typeof data?.data?.completed === "boolean") {
        setResult(data.data.completed ? "completed" : data.data.awaitingReview ? "awaitingReview" : "partial");
        setToken("");
      } else if (data?.error?.code === "VALIDATION_ERROR") {
        setToken("");
        if (data?.error?.details?.[0]?.reason === "email_taken") setError(t.email_taken);
      } else {
        setError(errorMessage(m, data?.error?.code ?? ""));
      }
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="w-full max-w-sm">
      <CardHeader>
        <CardTitle asChild><h1>{t.confirmTitle}</h1></CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {result !== null ? (
          <p role="status" tabIndex={-1} ref={(el) => el?.focus()} className="text-body outline-none">
            {result === "awaitingReview" ? m.account.requests.awaitingReview : t[result]}
          </p>
        ) : token === "" ? (
          <p role="alert" className="text-body text-down">{error || t.invalidLink}</p>
        ) : token ? (
          <>
            <p className="text-body">{t.confirmIntro}</p>
            {error && <p role="alert" className="text-caption text-down">{error}</p>}
            <Button className="w-full" type="button" disabled={busy} onClick={confirm}>{t.confirm}</Button>
          </>
        ) : null}
        {token === "" && <Link className="block text-center text-body text-primary underline underline-offset-4" href="/login">{m.login.reset.signIn}</Link>}
        <LanguageSwitch className="mt-6 justify-center" />
      </CardContent>
    </Card>
  );
}
