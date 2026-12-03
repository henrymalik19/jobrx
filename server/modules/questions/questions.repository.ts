import type { Db, Insert, Json, Row } from "@/server/db/types";
import { check, unwrap } from "@/server/core/errors";

/** A catalog question: what forms ask and where its answer lives. */
export type Question = Row<"questions">;
/** A wording seen on a form, pointing at its question. */
export type QuestionAlias = Row<"question_aliases">;

/** The whole question catalog. */
export async function listQuestions(db: Db): Promise<Question[]> {
  return unwrap(await db.from("questions").select("*").order("key"), "list questions");
}

/** Every known wording, keyed by normalized text. */
export async function listAliases(db: Db): Promise<Map<string, QuestionAlias>> {
  const rows: QuestionAlias[] = [];
  for (let from = 0; ; from += 1000) {
    const page = unwrap(await db.from("question_aliases").select("*").order("normalized_text").range(from, from + 999), "list question aliases");
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return new Map(rows.map((a) => [a.normalized_text, a]));
}

/** A user's stored answers, keyed by question id. */
export async function listAnswers(db: Db, userId: string): Promise<Map<string, Json>> {
  const rows = unwrap(await db.from("question_answers").select("question_id, value").eq("user_id", userId), "list answers");
  return new Map(rows.map((a) => [a.question_id, a.value]));
}

/** The longest question key, label and wording the shared catalog keeps. */
const MAX_KEY = 80;
const MAX_LABEL = 500;
const MAX_WORDING = 1000;
/** The catalog's question categories (see the `questions.category` check). */
const CATEGORIES = new Set(["contact", "authorization", "compensation", "logistics", "skills", "links", "eeo", "other"]);

/** Plain one-line text for the shared catalog: no markup or control characters, spaces collapsed, cut to `max`. */
export function catalogText(text: string, max: number): string {
  return text
    .replace(/<[^>]*>/g, " ")
    .replace(/[<>\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** A question key as the catalog keeps it: a-z, 0-9 and _, at most {@link MAX_KEY} characters. */
export function catalogKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, MAX_KEY);
}

/**
 * Adds a catalog question answered from the answers table, or returns the existing one with the same key. The
 * shared catalog takes only checked input: a plain key, a plain-text label, a known category (else "other").
 *
 * @param catalog - A client that may add to the shared catalog: the service role (members only read it).
 */
export async function ensureQuestion(
  catalog: Db,
  question: Pick<Insert<"questions">, "key" | "label" | "category" | "answer_type">,
): Promise<Question> {
  const key = catalogKey(question.key);
  if (!key) throw new Error("a question needs a key");
  const label = catalogText(question.label, MAX_LABEL) || key;
  const category = question.category && CATEGORIES.has(question.category) ? question.category : "other";
  check(
    await catalog.from("questions").upsert({ ...question, key, label, category, answer_source: "answer" }, { onConflict: "key", ignoreDuplicates: true }),
    "add question",
  );
  return unwrap(await catalog.from("questions").select("*").eq("key", key).single(), "read question");
}

/**
 * Records a wording → question mapping; an existing mapping is left alone. An empty or overlong wording isn't kept.
 *
 * @param catalog - A client that may add to the shared catalog: the service role.
 */
export async function insertAlias(catalog: Db, alias: Insert<"question_aliases">): Promise<void> {
  if (!alias.normalized_text || alias.normalized_text.length > MAX_WORDING) return;
  check(await catalog.from("question_aliases").upsert(alias, { onConflict: "normalized_text", ignoreDuplicates: true }), "add question alias");
}

/** Saves a user's answer to a catalog question. */
export async function saveAnswer(db: Db, userId: string, questionId: string, value: NonNullable<Json>): Promise<void> {
  check(await db.from("question_answers").upsert({ user_id: userId, question_id: questionId, value }), "save answer");
}

/**
 * Marks a wording's mapping as confirmed by a user (answers from it stop showing "please check").
 *
 * @param catalog - A client that may change the shared catalog: the service role.
 */
export async function confirmAlias(catalog: Db, normalizedText: string, questionId: string): Promise<void> {
  check(
    await catalog.from("question_aliases").update({ confirmed: true }).eq("normalized_text", normalizedText).eq("question_id", questionId),
    "confirm question alias",
  );
}
