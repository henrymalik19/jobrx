"use client";

import { Loader2 } from "lucide-react";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { answerOnceAction } from "./actions";

/** One repeated question, as Answer once shows it. */
export type OnceQuestion = { key: string; question: string; fieldType: string; options: string[]; apps: number };

const short = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Answer once: the questions several applications in Missing answers ask, each answered once for all of
 * them. `needs` is, per application, the questions it waits on (null when one is asked only there), so the
 * count of applications that would move updates as you type.
 */
export function AnswerOnce({ questions, needs }: { questions: OnceQuestion[]; needs: Record<string, string[] | null> }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [pending, startTransition] = useTransition();
  const [note, setNote] = useState<{ ok?: string; error?: string } | null>(null);
  const filled = (key: string) => !!answers[key]?.trim();
  const wouldMove = Object.values(needs).filter((keys) => keys && keys.every(filled)).length;
  const set = (key: string, value: string) => setAnswers((a) => ({ ...a, [key]: value }));

  const save = () => {
    setNote(null);
    startTransition(async () => {
      const result = await answerOnceAction(Object.entries(answers).map(([key, answer]) => ({ key, answer }))).catch((): { ok?: string; error?: string } => ({ error: "That didn't go through; try again." }));
      setNote(result);
      if (result.ok) setAnswers({});
    });
  };

  return (
    <section aria-labelledby="answer-once" className="flex flex-col gap-1">
      <h2 id="answer-once" className="text-base font-medium">Answer once</h2>
      <p className="text-sm text-muted-foreground">
        Questions blocking more than one application, most first. Each answer fills every form that asks it and is saved for next time.
      </p>
      <div className="mt-2 flex flex-col divide-y">
        {questions.map((q, i) => {
          const id = `answer-once-${i}`;
          return (
            <div key={q.key} className="grid gap-2 py-2.5 sm:grid-cols-[minmax(0,1fr)_16rem] sm:items-center">
              <div>
                <label htmlFor={id} className="text-sm" title={q.question}>{short(q.question, 120)}</label>
                <p className="text-xs text-muted-foreground">Unblocks {q.apps}</p>
              </div>
              {q.fieldType === "boolean" ? (
                <NativeSelect id={id} value={answers[q.key] ?? ""} onChange={(e) => set(q.key, e.target.value)}>
                  <NativeSelectOption value="">Choose…</NativeSelectOption>
                  <NativeSelectOption value="yes">Yes</NativeSelectOption>
                  <NativeSelectOption value="no">No</NativeSelectOption>
                </NativeSelect>
              ) : q.options.length > 0 ? (
                <NativeSelect id={id} value={answers[q.key] ?? ""} onChange={(e) => set(q.key, e.target.value)}>
                  <NativeSelectOption value="">{q.options.length === 1 ? "Leave unchecked" : "Choose…"}</NativeSelectOption>
                  {q.options.map((o) => (
                    <NativeSelectOption key={o} value={o}>{q.options.length === 1 && o.length > 40 ? "Check the box" : short(o, 60)}</NativeSelectOption>
                  ))}
                </NativeSelect>
              ) : q.fieldType === "textarea" ? (
                <Textarea id={id} rows={2} value={answers[q.key] ?? ""} onChange={(e) => set(q.key, e.target.value)} />
              ) : (
                <Input id={id} value={answers[q.key] ?? ""} onChange={(e) => set(q.key, e.target.value)} />
              )}
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <Button type="button" size="sm" disabled={pending || !questions.some((q) => filled(q.key))} onClick={save}>
          {pending && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          Save answers
        </Button>
        <span role="status" className="text-sm">
          {note?.ok ? <span className="text-muted-foreground">{note.ok}</span>
            : note?.error ? <span className="text-destructive">{note.error}</span>
            : wouldMove > 0 && <span className="text-muted-foreground">{wouldMove} {wouldMove === 1 ? "application" : "applications"} would move to Ready to approve.</span>}
        </span>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">Questions only one job asks stay on that job&apos;s page, listed below.</p>
    </section>
  );
}
