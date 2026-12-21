"use client";

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useState, useTransition } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import type { MeetContact, MeetPick, Recruiters } from "@/server/modules/outreach/recruiters";
import { TONE_BADGE } from "../../_components/status";
import { followUpRunnerAction, meetConnectAction, meetHelloAction, meetSentAction, meetSkipAction } from "./actions";

const daysAgo = (iso: string | null) => (iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 86_400_000)) : null);
const when = (d: number | null) => (d == null ? "" : d === 0 ? "today" : d === 1 ? "yesterday" : `${d} days ago`);

/** A contact's place with you, as a pill. */
const AGENCY_BADGE = "bg-violet-500/15 text-violet-600 dark:text-violet-400";

function standing(c: MeetContact): { word: string; tone: keyof typeof TONE_BADGE | "agency" } {
  if (c.runner_step === "waiting_for_you") return { word: "Filled in", tone: "warning" };
  if (c.runner_step === "send") return { word: "Sending", tone: "warning" };
  if (c.runner_step) return { word: "Filling in", tone: "info" };
  if (c.status === "requested") return { word: "Request sent", tone: "muted" };
  if (c.status === "accepted") return { word: "Connected", tone: "success" };
  if (c.status === "messaged") return { word: "Said hello", tone: "success" };
  return { word: c.agency ? "Agency" : "In-house", tone: c.agency ? "agency" : "info" };
}

/** Runs an action, showing its error; shared by the rows and the bar. */
function useRun() {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<string | null>, after?: () => void) => {
    setError(null);
    start(async () => {
      const err = await fn().catch(() => "That didn't go through; try again.");
      setError(err);
      if (!err) after?.();
    });
  };
  return { pending, error, run };
}

function why(p: MeetPick): { line: string; sub: string } {
  const line = p.roles === 0 ? "No open roles that match you yet" : `${p.roles} ${p.roles === 1 ? "role matches" : "roles match"} you${p.best != null ? `, best ${p.best}` : ""}`;
  const sub = p.contact?.agency
    ? "A staffing firm: they place you elsewhere"
    : p.pinned
      ? "One you always include"
      : p.applied > 0
        ? `You applied to ${p.applied} there`
        : "You haven't applied there yet";
  return { line, sub };
}

function PickRow({ p, ticked, onTick }: { p: MeetPick; ticked: boolean; onTick: (on: boolean) => void }) {
  const { pending, error, run } = useRun();
  const c = p.contact;
  const ready = c?.status === "new" && !c.runner_step;
  const s = c && standing(c);
  const { line, sub } = why(p);
  return (
    <li className="grid grid-cols-[1.25rem_minmax(0,1.3fr)_minmax(0,1fr)_auto] items-center gap-3 border-t py-3 text-sm first:border-t-0">
      <input
        type="checkbox"
        className="size-4 accent-primary disabled:opacity-30"
        aria-label={`Select ${p.company}`}
        disabled={!ready}
        checked={ready && ticked}
        onChange={(e) => onTick(e.target.checked)}
      />
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-1.5">
          {c ? (
            c.link_url ? <a href={c.link_url} target="_blank" rel="noreferrer" className="font-medium hover:underline">{c.person_name}</a> : <span className="font-medium">{c.person_name}</span>
          ) : (
            <span className="font-medium">{p.searched ? "Nobody fit" : "Nobody found yet"}</span>
          )}
          {s ? <Badge className={s.tone === "agency" ? AGENCY_BADGE : TONE_BADGE[s.tone]}>{s.word}</Badge> : <Badge className={TONE_BADGE.muted}>{p.searched ? "Looked" : "Searching"}</Badge>}
        </p>
        <p className="truncate text-muted-foreground">{c?.person_title ? `${c.person_title} · ${p.company}` : p.company}</p>
        {c?.runner_note && !c.runner_step && <p className="text-warning">{c.runner_note}</p>}
      </div>
      <div className="min-w-0">
        <p>{line}</p>
        <p className="text-muted-foreground">
          {!c && !p.searched ? "The runner looks on LinkedIn next time it's idle" : !c ? "No recruiter there turned up on LinkedIn" : sub}
        </p>
      </div>
      <div className="flex items-center justify-end gap-1.5">
        {pending && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />}
        {(!c || c.status === "new") && (
          <Button type="button" size="sm" variant="outline" disabled={pending} aria-label={`Skip ${p.company}`} onClick={() => run(() => meetSkipAction([p.targetId]))}>
            Skip
          </Button>
        )}
        {ready && (
          <Button type="button" size="sm" variant="outline" disabled={pending} aria-label={`Connect with ${c.person_name}`} onClick={() => run(() => meetConnectAction([c.id]))}>
            Connect
          </Button>
        )}
        {c?.runner_step === "waiting_for_you" && (
          <Button type="button" size="sm" disabled={pending} onClick={() => run(() => followUpRunnerAction(c.id, "send"))}>Send</Button>
        )}
        {c?.runner_step && (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => run(() => followUpRunnerAction(c.id, "cancel"))}>Cancel</Button>
        )}
      </div>
      {error && <p role="alert" className="col-span-4 text-right text-xs text-destructive">{error}</p>}
    </li>
  );
}

