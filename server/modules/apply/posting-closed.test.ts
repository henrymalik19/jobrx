import { describe, expect, it } from "vitest";
import { checkLinkedInPosting } from "./posting-closed";

const answer = (status: number, body = "") => (async () => new Response(body, { status })) as unknown as typeof fetch;

describe("checkLinkedInPosting", () => {
  it("says closed only when the posting itself says so", async () => {
    expect(await checkLinkedInPosting("4012345678", answer(200, "<figcaption>No longer accepting applications</figcaption>"))).toBe("closed");
    expect(await checkLinkedInPosting("4012345678", answer(200, "<button>Easy Apply</button>"))).toBe("open");
  });

  it("never guesses: blocked, gone, failing or a bad id is unknown", async () => {
    expect(await checkLinkedInPosting("4012345678", answer(429))).toBe("unknown");
    expect(await checkLinkedInPosting("4012345678", answer(404))).toBe("unknown");
    expect(await checkLinkedInPosting("4012345678", (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBe("unknown");
    let asked = false;
    expect(await checkLinkedInPosting("1/../evil", (async () => { asked = true; return new Response(""); }) as unknown as typeof fetch)).toBe("unknown");
    expect(asked).toBe(false);
  });
});
