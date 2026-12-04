import { describe, expect, it } from "vitest";
import { runnerHandedBack } from "./application-status";
import { blockingQuestions, storedValue, yourSteps } from "./applications.service";

const q = (bucket: string, required: boolean, label = bucket) => ({ bucket, required, label });

describe("blockingQuestions and yourSteps", () => {
  const app = {
    questions: [q("needs_user", true, "Why us?"), q("needs_user", false, "Anything else?"), q("cannot_automate", true, "Coding test"), q("cannot_automate", false, "Portfolio"), q("auto", true, "Name")],
  };

  it("blocks only on required questions waiting for your answer", () => {
    expect(blockingQuestions(app).map((x) => x.label)).toEqual(["Why us?"]);
  });

  it("lists only required steps the runner leaves for you", () => {
    expect(yourSteps(app).map((x) => x.label)).toEqual(["Coding test"]);
  });
});

describe("storedValue", () => {
  it("saves a yes/no answer as true or false", () => {
    expect(storedValue({ answer_type: "boolean" }, "Yes")).toBe(true);
    expect(storedValue({ answer_type: "boolean" }, " y ")).toBe(true);
    expect(storedValue({ answer_type: "boolean" }, "No")).toBe(false);
    expect(storedValue({ answer_type: "boolean" }, "yesterday")).toBe(false);
  });

  it("saves the number in a number answer, and refuses one without", () => {
    expect(storedValue({ answer_type: "number" }, "5 years")).toBe(5);
    expect(storedValue({ answer_type: "number" }, "$120,000")).toBe(120000);
    expect(() => storedValue({ answer_type: "number" }, "1.2.3")).toThrow(/Enter a number/);
  });

  it("saves a range, with k as thousands, and one number as both ends", () => {
    expect(storedValue({ answer_type: "range" }, "$120k - $150k")).toEqual({ min: 120000, max: 150000 });
    expect(storedValue({ answer_type: "range" }, "130,000")).toEqual({ min: 130000, max: 130000 });
    expect(() => storedValue({ answer_type: "range" }, "negotiable")).toThrow(/number or range/);
  });

  it("keeps any other answer as written", () => {
    expect(storedValue({ answer_type: "text" }, "Remote, please")).toBe("Remote, please");
  });
});

describe("runnerHandedBack", () => {
  it("is a manual application with the runner's note", () => {
    expect(runnerHandedBack({ status: "manual", apply_note: "Stopped mid-way." })).toBe(true);
    expect(runnerHandedBack({ status: "manual", apply_note: null })).toBe(false);
    expect(runnerHandedBack({ status: "approved", apply_note: "Stopped mid-way." })).toBe(false);
  });
});
