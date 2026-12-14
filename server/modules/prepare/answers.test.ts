import { describe, expect, it } from "vitest";
import { matchCriteriaSchema } from "@/server/modules/criteria/criteria.service";
import type { ProfileData } from "@/server/modules/profile/profile.service";
import { criteriaValue, declineOption, fitsCatalogQuestion, normalizeQuestion, profileValue, sameCompany, shapeAnswer, skillYearsValue } from "./answers";

const now = new Date("2026-10-01T00:00:00Z");
const job = (employer: string, start: string, end: string | null, skills: string[], current = false) => ({
  id: employer, user_id: "u", employer, title: "Engineer", location: null, employment_type: null, start_date: start, end_date: end,
  is_current: current, description: null, sort_order: 0, created_at: "", updated_at: "", responsibilities: [], skills,
});
const data: ProfileData = {
  profile: {
    user_id: "u", first_name: "Sam", last_name: "Lee", preferred_name: null, email: "sam@example.test", email_verified_at: "2026-01-01T00:00:00Z", phone: null,
    city: "Houston", state: "TX", country: "US", postal_code: null, linkedin_url: "https://www.linkedin.com/in/someone",
    github_url: null, website_url: null, headline: null, summary: null, notice_period: null, security_clearance: null,
    created_at: "", updated_at: "",
  },
  workAuthorizations: [{ id: "a", user_id: "u", country: "US", authorized: true, requires_sponsorship: false, status: null, notes: null, created_at: "", updated_at: "" }],
  employment: [job("A", "2019-01-01", "2022-01-01", ["AWS"]), job("B", "2021-01-01", null, ["AWS", "TypeScript"], true)],
  education: [],
  skills: [
    { skill_id: "s-aws", user_id: "u", name: "AWS", normalized: "aws", category: null, years_override: null, proficiency: null, sort_order: 0, created_at: "", updated_at: "" },
    { skill_id: "s-ts", user_id: "u", name: "TypeScript", normalized: "typescript", category: null, years_override: null, proficiency: null, sort_order: 1, created_at: "", updated_at: "" },
    { skill_id: "s-k8s", user_id: "u", name: "Kubernetes", normalized: "kubernetes", category: null, years_override: 3, proficiency: null, sort_order: 2, created_at: "", updated_at: "" },
  ],
  certifications: [],
};
const opts = { country: "US", now };

const select = (...labels: string[]) => ({
  fieldType: "select" as const,
  options: labels.map((label, i) => ({ label, value: String(i) })),
});

describe("profileValue", () => {
  it("reads profile topics from the structured profile", () => {
    expect(profileValue("full_name", data, opts)).toBe("Sam Lee");
    expect(profileValue("current_location", data, opts)).toBe("Houston, TX");
    expect(profileValue("linkedin_url", data, opts)).toBe("https://www.linkedin.com/in/someone");
    expect(profileValue("github_url", data, opts)).toBeNull();
  });

  it("gives the application email only once it's verified", () => {
    expect(profileValue("email", data, opts)).toBe("sam@example.test");
    const unverified = { ...data, profile: { ...data.profile, email_verified_at: null } };
    expect(profileValue("email", unverified, opts)).toBeNull();
  });

  it("reads the current job and total years from employment", () => {
    expect(profileValue("current_company_name", data, opts)).toBe("B");
    expect(profileValue("current_job_title", data, opts)).toBe("Engineer");
    expect(profileValue("years_experience_total", data, opts)).toBe(7.8); // Jan 2019 – Oct 2026, overlap counted once
  });

  it("answers work authorization for the posting's country only", () => {
    expect(profileValue("work_authorization", data, opts)).toBe(true);
    expect(profileValue("requires_sponsorship", data, opts)).toBe(false);
    expect(profileValue("requires_sponsorship", data, { ...opts, country: "CA" })).toBeNull();
  });

  it("computes years with a skill from overlapping jobs, or uses the override", () => {
    expect(skillYearsValue("s-aws", data, now)).toBe(7.8); // Jan 2019 – Oct 2026, overlap counted once
    expect(skillYearsValue("s-ts", data, now)).toBe(5.8);
    expect(skillYearsValue("s-k8s", data, now)).toBe(3);
    expect(skillYearsValue("s-cobol", data, now)).toBeNull();
  });
});

describe("criteriaValue", () => {
  it("states the salary range and relocation from the criteria", () => {
    const c = matchCriteriaSchema.parse({ salary_min: 160000, salary_max: 190000, willing_to_relocate: false });
    expect(criteriaValue("salary_expectation", c)).toEqual({ min: 160000, max: 190000 });
    expect(criteriaValue("salary_expectation", matchCriteriaSchema.parse({ salary_min: 150000 }))).toEqual({ min: 150000, max: 150000 });
    expect(criteriaValue("salary_expectation", matchCriteriaSchema.parse({}))).toBeNull();
    expect(criteriaValue("willing_to_relocate", c)).toBe(false);
  });
});

