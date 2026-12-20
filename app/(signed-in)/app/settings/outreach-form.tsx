"use client";

import { useActionState, useRef, useState, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/shared/cn";
import { PLACEHOLDERS, placeholderParts, unknownPlaceholders, isPlaceholder } from "@/shared/outreach-placeholders";
import { setOutreachAction, type OutreachState } from "./actions";

/** Typical words, to say about how long a note is once it's filled in for someone. */
const SAMPLE: Record<string, string> = { first_name: "Dana", role: "Senior Software Engineer", company: "Teamsnap", years: "10", my_name: "Malik" };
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

/** LinkedIn outreach after you apply: who to look for, your connection note and the message once they accept. */
export function OutreachForm({ hiringManager, recruiter, note, message, noteMax }: { hiringManager: boolean; recruiter: boolean; note: string; message: string; noteMax: number }) {
  const [state, action, pending] = useActionState<OutreachState, FormData>(setOutreachAction, {});
  const [noteText, setNoteText] = useState(note);
  const [messageText, setMessageText] = useState(message);
  const noteBox = useRef<HTMLTextAreaElement>(null);
  const messageBox = useRef<HTMLTextAreaElement>(null);
  // Where Insert puts a placeholder: the box you were last in (the note to begin with).
  const [last, setLast] = useState<"note" | "message">("note");
  const length = filledLength(noteText);

  const insert = (key: string) => {
    const box = (last === "note" ? noteBox : messageBox).current;
    const set = last === "note" ? setNoteText : setMessageText;
    const text = last === "note" ? noteText : messageText;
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
        <PlaceholderText id="outreach-note" name="note" rows={3} value={noteText} onChange={setNoteText} boxRef={noteBox} onFocus={() => setLast("note")} />
        <p className={cn("text-xs", length > noteMax ? "text-destructive" : "text-muted-foreground")}>
          About {length} of {noteMax} characters once filled in
          {length > noteMax ? "; when it runs over for someone, a shorter note goes instead." : "."}
        </p>
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="outreach-message" className="font-medium">Message once they accept</label>
        <PlaceholderText id="outreach-message" name="message" rows={4} value={messageText} onChange={setMessageText} boxRef={messageBox} onFocus={() => setLast("message")} />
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
