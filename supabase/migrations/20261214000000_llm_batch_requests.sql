-- Claude calls sent through the Message Batches API (half price; results within 24 hours). The prepare worker
-- queues a job's answer drafting and resume tailoring on one run and picks up the results on a later one.
--
-- One row per user, job and purpose: a job is batched at most once per purpose, so a run that sees a row asks
-- again directly instead of submitting twice. Until its results are in, a row's estimated cost counts against
-- the monthly Claude cap; once they are, the real cost is recorded in llm_calls (batch = true).
--
-- Members read their own rows (the cap adds them up); only the service role writes.

create table llm_batch_requests (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references users (id) on delete cascade,
  job_id             uuid not null references jobs(id) on delete cascade,
  purpose            text not null,
  model              text not null,
  -- sha256 of the request body, so a later run can tell whether it would still send the same request.
  request_hash       text not null,
  -- The Message Batch it went out in (null until it's submitted).
  batch_id           text,
  -- queued: saved, not yet submitted; submitted: waiting on Anthropic; succeeded: output saved; failed: ask directly.
  status             text not null default 'queued' check (status in ('queued', 'submitted', 'succeeded', 'failed')),
  estimated_cost_usd numeric(10, 6) not null check (estimated_cost_usd >= 0),
  output             jsonb,
  error              text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (user_id, job_id, purpose)
);

create index llm_batch_requests_waiting_idx on llm_batch_requests (user_id, status) where status in ('queued', 'submitted');

create trigger set_updated_at before update on llm_batch_requests for each row execute function set_updated_at();

alter table llm_batch_requests enable row level security;
create policy own_read on llm_batch_requests for select
  using (user_id = (select auth.uid()) and (select is_member()));

-- Which calls went through a batch (billed at half price).
alter table llm_calls add column batch boolean not null default false;
