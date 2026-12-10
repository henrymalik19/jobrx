import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { createServiceClient } from "@/server/db/service-client";
import { forwardingStatus } from "@/server/modules/inbound/inbound.service";
import { getApplicationEmail } from "@/server/modules/profile/application-email";
import { ago } from "@/shared/format";
import { serverEnv } from "@/shared/env";
import { CopyAddress, SendTestButton } from "./forwarding";
import { MailSetup } from "./mail-setup";
import { detectProvider, gmailFilters, mailRules, mailSeen, sieveScript } from "@/server/modules/inbound/mail-setup";

/**
 * Email tracking: the person's private forwarding address, how to forward their application email to it, and
 * whether it works (the test came back, the last email arrived, a Gmail confirmation waiting).
 */
export async function EmailTrackingSetting({ userId }: { userId: string }) {
  // The service client for this user's own forwarding address, mail and verification links only.
  const admin = createServiceClient(serverEnv());
  const [status, apply, seen] = await Promise.all([forwardingStatus(admin, userId), getApplicationEmail(admin, userId), mailSeen(admin, userId)]);
  const detected = await detectProvider(apply.email);
  const rules = mailRules(apply.email);
  const now = new Date();
  const working = !!status.testArrivedAt || !!status.lastReceivedAt;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Email tracking <Badge variant={working ? "secondary" : "outline"}>{working ? "Forwarding works" : "Not set up"}</Badge>
        </CardTitle>
        <CardDescription>
          Forward your application email to your own Jobrx address, and replies move your applications by themselves: receipts,
          rejections, interview invites, recruiters writing back. The apply runner reads security codes from it too. Jobrx only reads
          what you forward, never signs in to your mailbox, and forgets forwarded mail after 30 days.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium">Your forwarding address</p>
          <CopyAddress address={status.address} />
          <p className="text-xs text-muted-foreground">Private to you. Forward to it; don&apos;t put it on applications.</p>
        </div>

        <p className="text-sm">
          {apply.email ? (
            <>
              Application email: <span className="font-medium">{apply.email}</span>
              {apply.verified ? null : <> (not verified yet: <Link href="/app/profile" className="underline">verify it on Profile</Link>)</>}
            </>
          ) : (
            <>No application email yet: <Link href="/app/profile" className="underline">add it on Profile</Link>.</>
          )}
        </p>

        {status.gmail && (
          <div role="note" className="flex flex-col gap-1 rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
            <p className="font-medium">Gmail wants you to confirm forwarding{status.gmail.from ? ` from ${status.gmail.from}` : ""}</p>
            <p className="text-muted-foreground">
              {status.gmail.link ? (
                <>
                  <a href={status.gmail.link} target="_blank" rel="noreferrer noopener" className="underline">Confirm it in Gmail</a>
                  {status.gmail.code ? <>, or enter the code <span className="font-mono text-foreground">{status.gmail.code}</span> in Gmail&apos;s forwarding settings</> : null}.
                </>
              ) : status.gmail.code ? (
                <>Enter the code <span className="font-mono text-foreground">{status.gmail.code}</span> in Gmail&apos;s forwarding settings.</>
              ) : (
                "Open Gmail's forwarding settings to confirm it."
              )}
            </p>
          </div>
        )}

        <MailSetup
          detected={detected}
          rules={rules}
          address={status.address}
          gmailXml={gmailFilters(rules, status.address)}
          sieve={sieveScript(rules, status.address)}
          applicationEmail={apply.email}
        />

        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium">Check it works</p>
          <ul className="flex flex-col gap-0.5 text-sm" aria-label="What has arrived">
            {([["Application mail", seen.application], ["Recruiters on LinkedIn", seen.linkedin], ["Paraform lists", seen.paraform]] as const).map(([label, at]) => (
              <li key={label} className={at ? "" : "text-muted-foreground"}>
                {label}: {at ? `last arrived ${ago(at, now)}` : "none yet"}
              </li>
            ))}
          </ul>
          <SendTestButton disabled={!apply.verified} />
          <p className="text-sm text-muted-foreground">
            {status.testArrivedAt
              ? `The last test came back ${ago(status.testArrivedAt, now)}: forwarding works.`
              : status.lastReceivedAt
                ? `The last forwarded email arrived ${ago(status.lastReceivedAt, now)}.`
                : "Nothing forwarded yet. Once it's set up, send a test: it should come back within a minute."}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
