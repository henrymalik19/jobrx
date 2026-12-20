import { describe, expect, it } from "vitest";
import { DEFAULT_MESSAGE, DEFAULT_NOTE, fillTemplate, firstName, monthOf, NOTE_MAX, noteFor, personKey } from "./linkedin-outreach";

const words = { first_name: "Dana", role: "Senior Backend Engineer", company: "Teamsnap", years: "10", my_name: "Malik", days: "9" };

describe("LinkedIn outreach text", () => {
  it("fills in the words, leaving an unknown one as it is", () => {
    expect(fillTemplate("Hi {first_name}, the {role} role at {company}. {nope} – {my_name}", words)).toBe("Hi Dana, the Senior Backend Engineer role at Teamsnap. {nope} – Malik");
  });

  it("keeps the default note within LinkedIn's limit, and shortens a long one", () => {
    expect(noteFor(DEFAULT_NOTE, words).length).toBeLessThanOrEqual(NOTE_MAX);
    expect(fillTemplate(DEFAULT_MESSAGE, words)).toContain("Thanks for connecting, Dana.");
    const long = noteFor(`${DEFAULT_NOTE} ${"More about me. ".repeat(10)}`, words);
    expect(long).toBe("Hi Dana, I just applied for the Senior Backend Engineer role at Teamsnap and would love to connect. – Malik");
    const huge = noteFor(DEFAULT_NOTE, { ...words, role: "Principal ".repeat(30) + "Engineer" });
    expect(huge.length).toBeLessThanOrEqual(NOTE_MAX);
  });

  it("reads a profile's id from any link to it", () => {
    expect(personKey("https://www.linkedin.com/in/Dana-Lee-123/?miniProfileUrn=x")).toBe("dana-lee-123");
    expect(personKey("https://linkedin.com/in/dana%C3%A9/")).toBe("danaé");
    expect(personKey("https://www.linkedin.com/company/acme/")).toBeNull();
  });

  it("takes the first name from how LinkedIn shows a name", () => {
    expect(firstName("Dana Lee")).toBe("Dana");
    expect(firstName("Dr. Dana Lee, PhD")).toBe("Dana");
    expect(firstName("Dana (DJ) Lee")).toBe("Dana");
  });

  it("counts notes by calendar month", () => {
    expect(monthOf(new Date("2026-12-31T23:59:00Z"))).toBe("2026-12");
  });
});
