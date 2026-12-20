import { describe, expect, it } from "vitest";
import { detectProvider, gmailFilters, mailRules, providerByMx, sieveScript } from "./mail-setup";

describe("detectProvider", () => {
  it("knows a provider's own domains without a lookup", async () => {
    const never = async () => { throw new Error("no lookup"); };
    expect(await detectProvider("sam+jobs@gmail.com", never)).toBe("gmail");
    expect(await detectProvider("sam@hotmail.com", never)).toBe("outlook");
    expect(await detectProvider("sam@me.com", never)).toBe("icloud");
    expect(await detectProvider("sam@pm.me", never)).toBe("proton");
  });

  it("reads a custom domain's provider from its mail servers", async () => {
    expect(await detectProvider("me@example.com", async () => ["mailserver.purelymail.com."])).toBe("purelymail");
    expect(await detectProvider("me@example.com", async () => ["aspmx.l.google.com"])).toBe("gmail");
    expect(await detectProvider("me@example.com", async () => ["example-com.mail.protection.outlook.com"])).toBe("outlook");
    expect(await detectProvider("me@example.com", async () => ["in1-smtp.messagingengine.com"])).toBe("fastmail");
  });

  it("is null when it can't tell", async () => {
    expect(await detectProvider(null)).toBeNull();
    expect(await detectProvider("me@example.com", async () => ["mx.unknown.test"])).toBeNull();
    expect(await detectProvider("me@example.com", async () => { throw new Error("NXDOMAIN"); })).toBeNull();
    expect(providerByMx([])).toBeNull();
  });
});

describe("the filters", () => {
  const rules = mailRules("sam+jobs@gmail.com");

  it("forward application mail, recruiters' LinkedIn messages and Paraform lists", () => {
    expect(rules.map((r) => [r.field, r.value])).toEqual([
      ["to", "sam+jobs@gmail.com"],
      ["from", "inmail-hit-reply@linkedin.com"],
      ["body", "paraform.com/lists"],
    ]);
    expect(mailRules(null).map((r) => r.field)).toEqual(["from", "body"]);
  });

  it("make a Gmail import file that forwards each to the Jobrx address", () => {
    const file = gmailFilters(rules, "u-abc@in.jobrx.ai");
    expect(file).toMatch(/^<\?xml/);
    expect(file.match(/<entry>/g)).toHaveLength(3);
    expect(file.match(/name='forwardTo' value='u-abc@in.jobrx.ai'/g)).toHaveLength(3);
    expect(file).toContain("name='to' value='sam+jobs@gmail.com'");
    expect(file).toContain("name='from' value='inmail-hit-reply@linkedin.com'");
    expect(file).toContain("name='hasTheWord' value='&quot;paraform.com/lists&quot;'");
  });

  it("make one Sieve rule that keeps the mail and redirects a copy", () => {
    const script = sieveScript(rules, "u-abc@in.jobrx.ai");
    expect(script.split("\n")[0]).toBe('require ["copy", "body"];');
    expect(script).toContain("# rule:[Jobrx]");
    expect(script).toContain('address :is "to" "sam+jobs@gmail.com"');
    expect(script).toContain('address :is "from" "inmail-hit-reply@linkedin.com"');
    expect(script).toContain('body :contains "paraform.com/lists"');
    expect(script).toContain('redirect :copy "u-abc@in.jobrx.ai";');
  });
});
