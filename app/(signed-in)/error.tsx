"use client"; // Error boundaries are Client Components.

import Link from "next/link";
import { useEffect } from "react";
import { Button, buttonVariants } from "@/components/ui/button";

/**
 * A signed-in page that failed to load: says so inside the sidebar, with Try again (re-renders the page) and a way
 * to Overview, instead of the bare default error screen.
 */
export default function SignedInError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  const digest = error instanceof Error && "digest" in error && typeof error.digest === "string" ? error.digest : null;
  return (
    <main className="flex flex-col items-start gap-3" role="alert">
      <h1 className="text-2xl font-semibold tracking-tight">Something went wrong</h1>
      <p className="max-w-prose text-sm text-muted-foreground">
        This page didn&apos;t load. Try again; if it keeps happening, it&apos;s on our side.
        {digest && <span className="mt-1 block font-mono text-xs">Error {digest}</span>}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => retry()}>Try again</Button>
        <Link href="/app" className={buttonVariants({ variant: "outline" })}>Go to Overview</Link>
      </div>
    </main>
  );
}
