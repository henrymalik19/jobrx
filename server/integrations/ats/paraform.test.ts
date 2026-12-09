import { describe, expect, it } from "vitest";
import { pickRoles, wantedRoleIds, type SavedList } from "@/server/modules/discovery/paraform-lists";
import { fetchParaformForm, paraformListIds, paraformRoleUrl, parseParaformList, parseParaformRole } from "./paraform";

// Shaped like Paraform's answers (December 2026), cut down to the fields read, plus one it ignores.
const card = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: "Product Engineer", company_name: "Acme AI", locations: ["United States"], workplace_type: "Remote",
  salary_lower_bound: 160000, salary_upper_bound: 190000, is_recruiter_added: false, interest_status: null, tech_stack: ["react"], ...extra,
});
const listBody = {
  id: "cmxlist0000000000000000a", name: "Curated roles for Ada", recruiter_name: "Sam Recruiter",
  roles: [card("r1", { is_recruiter_added: true, interest_status: "APPLIED_TO_ROLE", name: "Full-Stack Product Engineer" }), card("r2", { workplace_type: "Onsite", locations: ["Austin, TX", "New York, NY"] })],
};
const roleBody = {
  id: "r1", name: "Full-Stack Product Engineer", status: "ACTIVE",
  description: "Build the <product> end to end.", responsibilities: ["Own features"], requirements: [{ text: "4+ years" }],
  tech_stack: ["React", "TypeScript"], benefits: [], workPlaceText: "Remote", visa_text_more: "US citizens only.", salary_hover: null,
  role_question: [
    { id: "q2", question: "<p>Are you a US citizen?</p>", type: "TEXTAREA", order: 1, active: true, optional: false, recruiter_only: false },
    { id: "q1", question: "<p>Tell me about the largest feature you&nbsp;owned.</p>", type: "TEXTAREA", order: 0, active: true, optional: null, recruiter_only: false },
    { id: "q3", question: "<p>Recruiter's own note</p>", type: "TEXTAREA", order: 2, active: true, optional: false, recruiter_only: true },
    { id: "q4", question: "<p>Old question</p>", type: "TEXTAREA", order: 3, active: false, optional: false, recruiter_only: false },
    { id: "q5", question: "<p>Portfolio link</p>", type: "TEXT", order: 4, active: true, optional: true, recruiter_only: false },
  ],
  bounty: 20000,
};

describe("paraformListIds", () => {
  it("finds each list an email links to, once", () => {
    const text = "Open https://www.paraform.com/lists/cmxeuf0yb002902p6i6uq9zne and click Interested.\n(https://paraform.com/lists/CMXEUF0YB002902P6I6UQ9ZNE)\nhttps://www.paraform.com/cal/someone";
    expect(paraformListIds(text)).toEqual(["cmxeuf0yb002902p6i6uq9zne"]);
    expect(paraformListIds("no links here")).toEqual([]);
  });

  it("builds a role's address on the list", () => {
    expect(paraformRoleUrl("abc", "r1")).toBe("https://www.paraform.com/lists/abc/role/r1");
  });
});

describe("parseParaformList", () => {
  it("reads the recruiter and each role, which the recruiter put there, and which you're interested in", () => {
    const list = parseParaformList(listBody);
    expect(list.recruiter).toBe("Sam Recruiter");
    expect(list.roles[0]).toEqual({
      id: "r1", title: "Full-Stack Product Engineer", company: "Acme AI", location: "United States", remoteType: "remote",
      salaryMin: 160000, salaryMax: 190000, recruiterAdded: true, interested: true,
    });
    expect(list.roles[1]).toMatchObject({ remoteType: "onsite", location: "Austin, TX; New York, NY", recruiterAdded: false, interested: false });
  });
});

describe("parseParaformRole", () => {
  it("turns the role into posting HTML (escaped) and its questions into a form: the resume, then the active ones in order", () => {
    const role = parseParaformRole(roleBody);
    expect(role.active).toBe(true);
    expect(role.descriptionHtml).toContain("<p>Build the &lt;product&gt; end to end.</p>");
    expect(role.descriptionHtml).toContain("<h3>Requirements</h3><ul><li>4+ years</li></ul>");
    expect(role.questions.map((q) => [q.fieldName, q.label, q.fieldType, q.required])).toEqual([
      ["resume", "Resume", "file", true],
      ["q1", "Tell me about the largest feature you owned.", "textarea", true],
      ["q2", "Are you a US citizen?", "textarea", true],
      ["q5", "Portfolio link", "text", false],
    ]);
  });

  it("is no form once the role is closed or gone", async () => {
    const fetchFn = (body: unknown) => (async () => new Response(JSON.stringify({ result: { data: { json: body } } }), { status: 200 })) as unknown as typeof fetch;
    expect(await fetchParaformForm("r1", { fetchFn: fetchFn({ ...roleBody, status: "CLOSED" }) })).toBeNull();
    expect(await fetchParaformForm("r1", { fetchFn: fetchFn(null) })).toBeNull();
    expect((await fetchParaformForm("r1", { fetchFn: fetchFn(roleBody) }))?.questions).toHaveLength(4);
  });
});

describe("pickRoles", () => {
  it("keeps every role the recruiter added, and the suggested ones your filters keep, the ones kept before first", () => {
    const list = parseParaformList({ ...listBody, roles: [...listBody.roles, ...Array.from({ length: 40 }, (_, i) => card(`s${i}`))] });
    const picked = pickRoles(list, (r) => r.remoteType === "remote", new Set(["s39"]));
    expect(picked.recruiter.map((r) => r.id)).toEqual(["r1"]);
    expect(picked.suggested).toHaveLength(25);
    expect(picked.suggested[0].id).toBe("s39");
    expect(picked.suggested.some((r) => r.id === "r2")).toBe(false);
  });
});

describe("wantedRoleIds", () => {
  it("is the recruiter's roles and the ones you added, less the ones you dismissed", () => {
    const list = (l: Partial<SavedList>): SavedList => ({
      id: "l", recruiter: null, subject: null, found_at: "", checked_at: "", recruiter_roles: [], suggested: [], wanted: [], dismissed: [], ...l,
    });
    expect(wantedRoleIds([list({ recruiter_roles: ["r1", "r2"], wanted: ["s1"], dismissed: ["r2"] }), list({ recruiter_roles: ["r1"] })])).toEqual(["r1", "s1"]);
  });
});
