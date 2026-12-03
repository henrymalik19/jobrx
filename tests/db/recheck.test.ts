// Rechecking the open questions of waiting applications, against a local Supabase:
//   - a wording already known is answered from a saved answer, without asking Claude
//   - an "only you can do it" step Claude now sorts as a saved-answer question becomes one you answer here
//   - an application with nothing required left moves to Ready to review
//   - on an Apply yourself one too: country of residence comes from your profile's country, and passport
//     country is your nationality question, without asking Claude
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Db } from "@/server/db/types";
import type { StructuredCall } from "@/server/integrations/anthropic/claude";
import { recheckOpenQuestions, RULES_VERSION } from "@/server/modules/prepare/prepare.service";
import type {} from "./setup";
import { setUserSettings, testUser } from "./users";

const { url: URL, serviceRoleKey: SERVICE } = inject("supabase");
const db = createClient(URL, SERVICE, { auth: { persistSession: false } }) as unknown as Db;
const tag = randomUUID().slice(0, 8);
let userId = "";
let cleanupUser = async () => {};
let restoreSettings = async () => {};
const jobIds: string[] = [];
const apps: Record<string, string> = {};
const yesNo = [{ label: "Yes", value: "1" }, { label: "No", value: "0" }];
const relocate = `Are you open to relocating ${tag}?`;
const background = `Are you willing to undergo a background check ${tag}?`;
const asked: string[][] = [];
let relocateId = "";

// Claude: the background check is a standing consent, one saved answer for every employer.
const call: StructuredCall = async ({ user }) => {
  const indexes = [...user.matchAll(/^\[(\d+)\]/gm)].map(([, i]) => Number(i));
  asked.push(indexes.map(String));
  return {
    output: {
      questions: indexes.map((index) => ({
        index, kind: "catalog", question_key: null,
        new_question: { key: `willing_background_check_${tag}`, label: background, category: "other", answer_type: "boolean" },
        skill: null, polarity: "same", confidence: 0.95, qualification_answer: "unknown", supporting_facts: [], reason: "a standing consent",
      })),
    } as never,
    model: "claude-haiku-5-5",
    usage: { input_tokens: 300, output_tokens: 60 },
  };
};

async function addApp(key: string, questions: Record<string, unknown>[], status = "needs_input") {
  const { data: job } = await db
    .from("jobs")
    .insert({ company_name: `Recheckco ${tag}`, source: "greenhouse", external_id: `${tag}${key}`, url: `https://example.test/${tag}/${key}`, title: "Engineer", dedup_key: `${tag}-${key}` })
    .select("id")
    .single();
  jobIds.push(job!.id);
  const { data: app } = await db.from("applications").insert({ user_id: userId, job_id: job!.id, status }).select("id").single();
  apps[key] = app!.id;
  const base = { application_id: app!.id, field_type: "select", options: yesNo, required: true, answer: null, answer_value: null, answer_source: null, needs_check: false, question_id: null };
  const { error } = await db.from("application_questions").insert(questions.map((q, i) => ({ ...base, sort_order: i, ...q })) as never);
  if (error) throw new Error(error.message);
}

beforeAll(async () => {
  ({ id: userId, cleanup: cleanupUser } = await testUser(db));
  restoreSettings = await setUserSettings(db, userId, { llm_monthly_cap_usd: 1000 });
  // A question already known by its wording, with your saved answer.
  const { data: q } = await db.from("questions").insert({ key: `open_to_relocate_${tag}`, label: relocate, category: "logistics", answer_type: "boolean", answer_source: "answer" }).select("id").single();
  await db.from("question_aliases").insert({ normalized_text: relocate.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim(), question_id: q!.id, confirmed: true });
  await db.from("question_answers").insert({ user_id: userId, question_id: q!.id, value: false });
  relocateId = q!.id;
  await addApp("both", [
    { question: relocate, field_name: "q1", bucket: "needs_user", reason: "not answered then" },
    { question: background, field_name: "q2", bucket: "cannot_automate", reason: "Background check consent requires a live candidate action" },
  ]);
  await addApp("known", [{ question: relocate, field_name: "q1", bucket: "needs_user", reason: "not answered then" }]);
  // Answered from your saved answer back when it was Yes; it's No now.
  await addApp("stale", [{ question: relocate, field_name: "q1", bucket: "auto", answer: "Yes", answer_value: "1", answer_source: "answer", question_id: relocateId }], "queued");
});

afterAll(async () => {
  await db.from("applications").delete().in("job_id", jobIds);
  await db.from("jobs").delete().in("id", jobIds);
  await db.from("question_aliases").delete().like("normalized_text", `%${tag}%`);
  await db.from("questions").delete().like("key", `%_${tag}`);
  await db.from("llm_calls").delete().eq("user_id", userId);
  await restoreSettings();
  await cleanupUser();
});

