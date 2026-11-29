import { ArrowDown, ArrowUp } from "lucide-react";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { ownerContext } from "@/server/auth/require-owner";
import {
  EMPLOYMENT_TYPES,
  PROFICIENCIES,
  employmentRange,
  getProfile,
  skillYears,
  type Employment,
  type ProfileData,
  type UserSkill,
} from "@/server/modules/profile/profile.service";
import { cn } from "@/shared/cn";
import { paginate, parsePage } from "@/shared/paginate";
import { ActionForm } from "../../_components/action-form";
import { cardsOnPhone, Pager } from "../../_components/data-table";
import {
  addCertificationAction,
  addEducationAction,
  removeItemAction,
  saveAuthorizationAction,
  saveEmploymentAction,
  saveProfileAction,
} from "./actions";
import { SkillCleanup } from "./skill-cleanup";
import { ApplicationEmailStatus } from "./application-email";
import { listSavedAnswers, type SavedAnswer } from "@/server/modules/questions/saved-answers";
import { SavedAnswersList } from "./saved-answers-list";
import { SkillRow } from "./skill-row";
import { SkillsPicker } from "./skills-picker";
import { EndMonth } from "./end-month";
import { scrollingTable } from "../../_components/data-table";
import { CLEARANCE_LEVELS } from "@/shared/clearance";
import { FormSkeleton } from "../../_components/skeletons";
import { SectionPicker } from "../../_components/section-picker";
import { FoldSummary } from "../../_components/fold-summary";
import { InfoTip } from "../../_components/info-tip";
import { SkillBox } from "./skill-box";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const TABS = [
  ["basics", "Basics"],
  ["experience", "Experience"],
  ["skills", "Skills"],
  ["answers", "Saved answers"],
] as const;
type Tab = (typeof TABS)[number][0];

/** What a job has on it, for its folded line: only what's there, or what to add when it has nothing. */
function jobContents(responsibilities: number, skills: number): string {
  if (!responsibilities && !skills) return "Add what you did there";
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return [responsibilities && plural(responsibilities, "responsibility").replace(/responsibilitys$/, "responsibilities"), skills && plural(skills, "skill")]
    .filter(Boolean)
    .join(" · ");
}

/** A labelled input. */
function Field({ label, name, children, className }: { label: string; name: string; children?: ReactNode; className?: string }) {
  return (
    <div className={`flex flex-col gap-1.5 ${className ?? ""}`}>
      <Label htmlFor={name}>{label}</Label>
      {children}
    </div>
  );
}

/** A group of fields inside a long form: its title and what it's for on the left, the fields on the right. */
function FieldGroup({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <fieldset className="grid gap-3 border-t pt-5 first-of-type:border-t-0 first-of-type:pt-0 md:grid-cols-[13rem_minmax(0,1fr)] md:gap-6">
      <div>
        <legend className="text-sm font-medium">{title}</legend>
        <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-3">{children}</div>
    </fieldset>
  );
}

const yesNo = (v: boolean | null | undefined) => (v == null ? "" : v ? "yes" : "no");

function YesNoSelect({ name, value, allowBlank = true }: { name: string; value: boolean | null | undefined; allowBlank?: boolean }) {
  return (
    <NativeSelect id={name} name={name} defaultValue={yesNo(value)}>
      {allowBlank && <NativeSelectOption value="">Not set</NativeSelectOption>}
      <NativeSelectOption value="yes">Yes</NativeSelectOption>
      <NativeSelectOption value="no">No</NativeSelectOption>
    </NativeSelect>
  );
}

function RemoveButton({ kind, id, label = "Remove" }: { kind: string; id: string; label?: string }) {
  return (
    <form action={removeItemAction}>
      <input type="hidden" name="kind" value={kind} />
      <input type="hidden" name="id" value={id} />
      <Button type="submit" variant="ghost" size="xs">{label}</Button>
    </form>
  );
}

const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-3";

