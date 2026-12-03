import type { Metadata } from "next";
import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";

export const metadata: Metadata = {
  title: "Not found · Jobrx",
  robots: { index: false, follow: false },
};

/** A page that doesn't exist, or a job or application that's gone or isn't yours: say so and offer a way back. */
export default function NotFound() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-3 px-4 py-16 text-center">
      <p className="text-sm font-medium tabular-nums text-muted-foreground">404</p>
      <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
      <p className="max-w-sm text-sm text-muted-foreground">It may have moved, or the job or application is gone.</p>
      <Link href="/app" className={buttonVariants({ className: "mt-2" })}>Go to Overview</Link>
    </main>
  );
}
