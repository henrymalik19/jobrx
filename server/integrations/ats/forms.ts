// Application forms from public ATS endpoints (no auth), for the prepare worker.
//   Greenhouse: job endpoint with ?questions=true (https://developers.greenhouse.io/job-board.html)
//   Ashby: the public jobs-page GraphQL that its hosted application page uses
// Lever has no public form API; its jobs are prepared as manual.
import { z } from "zod";
import { htmlToText } from "@/shared/text";
import { fetchJson, fetchText, type FetchOptions } from "./http";
import { leverDescriptionHtml, leverPosting, parseLeverForm } from "./lever-form";
import { fetchParaformForm } from "./paraform";
import type { BoardAts } from "./boards";

/** How a question is answered on the form. */
export type FieldType = "text" | "textarea" | "select" | "multiselect" | "boolean" | "file" | "location" | "hidden";

/** An option that declines to answer: "I don't wish to answer", "Decline To Self Identify", "Prefer not to say". */
export const DECLINE = /\b(decline|prefer not|don'?t wish|do not wish|choose not)\b/i;

/** One choice of a select question. `decline` marks "I don't wish to answer". */
export type FormOption = { label: string; value: string; decline?: boolean };

/** One question on an application form. */
export type FormQuestion = {
  /** The form's own field id, needed to fill it in later. */
  fieldName: string;
  label: string;
  description: string | null;
  required: boolean;
  fieldType: FieldType;
  options: FormOption[];
  /** "eeo" for voluntary demographic questions. */
  group: "application" | "eeo";
};

/** A posting's application form plus the raw posting HTML (checked for AI rules and hidden text). */
export type ApplicationForm = { questions: FormQuestion[]; descriptionHtml: string | null };

/** Sites whose forms we can read: the boards', and Paraform's (a recruiter's list). */
export const FORM_ATS = ["greenhouse", "ashby", "lever", "paraform"] as const satisfies readonly (BoardAts | "paraform")[];

const greenhouseJob = z.object({
  content: z.string().nullish(),
  questions: z
    .array(
      z.object({
        label: z.string(),
        description: z.string().nullish(),
        required: z.boolean().nullish(),
        fields: z.array(
          z.object({
            name: z.string(),
            type: z.string(),
            values: z.array(z.object({ label: z.string(), value: z.union([z.string(), z.number()]) })).nullish(),
          }),
        ),
      }),
    )
    .nullish(),
  // The self-identification (EEOC) section: gender, race, veteran and disability status, by field name.
  compliance: z
    .array(
      z.object({
        questions: z.array(
          z.object({
            label: z.string(),
            required: z.boolean().nullish(),
            fields: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                values: z.array(z.object({ label: z.string(), value: z.union([z.string(), z.number()]) })).nullish(),
              }),
            ),
          }),
        ),
      }),
    )
    .nullish(),
  demographic_questions: z
    .object({
      questions: z
        .array(
          z.object({
            id: z.number(),
            label: z.string(),
            required: z.boolean().nullish(),
            type: z.string(),
            answer_options: z.array(z.object({ id: z.number(), label: z.string(), decline_to_answer: z.boolean().nullish() })),
          }),
        )
        .nullish(),
    })
    .nullish(),
});

const GREENHOUSE_TYPES: Record<string, FieldType> = {
  input_text: "text",
  textarea: "textarea",
  input_file: "file",
  input_hidden: "hidden",
  multi_value_single_select: "select",
  multi_value_multi_select: "multiselect",
};

/** Parses a Greenhouse job (fetched with `?questions=true`) into its form. */
export function parseGreenhouseForm(body: unknown): ApplicationForm {
  const job = greenhouseJob.parse(body);
  const questions: FormQuestion[] = (job.questions ?? []).map((q) => {
    // Resume and cover letter offer a file and a paste box; the file is the main field.
    const field = q.fields[0];
    return {
      fieldName: field.name,
      label: q.label.trim(),
      description: q.description ?? null,
      required: q.required ?? false,
      fieldType: GREENHOUSE_TYPES[field.type] ?? "text",
      options: (field.values ?? []).map((v) => ({ label: v.label, value: String(v.value) })),
      group: "application",
    };
  });
  for (const q of job.demographic_questions?.questions ?? []) {
    questions.push({
      fieldName: `demographic_${q.id}`,
      label: q.label.trim(),
      description: null,
      required: q.required ?? false,
      fieldType: GREENHOUSE_TYPES[q.type] ?? "select",
      // Not every board flags its decline option ("I don't wish to answer" without decline_to_answer).
      options: q.answer_options.map((o) => ({ label: o.label, value: String(o.id), decline: (o.decline_to_answer ?? false) || DECLINE.test(o.label) })),
      group: "eeo",
    });
  }
  for (const q of (job.compliance ?? []).flatMap((c) => c.questions)) {
    const field = q.fields[0];
    if (!field) continue;
    questions.push({
      fieldName: field.name,
      // "VeteranStatus" -> "Veteran Status"
      label: q.label.replace(/([a-z])([A-Z])/g, "$1 $2").trim(),
      description: null,
      required: q.required ?? false,
      fieldType: GREENHOUSE_TYPES[field.type] ?? "select",
      options: (field.values ?? []).map((v) => ({ label: v.label, value: String(v.value), decline: DECLINE.test(v.label) })),
      group: "eeo",
    });
  }
  return { questions, descriptionHtml: job.content ?? null };
}

