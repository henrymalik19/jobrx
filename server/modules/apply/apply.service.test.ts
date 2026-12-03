import { describe, expect, it } from "vitest";
import { APPLY_ATS, canRetry, formUrl, standIn } from "./apply.service";

type Job = Parameters<typeof formUrl>[0];
const job = (j: { source: string; board_token?: string | null; external_id: string }) => ({ board_token: null, ...j }) as unknown as Job;

describe("formUrl", () => {
  it("opens Greenhouse's embedded form, which every company's job has", () => {
    expect(formUrl(job({ source: "greenhouse", board_token: "acme", external_id: "123" }))).toBe("https://job-boards.greenhouse.io/embed/job_app?for=acme&token=123");
  });

  it("opens Lever's and Ashby's apply pages, and LinkedIn's job page", () => {
    expect(formUrl(job({ source: "lever", board_token: "acme", external_id: "abc-1" }))).toBe("https://jobs.lever.co/acme/abc-1/apply");
    expect(formUrl(job({ source: "ashby", board_token: "acme", external_id: "u-1" }))).toBe("https://jobs.ashbyhq.com/acme/u-1/application");
    expect(formUrl(job({ source: "linkedin", external_id: "4012345678" }))).toBe("https://www.linkedin.com/jobs/view/4012345678/");
  });

  it("escapes what goes in the address", () => {
    expect(formUrl(job({ source: "lever", board_token: "a b", external_id: "x/y?z" }))).toBe("https://jobs.lever.co/a%20b/x%2Fy%3Fz/apply");
  });

  it("has no form for a board-less job or another site", () => {
    expect(formUrl(job({ source: "greenhouse", external_id: "1" }))).toBeNull();
    expect(formUrl(job({ source: "workday", board_token: "acme", external_id: "1" }))).toBeNull();
  });
});

describe("standIn", () => {
  it("leaves an agreement unchecked: never agreed to for you", () => {
    expect(standIn({ kind: "agreement", options: ["I agree"] })).toBeNull();
  });

  it("picks the first option of a choice, and has none without options", () => {
    expect(standIn({ kind: "select", options: ["Yes", "No"] })).toEqual(["Yes"]);
    expect(standIn({ kind: "multiselect", options: ["A", "B"] })).toEqual(["A"]);
    expect(standIn({ kind: "select", options: [] })).toBeNull();
  });

  it("puts a plain placeholder in a text box, a place in a place box, and 1 elsewhere", () => {
    expect(standIn({ kind: "textarea", options: [] })).toEqual(["N/A"]);
    expect(standIn({ kind: "combobox", options: [] })).toEqual(["New York"]);
    expect(standIn({ kind: "text", options: [] })).toEqual(["1"]);
  });
});

describe("canRetry", () => {
  it("retries a handed-back application on a site the runner fills", () => {
    for (const source of APPLY_ATS) expect(canRetry(source, "Stopped mid-way.")).toBe(true);
  });

  it("doesn't retry one the runner never handed back, or a site it doesn't fill", () => {
    expect(canRetry("greenhouse", null)).toBe(false);
    expect(canRetry("workday", "Stopped mid-way.")).toBe(false);
  });
});
