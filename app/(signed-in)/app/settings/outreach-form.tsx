"use client";

import { useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { setOutreachAction, type OutreachState } from "./actions";

/** LinkedIn outreach after you apply: who to look for, your connection note and the message once they accept. */
export function OutreachForm({ hiringManager, recruiter, note, message, noteMax }: { hiringManager: boolean; recruiter: boolean; note: string; message: string; noteMax: number }) {
  const [state, action, pending] = useActionState<OutreachState, FormData>(setOutreachAction, {});
  const [noteText, setNoteText] = useState(note);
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
          Up to {noteMax} characters once it&apos;s filled in. Used while you have notes left (5 a month on a free account); after that, requests go without one.
        </p>
        <Textarea id="outreach-note" name="note" rows={3} value={noteText} onChange={(e) => setNoteText(e.target.value)} />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="outreach-message" className="font-medium">Message once they accept</label>
        <Textarea id="outreach-message" name="message" rows={4} defaultValue={message} />
      </div>
      <p className="text-xs text-muted-foreground">
        {"{first_name}"}, {"{role}"}, {"{company}"}, {"{years}"} and {"{my_name}"} are filled in for each person. Nobody is reached twice, and nothing goes out until you press Send.
      </p>
      <div className="flex items-center gap-3">
        <Button type="submit" variant="outline" disabled={pending}>{pending ? "Saving…" : "Save"}</Button>
        {state.error && <p role="alert" className="text-destructive">{state.error}</p>}
        {state.saved && !state.error && <p role="status" className="text-muted-foreground">Saved.</p>}
      </div>
    </form>
  );
}
