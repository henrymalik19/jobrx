-- Outreach: people you hear from, or reach out to, about a job. Two kinds share the table:
--   recruiter_message: a recruiter's LinkedIn message (from LinkedIn's email about it), what it's about and a reply
--     Claude drafted. Email tracking saves it; you reply on LinkedIn yourself.
--   hiring_manager: for an application you sent, who to look for, why, and a connection note and email Claude
--     drafted. You find them and send it yourself; marking it sent sets a follow-up reminder.
-- Jobrx never sends any of it.
create table outreach (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users (id) on delete cascade,
  kind text not null check (kind in ('recruiter_message', 'hiring_manager')),
  -- hiring_manager: the application it's for.
  application_id uuid references applications (id) on delete cascade,
  -- The job it's about, once found in Jobrx.
  job_id uuid references jobs (id) on delete set null,
  -- recruiter_message: the email it came in (its Message-ID), so it's saved once.
  message_id text,
  -- The person: the recruiter who wrote, or the hiring manager once you've found them.
  person_name text,
  person_title text,
  company text,
  subject text,
  -- recruiter_message: the message as LinkedIn's email shows it.
  message text,
  -- The LinkedIn conversation, or the person's profile.
  link_url text,
  -- The job posting the message links to.
  posting_url text,
  -- hiring_manager: who to look for (a title), and why.
  target text,
  reason text,
  -- What Claude drafted: a reply, or a connection note; and an email version.
  draft text,
  draft_email text,
  -- recruiter_message: new, replied or dismissed. hiring_manager: new, sent, answered or skipped.
  status text not null default 'new' check (status in ('new', 'replied', 'dismissed', 'sent', 'answered', 'skipped')),
  -- recruiter_message: you asked for an application to its job (prepared whatever its score).
  wanted boolean not null default false,
  sent_at timestamptz,
  -- hiring_manager: when to follow up if they haven't answered, and when you were reminded.
  follow_up_at timestamptz,
  reminded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((kind = 'hiring_manager') = (application_id is not null)),
  check ((kind = 'recruiter_message') = (message_id is not null))
);
-- Not partial, so upserts can name them (nulls never clash).
create unique index outreach_message_once on outreach (user_id, message_id);
create unique index outreach_application_once on outreach (application_id);
create index outreach_by_user on outreach (user_id, kind, created_at desc);
create index outreach_follow_ups on outreach (follow_up_at) where status = 'sent' and reminded_at is null;
create trigger set_updated_at before update on outreach for each row execute function set_updated_at();

alter table outreach enable row level security;
alter table outreach force row level security;
-- Each member reads and changes their own (marking replied, sent, a person's name); email tracking (the server)
-- saves the messages. A hiring_manager row can only be for one of your own applications.
create policy own_rows on outreach for all
  using (user_id = (select auth.uid()) and (select is_member()))
  with check (
    user_id = (select auth.uid()) and (select is_member())
    and (application_id is null or exists (select 1 from applications a where a.id = application_id and a.user_id = (select auth.uid())))
  );
revoke all on outreach from anon;
