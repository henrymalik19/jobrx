"use client";

import { ExternalLink, Loader2 } from "lucide-react";
import { useState, useTransition } from "react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import type { ContactAction, LinkedInContact } from "@/server/modules/outreach/linkedin-outreach";
import { linkedinContactAction } from "../app/applications/actions";
import { LiveRefresh } from "./live-refresh";
import { TONE_BADGE, type Tone } from "./status";

/** LinkedIn's limit on a note, as the card counts it. */
const NOTE_MAX = 200;

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const initials = (name: string | null) => (name ?? "?").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");
const roleLabel = (c: LinkedInContact) => (c.contact_role === "recruiter" ? "Recruiter" : "Hiring manager");

/** Where a contact is, as its badge says it. */
function badge(c: LinkedInContact): { label: string; tone: Tone } {
  if (c.runner_step === "waiting_for_you") return { label: "Waiting for you in Chrome", tone: "warning" };
  if (c.runner_step === "send") return { label: "Sending", tone: "warning" };
  if (c.runner_step) return { label: "Filling in", tone: "info" };
  if (c.status === "requested") return { label: "Request sent", tone: "info" };
  if (c.status === "accepted") return { label: "Accepted · message ready", tone: "success" };
  if (c.status === "messaged") return { label: "Messaged", tone: "success" };
  if (c.status === "skipped") return { label: "Skipped", tone: "muted" };
  return { label: "Ready", tone: "info" };
}

/** Runs a contact action, keeping its error. */
function useContactAction(id: string) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const run = (change: ContactAction) => {
    setError(null);
    start(async () => {
      const err = await linkedinContactAction(id, change).catch(() => "That didn't go through; try again.");
      if (err) setError(err);
    });
  };
  return { pending, error, run };
}

/** One person to reach: who they are, what goes to them, and what to press next. */
export function ContactRow({ contact: c, notesLeft, showCompany = false }: { contact: LinkedInContact; notesLeft: number; showCompany?: boolean }) {
  const { pending, error, run } = useContactAction(c.id);
  const [editing, setEditing] = useState(false);
  const b = badge(c);
  const isMessage = c.status === "accepted" || c.status === "messaged";
  const text = isMessage ? c.message_draft : c.draft;
  const [draft, setDraft] = useState(text ?? "");
  const working = c.runner_step === "fill" || c.runner_step === "filling" || c.runner_step === "send";
  const withNote = c.status === "new" && !!c.draft && notesLeft > 0;

  return (
    <div className="flex items-start gap-3 border-t py-3 first:border-t-0 first:pt-0">
      <div className="flex size-9 flex-none items-center justify-center rounded-full bg-accent text-xs font-medium text-accent-foreground" aria-hidden>
        {initials(c.person_name)}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 text-sm">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="min-w-0">
            <span className="font-medium">{c.person_name ?? "Someone"}</span>
            {c.person_title && <span className="text-muted-foreground"> · {c.person_title}</span>}
          </p>
          <Badge className={TONE_BADGE[b.tone]}>{b.label}</Badge>
        </div>
        <p className="text-muted-foreground">
          {roleLabel(c)}{showCompany && c.company ? ` at ${c.company}` : ""}{c.reason ? ` · ${c.reason}` : ""}
        </p>
        {c.status === "requested" && c.sent_at && (
          <p className="text-muted-foreground">Request sent {day(c.sent_at)} {c.with_note ? "with your note" : "without a note"}. Your message is ready once they accept.</p>
        )}
        {c.status === "messaged" && c.messaged_at && <p className="text-muted-foreground">Message sent {day(c.messaged_at)}.</p>}
        {c.runner_step === "waiting_for_you" && (
          <p className="text-muted-foreground">{isMessage ? "Your message" : "The request"} is filled in on their profile in the runner&apos;s Chrome.</p>
        )}
        {(c.status === "new" || c.status === "accepted") && !c.runner_step && text && !editing && (
          <>
            <p className="whitespace-pre-line rounded-lg bg-muted/50 p-2.5">{text}</p>
            {!isMessage && (
              <p className="text-xs text-muted-foreground">
                {withNote ? `Connection request with a note · ${text.length} of ${NOTE_MAX} characters` : "Connection request without a note (no notes left this month)"}
              </p>
            )}
          </>
        )}
        {editing && (
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              run(isMessage ? { action: "edit", message: draft } : { action: "edit", note: draft });
              setEditing(false);
            }}
          >
            <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={isMessage ? 5 : 3} maxLength={isMessage ? 1000 : NOTE_MAX} aria-label={isMessage ? "Message" : "Connection note"} />
            {!isMessage && <p className="text-xs text-muted-foreground">{draft.trim().length} of {NOTE_MAX} characters</p>}
            <div className="flex gap-1.5">
              <Button type="submit" size="sm" className="h-8">Save</Button>
              <Button type="button" size="sm" variant="ghost" className="h-8" onClick={() => setEditing(false)}>Cancel</Button>
            </div>
          </form>
        )}
        {c.runner_note && !c.runner_step && <p className="text-warning">{c.runner_note}</p>}
        <div className="flex flex-wrap items-center gap-1.5">
          {(c.status === "new" || c.status === "accepted") && !c.runner_step && !editing && (
            <>
              <Button type="button" size="sm" className="h-8" disabled={pending} onClick={() => run({ action: "fill" })}>
                {c.status === "accepted" ? "Fill in message" : "Fill in on LinkedIn"}
              </Button>
              <Button type="button" size="sm" variant="outline" className="h-8" onClick={() => { setDraft(text ?? ""); setEditing(true); }}>
                {isMessage ? "Edit message" : "Edit note"}
              </Button>
            </>
          )}
          {c.runner_step === "waiting_for_you" && (
            <Button type="button" size="sm" className="h-8" disabled={pending} onClick={() => run({ action: "send" })}>Send</Button>
          )}
          {c.runner_step && (
            <Button type="button" size="sm" variant="ghost" className="h-8 text-muted-foreground" disabled={pending} onClick={() => run({ action: "cancel" })}>Cancel</Button>
          )}
          {c.status === "requested" && (
            <Button type="button" size="sm" variant="outline" className="h-8" disabled={pending} onClick={() => run({ action: "accepted" })}>They accepted</Button>
          )}
          {c.link_url && (
            <a href={c.link_url} target="_blank" rel="noreferrer" className={buttonVariants({ size: "sm", variant: "ghost", className: "h-8" })}>
              <ExternalLink /> Profile
            </a>
          )}
          {(c.status === "new" || c.status === "accepted") && !c.runner_step && !editing && (
            <>
              <Button type="button" size="sm" variant="ghost" className="h-8 text-muted-foreground" disabled={pending} onClick={() => run({ action: "sent" })}>I sent it myself</Button>
              {c.status === "new" && (
                <Button type="button" size="sm" variant="ghost" className="h-8 text-muted-foreground" disabled={pending} onClick={() => run({ action: "skip" })}>Not this person</Button>
              )}
            </>
          )}
          {(pending || working) && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />}
        </div>
        {error && <p className="text-destructive">{error}</p>}
      </div>
    </div>
  );
}

