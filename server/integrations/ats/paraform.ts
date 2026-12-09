// Paraform: recruiters on Paraform send a candidate a personal list of roles (paraform.com/lists/<list id>),
// by email. The list and each role are read from the endpoints Paraform's own pages call (tRPC); they need no
// sign-in, only the list's id, which is in the email. Marking a role Interested opens its application on the
// list's page: a resume and a few written questions, which the apply runner fills like any other form.
import { z } from "zod";
import type { ApplicationForm, FormQuestion } from "./forms";
import { fetchJson, type FetchOptions } from "./http";

const BASE = "https://www.paraform.com";

/** A list link in an email: paraform.com/lists/<id>, the id 20 to 32 lowercase letters and digits. */
const LIST_LINK = /https?:\/\/(?:www\.)?paraform\.com\/lists\/([a-z0-9]{20,32})(?![a-z0-9])/gi;

/** The Paraform list ids an email links to, each once. */
export function paraformListIds(text: string): string[] {
  return [...new Set([...text.matchAll(LIST_LINK)].map((m) => m[1].toLowerCase()))];
}

/** A list's page. */
export const paraformListUrl = (listId: string) => `${BASE}/lists/${encodeURIComponent(listId)}`;

/** A role's page inside a list: where Interested and its application are. */
export const paraformRoleUrl = (listId: string, roleId: string) => `${paraformListUrl(listId)}/role/${encodeURIComponent(roleId)}`;

