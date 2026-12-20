"use client";

import { Check, Copy, Download, ExternalLink } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import type { MailProvider, MailRule } from "@/server/modules/inbound/mail-setup";

const NAMES: Record<MailProvider, string> = {
  gmail: "Gmail",
  outlook: "Outlook / Microsoft 365",
  icloud: "iCloud",
  purelymail: "Purelymail",
  fastmail: "Fastmail",
  proton: "Proton",
  other: "Something else",
};

/** Copies text, saying Copied for a moment. */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={async () => {
        await navigator.clipboard.writeText(text).catch(() => undefined);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }}
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />} {copied ? "Copied" : label}
    </Button>
  );
}

/** Saves text as a file. */
function DownloadButton({ text, name, type, label }: { text: string; name: string; type: string; label: string }) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={() => {
        const url = URL.createObjectURL(new Blob([text], { type }));
        const a = Object.assign(document.createElement("a"), { href: url, download: name });
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }}
    >
      <Download aria-hidden /> {label}
    </Button>
  );
}

const OpenLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noreferrer noopener" className={buttonVariants({ size: "sm", variant: "outline" })}>
    <ExternalLink aria-hidden /> {children}
  </a>
);

const CONDITION: Record<MailRule["field"], string> = { to: "sent to", from: "from", body: "message has" };

/** The filters as rows: what each catches, and the condition to give a rule. */
function Rules({ rules }: { rules: MailRule[] }) {
  return (
    <ul className="divide-y rounded-md border text-sm" aria-label="Filters to add">
      {rules.map((r) => (
        <li key={r.label} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <span>{r.label}</span>
          <span className="text-xs text-muted-foreground">
            {CONDITION[r.field]} <code className="font-mono">{r.value}</code>
          </span>
        </li>
      ))}
    </ul>
  );
}

const Hint = ({ children }: { children: ReactNode }) => <p className="text-sm text-muted-foreground">{children}</p>;

/** Sieve: the script, and where it goes. */
function Sieve({ script, where, note }: { script: string; where: ReactNode; note?: ReactNode }) {
  return (
    <>
      <Hint>
        Paste this in {where}. A copy of what it catches goes to your Jobrx address; the mail stays in your inbox. If your script already
        starts with <code className="font-mono">require</code> lines, keep them together at the top.
      </Hint>
      <div className="flex flex-wrap gap-2">
        <CopyButton text={script} label="Copy script" />
        <DownloadButton text={script} name="jobrx.sieve" type="application/sieve" label="Download .sieve" />
      </div>
      <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs" aria-label="Sieve script">{script}</pre>
      {note && <Hint>{note}</Hint>}
    </>
  );
}

/**
 * Settings' filters step, for your mail provider (picked for you from your application email when Jobrx can tell):
 * a Gmail file to import, a Sieve script, or the rules to add by hand, each forwarding to your Jobrx address.
 */