function HelloRow({ c }: { c: MeetContact & { company: string } }) {
  const targetId = c.target_id;
  const [text, setText] = useState(c.message_draft ?? "");
  const { pending, error, run } = useRun();
  const working = !!c.runner_step;
  const s = standing(c);
  return (
    <li className="grid gap-3 border-t py-4 text-sm first:border-t-0 md:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_auto]">
      <div>
        <p className="flex flex-wrap items-center gap-1.5">
          {c.link_url ? <a href={c.link_url} target="_blank" rel="noreferrer" className="font-medium hover:underline">{c.person_name}</a> : <span className="font-medium">{c.person_name}</span>}
          <Badge className={s.tone === "agency" ? AGENCY_BADGE : TONE_BADGE[s.tone]}>{s.word}</Badge>
        </p>
        <p className="text-muted-foreground">
          {[c.person_title, c.company].filter(Boolean).join(" · ")}
          {c.accepted_at && ` · accepted ${when(daysAgo(c.accepted_at))}`}
        </p>
        {c.runner_note && !c.runner_step && <p className="text-warning">{c.runner_note}</p>}
      </div>
      <div>
        <Textarea aria-label={`Hello to ${c.person_name}`} rows={3} value={text} maxLength={1000} disabled={working} onChange={(e) => setText(e.target.value)} />
      </div>
      <div className="flex flex-wrap items-start justify-end gap-1.5 md:flex-col md:items-stretch">
        {pending && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />}
        {!working ? (
          <>
            {targetId && (
              <Button type="button" size="sm" variant="outline" disabled={pending} aria-label={`Skip saying hello to ${c.person_name}`} onClick={() => run(() => meetSkipAction([targetId]))}>
                Skip
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => run(() => meetSentAction(c.id))}>I sent it</Button>
            <Button type="button" size="sm" disabled={pending || !text.trim()} onClick={() => run(() => meetHelloAction(c.id, text))}>Fill in</Button>
          </>
        ) : (
          <>
            {c.runner_step === "waiting_for_you" && <Button type="button" size="sm" disabled={pending} onClick={() => run(() => followUpRunnerAction(c.id, "send"))}>Send</Button>}
            <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => run(() => followUpRunnerAction(c.id, "cancel"))}>Cancel</Button>
          </>
        )}
      </div>
      {error && <p role="alert" className="text-right text-xs text-destructive md:col-span-3">{error}</p>}
    </li>
  );
}

/** To do's Recruiters to meet: this week's companies with a recruiter at each, and those who accepted. */
export function MeetRecruiters({ data }: { data: Recruiters }) {
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const { pending, error, run } = useRun();
  if (!data.on && data.picks.length === 0 && data.accepted.length === 0) {
    return (
      <Card>
        <CardContent className="text-sm text-muted-foreground">
          Turn on <span className="font-medium text-foreground">Find recruiters at companies hiring for roles like mine</span> in{" "}
          <Link href="/app/settings" className="underline">Settings, LinkedIn outreach</Link>, and each week Jobrx picks a few companies and finds a recruiter at each.
        </CardContent>
      </Card>
    );
  }
  const ready = data.picks.filter((p) => p.contact?.status === "new" && !p.contact.runner_step);
  const chosen = ready.filter((p) => ticked.has(p.targetId));
  const allOn = ready.length > 0 && chosen.length === ready.length;
  const tick = (id: string, on: boolean) => setTicked((t) => { const n = new Set(t); if (on) n.add(id); else n.delete(id); return n; });
  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">This week&apos;s recruiters · {data.picks.length}</CardTitle>
          <CardDescription>
            One recruiter at each company with the most roles that match you. Plain connection requests, no note, so your notes a month stay for hiring
            managers. The runner fills each one in and you press Send. Nobody is asked twice. A new batch comes every Monday.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data.picks.length === 0 ? (
            <p className="text-sm text-muted-foreground">No companies this week: none with open roles that match you are left to pick.</p>
          ) : (
            <>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm">
                  <Button type="button" size="sm" variant="outline" disabled={ready.length === 0} onClick={() => setTicked(allOn ? new Set() : new Set(ready.map((p) => p.targetId)))}>
                    {allOn ? "Clear" : "Select all"}
                  </Button>
                  <span className="text-muted-foreground">{chosen.length} selected</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {pending && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />}
                  <Button type="button" size="sm" variant="outline" disabled={pending || chosen.length === 0} onClick={() => run(() => meetSkipAction(chosen.map((p) => p.targetId)), () => setTicked(new Set()))}>
                    {chosen.length ? `Skip ${chosen.length}` : "Skip"}
                  </Button>
                  <Button type="button" size="sm" disabled={pending || chosen.length === 0} onClick={() => run(() => meetConnectAction(chosen.map((p) => p.contact!.id)), () => setTicked(new Set()))}>
                    {chosen.length ? `Connect with ${chosen.length} on LinkedIn` : "Connect on LinkedIn"}
                  </Button>
                </div>
              </div>
              {error && <p role="alert" className="text-right text-xs text-destructive">{error}</p>}
              <ul>
                {data.picks.map((p) => (
                  <PickRow key={`${p.targetId}:${p.contact?.id ?? ""}`} p={p} ticked={ticked.has(p.targetId)} onTick={(on) => tick(p.targetId, on)} />
                ))}
              </ul>
            </>
          )}
          <p className="mt-3 text-xs text-muted-foreground">
            {data.companies > 0
              ? `${data.companies} more ${data.companies === 1 ? "company has" : "companies have"} open roles that match you, for the weeks ahead.`
              : "No more companies with open roles that match you, for now."}{" "}
            Companies you&apos;ve already reached someone at are left out.
          </p>
        </CardContent>
      </Card>
      {data.accepted.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">They accepted: say hello · {data.accepted.length}</CardTitle>
            <CardDescription>A message is free once you&apos;re connected. It&apos;s filled in for each person, and you can edit it first.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul>
              {data.accepted.map((c) => <HelloRow key={`${c.id}:${c.runner_step ?? ""}`} c={c} />)}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
