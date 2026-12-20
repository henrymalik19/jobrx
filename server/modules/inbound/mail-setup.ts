// Setting up forwarding, made for the person's mail provider: which provider their application email is on (by
// its domain, else by its domain's mail servers), and the filters that forward what Jobrx reads to their Jobrx
// address: their application mail, recruiters' LinkedIn messages and Paraform lists (those come to their plain
// address). Gmail takes them as a file to import, Sieve providers as a script; the rest are shown as rules.
import { Resolver, resolveMx } from "node:dns/promises";
import type { Db } from "@/server/db/types";
import { getParaformLists } from "@/server/modules/discovery/paraform-lists";

/** The providers the setup card has steps for. */
export const MAIL_PROVIDERS = ["gmail", "outlook", "icloud", "purelymail", "fastmail", "proton", "other"] as const;
/** One of {@link MAIL_PROVIDERS}. */
export type MailProvider = (typeof MAIL_PROVIDERS)[number];

/** Email domains that are one provider's. */
const BY_DOMAIN: Record<string, MailProvider> = {
  "gmail.com": "gmail", "googlemail.com": "gmail",
  "outlook.com": "outlook", "hotmail.com": "outlook", "live.com": "outlook", "msn.com": "outlook",
  "icloud.com": "icloud", "me.com": "icloud", "mac.com": "icloud",
  "purelymail.com": "purelymail",
  "fastmail.com": "fastmail", "fastmail.fm": "fastmail",
  "proton.me": "proton", "protonmail.com": "proton", "pm.me": "proton",
};

/** Mail servers (MX hosts) that are one provider's, for an address on your own domain. */
const BY_MX: [RegExp, MailProvider][] = [
  [/(^|\.)(google|googlemail)\.com$/i, "gmail"],
  [/(^|\.)outlook\.com$/i, "outlook"],
  [/(^|\.)icloud\.com$/i, "icloud"],
  [/(^|\.)purelymail\.com$/i, "purelymail"],
  [/(^|\.)messagingengine\.com$/i, "fastmail"],
  [/(^|\.)(protonmail\.ch|proton\.me)$/i, "proton"],
];

/** The provider for a list of MX hosts, or null. */
export function providerByMx(hosts: string[]): MailProvider | null {
  for (const host of hosts) {
    const name = host.replace(/\.$/, "");
    const hit = BY_MX.find(([re]) => re.test(name));
    if (hit) return hit[1];
  }
  return null;
}

/**
 * The provider an email address is on: known by its domain, else looked up from the domain's mail servers (a
 * couple of seconds at most). Null when it can't tell.
 */
export async function detectProvider(email: string | null, lookupMx: (domain: string) => Promise<string[]> = defaultMx): Promise<MailProvider | null> {
  const domain = email?.split("@")[1]?.toLowerCase().trim();
  if (!domain) return null;
  if (BY_DOMAIN[domain]) return BY_DOMAIN[domain];
  const hosts = await Promise.race([
    lookupMx(domain).catch(() => [] as string[]),
    new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 2000)),
  ]);
  return providerByMx(hosts);
}

/** Public resolvers, for when the machine's own DNS has no answer (a home network's DNS can hide MX records). */
const publicDns = new Resolver({ timeout: 1500, tries: 1 });
publicDns.setServers(["1.1.1.1", "8.8.8.8"]);

const defaultMx = async (domain: string) => {
  const records = await resolveMx(domain).catch(() => []);
  const found = records.length ? records : await publicDns.resolveMx(domain).catch(() => []);
  return found.sort((a, b) => a.priority - b.priority).map((r) => r.exchange);
};

/** The LinkedIn address recruiters' messages (InMail) come from. */
export const INMAIL_FROM = "inmail-hit-reply@linkedin.com";
/** What a recruiter's Paraform list email always has in it. */
export const PARAFORM_LINK = "paraform.com/lists";

