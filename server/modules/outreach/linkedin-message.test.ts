import { describe, expect, it } from "vitest";
import { fitNote, NOTE_LIMIT } from "./outreach-prompts";
import { isInmail, peopleSearchUrl, postingLink, postingRef, readInmail } from "./linkedin-message";

// LinkedIn's email about an InMail, as it arrives (made-up people and company).
const DIRECT = {
  fromAddress: "inmail-hit-reply@linkedin.com",
  fromName: "Jordan Reyes",
  subject: "Atlanta / Acme / Senior & Staff Engineers",
  text: `Atlanta / Acme / Senior & Staff Engineers
Atlanta / Acme / Senior & Staff Engineers

        Jordan Reyes

        Reply
        https://www.linkedin.com/messaging/thread/2-AbCdEf123==/

Hey Sam,

Jordan here; I lead engineering hiring at Acme. We're hiring Senior and Staff Engineers onsite at our Atlanta HQ.

Feel free to book a chat using my Calendly link [https://calendly.com/jordan-acme/screen].

P.S. You can review the job spec here [https://job-boards.greenhouse.io/acme/jobs/4012345].

Kind regards,
Jordan Reyes

----------------------------------------

This email was intended for Sam Lee (Engineer)
Unsubscribe: https://www.linkedin.com/comm/mypreferences/u/emailunsub?x=1`,
};

// The same, forwarded from Gmail to the job inbox: LinkedIn's HTML read as text, each link in angle brackets.
const FORWARDED = {
  fromAddress: "sam@example.com",
  fromName: "Sam Lee",
  subject: "Fwd: Atlanta / Acme / Senior & Staff Engineers",
  text: `---------- Forwarded message ---------
From: Jordan Reyes <inmail-hit-reply@linkedin.com>
Date: Thu, Nov 12, 2026 at 2:56 PM
Subject: Atlanta / Acme / Senior & Staff Engineers
To: Sam Lee <sam@example.com>

Hey Sam,Jordan here; I lead engineering hiring a...
͏ ͏ ͏
[image: LinkedIn]
<https://www.linkedin.com/comm/feed/?lipi=x>

Atlanta / Acme / Senior & Staff Engineers
Learn about a new opportunity.
Jordan Reyes
<https://www.linkedin.com/comm/in/jordan-reyes?lipi=x>
Talent Acquisition Partner @ Acme
Hey Sam,

Jordan here; I lead engineering hiring at Acme.

You can review our job spec here [
https://acme.wd5.myworkdayjobs.com/Acme/job/ATL/Software-Engineer_JR1].

Kind regards,
Jordan
View message
<https://www.linkedin.com/comm/messaging/thread/2-AbCdEf123==/?lipi=x&trk=y>
This email was intended for Sam Lee (Engineer)`,
};

describe("readInmail", () => {
  it("reads the recruiter, the message, the conversation and the links from LinkedIn's email", () => {
    const m = readInmail(DIRECT)!;
    expect(m).toMatchObject({ person: "Jordan Reyes", subject: "Atlanta / Acme / Senior & Staff Engineers", threadUrl: "https://www.linkedin.com/messaging/thread/2-AbCdEf123==/" });
    expect(m.text.startsWith("Hey Sam,")).toBe(true);
    expect(m.text).toContain("Kind regards,\nJordan Reyes");
    expect(m.text).not.toMatch(/intended for|Unsubscribe/);
    expect(m.links).toEqual(["https://calendly.com/jordan-acme/screen", "https://job-boards.greenhouse.io/acme/jobs/4012345"]);
    expect(postingLink(m.links)).toBe("https://job-boards.greenhouse.io/acme/jobs/4012345");
  });

  it("reads one you forwarded by who sent it, without LinkedIn's links and images", () => {
    expect(isInmail(FORWARDED)).toBe(true);
    const m = readInmail(FORWARDED)!;
    expect(m.person).toBe("Jordan Reyes");
    expect(m.threadUrl).toBe("https://www.linkedin.com/messaging/thread/2-AbCdEf123==/");
    expect(m.text).not.toMatch(/\[image:|<https/);
    expect(m.text).toContain("I lead engineering hiring at Acme.");
    expect(postingLink(m.links)).toBe("https://acme.wd5.myworkdayjobs.com/Acme/job/ATL/Software-Engineer_JR1");
  });

  it("is null for LinkedIn's other mail and anyone else's", () => {
    expect(readInmail({ ...DIRECT, fromAddress: "messages-noreply@linkedin.com" })).toBeNull();
    expect(readInmail({ ...DIRECT, fromAddress: "jordan@acme.com" })).toBeNull();
  });
});

describe("postingRef", () => {
  it("reads the board and job from Greenhouse, Lever and Ashby links", () => {
    expect(postingRef("https://job-boards.greenhouse.io/acme/jobs/4012345")).toEqual({ ats: "greenhouse", board_token: "acme", external_id: "4012345" });
    expect(postingRef("https://boards.greenhouse.io/embed/job_app?for=acme&token=4012345")).toEqual({ ats: "greenhouse", board_token: "acme", external_id: "4012345" });
    expect(postingRef("https://jobs.lever.co/acme/1b2c3d4e-0000-4000-8000-000000000001")).toEqual({ ats: "lever", board_token: "acme", external_id: "1b2c3d4e-0000-4000-8000-000000000001" });
    expect(postingRef("https://jobs.ashbyhq.com/acme/9f8e7d6c-0000-4000-8000-000000000002?utm=x")).toEqual({ ats: "ashby", board_token: "acme", external_id: "9f8e7d6c-0000-4000-8000-000000000002" });
  });

  it("is null for a board's front page or any other site", () => {
    expect(postingRef("https://job-boards.greenhouse.io/acme")).toBeNull();
    expect(postingRef("https://acme.wd5.myworkdayjobs.com/Acme/job/ATL/x")).toBeNull();
    expect(postingRef("not a url")).toBeNull();
  });
});

describe("outreach helpers", () => {
  it("searches LinkedIn for a title at a company", () => {
    expect(peopleSearchUrl("Truemed", "Engineering Manager, Checkout")).toBe("https://www.linkedin.com/search/results/people/?keywords=Engineering+Manager%2C+Checkout+Truemed");
  });

  it("cuts a note over LinkedIn's limit at a sentence, else a word", () => {
    const short = "Hi, I just applied for the Staff role. Open to a quick chat?";
    expect(fitNote(short)).toBe(short);
    const long = `${"I built payment flows end to end. ".repeat(12)}Open to a chat?`;
    expect(fitNote(long).length).toBeLessThanOrEqual(NOTE_LIMIT);
    expect(fitNote(long).endsWith(".")).toBe(true);
    const words = "word ".repeat(80);
    expect(fitNote(words).length).toBeLessThanOrEqual(NOTE_LIMIT + 1);
    expect(fitNote(words).endsWith("…")).toBe(true);
  });
});
