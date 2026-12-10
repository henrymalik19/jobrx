"use client";

import { Bell, Check, Copy, Loader2, Mail, Search, Sparkles } from "lucide-react";
import { useState, useTransition } from "react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { HiringManagerChange } from "@/server/modules/outreach/outreach.service";
import { draftHiringManagerAction, updateHiringManagerAction } from "../actions";
import { TONE_BADGE } from "../../../_components/status";

/** The saved outreach as this card shows it. */
export type HiringManagerView = {
  target: string | null;
  reason: string | null;
  note: string | null;
  email: string | null;
  personName: string | null;
  personUrl: string | null;
  status: string;
  sentAt: string | null;
  followUpAt: string | null;
};

const STATUS: Record<string, { label: string; tone: keyof typeof TONE_BADGE }> = {
  new: { label: "Not sent", tone: "muted" },
  sent: { label: "Sent", tone: "info" },
  answered: { label: "They answered", tone: "success" },
  skipped: { label: "Skipped", tone: "muted" },
};

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** A copy button that says Copied for a moment. */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="h-8"
      onClick={async () => {
        await navigator.clipboard.writeText(text).catch(() => undefined);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }}
    >
      {copied ? <Check /> : <Copy />} {copied ? "Copied" : label}
    </Button>
  );
}

/**
 * Reach the hiring manager, on a sent application: who to look for and why, a LinkedIn search for them, the
 * connection note and email Claude drafted to copy, and Mark sent (a follow-up reminder 5 days later). Jobrx
 * sends nothing: you do, on LinkedIn or by email.
 */
export function HiringManager({ applicationId, company, outreach, searchUrl }: { applicationId: string; company: string; outreach: HiringManagerView | null; searchUrl: string | null }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [showEmail, setShowEmail] = useState(false);
  const act = (fn: () => Promise<string | null>) => {
    setError(null);
    startTransition(async () => {
      const err = await fn().catch(() => "That didn't go through; try again.");
      if (err) setError(err);
    });
  };
  const change = (c: HiringManagerChange) => act(() => updateHiringManagerAction(applicationId, c));

  if (!outreach) {
    return (
      <Card size="sm">
        <CardHeader>
          <CardTitle>Reach the hiring manager</CardTitle>
          <CardDescription>A short note to the person this role reports to can get your application read sooner.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <Button type="button" variant="outline" className="self-start" disabled={pending} onClick={() => act(() => draftHiringManagerAction(applicationId))}>
            {pending ? <Loader2 className="animate-spin" /> : <Sparkles />} {pending ? "Drafting…" : "Find who to reach"}
          </Button>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </CardContent>
      </Card>
    );
  }

  const status = STATUS[outreach.status] ?? STATUS.new;
  return (
    <Card size="sm" aria-label="Reach the hiring manager">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <CardTitle>Reach the hiring manager</CardTitle>
          <Badge className={TONE_BADGE[status.tone]}>{status.label}</Badge>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        <div>
          <p className="text-muted-foreground">Who to look for at {company}</p>
          <p className="font-medium">{outreach.personName ?? outreach.target}</p>
          {outreach.personName && outreach.target && <p className="text-muted-foreground">{outreach.target}</p>}
          {outreach.reason && <p className="text-muted-foreground">{outreach.reason}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {outreach.personUrl ? (
            <a href={outreach.personUrl} target="_blank" rel="noreferrer" className={buttonVariants({ size: "sm", variant: "outline", className: "h-8" })}>
              Open their profile
            </a>
          ) : (
            searchUrl && (
              <a href={searchUrl} target="_blank" rel="noreferrer" className={buttonVariants({ size: "sm", variant: "outline", className: "h-8" })}>
                <Search /> Search LinkedIn
              </a>
            )
          )}
          <Button type="button" size="sm" variant="ghost" className="h-8" onClick={() => setNaming((v) => !v)}>
            {outreach.personName ? "Change who" : "Found them: add name"}
          </Button>
        </div>
        {naming && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              change({ action: "person", name: String(data.get("name") ?? ""), url: String(data.get("url") ?? "") });
              setNaming(false);
            }}
          >
            <div className="flex flex-col gap-1">
              <Label htmlFor="hm-name">Name</Label>
              <Input id="hm-name" name="name" defaultValue={outreach.personName ?? ""} placeholder="Dana Lee" className="w-44" />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="hm-url">LinkedIn profile</Label>
              <Input id="hm-url" name="url" defaultValue={outreach.personUrl ?? ""} placeholder="https://www.linkedin.com/in/…" className="w-64" />
            </div>
            <Button type="submit" size="sm" className="h-9">Save</Button>
          </form>
        )}
        {outreach.note && (
          <div className="rounded-lg bg-muted/50 p-3">
            <p className="text-xs text-muted-foreground">Connection note · {outreach.note.length} of 300 characters</p>
            <p className="mt-1 whitespace-pre-line">{outreach.note}</p>
          </div>
        )}
        {showEmail && outreach.email && (
          <div className="rounded-lg bg-muted/50 p-3">
            <p className="text-xs text-muted-foreground">Email version</p>
            <p className="mt-1 whitespace-pre-line">{outreach.email}</p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          {outreach.note && <CopyButton text={outreach.note} label="Copy note" />}
          {outreach.email && (showEmail ? <CopyButton text={outreach.email} label="Copy email" /> : (
            <Button type="button" size="sm" variant="outline" className="h-8" onClick={() => setShowEmail(true)}>
              <Mail /> Email version
            </Button>
          ))}
          {outreach.status === "new" && (
            <>
              <Button type="button" size="sm" className="h-8" disabled={pending} onClick={() => change({ action: "sent" })}>Mark sent</Button>
              <Button type="button" size="sm" variant="ghost" className="h-8 text-muted-foreground" disabled={pending} onClick={() => change({ action: "skipped" })}>Skip</Button>
            </>
          )}
          {outreach.status === "sent" && (
            <Button type="button" size="sm" variant="outline" className="h-8" disabled={pending} onClick={() => change({ action: "answered" })}>They answered</Button>
          )}
          {outreach.status !== "new" && (
            <Button type="button" size="sm" variant="ghost" className="h-8 text-muted-foreground" disabled={pending} onClick={() => change({ action: "reopen" })}>Not sent after all</Button>
          )}
          {pending && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />}
        </div>
        {outreach.status === "sent" && outreach.sentAt && outreach.followUpAt && (
          <p className="flex items-center gap-1.5 text-muted-foreground">
            <Bell className="size-3.5" aria-hidden /> Sent {day(outreach.sentAt)}. If they haven&apos;t answered by {day(outreach.followUpAt)}, you&apos;ll get a reminder to follow up.
          </p>
        )}
        {outreach.status === "new" && (
          <p className="flex items-center gap-1.5 text-muted-foreground">
            <Bell className="size-3.5" aria-hidden /> Mark sent and you&apos;ll get a reminder to follow up in 5 days if they haven&apos;t answered.
          </p>
        )}
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="ghost" className="h-8 px-0 text-muted-foreground hover:bg-transparent hover:underline" disabled={pending} onClick={() => act(() => draftHiringManagerAction(applicationId))}>
            Draft again
          </Button>
        </div>
        {error && <p className="text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}