/**
 * The application page's LinkedIn outreach: the hiring manager and recruiter the runner found after you applied,
 * each with Fill in on LinkedIn (the runner fills in the request on their profile) and Send. Nothing goes out
 * until you press Send.
 */
export function LinkedInOutreachCard({ contacts, notesLeft, searched }: { contacts: LinkedInContact[]; notesLeft: number; searched: boolean }) {
  const shown = contacts.filter((c) => c.status !== "skipped");
  const busy = contacts.some((c) => c.runner_step);
  return (
    <Card size="sm" aria-label="Reach out on LinkedIn">
      {busy && <LiveRefresh everyMs={4000} />}
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <CardTitle>Reach out on LinkedIn</CardTitle>
          <span className="text-sm text-muted-foreground">Notes left this month: {notesLeft}</span>
        </div>
        <CardDescription>
          {shown.length > 0
            ? "Found after you applied. Jobrx fills in each request in the runner's Chrome; nothing goes out until you press Send."
            : searched
              ? "Everyone found was skipped."
              : "The runner looks on LinkedIn for the hiring manager and a recruiter here soon after you apply."}
        </CardDescription>
      </CardHeader>
      {shown.length > 0 && (
        <CardContent className="flex flex-col">
          {shown.map((c) => (
            <ContactRow key={c.id} contact={c} notesLeft={notesLeft} />
          ))}
        </CardContent>
      )}
    </Card>
  );
}

/**
 * To do's LinkedIn outreach: requests and messages ready to send across your applications, with Fill in all
 * (the runner fills them in one at a time, a while apart, and each waits for your Send).
 */
export function TodoOutreach({ contacts, notesLeft }: { contacts: LinkedInContact[]; notesLeft: number }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const ready = contacts.filter((c) => !c.runner_step && (c.status === "new" || c.status === "accepted"));
  const busy = contacts.some((c) => c.runner_step);
  if (contacts.length === 0) return null;
  return (
    <Card size="sm" aria-label="LinkedIn outreach to send">
      {busy && <LiveRefresh everyMs={4000} />}
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>
            LinkedIn outreach to send <span className="text-sm font-normal text-muted-foreground">· {contacts.length}</span>
          </CardTitle>
          {ready.length > 1 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8"
              disabled={pending}
              onClick={() => {
                setError(null);
                start(async () => {
                  for (const c of ready) {
                    const err = await linkedinContactAction(c.id, { action: "fill" }).catch(() => "That didn't go through; try again.");
                    if (err) setError(err);
                  }
                });
              }}
            >
              {pending && <Loader2 className="animate-spin" />} Fill in all {ready.length}
            </Button>
          )}
        </div>
        <CardDescription>The runner fills each one in on their profile in its Chrome; nothing goes out until you press Send. Notes left this month: {notesLeft}.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col">
        {contacts.map((c) => (
          <ContactRow key={c.id} contact={c} notesLeft={notesLeft} showCompany />
        ))}
        {error && <p className="text-sm text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}
