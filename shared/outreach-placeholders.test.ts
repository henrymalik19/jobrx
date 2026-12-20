import { describe, expect, it } from "vitest";
import { placeholderParts, unknownPlaceholders } from "./outreach-placeholders";

describe("outreach placeholders", () => {
  it("marks each {word} known or not, keeping the text around it", () => {
    expect(placeholderParts("Hi {first_name}, the {team} team")).toEqual([
      { text: "Hi " },
      { text: "{first_name}", key: "first_name", known: true },
      { text: ", the " },
      { text: "{team}", key: "team", known: false },
      { text: " team" },
    ]);
    expect(placeholderParts("").length).toBe(0);
  });

  it("lists the words that would go out as typed, once each", () => {
    expect(unknownPlaceholders("{team} {first name} {role} {team} {}")).toEqual(["team", "first name", ""]);
    expect(unknownPlaceholders("Hi {first_name} – {my_name}")).toEqual([]);
  });
});
