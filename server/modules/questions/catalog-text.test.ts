import { describe, expect, it } from "vitest";
import { cleanSkillName } from "@/server/modules/profile/profile.repository";
import { catalogKey, catalogText } from "./questions.repository";

describe("what the shared catalogs take", () => {
  it("keeps question labels as one line of plain text", () => {
    expect(catalogText("Are you <b>authorized</b>\n to work​ here?", 100)).toBe("Are you authorized to work here?");
    expect(catalogText("x".repeat(600), 500)).toHaveLength(500);
  });

  it("keeps question keys to a-z, 0-9 and _", () => {
    expect(catalogKey("Work Authorization (US)")).toBe("work_authorization_us");
    expect(catalogKey("<script>")).toBe("script");
    expect(catalogKey("!!!")).toBe("");
    expect(catalogKey("a".repeat(200))).toHaveLength(80);
  });

  it("keeps skill names short and plain, or not at all", () => {
    expect(cleanSkillName("  <i>Type\u0000Script</i> ")).toBe("Type Script");
    expect(cleanSkillName("x".repeat(81))).toBe("");
  });
});
