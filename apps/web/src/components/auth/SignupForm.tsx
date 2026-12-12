"use client";

import Link from "next/link";
import { useState } from "react";
import { api } from "@/lib/api";
import { LockIcon, MailIcon, UserIcon } from "@/components/ui/icons";
import { AuthHeading } from "./AuthShell";
import { AuthField, PasswordField } from "./AuthField";
import { FormError, SubmitButton } from "./FormParts";

export default function SignupForm() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      await api("/auth/signup", { method: "POST", body: JSON.stringify({ name: name.trim(), email, password }) });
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
      <AuthHeading title="Create your account" subtitle="Start asking questions about your documents" />
      <form onSubmit={submit} className="space-y-5">
        <AuthField
          id="name"
          label="Full name"
          required
          maxLength={100}
          autoComplete="off"
          placeholder="Your full name"
          icon={<UserIcon className="h-5 w-5" />}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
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
          minLength={8}
          autoComplete="new-password"
          placeholder="At least 8 characters"
          icon={<LockIcon className="h-5 w-5" />}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <PasswordField
          id="confirm"
          label="Confirm password"
          required
          minLength={8}
          autoComplete="new-password"
          placeholder="Repeat your password"
          icon={<LockIcon className="h-5 w-5" />}
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
        <FormError message={error} />
        <SubmitButton busy={busy}>Create Account</SubmitButton>
      </form>
      <p className="mt-8 text-center text-sm text-slate-600">
        Already have an account?{" "}
        <Link href="/login" className="font-semibold text-violet-600 hover:text-violet-700">
          Log in
        </Link>
      </p>
    </>
  );
}
