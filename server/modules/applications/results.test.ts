import { describe, expect, it } from "vitest";
import { ageWhenSent, summarize, type SentApp } from "./results";

const app = (over: Partial<SentApp>): SentApp => ({
  id: Math.random().toString(36).slice(2), title: "Engineer", company: "Acme", status: "submitted", source: "greenhouse", score: 75,
  sentAt: "2026-12-10T00:00:00Z", postedAt: "2026-12-08T00:00:00Z", heard: false, rejected: false, byRunner: true, tailored: true, ...over,
});

describe("summarize", () => {
  it("counts outcomes once each, a reply before a rejection as heard back", () => {
    const r = summarize([
      app({ heard: true, rejected: true, status: "rejected" }),
      app({ rejected: true, status: "rejected" }),
      app({ status: "no_reply" }),
      app({ byRunner: false }),
    ]);
    expect([r.sent, r.heard, r.rejected, r.waiting, r.noReply, r.byRunner]).toEqual([4, 1, 1, 2, 1, 3]);
  });

  it("groups by posting age, source, score and resume, in a fixed order", () => {
    const r = summarize([
      app({ postedAt: "2026-11-20T00:00:00Z", source: "linkedin", score: 85, tailored: false }),
      app({ postedAt: "2026-12-09T00:00:00Z", score: 72 }),
      app({ postedAt: null, score: null, source: "ashby" }),
    ]);
    expect(r.byAge.map((x) => [x.label, x.sent])).toEqual([["0–3 days", 1], ["Over 14 days", 1], ["Date unknown", 1]]);
    expect(r.bySource.map((x) => x.label).sort()).toEqual(["Ashby", "Greenhouse", "LinkedIn"]);
    expect(r.byScore.map((x) => x.label)).toEqual(["80 and up", "70–79", "No score"]);
    expect(r.byResume.map((x) => [x.label, x.sent])).toEqual([["Tailored by Jobrx", 2], ["Your LinkedIn resume", 1]]);
    expect(r.old).toBe(1);
  });

  it("measures age from posting to sending, never below zero", () => {
    expect(ageWhenSent({ sentAt: "2026-12-10T00:00:00Z", postedAt: "2026-12-07T00:00:00Z" })).toBe(3);
    expect(ageWhenSent({ sentAt: "2026-12-10T00:00:00Z", postedAt: "2026-12-11T00:00:00Z" })).toBe(0);
    expect(ageWhenSent({ sentAt: "2026-12-10T00:00:00Z", postedAt: null })).toBeNull();
  });
});