export function MailSetup(props: { detected: MailProvider | null; rules: MailRule[]; address: string; gmailXml: string; sieve: string; applicationEmail: string | null }) {
  const { detected, rules, address, gmailXml, sieve, applicationEmail } = props;
  const [provider, setProvider] = useState<MailProvider>(detected ?? "gmail");
  const plain = !!applicationEmail && !applicationEmail.split("@")[0].includes("+");

  let steps: ReactNode;
  if (provider === "gmail") {
    steps = (
      <>
        <Hint>
          First, Settings, Forwarding and POP/IMAP, Add a forwarding address: your Jobrx address. Gmail&apos;s confirmation shows up on this
          card; leave forwarding itself off. Then Settings, Filters and blocked addresses, Import filters: choose the file, check them all, and
          Create filters.
        </Hint>
        <div className="flex flex-wrap gap-2">
          <DownloadButton text={gmailXml} name="jobrx-filters.xml" type="application/xml" label="Download Gmail filters" />
          <OpenLink href="https://mail.google.com/mail/u/0/#settings/fwdandpop">Open Gmail forwarding</OpenLink>
        </div>
        <Rules rules={rules} />
      </>
    );
  } else if (provider === "outlook") {
    steps = (
      <>
        <Hint>Outlook can&apos;t import rules: add one per row. Settings, Mail, Rules, Add new rule, with the condition below, then Forward to your Jobrx address.</Hint>
        <div className="flex flex-wrap gap-2">
          <OpenLink href="https://outlook.live.com/mail/0/options/mail/rules">Open Outlook rules</OpenLink>
        </div>
        <Rules rules={rules} />
        <Hint>A work or school account often can&apos;t forward outside the company: use a personal address then.</Hint>
      </>
    );
  } else if (provider === "icloud") {
    steps = (
      <>
        <Hint>On icloud.com: Mail, Settings, Rules, Add a rule, with the condition below, then Forward to your Jobrx address. One per row.</Hint>
        <Rules rules={rules.filter((r) => r.field !== "body")} />
        <Hint>iCloud&apos;s rules can&apos;t look inside a message, so forward a recruiter&apos;s Paraform list email to your Jobrx address yourself.</Hint>
      </>
    );
  } else if (provider === "purelymail") {
    // One way for everyone: Sieve takes a second require line right after the first, and an empty box has a line 1 too.
    steps = (
      <>
        <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm">
          <li>
            In Purelymail&apos;s webmail, open Settings, then Filters. Open the <span className="font-medium">Filter set actions</span> menu (⋯ above
            your filters) and choose <span className="font-medium">Edit filter set</span>.
          </li>
          <li>Click at the end of the first line, press Enter, paste the rule, and Save.</li>
        </ol>
        <div className="flex flex-wrap gap-2">
          <CopyButton text={sieve} label="Copy rule" />
          <OpenLink href="https://inbox.purelymail.com/?_task=settings&_action=plugin.managesieve">Open Purelymail filters</OpenLink>
        </div>
        <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs" aria-label="Sieve script">{sieve}</pre>
        <Hint>A copy of what it catches goes to your Jobrx address; the mail stays in your inbox.</Hint>
      </>
    );
  } else if (provider === "fastmail") {
    steps = <Sieve script={sieve} where={<>Fastmail: Settings, Filters and rules, Edit custom Sieve code</>} />;
  } else if (provider === "proton") {
    steps = <Sieve script={sieve} where={<>Proton: Settings, Filters, Add Sieve filter</>} note="Proton forwards only on paid plans." />;
  } else {
    steps = (
      <>
        <Hint>Look in your mail settings for one of these, best first: Sieve filters (paste the script), rules or filters that can forward (add one per row), or forwarding all mail from a mailbox just for job hunting.</Hint>
        <div className="flex flex-wrap gap-2">
          <CopyButton text={sieve} label="Copy Sieve script" />
        </div>
        <Rules rules={rules} />
      </>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <p className="text-sm font-medium">Your mail provider</p>
        <p className="text-sm text-muted-foreground">
          {detected && applicationEmail
            ? <>{applicationEmail} looks like {NAMES[detected]}. Not right? Pick yours.</>
            : "Pick yours for its steps."}
        </p>
        <div role="radiogroup" aria-label="Mail provider" className="flex flex-wrap gap-1.5">
          {(Object.keys(NAMES) as MailProvider[]).map((p) => (
            <Button
              key={p}
              type="button"
              size="sm"
              variant={provider === p ? "default" : "outline"}
              role="radio"
              aria-checked={provider === p}
              onClick={() => setProvider(p)}
            >
              {NAMES[p]}
            </Button>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-2" aria-label={`Steps for ${NAMES[provider]}`}>
        <p className="text-sm font-medium">Add the filters</p>
        {steps}
        {plain && provider !== "other" && (
          <p className="text-xs text-muted-foreground">
            Your application email has no +jobs, so the first filter forwards everything sent to it: fine for a mailbox just for job hunting.
            Otherwise put a +jobs address on Profile.
          </p>
        )}
        <p className="text-xs text-muted-foreground">Forwarding to {address}.</p>
      </div>
    </div>
  );
}
