"use client";

// Turns one computer's runner off (it starts nothing new; what it has open stays open) or back on.
import { Pause, Play } from "lucide-react";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { setRunnerOffAction } from "./actions";

/** Turn off, or Turn on, for the runner on one computer. */
export function RunnerSwitch({ runnerId, machine, off }: { runnerId: string; machine: string; off: boolean }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const flip = () =>
    start(async () => {
      setError(null);
      const err = await setRunnerOffAction(runnerId, !off).catch(() => "That didn't go through; try again.");
      if (err) setError(err);
    });
  return (
    <span className="flex flex-col gap-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="w-fit"
        disabled={pending}
        aria-label={`${off ? "Turn on" : "Turn off"} the runner on ${machine}`}
        title={off ? "It starts applications again" : "It starts nothing new; what it has open stays open. Your other computers go on."}
        onClick={flip}
      >
        {off ? <><Play /> Turn on</> : <><Pause /> Turn off</>}
      </Button>
      {error && <span className="text-xs text-destructive">{error}</span>}
    </span>
  );
}