function EmploymentForm({ job, skillNames }: { job?: Employment; skillNames: string[] }) {
  return (
    <ActionForm action={saveEmploymentAction} submitLabel={job ? "Save job" : "Add job"}>
      {job && <input type="hidden" name="id" value={job.id} />}
      <div className={grid}>
        <Field label="Employer" name="employer"><Input id="employer" name="employer" defaultValue={job?.employer} required /></Field>
        <Field label="Title" name="title"><Input id="title" name="title" defaultValue={job?.title} required /></Field>
        <Field label="Location" name="location"><Input id="location" name="location" defaultValue={job?.location ?? ""} placeholder="Remote, or Austin, TX" /></Field>
        <Field label="Start month" name="start_date"><Input id="start_date" name="start_date" type="month" defaultValue={job?.start_date.slice(0, 7)} required /></Field>
        <EndMonth end={job?.end_date?.slice(0, 7) ?? ""} current={job?.is_current ?? false} />
        <Field label="Type" name="employment_type">
          <NativeSelect id="employment_type" name="employment_type" defaultValue={job?.employment_type ?? ""}>
            <NativeSelectOption value="">Not set</NativeSelectOption>
            {EMPLOYMENT_TYPES.map((t) => <NativeSelectOption key={t} value={t}>{t.replace("_", " ")}</NativeSelectOption>)}
          </NativeSelect>
        </Field>
      </div>
      <Field label="One-line scope (optional)" name="description">
        <Input id="description" name="description" defaultValue={job?.description ?? ""} placeholder="Led the platform team of 6" />
      </Field>
      <Field label="Responsibilities and results (one per line)" name="responsibilities">
        <Textarea id="responsibilities" name="responsibilities" rows={Math.max(3, (job?.responsibilities.length ?? 0) + 1)} defaultValue={job?.responsibilities.map((r) => r.text).join("\n")} />
      </Field>
      <Field label="Skills used here" name="skills">
        <SkillsPicker id="skills" name="skills" initial={job?.skills ?? []} known={skillNames} />
      </Field>
    </ActionForm>
  );
}

const SORTS = ["name", "years", "proficiency"] as const;
type Sort = (typeof SORTS)[number];
const PROFICIENCY_RANK: Record<string, number> = { expert: 4, advanced: 3, working: 2, familiar: 1 };

