"use client";

import { useActionState, useRef, useState, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/shared/cn";
import { PLACEHOLDERS, placeholderParts, unknownPlaceholders, isPlaceholder } from "@/shared/outreach-placeholders";
import { setOutreachAction, type OutreachState } from "./actions";

/** Typical words, to say about how long a note is once it's filled in for someone. */
const SAMPLE: Record<string, string> = { first_name: "Dana", role: "Senior Software Engineer", company: "Teamsnap", years: "10", my_name: "Malik", days: "9" };
const filledLength = (text: string) => text.replace(/\{([^{}\n]*)\}/g, (all, key: string) => (isPlaceholder(key) ? SAMPLE[key] : all)).replace(/[ \t]+/g, " ").trim().length;

/**
 * A text box that highlights its {words}: green for a placeholder that's filled in, red for anything else in
 * braces (it would go out as typed). The highlights sit behind the text, in a copy of it laid out the same way.
 */
function PlaceholderText({ id, name, value, onChange, rows, boxRef, onFocus }: {
  id: string;
  name: string;
  value: string;
  onChange: (v: string) => void;
  rows: number;
  boxRef: RefObject<HTMLTextAreaElement | null>;
  onFocus: () => void;
}) {
  const behind = useRef<HTMLDivElement>(null);
  const unknown = unknownPlaceholders(value);
  return (
    <>
      <div className="relative rounded-lg dark:bg-input/30">
        <div
          ref={behind}
          aria-hidden
          className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words rounded-lg border border-transparent px-2.5 py-2 text-base text-transparent md:text-sm"
        >
          {placeholderParts(value).map((p, i) =>
            p.key === undefined ? (
              <span key={i}>{p.text}</span>
            ) : (
              <mark key={i} className={cn("rounded text-transparent", p.known ? "bg-success/20" : "bg-destructive/20 ring-1 ring-destructive/60")}>
                {p.text}
              </mark>
            ),
          )}
          {/* A trailing newline still takes a line, as it does in the box. */}
          {"\n"}
        </div>
        <Textarea
          ref={boxRef}
          id={id}
          name={name}
          rows={rows}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={onFocus}
          onScroll={(e) => behind.current && (behind.current.scrollTop = e.currentTarget.scrollTop)}
          aria-invalid={unknown.length > 0 || undefined}
          aria-describedby={unknown.length ? `${id}-unknown` : undefined}
          className="relative bg-transparent dark:bg-transparent"
        />
      </div>
      {unknown.length > 0 && (
        <p id={`${id}-unknown`} className="text-destructive">
          {unknown.map((k) => `{${k}}`).join(", ")} {unknown.length === 1 ? "isn't a placeholder" : "aren't placeholders"}, so{" "}
          {unknown.length === 1 ? "it" : "they"} would go out as typed.
        </p>
      )}
    </>
  );
}

type Box = "note" | "message" | "followNote" | "followMessage" | "recruiterMessage";

/** A list of company names you add to and take from; sent as one form field per company. */
function CompanyList({ name, label, initial }: { name: string; label: string; initial: string[] }) {
  const [list, setList] = useState(initial);
  const [draft, setDraft] = useState("");
  const add = () => {
    const c = draft.trim();
    if (c && !list.some((x) => x.toLowerCase() === c.toLowerCase())) setList([...list, c]);
    setDraft("");
  };
  return (
    <div className="flex flex-col gap-1.5">
      <span className="font-medium">{label}</span>
      <div className="flex flex-wrap items-center gap-1.5">
        {list.map((c) => (
          <span key={c} className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5">
            {c}
            <input type="hidden" name={name} value={c} />
            <button type="button" className="text-muted-foreground hover:text-foreground" aria-label={`Remove ${c}`} onClick={() => setList(list.filter((x) => x !== c))}>×</button>
          </span>
        ))}
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          placeholder="Add a company"
          aria-label={`${label}: add a company`}
          className="h-7 w-40 rounded-full border bg-transparent px-2.5"
        />
        <Button type="button" size="sm" variant="ghost" className="h-7" disabled={!draft.trim()} onClick={add}>Add</Button>
      </div>
    </div>
  );
}

/** Recruiters to meet, as Settings shows them. */
export type RecruiterSettings = { on: boolean; perWeek: number; agencies: boolean; always: string[]; never: string[]; message: string; perWeekMax: number };

/**
 * LinkedIn outreach after you apply: who to look for, your connection note and the message once they accept, and
 * your follow-up (a note, or a message once connected) for applications that heard nothing for a while.
 */
export function OutreachForm({ hiringManager, recruiter, note, message, followUpNote, followUpMessage, followUpDays, recruiters, noteMax }: {
  hiringManager: boolean;
  recruiter: boolean;
  note: string;
  message: string;
  followUpNote: string;
  followUpMessage: string;
  followUpDays: number;
  recruiters: RecruiterSettings;
  noteMax: number;
}) {
  const [state, action, pending] = useActionState<OutreachState, FormData>(setOutreachAction, {});
  const [texts, setTexts] = useState<Record<Box, string>>({ note, message, followNote: followUpNote, followMessage: followUpMessage, recruiterMessage: recruiters.message });
  const noteBox = useRef<HTMLTextAreaElement>(null);
  const messageBox = useRef<HTMLTextAreaElement>(null);
  const followNoteBox = useRef<HTMLTextAreaElement>(null);
  const followMessageBox = useRef<HTMLTextAreaElement>(null);
  const recruiterMessageBox = useRef<HTMLTextAreaElement>(null);
  const setText = (b: Box) => (v: string) => setTexts((t) => ({ ...t, [b]: v }));
  // Where Insert puts a placeholder: the box you were last in (the note to begin with).
  const [last, setLast] = useState<Box>("note");
  const length = filledLength(texts.note);
  const followLength = filledLength(texts.followNote);

  const insert = (key: string) => {
    const box = { note: noteBox, message: messageBox, followNote: followNoteBox, followMessage: followMessageBox, recruiterMessage: recruiterMessageBox }[last].current;
    const set = setText(last);
    const text = texts[last];
    const word = `{${key}}`;
    const start = box?.selectionStart ?? text.length;
    const end = box?.selectionEnd ?? start;
    set(text.slice(0, start) + word + text.slice(end));
    requestAnimationFrame(() => {
      box?.focus();
      box?.setSelectionRange(start + word.length, start + word.length);
    });
  };

  return (
    <form action={action} className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col gap-2">
        <label className="flex items-center gap-2">
          <input type="checkbox" name="hiring_manager" defaultChecked={hiringManager} className="size-4" /> Find the hiring manager
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" name="recruiter" defaultChecked={recruiter} className="size-4" /> Find a recruiter at the company
        </label>
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="outreach-note" className="font-medium">Connection note</label>
        <p className="text-muted-foreground">
          Used while you have notes left (5 a month on a free account); after that, requests go without one.
        </p>
        <PlaceholderText id="outreach-note" name="note" rows={3} value={texts.note} onChange={setText("note")} boxRef={noteBox} onFocus={() => setLast("note")} />
        <p className={cn("text-xs", length > noteMax ? "text-destructive" : "text-muted-foreground")}>
          About {length} of {noteMax} characters once filled in
          {length > noteMax ? "; when it runs over for someone, a shorter note goes instead." : "."}
        </p>
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="outreach-message" className="font-medium">Message once they accept</label>
        <PlaceholderText id="outreach-message" name="message" rows={4} value={texts.message} onChange={setText("message")} boxRef={messageBox} onFocus={() => setLast("message")} />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="outreach-follow-note" className="font-medium">Follow-up note</label>
        <p className="text-muted-foreground">
          For applications with no reply after the days below, to someone you aren&apos;t connected with yet. They show on To do, Follow up.
        </p>
        <PlaceholderText id="outreach-follow-note" name="follow_up_note" rows={3} value={texts.followNote} onChange={setText("followNote")} boxRef={followNoteBox} onFocus={() => setLast("followNote")} />
        <p className={cn("text-xs", followLength > noteMax ? "text-destructive" : "text-muted-foreground")}>
          About {followLength} of {noteMax} characters once filled in{followLength > noteMax ? "; when it runs over for someone, a shorter note goes instead." : "."}
        </p>
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="outreach-follow-message" className="font-medium">Follow-up message</label>
        <p className="text-muted-foreground">To someone already connected with you.</p>
        <PlaceholderText id="outreach-follow-message" name="follow_up_message" rows={3} value={texts.followMessage} onChange={setText("followMessage")} boxRef={followMessageBox} onFocus={() => setLast("followMessage")} />
      </div>
      <label className="flex flex-wrap items-center gap-2">
        Follow up after
        <input type="number" name="follow_up_days" min={3} max={20} defaultValue={followUpDays} className="h-8 w-16 rounded-md border bg-transparent px-2 tabular-nums" aria-label="Follow up after this many days" />
        days with no reply (until 21 days).
      </label>
      <div className="flex flex-col gap-3 border-t pt-4">
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" name="recruiters" defaultChecked={recruiters.on} className="size-4" /> Find recruiters at companies hiring for roles like mine
        </label>
        <p className="-mt-2 text-muted-foreground">
          Each Monday a few companies are picked (the ones you always include, then the most open roles that match you) and the runner finds a recruiter at
          each. Plain requests, no note. They show on To do, Recruiters to meet.
        </p>
        <label className="flex flex-wrap items-center gap-2">
          Recruiters a week
          <input type="number" name="recruiters_per_week" min={1} max={recruiters.perWeekMax} defaultValue={recruiters.perWeek} className="h-8 w-16 rounded-md border bg-transparent px-2 tabular-nums" aria-label="Recruiters a week" />
          <span className="text-xs text-muted-foreground">LinkedIn allows about 100 requests a week</span>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" name="recruiters_agencies" defaultChecked={recruiters.agencies} className="size-4" /> Include staffing agencies
        </label>
        <CompanyList name="recruiters_always" label="Always include" initial={recruiters.always} />
        <CompanyList name="recruiters_never" label="Never include" initial={recruiters.never} />
        <div className="flex flex-col gap-1.5">
          <label htmlFor="outreach-recruiter-message" className="font-medium">Message once they accept</label>
          <p className="text-muted-foreground">{"{role}"} is their company&apos;s open role that matches you best.</p>
          <PlaceholderText id="outreach-recruiter-message" name="recruiter_message" rows={3} value={texts.recruiterMessage} onChange={setText("recruiterMessage")} boxRef={recruiterMessageBox} onFocus={() => setLast("recruiterMessage")} />
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-muted-foreground">Insert:</span>
          {PLACEHOLDERS.map((p) => (
            <Button key={p.key} type="button" size="sm" variant="outline" className="h-7 font-mono text-xs" title={`Fills in ${p.about}`} onClick={() => insert(p.key)}>
              {`{${p.key}}`}
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          {PLACEHOLDERS.map((p) => `{${p.key}} is ${p.about}`).join(", ")}. Nobody is reached twice, and nothing goes out until you press Send.
        </p>
      </div>
      <div className="flex items-center gap-3">
        <Button type="submit" variant="outline" disabled={pending}>{pending ? "Saving…" : "Save"}</Button>
        {state.error && <p role="alert" className="text-destructive">{state.error}</p>}
        {state.saved && !state.error && <p role="status" className="text-muted-foreground">Saved.</p>}
      </div>
    </form>
  );
}