describe("recheck open questions", () => {
  it("answers known wordings, turns a step into a question you can answer, and moves what's done to review", async () => {
    const counts = await recheckOpenQuestions({ db, catalog: db, userId, call }, { applicationIds: Object.values(apps) });
    expect(counts).toMatchObject({ applications: 3, answered: 2, answerable: 1, movedToReview: 1, refreshed: 1 });
    // Only the unknown wording went to Claude, once.
    expect(asked).toHaveLength(1);

    const { data: both } = await db.from("application_questions").select("field_name, answer, bucket, question_id").eq("application_id", apps.both).order("sort_order");
    expect(both![0]).toMatchObject({ answer: "No", bucket: "auto" });
    expect(both![1]).toMatchObject({ answer: null, bucket: "needs_user" });
    expect(both![1].question_id).not.toBeNull(); // answering it saves for every form that asks
    const status = async (id: string) => (await db.from("applications").select("status").eq("id", id).single()).data!.status;
    expect(await status(apps.both)).toBe("needs_input");
    expect(await status(apps.known)).toBe("queued");
    const { data: stale } = await db.from("application_questions").select("answer, answer_value").eq("application_id", apps.stale).single();
    expect(stale).toEqual({ answer: "No", answer_value: "0" });

    // Each is now on the current rules, with a note of what changed, and isn't sorted again.
    const { data: marked } = await db.from("applications").select("id, rules_version, recheck_note").in("id", Object.values(apps));
    const by = new Map(marked!.map((m) => [m.id, m]));
    expect(by.get(apps.both)).toMatchObject({ rules_version: RULES_VERSION, recheck_note: "1 answer filled, 1 step you can now answer here" });
    expect(by.get(apps.known)).toMatchObject({ rules_version: RULES_VERSION, recheck_note: "1 answer filled, moved to Ready to review" });
    const again = await recheckOpenQuestions({ db, catalog: db, userId, call }, { applicationIds: Object.values(apps), onlyOutdated: true });
    expect(again.applications).toBe(0);
    expect(asked).toHaveLength(1);
  });

  it("makes a yes/no Claude can't answer a question for you, not a step in Chrome, and holds it for your answer", async () => {
    const current = `Are you currently working with Recheckco ${tag}?`;
    await addApp("chrome", [{ question: current, field_name: "q1", field_type: "boolean", options: null, bucket: "cannot_automate", reason: "no catalog match" }], "queued");
    // Claude still calls it something only you can do.
    const unsure: StructuredCall = async ({ user }) => ({
      output: {
        questions: [...user.matchAll(/^\[(\d+)\]/gm)].map(([, i]) => ({
          index: Number(i), kind: "cannot_automate", question_key: null, new_question: null, skill: null, polarity: "same",
          confidence: 0.6, qualification_answer: "unknown", supporting_facts: [], reason: "needs the candidate",
        })),
      } as never,
      model: "claude-haiku-5-5",
      usage: { input_tokens: 100, output_tokens: 20 },
    });
    const counts = await recheckOpenQuestions({ db, catalog: db, userId, call: unsure }, { applicationIds: [apps.chrome] });
    expect(counts).toMatchObject({ applications: 1, answerable: 1 });
    const { data: row } = await db.from("application_questions").select("bucket").eq("application_id", apps.chrome).single();
    expect(row!.bucket).toBe("needs_user");
    const { data: app } = await db.from("applications").select("status").eq("id", apps.chrome).single();
    expect(app!.status).toBe("needs_input");
  });

  it("answers country of residence from your profile's country and makes passport country your nationality question", async () => {
    // Your profile's country (a profile is added for the test when there's none).
    const { data: had } = await db.from("profiles").select("user_id").eq("user_id", userId).maybeSingle();
    if (!had) await db.from("profiles").insert({ user_id: userId, country: "US" });
    const { data: profile } = await db.from("profiles").select("country").eq("user_id", userId).single();
    try {
      const text = { field_type: "text", options: null };
      await addApp("countries", [
        { ...text, question: "Passport Country", field_name: "q1", bucket: "cannot_automate", reason: "not in the catalog" },
        { ...text, question: "Country of Residence", field_name: "q2", bucket: "needs_user", reason: "not answered then" },
      ], "manual");
      const before = asked.length;
      const counts = await recheckOpenQuestions({ db, catalog: db, userId, call }, { applicationIds: [apps.countries] });
      expect(counts.applications).toBe(1);
      expect(asked).toHaveLength(before); // both wordings are known

      const { data: rows } = await db
        .from("application_questions")
        .select("answer, bucket, answer_source, questions(key)")
        .eq("application_id", apps.countries)
        .order("sort_order");
      const [passport, residence] = rows as unknown as { answer: string | null; bucket: string; answer_source: string | null; questions: { key: string } | null }[];
      expect(passport).toMatchObject({ bucket: "needs_user", questions: { key: "nationality" } });
      const name = new Intl.DisplayNames(["en"], { type: "region" }).of(profile!.country);
      expect(residence).toMatchObject({ answer: name, bucket: "auto", answer_source: "profile", questions: { key: "country_of_residence" } });
    } finally {
      if (!had) await db.from("profiles").delete().eq("user_id", userId);
    }
  });
});
