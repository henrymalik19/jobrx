/** The {words} a LinkedIn note or message can use, each with what it's filled in with. */
export const PLACEHOLDERS = [
  { key: "first_name", about: "their first name" },
  { key: "role", about: "the job title" },
  { key: "company", about: "the company" },
  { key: "years", about: "your years of experience" },
  { key: "my_name", about: "your name" },
  { key: "days", about: "days since you applied" },
] as const;

/** A placeholder's name. */
export type PlaceholderKey = (typeof PLACEHOLDERS)[number]["key"];

const KNOWN = new Set<string>(PLACEHOLDERS.map((p) => p.key));

/** Whether a {word} is filled in. */
export const isPlaceholder = (key: string): key is PlaceholderKey => KNOWN.has(key);

/** Anything in braces, as a person might type a placeholder ("{first_name}", "{team}", "{first name}"). */
export const BRACES = /\{([^{}\n]*)\}/g;

/** A note or message split into plain text and {words}, each word marked known or not (for highlighting). */
export function placeholderParts(text: string): { text: string; key?: string; known?: boolean }[] {
  const parts: { text: string; key?: string; known?: boolean }[] = [];
  let at = 0;
  for (const m of text.matchAll(BRACES)) {
    if (m.index! > at) parts.push({ text: text.slice(at, m.index) });
    parts.push({ text: m[0], key: m[1], known: isPlaceholder(m[1]) });
    at = m.index! + m[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}

/** The {words} in a note or message that aren't placeholders (they'd go out as typed), once each. */
export function unknownPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(BRACES)].map((m) => m[1]).filter((k) => !isPlaceholder(k)))];
}
