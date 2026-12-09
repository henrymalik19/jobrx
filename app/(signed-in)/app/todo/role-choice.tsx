"use client";

import { Loader2, Plus, X } from "lucide-react";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { recruiterRoleAction } from "./actions";

/**
 * Add (prepare makes its application, whatever its score) or Not for me, for a role on a recruiter's list.
 * Shows the choice at once while it's saved, and the error if it couldn't be. `role` names it for screen readers.
 */
export function RoleChoice({ roleId, role, add = false, dismiss = false }: { roleId: string; role: string; add?: boolean; dismiss?: boolean }) {
  const [, startTransition] = useTransition();
  const [chosen, setChosen] = useState<"add" | "dismiss" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const choose = (choice: "add" | "dismiss") => {
    setError(null);
    setChosen(choice);
    startTransition(async () => {
      const err = await recruiterRoleAction(roleId, choice).catch(() => "That didn't go through; try again.");
      if (err) {
        setChosen(null);
        setError(err);
      }
    });
  };
  if (chosen) {
    return (
      <span role="status" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" aria-hidden />
        {chosen === "add" ? "Added: prepared on the next run" : "Not for me"}
      </span>
    );
  }
  return (
    <span className="flex flex-col items-end gap-1">
      <span className="flex items-center gap-1">
        {add && (
          <Button type="button" size="sm" variant="outline" className="h-8" aria-label={`Add ${role}`} onClick={() => choose("add")}>
            <Plus /> Add
          </Button>
        )}
        {dismiss && (
          <Button type="button" size="sm" variant="ghost" className="h-8 text-muted-foreground" aria-label={`Not for me: ${role}`} onClick={() => choose("dismiss")}>
            <X /> Not for me
          </Button>
        )}
      </span>
      {error && <span className="max-w-48 text-right text-xs text-destructive">{error}</span>}
    </span>
  );
}
