"use client";

import { Loader2 } from "lucide-react";
import { useRef, useState, useTransition, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { Skipped } from "@/server/modules/applications/todo-bulk";
import { decideManyAction, skipOldAction, undoSkipAction } from "./actions";

/** The checkbox a Ready to approve row carries; {@link BulkReady} reads them. */
export function PickBox({ id, job, approvable }: { id: string; job: string; approvable: boolean }) {
  return <input type="checkbox" data-pick value={id} data-approvable={approvable ? "1" : undefined} aria-label={`Select ${job}`} className="size-4 accent-primary" />;
}

/**
 * Ready to approve in bulk, around its table: tick rows (or all), then Approve or Skip them together, and skip
 * every job posted over `oldDays` days ago in one click, with Undo. Nothing is ticked to begin with. `rows` is how many rows it holds.
 */
export function BulkReady({ rows, oldCount, oldDays, children }: { rows: number; oldCount: number; oldDays: number; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState({ all: 0, approvable: 0 });
  const [pending, startTransition] = useTransition();
  const [note, setNote] = useState<{ ok?: string; error?: string } | null>(null);
  const [undo, setUndo] = useState<Skipped[] | null>(null);

  const boxes = () => [...(box.current?.querySelectorAll<HTMLInputElement>("input[data-pick]") ?? [])];
  const count = () => {
    const on = boxes().filter((b) => b.checked);
    setPicked({ all: on.length, approvable: on.filter((b) => b.dataset.approvable).length });
  };
  const total = picked.all;
  const allOn = total > 0 && total === rows;

  const decide = (decision: "approve" | "skip") => {
    const ids = boxes().filter((b) => b.checked && (decision === "skip" || b.dataset.approvable)).map((b) => b.value);
    setNote(null);
    setUndo(null);
    startTransition(async () => {
      const result = await decideManyAction(ids, decision).catch((): { ok?: string; error?: string } => ({ error: "That didn't go through; try again." }));
      setNote(result);
      if (result.ok) {
        for (const b of boxes()) b.checked = false;
        setPicked({ all: 0, approvable: 0 });
      }
    });
  };
  const skipOld = () => {
    setNote(null);
    startTransition(async () => {
      const skipped = await skipOldAction().catch(() => null);
      if (!skipped) return setNote({ error: "That didn't go through; try again." });
      setUndo(skipped);
      setNote({ ok: `Skipped ${skipped.length} posted over ${oldDays} days ago.` });
      setPicked({ all: 0, approvable: 0 });
    });
  };
  const undoSkip = () => {
    const items = undo ?? [];
    setUndo(null);
    startTransition(async () => {
      const back = await undoSkipAction(items).catch(() => null);
      setNote(back == null ? { error: "Undo didn't go through; try again." } : { ok: `Put back ${back}.` });
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={allOn}
            onChange={(e) => {
              for (const b of boxes()) b.checked = e.target.checked;
              count();
            }}
          />
          Select all
        </label>
        <Button type="button" size="sm" disabled={pending || picked.approvable === 0} onClick={() => decide("approve")}>
          Approve {picked.approvable || ""}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={pending || total === 0} onClick={() => decide("skip")}>
          Skip {total || ""}
        </Button>
        {oldCount > 0 && (
          <Button type="button" size="sm" variant="outline" className="sm:ml-auto" disabled={pending} onClick={skipOld}>
            Skip the {oldCount} posted over {oldDays} days ago
          </Button>
        )}
        <span role="status" className="flex items-center gap-2 text-sm">
          {pending && <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-hidden />}
          {note?.ok && <span className="text-muted-foreground">{note.ok}</span>}
          {note?.error && <span className="text-destructive">{note.error}</span>}
          {undo && undo.length > 0 && (
            <Button type="button" size="sm" variant="link" className="h-auto p-0" onClick={undoSkip}>
              Undo
            </Button>
          )}
        </span>
      </div>
      {picked.all > picked.approvable && (
        <p className="text-xs text-muted-foreground">
          {picked.all - picked.approvable} ticked {picked.all - picked.approvable === 1 ? "is" : "are"} yours to apply on the employer&apos;s site, so Approve leaves {picked.all - picked.approvable === 1 ? "it" : "them"} out.
        </p>
      )}
      <div ref={box} onChange={count} className="flex min-h-0 flex-1 flex-col">
        {children}
      </div>
    </div>
  );
}
