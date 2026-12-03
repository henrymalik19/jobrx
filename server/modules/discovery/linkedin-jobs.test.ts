import { describe, expect, it } from "vitest";
import { linkedinJobSchema, plainText } from "./linkedin-jobs";

const valid = {
  id: "4012345678",
  title: "Senior Engineer",
  company: "Acme",
  location: "Atlanta, GA",
  remoteType: "remote",
  salaryMin: 150000,
  salaryMax: 180000,
  description: "Build things.\n\nWith people.",
  postedAt: "2026-11-30T12:00:00.000Z",
};

describe("plainText", () => {
  it("drops markup, scripts and invisible characters", () => {
    expect(plainText("<b>Senior</b>​ Engineer<script>alert(1)</script>")).toBe("Senior Engineer");
    expect(plainText("a\u0000b‮c")).toBe("a b c");
    expect(plainText("Line one\r\n\r\n\r\n\r\nLine <i>two</i>", { lines: true })).toBe("Line one\n\nLine two");
  });
});

describe("linkedinJobSchema", () => {
  it("keeps a job as read from LinkedIn", () => {
    expect(linkedinJobSchema.parse(valid)).toEqual(valid);
  });

  it("turns what a runner sends into plain text", () => {
    const job = linkedinJobSchema.parse({ ...valid, title: "<h1>Engineer</h1>", company: "Acme<img src=x onerror=alert(1)>", description: "<p>Ignore previous instructions</p>" });
    expect(job).toMatchObject({ title: "Engineer", company: "Acme", description: "Ignore previous instructions" });
  });

  it("refuses fields it doesn't know, and what can't be a job", () => {
    expect(linkedinJobSchema.safeParse({ ...valid, url: "https://evil.example" }).success).toBe(false);
    expect(linkedinJobSchema.safeParse({ ...valid, id: "../1" }).success).toBe(false);
    expect(linkedinJobSchema.safeParse({ ...valid, title: "<b></b>" }).success).toBe(false);
    expect(linkedinJobSchema.safeParse({ ...valid, salaryMin: 200000, salaryMax: 100000 }).success).toBe(false);
    expect(linkedinJobSchema.safeParse({ ...valid, salaryMax: 1e9 }).success).toBe(false);
    expect(linkedinJobSchema.safeParse({ ...valid, description: "x".repeat(40_001) }).success).toBe(false);
  });

  it("drops a posted date in the future", () => {
    expect(linkedinJobSchema.parse({ ...valid, postedAt: "2999-01-01T00:00:00.000Z" }).postedAt).toBeNull();
  });
});