describe("shapeAnswer", () => {
  it("fits yes/no values to booleans, selects and text, flipping inverted wordings", () => {
    expect(shapeAnswer({ fieldType: "boolean", options: [] }, false)).toEqual({ answer: "No", value: false });
    expect(shapeAnswer(select("Yes", "No"), false)).toEqual({ answer: "No", value: "1" });
    expect(shapeAnswer(select("Yes, I will require sponsorship", "No, I will not"), false, true)).toEqual({ answer: "Yes, I will require sponsorship", value: "0" });
    expect(shapeAnswer({ fieldType: "text", options: [] }, true)).toEqual({ answer: "Yes", value: "Yes" });
    expect(shapeAnswer(select("Maybe", "Unsure"), true)).toBeNull();
  });

  it("picks the option range containing a number or the bottom of a salary range", () => {
    expect(shapeAnswer(select("0-2 years", "3-5 years", "6-9 years", "10+ years"), 8)?.answer).toBe("6-9 years");
    expect(shapeAnswer(select("Less than $120k", "$120k - $150k", "$150k - $180k", "$180k+"), { min: 160000, max: 190000 })?.answer).toBe("$150k - $180k");
    expect(shapeAnswer({ fieldType: "text", options: [] }, { min: 150000, max: 180000 })?.answer).toBe("$150,000–$180,000");
  });

  it("matches text to an option exactly or by US state", () => {
    expect(shapeAnswer(select("Alabama", "Texas", "N/A - I do not reside in the above states"), "Houston, TX")?.answer).toBe("Texas");
    // No state among the options: the one naming the same country (Upstart: US vs Canada outside Quebec).
    expect(shapeAnswer(select("United States", "Canada (outside of Quebec)"), "Atlanta, GA")?.answer).toBe("United States");
    expect(shapeAnswer(select("United States - East", "United States - West"), "Atlanta, GA")).toBeNull();
    expect(shapeAnswer(select("Email", "LinkedIn"), "linkedin")?.answer).toBe("LinkedIn");
    expect(shapeAnswer(select("A friend", "A recruiter"), "Company careers page")).toBeNull();
  });

  it("never fills file fields", () => {
    expect(shapeAnswer({ fieldType: "file", options: [] }, "resume.pdf")).toBeNull();
  });
});

describe("declineOption and normalizeQuestion", () => {
  it("picks the single decline option and normalizes wordings", () => {
    const q = { fieldType: "multiselect" as const, options: [{ label: "Asian", value: "1" }, { label: "Decline", value: "2", decline: true }] };
    expect(declineOption(q)).toEqual({ answer: "Decline", value: ["2"] });
    expect(normalizeQuestion("  Do you REQUIRE sponsorship? ")).toBe("do you require sponsorship");
  });
});

describe("worked here before", () => {
  it("is yes for a past employer under another spelling, no for any other company", () => {
    const history = { ...data, employment: [job("Rula Health, Inc.", "2020-01-01", "2022-01-01", [])] };
    expect(profileValue("previously_employed_here", history, { ...opts, company: "Rula" })).toBe(true);
    expect(profileValue("previously_employed_here", history, { ...opts, company: "Stripe" })).toBe(false);
    // Without the company or any job history it can't say.
    expect(profileValue("previously_employed_here", history, opts)).toBeNull();
    expect(profileValue("previously_employed_here", { ...data, employment: [] }, { ...opts, company: "Rula" })).toBeNull();
  });

  it("matches names that differ only in a company suffix or punctuation", () => {
    expect(sameCompany("Acme Corp.", "ACME")).toBe(true);
    expect(sameCompany("Scale AI", "Scale")).toBe(false);
    expect(sameCompany("Inc.", "LLC")).toBe(false);
  });
});

describe("security clearance", () => {
  it("answers whether you hold one and its level from the profile field, and nothing while it's unset", () => {
    const withLevel = (security_clearance: string | null) => ({ ...data, profile: { ...data.profile, security_clearance } });
    expect(profileValue("has_security_clearance", withLevel("secret"), opts)).toBe(true);
    expect(profileValue("security_clearance_level", withLevel("ts_sci"), opts)).toBe("Top Secret/SCI");
    expect(profileValue("has_security_clearance", withLevel("none"), opts)).toBe(false);
    expect(profileValue("has_security_clearance", withLevel(null), opts)).toBeNull();
  });
});

describe("fitsCatalogQuestion", () => {
  const opts = (...labels: string[]) => labels.map((label) => ({ label, value: label }));
  it("rejects a sponsorship match for a question that never mentions sponsorship, a visa or immigration", () => {
    expect(fitsCatalogQuestion("requires_sponsorship", {
      label: "Work Authorization",
      description: null,
      options: opts("Yes, I am authorized to work in the United States", "No, I am not authorized to work in the United States"),
    })).toBe(false);
  });
  it("accepts sponsorship wordings, including ones that only say it in the description or options", () => {
    expect(fitsCatalogQuestion("requires_sponsorship", { label: "Visa Sponsorship", description: null, options: [] })).toBe(true);
    expect(fitsCatalogQuestion("requires_sponsorship", { label: "Work Authorization", description: null, options: opts("I need sponsorship", "I don't") })).toBe(true);
    expect(fitsCatalogQuestion("requires_sponsorship", { label: "Status", description: "Do you need immigration support?", options: [] })).toBe(true);
  });
  it("leaves other catalog questions alone", () => {
    expect(fitsCatalogQuestion("work_authorization", { label: "Work Authorization", description: null, options: [] })).toBe(true);
  });
});