const ashbyEntry = z.object({
  isRequired: z.boolean().nullish(),
  descriptionHtml: z.string().nullish(),
  field: z.object({
    path: z.string(),
    title: z.string(),
    type: z.string(),
    isDeactivated: z.boolean().nullish(),
    selectableValues: z.array(z.object({ label: z.string(), value: z.string() })).nullish(),
  }),
});

const ashbyResponse = z.object({
  data: z.object({
    jobPosting: z
      .object({
        descriptionHtml: z.string().nullish(),
        applicationForm: z.object({ sections: z.array(z.object({ fieldEntries: z.array(ashbyEntry) })) }).nullish(),
        surveyForms: z.array(z.object({ sections: z.array(z.object({ fieldEntries: z.array(ashbyEntry) })) })).nullish(),
      })
      .nullable(),
  }),
});

const ASHBY_TYPES: Record<string, FieldType> = {
  String: "text",
  Email: "text",
  Phone: "text",
  Url: "text",
  Number: "text",
  Date: "text",
  LongText: "textarea",
  File: "file",
  Boolean: "boolean",
  ValueSelect: "select",
  MultiValueSelect: "multiselect",
  Location: "location",
};


/**
 * An Ashby field's question. A consent checkbox often has no title: its text is its one option ("By checking
 * this box, you consent…"), else its description.
 */
function ashbyLabel(e: z.infer<typeof ashbyEntry>): string {
  const title = e.field.title.trim();
  if (title) return title;
  const only = e.field.selectableValues?.length === 1 ? e.field.selectableValues[0].label.trim() : "";
  return only || htmlToText(e.descriptionHtml ?? "").trim();
}

/** Parses Ashby's `ApiJobPosting` GraphQL response into a form; null when the posting is gone. */
export function parseAshbyForm(body: unknown): ApplicationForm | null {
  const posting = ashbyResponse.parse(body).data.jobPosting;
  if (!posting) return null;
  const toQuestion = (group: FormQuestion["group"]) => (e: z.infer<typeof ashbyEntry>): FormQuestion => ({
    fieldName: e.field.path,
    label: ashbyLabel(e),
    description: e.descriptionHtml ?? null,
    required: e.isRequired ?? false,
    fieldType: ASHBY_TYPES[e.field.type] ?? "text",
    options: (e.field.selectableValues ?? []).map((v) => ({ label: v.label, value: v.value, decline: DECLINE.test(v.label) })),
    group,
  });
  const active = (e: z.infer<typeof ashbyEntry>) => !e.field.isDeactivated;
  const questions = [
    ...(posting.applicationForm?.sections ?? []).flatMap((s) => s.fieldEntries.filter(active).map(toQuestion("application"))),
    // Ashby's survey forms are the voluntary EEO questions.
    ...(posting.surveyForms ?? []).flatMap((f) => f.sections.flatMap((s) => s.fieldEntries.filter(active).map(toQuestion("eeo")))),
  ];
  return { questions, descriptionHtml: posting.descriptionHtml ?? null };
}

const ASHBY_QUERY = `query ApiJobPosting($organizationHostedJobsPageName: String!, $jobPostingId: String!) {
  jobPosting(organizationHostedJobsPageName: $organizationHostedJobsPageName, jobPostingId: $jobPostingId) {
    descriptionHtml
    applicationForm { sections { fieldEntries { isRequired descriptionHtml field } } }
    surveyForms { sections { fieldEntries { isRequired descriptionHtml field } } }
  }
}`;

/**
 * Fetches a posting's application form.
 *
 * @param ats - The job's source ATS.
 * @param boardToken - The company's board token.
 * @param externalId - The posting id on that board.
 * @returns The form, or null when the ATS has no form API (Lever) or the posting is gone.
 */
export async function fetchApplicationForm(
  ats: string,
  boardToken: string,
  externalId: string,
  opts: FetchOptions = {},
): Promise<ApplicationForm | null> {
  switch (ats) {
    case "greenhouse": {
      const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(boardToken)}/jobs/${encodeURIComponent(externalId)}?questions=true`;
      return parseGreenhouseForm(await fetchJson(url, opts));
    }
    case "ashby": {
      const body = {
        operationName: "ApiJobPosting",
        variables: { organizationHostedJobsPageName: boardToken, jobPostingId: externalId },
        query: ASHBY_QUERY,
      };
      return parseAshbyForm(await fetchJson("https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting", { ...opts, body }));
    }
    case "lever": {
      // No form API: the apply page itself, plus the posting's text from the postings API.
      const base = `${encodeURIComponent(boardToken)}/${encodeURIComponent(externalId)}`;
      const [html, posting] = await Promise.all([
        fetchText(`https://jobs.lever.co/${base}/apply`, opts),
        fetchJson(`https://api.lever.co/v0/postings/${base}`, opts).then((b) => leverPosting.parse(b)).catch(() => null),
      ]);
      return parseLeverForm(html, posting ? leverDescriptionHtml(posting) : null);
    }
    case "paraform":
      // A role on a recruiter's list: its questions come with the role (no board token).
      return fetchParaformForm(externalId, opts);
    default:
      return null;
  }
}
