"use client";

import { useState, type ComponentProps } from "react";
import { EyeIcon, EyeOffIcon } from "@/components/ui/icons";

type FieldProps = Omit<ComponentProps<"input">, "id"> & {
  id: string;
  label: string;
  icon: React.ReactNode;
};

const inputBase =
  "block w-full rounded-xl border border-violet-200 bg-white py-3 pl-11 text-sm text-slate-900 placeholder:text-slate-400 focus:border-violet-500 focus:outline-none focus:ring-4 focus:ring-violet-100";

export function AuthField({ id, label, icon, className = "", ...props }: FieldProps) {
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-slate-700">
        {label}
      </label>
      <div className="relative">
        <span className="pointer-events-none absolute inset-y-0 left-3.5 flex items-center text-violet-500">{icon}</span>
        <input id={id} {...props} className={`${inputBase} pr-4 ${className}`} />
      </div>
    </div>
  );
}

export function PasswordField({ id, label, icon, ...props }: FieldProps) {
  const [visible, setVisible] = useState(false);
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-slate-700">
        {label}
      </label>
      <div className="relative">
        <span className="pointer-events-none absolute inset-y-0 left-3.5 flex items-center text-violet-500">{icon}</span>
        <input id={id} {...props} type={visible ? "text" : "password"} className={`${inputBase} pr-12`} />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? "Hide password" : "Show password"}
          aria-pressed={visible}
          className="absolute inset-y-0 right-2 my-auto flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 hover:bg-violet-50 hover:text-violet-600"
        >
          {visible ? <EyeOffIcon className="h-5 w-5" /> : <EyeIcon className="h-5 w-5" />}
        </button>
      </div>
    </div>
  );
}
