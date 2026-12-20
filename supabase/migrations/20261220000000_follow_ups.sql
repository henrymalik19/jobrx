-- Follow-ups: one short note to a person on LinkedIn about an application that heard nothing for a while.
-- The application keeps whether it was followed up (sent) or you passed (skipped); the contact the note went to
-- is marked follow_up, so sending it records the follow-up on its application.
alter table applications
  add column follow_up text check (follow_up in ('sent', 'skipped')),
  add column follow_up_at timestamptz;

alter table outreach add column follow_up boolean not null default false;
