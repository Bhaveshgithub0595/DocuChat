"use client";

import Link from "next/link";
import { useState } from "react";
import { api } from "@/lib/api";
import { LockIcon, MailIcon } from "@/components/ui/icons";
import { AuthHeading } from "./AuthShell";
import { AuthField, PasswordField } from "./AuthField";
import { FormError, SubmitButton } from "./FormParts";

export default function LoginForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
      // A full page load drops all in-memory state, so the next account never sees the previous account's cached screens.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.href = "/documents";
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <AuthHeading title="Welcome back" subtitle="Sign in to your account to continue" />
      <form onSubmit={submit} className="space-y-5">
        <AuthField
          id="email"
          label="Email address"
          type="email"
          required
          autoComplete="off"
          placeholder="you@company.com"
          icon={<MailIcon className="h-5 w-5" />}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <PasswordField
          id="password"
          label="Password"
          required
          autoComplete="new-password"
          placeholder="Your password"
          icon={<LockIcon className="h-5 w-5" />}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <FormError message={error} />
        <SubmitButton busy={busy}>Sign In</SubmitButton>
      </form>
      <p className="mt-8 text-center text-sm text-slate-600">
        Don&apos;t have an account?{" "}
        <Link href="/signup" className="font-semibold text-violet-600 hover:text-violet-700">
          Sign up
        </Link>
      </p>
    </>
  );
}
