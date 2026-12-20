"use client";

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useState, useTransition } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import type { FollowUp, FollowUps as Lane } from "@/server/modules/outreach/follow-ups";
import { cn } from "@/shared/cn";
import { TONE_BADGE } from "../../_components/status";
import { followUpFillAction, followUpMarkAction, followUpRunnerAction } from "./actions";

const ROLE = { hiring_manager: "Hiring manager", recruiter: "Recruiter" } as const;
const statusWord: Record<string, string> = { submitted: "Submitted", confirmed: "Confirmed", no_reply: "No reply" };
const daysAgo = (iso: string | null) => (iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 86_400_000)) : null);

/** Where you stand with the person, in a word and a line. */
function standing(f: FollowUp, notesLeft: number): { word: string; tone: keyof typeof TONE_BADGE; line: string } | null {
  const c = f.contact;
  if (!c) return null;
  if (c.runnerStep === "waiting_for_you") return { word: "Filled in", tone: "warning", line: "Waiting for you: press Send here or in the runner's Chrome." };
  if (c.runnerStep === "send") return { word: "Sending", tone: "warning", line: "The runner is pressing Send." };
  if (c.runnerStep) return { word: "Filling in", tone: "info", line: "The runner is filling it in on their profile." };
  if (c.status === "requested") return { word: "Request sent", tone: "muted", line: "Waiting for them to accept; then a message can go." };
  if (c.status === "new") {
    return { word: "Not connected", tone: "warning", line: notesLeft > 0 ? `A connection request with this note (${notesLeft} of 5 notes left this month).` : "A connection request without a note: no notes are left this month." };
  }
  const accepted = daysAgo(c.acceptedAt);
  const messaged = c.status === "messaged" ? daysAgo(c.messagedAt) : null;
  return {
    word: "Connected",
    tone: "success",
    line: messaged != null ? `You messaged them ${messaged === 0 ? "today" : `${messaged} days ago`}; no reply.` : accepted != null ? `They accepted ${accepted === 0 ? "today" : `${accepted} days ago`}.` : "You're connected.",
  };
}

function Row({ f, notesLeft, outreachOn }: { f: FollowUp; notesLeft: number; outreachOn: boolean }) {
  const [text, setText] = useState(f.text);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<string | null>) => {
    setError(null);
    start(async () => setError(await fn().catch(() => "That didn't go through; try again.")));
  };
  const c = f.contact;
  const s = standing(f, notesLeft);
  const working = !!c?.runnerStep;
  const max = f.kind === "note" ? 200 : 1000;
  return (
    <li className="grid gap-4 border-t py-4 first:border-t-0 md:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
      <div className="text-sm">
        <Link href={`/app/applications/${f.applicationId}`} className="font-medium hover:underline">{f.title}</Link>
        <p className="text-muted-foreground">{f.company} · sent {f.days} days ago · {statusWord[f.status] ?? f.status}</p>
        {c ? (
          <>
            <p className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <Badge className={TONE_BADGE.info}>{ROLE[c.role]}</Badge>
              {c.linkUrl ? <a href={c.linkUrl} target="_blank" rel="noreferrer" className="hover:underline">{c.name}</a> : c.name}
              {c.title && <span className="text-muted-foreground">· {c.title}</span>}
            </p>
            {s && (
              <p className="mt-1 flex flex-wrap items-center gap-1.5">
                <Badge className={TONE_BADGE[s.tone]}>{s.word}</Badge>
                <span className="text-muted-foreground">{s.line}</span>
              </p>
            )}
            {c.runnerNote && !c.runnerStep && <p className="mt-1 text-warning">{c.runnerNote}</p>}
          </>
        ) : (
          <p className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Badge className={TONE_BADGE.warning}>Nobody found{f.searched ? "" : " yet"}</Badge>
            <span className="text-muted-foreground">
              {!outreachOn
                ? "Turn on LinkedIn outreach in Settings to find the hiring manager and a recruiter."
                : f.searched
                  ? "No one at the company fit on LinkedIn."
                  : "The runner looks on LinkedIn for the hiring manager and a recruiter next time it runs."}
            </span>
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        {f.kind ? (
          <>
            <Textarea
              aria-label={`Follow-up to ${c?.name ?? "them"} about ${f.title}`}
              rows={4}
              value={text}
              maxLength={max}
              disabled={working}
              onChange={(e) => setText(e.target.value)}
              className="text-sm"
            />
            <p className={cn("text-right text-xs", text.length > max ? "text-destructive" : "text-muted-foreground")}>
              {f.kind === "note" ? `Note · ${text.length} of ${max}` : `Message · ${text.length} characters`}
            </p>
          </>
        ) : (
          <p className="rounded-md border px-3 py-2 text-sm text-muted-foreground">
            {c ? "Nothing to send until they accept." : "The note is written once someone is found."}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {pending && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />}
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => run(() => followUpMarkAction(f.applicationId, "skipped"))} aria-label={`Skip following up on ${f.title}`}>
            Skip
          </Button>
          {c && f.kind && !working && (
            <>
              <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => run(() => followUpMarkAction(f.applicationId, "sent", c.id))}>I sent it</Button>
              <Button type="button" size="sm" disabled={pending || !text.trim() || text.length > max} onClick={() => run(() => followUpFillAction(c.id, text))}>Fill in on LinkedIn</Button>
            </>
          )}
          {c?.runnerStep === "waiting_for_you" && (
            <Button type="button" size="sm" disabled={pending} onClick={() => run(() => followUpRunnerAction(c.id, "send"))}>Send</Button>
          )}
          {working && (
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => run(() => followUpRunnerAction(c!.id, "cancel"))}>Cancel</Button>
          )}
        </div>
        {error && <p role="alert" className="text-right text-xs text-destructive">{error}</p>}
      </div>
    </li>
  );
}

/** To do's Follow up lane: applications that heard nothing for a while, each with one short note to a person on LinkedIn. */
export function FollowUps({ lane }: { lane: Lane }) {
  return (
    <Card>
      <CardHeader>
        <CardDescription>
          Sent {lane.afterDays}–21 days ago, no reply, posting still open. One short note to the hiring manager or a recruiter: the runner fills it in on
          LinkedIn and you press Send. Each application gets one follow-up.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {lane.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing to follow up on right now.</p>
        ) : (
          <ul>
            {lane.items.map((f) => (
              <Row key={`${f.applicationId}:${f.contact?.id ?? ""}:${f.contact?.status ?? ""}`} f={f} notesLeft={lane.notesLeft} outreachOn={lane.outreachOn} />
            ))}
          </ul>
        )}
        {(lane.tooOld > 0 || lane.closed > 0) && (
          <p className="mt-3 text-xs text-muted-foreground">
            {lane.tooOld > 0 && `${lane.tooOld} sent over 3 weeks ago ${lane.tooOld === 1 ? "is" : "are"} past the point where a follow-up helps, so ${lane.tooOld === 1 ? "it's" : "they're"} left alone. `}
            {lane.closed > 0 && `${lane.closed} whose posting closed ${lane.closed === 1 ? "is" : "are"} left out too.`}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
