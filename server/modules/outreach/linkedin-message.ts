// A recruiter's LinkedIn message, as LinkedIn's email about it carries it. Pure, so it's tested on saved emails.
import type { MailText } from "@/server/modules/tracking/classify";
import { unforwarded } from "@/server/modules/tracking/classify";

/** LinkedIn sends a recruiter's InMail from this address, under the recruiter's name. */
const INMAIL_SENDER = /^inmail-hit-reply@linkedin\.com$/i;
const URL_RE = /https?:\/\/[^\s<>"\]\[)]+/g;
const THREAD_RE = /https?:\/\/(?:www\.)?linkedin\.com\/(?:comm\/)?messaging\/thread\/([^\s/?<>"\]]+)/i;
// Where LinkedIn's own text starts after the message.
const FOOTER = /^\s*(this email was intended for|view message\b|-{8,}|\*?notice:?\*?|you are receiving linkedin)/im;
const GREETING = /^\s*(hi|hey|hello|dear|good (morning|afternoon|evening)|greetings)\b/im;

/** Whether an email is LinkedIn's copy of a recruiter's InMail (also when you forwarded it to Jobrx). */
export const isInmail = (mail: MailText) => INMAIL_SENDER.test(unforwarded(mail).fromAddress.trim());

/** A recruiter's LinkedIn message: who wrote, what they said, and where to answer. */
export type LinkedInMessage = {
  person: string;
  subject: string;
  /** The message itself, without LinkedIn's header and footer. */
  text: string;
  /** The conversation on LinkedIn, to reply there. */
  threadUrl: string | null;
  /** Links in the message other than LinkedIn's own (a posting, a calendar). */
  links: string[];
};

/** Reads a recruiter's message from LinkedIn's email about it; null for any other email. */
export function readInmail(original: MailText): LinkedInMessage | null {
  if (!isInmail(original)) return null;
  const mail = unforwarded(original);
  const raw = mail.text.replace(/\r\n/g, "\n").replace(/[͏​-‍⁠﻿]/g, "");
  const thread = THREAD_RE.exec(raw);
  const start = raw.search(GREETING);
  let body = start >= 0 ? raw.slice(start) : raw;
  const end = body.search(FOOTER);
  if (end > 0) body = body.slice(0, end);
  const text = body
    .split("\n")
    // A forwarded copy puts each link on a line of its own in angle brackets.
    .filter((line) => !/^\s*<https?:\/\/[^>]+>\s*$/.test(line) && !/^\s*\[image:[^\]]*\]\s*$/i.test(line))
    .join("\n")
    .replace(/\[\s*\n\s*(https?:)/g, "[$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const links = [...new Set((text.match(URL_RE) ?? []).map((u) => u.replace(/[.,;]+$/, "")))].filter((u) => !/linkedin\.com/i.test(u));
  return {
    person: mail.fromName.replace(/\s+via linkedin$/i, "").trim() || "A recruiter",
    subject: mail.subject.trim(),
    text: text.slice(0, 6000),
    threadUrl: thread ? `https://www.linkedin.com/messaging/thread/${thread[1]}/` : null,
    links,
  };
}

/** A job posting on a board Jobrx reads, from its URL. */
export type PostingRef = { ats: "greenhouse" | "lever" | "ashby"; board_token: string; external_id: string };

/**
 * The board job a posting URL points at: job-boards.greenhouse.io/acme/jobs/123 (or a careers page with
 * ?gh_jid=123 and a token), jobs.lever.co/acme/<id>, jobs.ashbyhq.com/acme/<id>. Null for any other URL.
 */
export function postingRef(link: string): PostingRef | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);
  if (/(^|\.)greenhouse\.io$/.test(host)) {
    const token = url.searchParams.get("for") ?? parts[0];
    const id = url.searchParams.get("gh_jid") ?? url.searchParams.get("token") ?? (parts[1] === "jobs" ? parts[2] : null);
    return token && id && /^\d+$/.test(id) ? { ats: "greenhouse", board_token: token, external_id: id } : null;
  }
  if (host === "jobs.lever.co" && parts.length >= 2) return { ats: "lever", board_token: parts[0], external_id: parts[1] };
  if (host === "jobs.ashbyhq.com" && parts.length >= 2) return { ats: "ashby", board_token: parts[0], external_id: parts[1] };
  return null;
}

/** The link in a message that's most likely its job posting: a board Jobrx reads, else a careers or jobs page. */
export function postingLink(links: string[]): string | null {
  return links.find((l) => postingRef(l)) ?? links.find((l) => /myworkdayjobs|\/jobs?\/|\/careers?\/|\/positions?\/|\/openings?\//i.test(l)) ?? null;
}

/** A LinkedIn people search for someone with a title at a company. */
export function peopleSearchUrl(company: string, title: string): string {
  return `https://www.linkedin.com/search/results/people/?${new URLSearchParams({ keywords: `${title} ${company}`.trim() })}`;
}
