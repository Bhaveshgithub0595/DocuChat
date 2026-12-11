import Image from "next/image";
import { Logo } from "@/components/ui/Logo";
import { BoltIcon, CheckCircleIcon, ShieldIcon } from "@/components/ui/icons";

const benefits = [
  { icon: ShieldIcon, label: "Secure and private" },
  { icon: BoltIcon, label: "Answers with references" },
  { icon: CheckCircleIcon, label: "Find information faster" },
];

// Shared split layout for Login and Signup: brand panel on the left (large screens), form on the right.
export function AuthShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[1.1fr_1fr]">
      <aside className="hidden flex-col justify-between overflow-hidden bg-gradient-to-br from-violet-50 via-violet-100 to-purple-200 px-12 py-10 lg:flex xl:px-16">
        <Logo />

        <div>
          <h2 className="text-4xl font-bold leading-tight tracking-tight text-slate-900 xl:text-5xl">
            Chat with your <span className="text-violet-600">documents</span>
          </h2>
          <p className="mt-4 max-w-md text-base text-slate-600">
            Upload PDFs, Word and Excel files, then get answers grounded in your documents.
          </p>
          <Image
            src="/images/auth-illustration.png"
            alt="PDF, Word and Excel files next to an AI chat window"
            width={870}
            height={360}
            priority
            className="mt-8 h-auto w-full max-w-2xl"
            style={{ maskImage: "radial-gradient(ellipse at center, #000 62%, transparent 100%)" }}
          />
        </div>

        <ul className="flex flex-wrap items-center gap-x-8 gap-y-3 text-sm font-medium text-slate-700">
          {benefits.map(({ icon: Icon, label }) => (
            <li key={label} className="flex items-center gap-2.5">
              <Icon className="h-6 w-6 text-violet-600" />
              {label}
            </li>
          ))}
        </ul>
      </aside>

      <main className="flex min-h-screen items-center justify-center bg-white px-5 py-10 sm:px-10 lg:min-h-0">
        <div className="w-full max-w-md">
          <Logo className="mb-10 lg:hidden" />
          {children}
        </div>
      </main>
    </div>
  );
}

export function AuthHeading({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="mb-8">
      <h1 className="text-3xl font-bold tracking-tight text-slate-900">{title}</h1>
      <p className="mt-2 text-slate-500">{subtitle}</p>
    </div>
  );
}
