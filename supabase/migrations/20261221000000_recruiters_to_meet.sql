-- Recruiters to meet: each week a few companies hiring for roles like yours are picked, and the runner finds one
-- recruiter at each to connect with (a plain request), then you say hello once they accept.
create table recruiter_targets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users (id) on delete cascade,
  company text not null,
  -- The company's name, trimmed and lowercased: each company is picked once.
  company_key text not null,
  -- The week (its Monday, UTC) it was picked for.
  week date not null,
  -- When picked: its open roles that match you, the best score, and how many you've applied to there.
  roles integer not null default 0,
  best integer,
  applied integer not null default 0,
  -- One of the companies you always include.
  pinned boolean not null default false,
  -- When LinkedIn was searched for a recruiter there, and when you passed on it.
  searched_at timestamptz,
  skipped_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, company_key)
);
create index recruiter_targets_by_week on recruiter_targets (user_id, week);

alter table recruiter_targets enable row level security;
alter table recruiter_targets force row level security;
create policy own_rows on recruiter_targets for all
  using (user_id = (select auth.uid()) and (select is_member()))
  with check (user_id = (select auth.uid()) and (select is_member()));
revoke all on recruiter_targets from anon;

-- A recruiter to meet is a LinkedIn contact for a company picked, not for an application.
alter table outreach
  add column target_id uuid references recruiter_targets (id) on delete cascade,
  -- Their company is a staffing or recruiting agency.
  add column agency boolean;
alter table outreach drop constraint outreach_check;
alter table outreach add constraint outreach_check check (
  case kind
    when 'hiring_manager' then application_id is not null and target_id is null
    when 'linkedin_contact' then (application_id is not null) <> (target_id is not null)
    else application_id is null and target_id is null
  end
);
create unique index outreach_target_once on outreach (target_id) where target_id is not null;