/** One filter: what it catches, in words and as the condition a rule takes. */
export type MailRule = { label: string; field: "to" | "from" | "body"; value: string };

/** The filters to forward: mail to your application email (when you have one), recruiters on LinkedIn, Paraform lists. */
export function mailRules(applicationEmail: string | null): MailRule[] {
  return [
    ...(applicationEmail ? [{ label: "Your application mail", field: "to" as const, value: applicationEmail }] : []),
    { label: "Recruiters on LinkedIn", field: "from", value: INMAIL_FROM },
    { label: "Recruiters' Paraform lists", field: "body", value: PARAFORM_LINK },
  ];
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&apos;").replace(/"/g, "&quot;");

/**
 * The filters as a Gmail import file (Settings, Filters and blocked addresses, Import filters), each forwarding
 * to your Jobrx address. Gmail takes them once forwarding to that address is confirmed.
 */
export function gmailFilters(rules: MailRule[], forwardTo: string): string {
  const prop = (name: string, value: string) => `    <apps:property name='${name}' value='${xml(value)}'/>`;
  const entries = rules.map((r) =>
    [
      "  <entry>",
      "    <category term='filter'></category>",
      `    <title>${xml(`Jobrx: ${r.label}`)}</title>`,
      "    <content></content>",
      r.field === "body" ? prop("hasTheWord", `"${r.value}"`) : prop(r.field, r.value),
      prop("forwardTo", forwardTo),
      prop("sizeOperator", "s_sl"),
      prop("sizeUnit", "s_smb"),
      "  </entry>",
    ].join("\n"),
  );
  return [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<feed xmlns='http://www.w3.org/2005/Atom' xmlns:apps='http://schemas.google.com/apps/2006'>",
    "  <title>Mail Filters</title>",
    ...entries,
    "</feed>",
    "",
  ].join("\n");
}

const sieveString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** The filters as one Sieve rule: a copy of what they catch goes to your Jobrx address, and it stays in your inbox. */
export function sieveScript(rules: MailRule[], forwardTo: string): string {
  const tests = rules.map((r) =>
    r.field === "body" ? `body :contains ${sieveString(r.value)}` : `address :is ${sieveString(r.field)} ${sieveString(r.value)}`,
  );
  return [
    `require ["copy", "body"];`,
    "",
    // Roundcube (Purelymail's webmail) lists a rule by this line's name.
    "# rule:[Jobrx]",
    `if anyof (${tests.join(",\n          ")}) {`,
    `  redirect :copy ${sieveString(forwardTo)};`,
    "}",
    "",
  ].join("\n");
}

/** When each kind of mail the filters forward last reached Jobrx (null: not yet). */
export type MailSeen = { application: string | null; linkedin: string | null; paraform: string | null };

/** When your application mail, a recruiter's LinkedIn message and a Paraform list last reached Jobrx. */
export async function mailSeen(db: Db, userId: string): Promise<MailSeen> {
  const latest = (rows: { at: string | null }[] | null) => rows?.[0]?.at ?? null;
  const [application, inmail, message, lists] = await Promise.all([
    db.from("emails").select("at:received_at").eq("user_id", userId).not("from_addr", "ilike", `%${INMAIL_FROM}%`).order("received_at", { ascending: false }).limit(1),
    db.from("emails").select("at:received_at").eq("user_id", userId).ilike("from_addr", `%${INMAIL_FROM}%`).order("received_at", { ascending: false }).limit(1),
    db.from("outreach").select("at:created_at").eq("user_id", userId).eq("kind", "recruiter_message").order("created_at", { ascending: false }).limit(1),
    getParaformLists(db, userId).catch(() => []),
  ]);
  const linkedin = [latest(inmail.data), latest(message.data)].filter((x): x is string => !!x).sort().at(-1) ?? null;
  return { application: latest(application.data), linkedin, paraform: lists[0]?.found_at ?? null };
}