/** One tRPC query's result (the `json` half of its superjson answer). */
async function query(procedure: string, input: unknown, opts: FetchOptions): Promise<unknown> {
  const url = `${BASE}/api/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
  const body = z.object({ result: z.object({ data: z.object({ json: z.unknown() }) }) }).parse(await fetchJson(url, opts));
  return body.result.data.json;
}

const text = z.string().nullish().transform((s) => s?.trim() || null);
const money = z.number().int().positive().nullish().transform((n) => n ?? null);

const listRole = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  company_name: z.string().min(1),
  locations: z.array(z.string()).nullish().transform((l) => l ?? []),
  workplace_type: text,
  salary_lower_bound: money,
  salary_upper_bound: money,
  /** Put on the list by the recruiter themself; the rest are roles Paraform suggests alongside. */
  is_recruiter_added: z.boolean().nullish().transform((b) => b ?? false),
  /** "APPLIED_TO_ROLE" once you've marked it Interested. */
  interest_status: text,
});

const listBody = z.object({
  id: z.string(),
  recruiter_name: text,
  roles: z.array(listRole),
});

/** A role as a list shows it. */
export type ParaformListRole = {
  id: string;
  title: string;
  company: string;
  location: string | null;
  remoteType: "remote" | "hybrid" | "onsite" | "unknown";
  salaryMin: number | null;
  salaryMax: number | null;
  recruiterAdded: boolean;
  interested: boolean;
};

/** A recruiter's list: who sent it and its roles. */
export type ParaformList = { id: string; recruiter: string | null; roles: ParaformListRole[] };

/** Paraform's workplace type as a job's remote type. */
export function remoteType(workplace: string | null): ParaformListRole["remoteType"] {
  const w = (workplace ?? "").toLowerCase();
  return w === "remote" ? "remote" : w === "hybrid" ? "hybrid" : w === "onsite" || w === "on-site" ? "onsite" : "unknown";
}

/** Parses a list (`curatedRoleList.getAllRoleCardsForList`). */
export function parseParaformList(body: unknown): ParaformList {
  const list = listBody.parse(body);
  return {
    id: list.id,
    recruiter: list.recruiter_name,
    roles: list.roles.map((r) => ({
      id: r.id,
      title: r.name.trim(),
      company: r.company_name.trim(),
      location: r.locations.join("; ") || null,
      remoteType: remoteType(r.workplace_type),
      salaryMin: r.salary_lower_bound,
      salaryMax: r.salary_upper_bound,
      recruiterAdded: r.is_recruiter_added,
      interested: r.interest_status === "APPLIED_TO_ROLE",
    })),
  };
}

/** Reads a recruiter's list. */
export async function fetchParaformList(listId: string, opts: FetchOptions = {}): Promise<ParaformList> {
  return parseParaformList(await query("curatedRoleList.getAllRoleCardsForList", { id: listId }, opts));
}

const roleQuestion = z.object({
  id: z.string().min(1),
  question: z.string(),
  type: text,
  order: z.number().nullish(),
  active: z.boolean().nullish(),
  optional: z.boolean().nullish(),
  recruiter_only: z.boolean().nullish(),
});

const roleBody = z.object({
  id: z.string(),
  name: z.string(),
  status: text,
  description: text,
  experience_info: text,
  workPlaceText: text,
  visa_text_more: text,
  salary_hover: text,
  responsibilities: z.unknown(),
  requirements: z.unknown(),
  tech_stack: z.unknown(),
  benefits: z.unknown(),
  role_question: z.array(roleQuestion).nullish().transform((q) => q ?? []),
});

/** A role's details: its posting text and its application's questions. */
export type ParaformRole = { id: string; active: boolean; descriptionHtml: string; questions: FormQuestion[] };

/** The strings in a field Paraform sends as a list of strings (or of objects with a text). */
function lines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === "string" ? v : v && typeof v === "object" ? Object.values(v).find((x) => typeof x === "string") : null))
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.trim());
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const strip = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

/** Parses a role (`role.getRoleByIdDetailed`). */
export function parseParaformRole(body: unknown): ParaformRole {
  const r = roleBody.parse(body);
  const section = (title: string, items: string[]) => (items.length ? `<h3>${title}</h3><ul>${items.map((i) => `<li>${escape(i)}</li>`).join("")}</ul>` : "");
  const para = (s: string | null) => (s ? `<p>${escape(s)}</p>` : "");
  // The posting as Paraform shows it, as HTML like the boards' (the prompts and the AI-rules check read it).
  const descriptionHtml = [
    para(r.description),
    section("Responsibilities", lines(r.responsibilities)),
    section("Requirements", lines(r.requirements)),
    para(r.experience_info),
    section("Tech stack", lines(r.tech_stack)),
    para(r.workPlaceText),
    para(r.visa_text_more),
    para(r.salary_hover),
    section("Benefits", lines(r.benefits)),
  ].join("");
  const questions: FormQuestion[] = [
    // The resume is asked on every application, above the questions.
    { fieldName: "resume", label: "Resume", description: null, required: true, fieldType: "file", options: [], group: "application" },
    ...r.role_question
      .filter((q) => q.active !== false && !q.recruiter_only)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((q): FormQuestion => ({
        fieldName: q.id,
        label: strip(q.question),
        description: null,
        required: q.optional !== true,
        // Every written question is a rich-text box on the page; a short-answer one is typed the same way.
        fieldType: q.type === "TEXT" || q.type === "SHORT_TEXT" ? "text" : "textarea",
        options: [],
        group: "application",
      }))
      .filter((q) => q.label.length > 0),
  ];
  return { id: r.id, active: (r.status ?? "ACTIVE") === "ACTIVE", descriptionHtml, questions };
}

/** Reads a role's details. */
export async function fetchParaformRole(roleId: string, opts: FetchOptions = {}): Promise<ParaformRole> {
  return parseParaformRole(await query("role.getRoleByIdDetailed", { role_id: roleId }, opts));
}

/** A role's application form, for prepare; null when the role is no longer open. */
export async function fetchParaformForm(roleId: string, opts: FetchOptions = {}): Promise<ApplicationForm | null> {
  const role = await fetchParaformRole(roleId, opts).catch((err) => {
    // Gone from Paraform: no form.
    if (err instanceof z.ZodError) return null;
    throw err;
  });
  if (!role?.active) return null;
  return { questions: role.questions, descriptionHtml: role.descriptionHtml || null };
}