/** Sortable column header: sorts by this column, flipping direction when it already does. */
function SortHeader(props: { label: string; col: Sort; sort: Sort; dir: "asc" | "desc"; q: string; className?: string }) {
  const { label, col, sort, dir, q, className } = props;
  const active = sort === col;
  const next = active && dir === "asc" ? "desc" : "asc";
  const qs = new URLSearchParams({ tab: "skills", sort: col, dir: next, ...(q ? { q } : {}) });
  return (
    <TableHead className={className}>
      <Link href={`/app/profile?${qs}`} className="inline-flex items-center gap-1 hover:text-foreground">
        {label}
        {active && (dir === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
      </Link>
    </TableHead>
  );
}


/** Saved answers tab: what you've answered once and every form reuses, to check, change or delete. */
function SavedAnswersTab({ answers }: { answers: SavedAnswer[] }) {
  return (
    <Card className="md:min-h-[20rem] md:flex-1">
      <CardHeader>
        <CardTitle>Saved answers ({answers.length})</CardTitle>
        <CardDescription className="flex items-center gap-1.5">
          Answered once, filled in on every form that asks.
          <InfoTip label="About saved answers">
            Questions asked the same way on every form (a background check, how you heard about a job): answered once under Needs
            your answer, then filled in for you. Change one here and the next form uses it; delete one and forms ask you again.
          </InfoTip>
        </CardDescription>
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col">
        {answers.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing saved yet. Short answers you give under Needs your answer show up here.</p>
        ) : (
          <SavedAnswersList answers={answers} />
        )}
      </CardContent>
    </Card>
  );
}

/** Skills tab: Claude cleanup, then a searchable, sortable, paged table. */
function SkillsTab({ data, params }: { data: ProfileData; params: Record<string, string | string[] | undefined> }) {
  const years = skillYears(data, new Date());
  const q = one(params.q).trim();
  const sort: Sort = (SORTS as readonly string[]).includes(one(params.sort)) ? (one(params.sort) as Sort) : "name";
  const dir = one(params.dir) === "desc" ? "desc" : "asc";
  const matches = data.skills.filter((s) => !q || s.name.toLowerCase().includes(q.toLowerCase()));
  const key = (s: UserSkill): number | string =>
    sort === "years"
      ? Number(s.years_override ?? years.get(s.normalized) ?? -1)
      : sort === "proficiency"
        ? (PROFICIENCY_RANK[s.proficiency ?? ""] ?? 0)
        : s.name.toLowerCase();
  const sorted = [...matches].sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    const c = typeof x === "string" ? x.localeCompare(String(y)) : x - Number(y);
    return (dir === "asc" ? c : -c) || a.name.localeCompare(b.name);
  });
  const page = paginate(sorted, parsePage(params.page), 25);
  const keep: Record<string, string> = { tab: "skills", ...(q ? { q } : {}), ...(sort !== "name" ? { sort } : {}), ...(dir !== "asc" ? { dir } : {}) };

  return (
    <>
      <Card className={scrollingTable.card}>
        <CardHeader>
          <CardTitle>Skills ({data.skills.length})</CardTitle>
          <CardDescription className="flex items-center gap-1.5">
            Years come from your jobs; change one only to correct it.
            <InfoTip label="About skills">
              Years come from the jobs that used each skill; type a number only to correct it. Changes save as you make them. Find
              duplicates has Claude spot the same skill under two names (which splits your years) and entries that aren&apos;t skills.
            </InfoTip>
          </CardDescription>
        </CardHeader>
        <CardContent className={cn(scrollingTable.content, "gap-4")}>
          <SkillBox q={q} />
          <SkillCleanup />
          {page.total === 0 ? (
            <p className="text-sm text-muted-foreground">{q ? `No skills match “${q}”.` : "No skills yet."}</p>
          ) : (
            <>
              <Table className={cardsOnPhone.table} containerClassName={scrollingTable.container}>
                <TableHeader className={scrollingTable.header}>
                  <TableRow>
                    <SortHeader label="Skill" col="name" sort={sort} dir={dir} q={q} />
                    <SortHeader label="Years" col="years" sort={sort} dir={dir} q={q} className="text-right" />
                    <SortHeader label="Proficiency" col="proficiency" sort={sort} dir={dir} q={q} />
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {page.items.map((s) => (
                    <SkillRow
                      key={s.skill_id}
                      s={{ skill_id: s.skill_id, name: s.name, years_override: s.years_override == null ? null : Number(s.years_override), proficiency: s.proficiency }}
                      years={years.get(s.normalized)}
                      proficiencies={PROFICIENCIES}
                    />
                  ))}
                </TableBody>
              </Table>
              <Pager page={page} basePath="/app/profile" params={keep} />
            </>
          )}
        </CardContent>
      </Card>
    </>
  );
}

