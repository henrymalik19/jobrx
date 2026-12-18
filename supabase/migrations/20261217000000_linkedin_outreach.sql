-- LinkedIn outreach after you apply. Once an application is sent, the apply runner (signed in to LinkedIn in its
-- own Chrome) looks for the person the role reports to and a recruiter at the company; each one found is a
-- linkedin_contact row. The runner fills in a connection request on their profile (with your note while you have
-- notes left) and, once they've accepted, your message; you press Send, in Chrome or from the app. Jobrx never
-- sends anything by itself, and nobody is reached twice.

alter table outreach drop constraint outreach_kind_check;
alter table outreach add constraint outreach_kind_check check (kind in ('recruiter_message', 'hiring_manager', 'linkedin_contact'));
-- An application's outreach (a hiring-manager draft, people on LinkedIn) has its application; a recruiter's
-- message has none.
alter table outreach drop constraint outreach_check;
alter table outreach add constraint outreach_check check ((kind in ('hiring_manager', 'linkedin_contact')) = (application_id is not null));

-- linkedin_contact: new (request ready), requested (connection request sent), accepted (they accepted: message
-- ready), messaged (message sent), skipped.
alter table outreach drop constraint outreach_status_check;
alter table outreach add constraint outreach_status_check
  check (status in ('new', 'replied', 'dismissed', 'sent', 'answered', 'skipped', 'requested', 'accepted', 'messaged'));

alter table outreach
  -- linkedin_contact: who they are to the application.
  add column contact_role text check (contact_role in ('hiring_manager', 'recruiter')),
  -- linkedin_contact: their profile's id (the part after linkedin.com/in/, lowercased): nobody is reached twice.
  add column person_key text,
  -- linkedin_contact: whether the request goes (went) with the note (draft); false without one.
  add column with_note boolean not null default false,
  -- linkedin_contact: the message for once they've accepted.
  add column message_draft text,
  add column accepted_at timestamptz,
  add column messaged_at timestamptz,
  -- linkedin_contact: what the runner is doing with it. fill: asked to fill it in; filling; waiting_for_you: filled in
  -- on their profile, waiting for Send; send: Send asked from the app.
  add column runner_step text check (runner_step in ('fill', 'filling', 'waiting_for_you', 'send')),
  add column runner_step_at timestamptz,
  -- linkedin_contact: what the runner last couldn't do ("No Connect button on their profile").
  add column runner_note text,
  add check ((kind = 'linkedin_contact') = (contact_role is not null));

-- One hiring-manager draft per application; one person per role per application; each person once per user.
drop index outreach_application_once;
create unique index outreach_application_once on outreach (application_id) where kind = 'hiring_manager';
create unique index outreach_contact_once on outreach (application_id, contact_role) where kind = 'linkedin_contact';
create unique index outreach_person_once on outreach (user_id, person_key);
create index outreach_runner_steps on outreach (user_id, runner_step) where runner_step is not null;

-- When the runner looked for people to reach about this application on LinkedIn (found or not): looked once.
alter table applications add column linkedin_searched_at timestamptz;
