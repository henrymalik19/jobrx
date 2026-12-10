"use client";

import { Check, Copy, ExternalLink, Loader2, Plus, X } from "lucide-react";
import { useState, useTransition } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { recruiterMessageAction } from "./actions";

type Action = "replied" | "dismissed" | "want";
const DONE: Record<Action, string> = { replied: "Marked replied", dismissed: "Not for me", want: "Prepared on the next run" };

/**
 * A recruiter's message's buttons: copy the drafted reply, open the conversation on LinkedIn (you send it there),
 * then mark it replied or not for you; and, when Jobrx has its job, ask for an application to it. `who` names the
 * message for screen readers.
 */
export function MessageActions(props: { id: string; who: string; draft: string | null; threadUrl: string | null; canWant: boolean; open: boolean }) {
  const { id, who, draft, threadUrl, canWant, open } = props;
  const [, startTransition] = useTransition();
  const [done, setDone] = useState<Action | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (action: Action) => {
    setError(null);
    setDone(action);
    startTransition(async () => {
      const err = await recruiterMessageAction(id, action).catch(() => "That didn't go through; try again.");
      if (err) {
        setDone(null);
        setError(err);
      }
    });
  };
  const copy = async () => {
    if (!draft) return;
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Couldn't copy; select the reply and copy it.");
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-1.5">
        {canWant && done !== "want" && (
          <Button type="button" size="sm" variant="outline" className="h-8" aria-label={`Prepare an application: ${who}`} onClick={() => run("want")}>
            <Plus /> Prepare application
          </Button>
        )}
        {draft && (
          <Button type="button" size="sm" variant="outline" className="h-8" aria-label={`Copy reply to ${who}`} onClick={copy}>
            {copied ? <Check /> : <Copy />} {copied ? "Copied" : "Copy reply"}
          </Button>
        )}
        {threadUrl && (
          <a href={threadUrl} target="_blank" rel="noreferrer" className={buttonVariants({ size: "sm", variant: "outline", className: "h-8" })}>
            <ExternalLink /> Open in LinkedIn
          </a>
        )}
        {done && done !== "want" ? (
          <span role="status" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            {DONE[done]}
          </span>
        ) : (
          open && (
            <>
              <Button type="button" size="sm" variant="outline" className="h-8" aria-label={`Mark replied: ${who}`} onClick={() => run("replied")}>
                Mark replied
              </Button>
              <Button type="button" size="sm" variant="ghost" className="h-8 text-muted-foreground" aria-label={`Not for me: ${who}`} onClick={() => run("dismissed")}>
                <X /> Not for me
              </Button>
            </>
          )
        )}
        {done === "want" && (
          <span role="status" className="text-sm text-muted-foreground">
            {DONE.want}
          </span>
        )}
      </div>
      {error && <span className="text-xs text-destructive">{error}</span>}
    </div>
  );
}