async function Profile({ searchParams }: { searchParams: SearchParams }) {
  const { db, owner } = await ownerContext();
  const [data, params, saved] = await Promise.all([getProfile(db, owner.id), searchParams, listSavedAnswers(db, owner.id)]);
  const { profile: p } = data;
  const tab: Tab = (TABS.map((t) => t[0]) as string[]).includes(one(params.tab)) ? (one(params.tab) as Tab) : "basics";
  const skillNames = data.skills.map((s) => s.name).sort((a, b) => a.localeCompare(b));
  const missingEnd = data.employment.filter((j) => !j.is_current && !j.end_date);

  return (
    <>
      {/* A phone has a list to pick from; the tabs would run off its screen. */}
      <SectionPicker
        sections={TABS.map(([id, label]) => ({ href: id === "basics" ? "/app/profile" : `/app/profile?tab=${id}`, label, count: id === "skills" ? data.skills.length : undefined }))}
        current={tab === "basics" ? "/app/profile" : `/app/profile?tab=${tab}`}
        label="Profile sections"
        className="md:hidden"
      />
      <nav className="flex w-fit max-w-full shrink-0 gap-1 overflow-x-auto rounded-lg bg-muted p-1 max-md:hidden" aria-label="Profile sections">
        {TABS.map(([id, label]) => (
          <Link
            key={id}
            href={id === "basics" ? "/app/profile" : `/app/profile?tab=${id}`}
            aria-current={tab === id ? "page" : undefined}
            className={cn(
              "shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground",
              tab === id && "bg-background text-foreground shadow-sm",
            )}
          >
            {label}
            {id === "skills" && <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{data.skills.length}</span>}
            {id === "answers" && <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{saved.length}</span>}
          </Link>
        ))}
      </nav>

      {/* Below the tabs, the tab's content scrolls (wide screens), so the header and tabs stay put. */}
      <div
        className={cn(
          "flex flex-col gap-6 md:min-h-0 md:flex-1 md:overflow-y-auto",
          // Long tabs keep each card whole and scroll; Skills and Saved answers fill the space and scroll inside.
          (tab === "basics" || tab === "experience") && "*:shrink-0",
        )}
      >

      {tab === "basics" && (
        <>
      {/* Not clipped on a phone, so its Save can stay at the bottom of the screen. */}
      <Card className="max-md:overflow-visible">
        <CardHeader>
          <CardTitle>Contact and summary</CardTitle>
          <CardDescription>Used to fill in application forms and at the top of your resume.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <Suspense fallback={null}>
            <ApplicationEmailStatus userId={owner.id} signInEmail={owner.email} />
          </Suspense>
          <ActionForm action={saveProfileAction} submitLabel="Save profile" className="gap-5" stickySubmit>
            <FieldGroup title="Name" hint="As it goes on applications.">
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="First name" name="first_name"><Input id="first_name" name="first_name" defaultValue={p.first_name ?? ""} /></Field>
                <Field label="Last name" name="last_name"><Input id="last_name" name="last_name" defaultValue={p.last_name ?? ""} /></Field>
                <Field label="Preferred name" name="preferred_name"><Input id="preferred_name" name="preferred_name" defaultValue={p.preferred_name ?? ""} placeholder="Optional" /></Field>
              </div>
            </FieldGroup>
            <FieldGroup title="Contact" hint="Where employers reach you. The application email can differ from the one you sign in with; it's used once verified.">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Application email" name="email"><Input id="email" name="email" type="email" defaultValue={p.email ?? ""} /></Field>
                <Field label="Phone" name="phone"><Input id="phone" name="phone" type="tel" defaultValue={p.phone ?? ""} /></Field>
              </div>
            </FieldGroup>
            <FieldGroup title="Location" hint="Answers &quot;where are you based?&quot; and fits the right work authorization.">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-[2fr_1fr_1fr_1fr]">
                <Field label="City" name="city" className="col-span-2 sm:col-span-1"><Input id="city" name="city" defaultValue={p.city ?? ""} /></Field>
                <Field label="State" name="state"><Input id="state" name="state" defaultValue={p.state ?? ""} maxLength={2} placeholder="e.g. TX" /></Field>
                <Field label="Country" name="country"><Input id="country" name="country" defaultValue={p.country} maxLength={2} placeholder="e.g. US" /></Field>
                <Field label="Postal code" name="postal_code" className="col-span-2 sm:col-span-1"><Input id="postal_code" name="postal_code" defaultValue={p.postal_code ?? ""} /></Field>
              </div>
            </FieldGroup>
            <FieldGroup title="Links" hint="Full addresses, starting with https://.">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="LinkedIn" name="linkedin_url" className="sm:col-span-2"><Input id="linkedin_url" name="linkedin_url" type="url" defaultValue={p.linkedin_url ?? ""} placeholder="https://linkedin.com/in/…" /></Field>
                <Field label="GitHub" name="github_url"><Input id="github_url" name="github_url" type="url" defaultValue={p.github_url ?? ""} placeholder="Optional" /></Field>
                <Field label="Website" name="website_url"><Input id="website_url" name="website_url" type="url" defaultValue={p.website_url ?? ""} placeholder="Optional" /></Field>
              </div>
            </FieldGroup>
            <FieldGroup title="For applications" hint="Asked on many forms; the summary also tops your resume.">
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Headline" name="headline"><Input id="headline" name="headline" defaultValue={p.headline ?? ""} placeholder="Staff Software Engineer" /></Field>
                <Field label="Notice period" name="notice_period"><Input id="notice_period" name="notice_period" defaultValue={p.notice_period ?? ""} placeholder="2 weeks" /></Field>
                <Field label="US security clearance" name="security_clearance">
                  <NativeSelect id="security_clearance" name="security_clearance" defaultValue={p.security_clearance ?? ""} className="w-full">
                    <NativeSelectOption value="">Not set</NativeSelectOption>
                    {Object.entries(CLEARANCE_LEVELS).map(([value, label]) => (
                      <NativeSelectOption key={value} value={value}>{value === "none" ? "None" : `Active: ${label}`}</NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
              </div>
              <Field label="Summary" name="summary"><Textarea id="summary" name="summary" rows={4} defaultValue={p.summary ?? ""} placeholder="A few lines at the top of your resume." /></Field>
            </FieldGroup>
          </ActionForm>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Work authorization</CardTitle>
          <CardDescription className="flex items-center gap-1.5">
            Where you can work, one country a row.
            <InfoTip label="About work authorization">
              One row per country. Questions are answered for the posting&apos;s country; a country without a row goes to Needs you.
            </InfoTip>
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {data.workAuthorizations.length > 0 && (
            <Table className={cardsOnPhone.table}>
              <TableHeader>
                <TableRow><TableHead>Country</TableHead><TableHead>Can work there</TableHead><TableHead>Needs sponsorship</TableHead><TableHead>Status</TableHead><TableHead /></TableRow>
              </TableHeader>
              <TableBody>
                {data.workAuthorizations.map((a) => (
                  <TableRow key={a.id}>
                    <TableCell className={cn("font-medium", cardsOnPhone.first)}>{a.country}</TableCell>
                    <TableCell data-label="Can work there">{a.authorized ? "Yes" : "No"}</TableCell>
                    <TableCell data-label="Needs sponsorship">{a.requires_sponsorship ? "Yes" : "No"}</TableCell>
                    <TableCell data-label="Status" className="text-muted-foreground">{a.status ?? "—"}</TableCell>
                    <TableCell className="text-right"><RemoveButton kind="work_authorizations" id={a.id} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <details className="group rounded-lg border border-dashed p-4" open={data.workAuthorizations.length === 0}>
            <FoldSummary className="font-medium">Add a country</FoldSummary>
            <ActionForm action={saveAuthorizationAction} submitLabel="Save country" className="mt-4">
              <div className="grid gap-3 sm:grid-cols-4">
                <Field label="Country (code)" name="country"><Input id="country" name="country" maxLength={2} placeholder="e.g. US" required /></Field>
                <Field label="Can work there" name="authorized"><YesNoSelect name="authorized" value={true} allowBlank={false} /></Field>
                <Field label="Needs sponsorship" name="requires_sponsorship"><YesNoSelect name="requires_sponsorship" value={false} allowBlank={false} /></Field>
                <Field label="Status (optional)" name="status"><Input id="status" name="status" placeholder="e.g. US citizen" /></Field>
              </div>
              <p className="text-xs text-muted-foreground">A country you already have is replaced.</p>
            </ActionForm>
          </details>
        </CardContent>
      </Card>

        </>
      )}

      {tab === "experience" && (
        <>
      {/* Not clipped: a job's skill suggestions can hang below the card. */}
      <Card className="overflow-visible">
        <CardHeader>
          <CardTitle>Employment</CardTitle>
          <CardDescription className="flex items-center gap-1.5">
            Newest first. Resumes reword these but never add to them.
            <InfoTip label="About employment">
              Newest first. Tailored resumes may reorder and reword these, never add to them. Years with a skill come from the
              dates of the jobs that used it.
            </InfoTip>
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {missingEnd.length > 0 && (
            <p className="text-sm text-destructive">
              Set the end month for: {missingEnd.map((j) => j.employer).join(", ")}.
            </p>
          )}
          {data.employment.map((job) => (
            <details key={job.id} className="group rounded-lg border p-4">
              <FoldSummary>
                <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-medium">{job.title}</span>
                  <span>{job.employer}</span>
                  <span className="text-sm text-muted-foreground">{employmentRange(job)}</span>
                  <span className={cn("text-sm", job.responsibilities.length || job.skills.length ? "text-muted-foreground" : "text-warning")}>
                    {jobContents(job.responsibilities.length, job.skills.length)}
                  </span>
                </span>
              </FoldSummary>
              <div className="mt-4 flex flex-col gap-3">
                <EmploymentForm job={job} skillNames={skillNames} />
                <div><RemoveButton kind="employments" id={job.id} label="Delete this job" /></div>
              </div>
            </details>
          ))}
          <details className="group rounded-lg border border-dashed p-4">
            <FoldSummary className="font-medium">Add a job</FoldSummary>
            <div className="mt-4"><EmploymentForm skillNames={skillNames} /></div>
          </details>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Education</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-4">
          {data.education.map((e) => (
            <div key={e.id} className="flex flex-wrap items-baseline gap-x-3">
              <span className="font-medium">{[e.degree, e.field_of_study].filter(Boolean).join(" in ") || "Studied"}</span>
              <span>{e.institution}</span>
              <span className="text-sm text-muted-foreground">
                {e.start_year ?? "?"}–{e.completed ? (e.end_year ?? "?") : "in progress"}
              </span>
              <RemoveButton kind="educations" id={e.id} />
            </div>
          ))}
          <details className="group rounded-lg border border-dashed p-4">
            <FoldSummary className="font-medium">Add education</FoldSummary>
          <ActionForm action={addEducationAction} submitLabel="Add education" className="mt-4">
            <div className={grid}>
              <Field label="School" name="institution"><Input id="institution" name="institution" required /></Field>
              <Field label="Degree" name="degree"><Input id="degree" name="degree" placeholder="B.S." /></Field>
              <Field label="Field of study" name="field_of_study"><Input id="field_of_study" name="field_of_study" /></Field>
              <Field label="Start year" name="start_year"><Input id="start_year" name="start_year" type="number" /></Field>
              <Field label="End year" name="end_year"><Input id="end_year" name="end_year" type="number" /></Field>
            </div>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="completed" defaultChecked /> Completed</label>
          </ActionForm>
          </details>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Certifications</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-4">
          {data.certifications.map((c) => (
            <div key={c.id} className="flex flex-wrap items-baseline gap-x-3">
              <span className="font-medium">{c.name}</span>
              {c.issuer && <span>{c.issuer}</span>}
              {c.issued_on && <span className="text-sm text-muted-foreground">{c.issued_on.slice(0, 7)}</span>}
              <RemoveButton kind="certifications" id={c.id} />
            </div>
          ))}
          <details className="group rounded-lg border border-dashed p-4">
            <FoldSummary className="font-medium">Add a certification</FoldSummary>
          <ActionForm action={addCertificationAction} submitLabel="Add certification" className="mt-4">
            <div className={grid}>
              <Field label="Name" name="name"><Input id="name" name="name" required /></Field>
              <Field label="Issuer" name="issuer"><Input id="issuer" name="issuer" /></Field>
              <Field label="Issued" name="issued_on"><Input id="issued_on" name="issued_on" type="month" /></Field>
              <Field label="Expires" name="expires_on"><Input id="expires_on" name="expires_on" type="month" /></Field>
              <Field label="Credential URL" name="credential_url"><Input id="credential_url" name="credential_url" /></Field>
            </div>
          </ActionForm>
          </details>
        </CardContent>
      </Card>

        </>
      )}

      {tab === "skills" && <SkillsTab data={data} params={params} />}
      {tab === "answers" && <SavedAnswersTab answers={saved} />}
      </div>
    </>
  );
}

/** Profile: everything the system knows about you, which is all Claude may use, in Basics, Experience and Skills tabs. */
export default function ProfilePage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main className="flex flex-col gap-6 md:h-full">
      <div className="shrink-0">
        <h1 className="text-2xl font-semibold tracking-tight">Profile</h1>
        <p className="text-sm text-muted-foreground">
          Everything here counts as true. Claude only uses what&apos;s here, and never invents anything beyond it.
        </p>
      </div>
      <Suspense fallback={<FormSkeleton cards={4} />}>
        <Profile searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
