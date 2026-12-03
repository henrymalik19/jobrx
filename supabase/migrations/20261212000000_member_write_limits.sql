-- What a member may write, narrowed to their own data.
--
-- 1. The shared catalogs (companies, skills, skill aliases, questions, question aliases) were writable by every
--    member, and deleting a skill or question cascaded into everyone's profile skills and saved answers. Members
--    now only read them; the owner and the server (service role) write them. The app's writes that ran as the
--    member (adding skills, a new question from an answer, a skill merge, a company's apply limit, a company's
--    other names) now go through the server with checked input.
-- 2. llm_calls is what the monthly Claude cap adds up. A member could delete or zero their own rows (or add a
--    negative cost) and so lift their cap. Members now only read and add rows, and costs and tokens can't be
--    negative.
-- 3. worker_runs: members read the shared discovery runs and their own runs, not other people's.
-- 4. Resume PDFs: readable by the person whose application the file belongs to (applications/<id>.pdf), not by
--    whoever's resume row names the file (resumes.pdf_path is theirs to change).

-- 1. Shared catalogs: members read, the owner writes.
do $$
declare t text;
begin
  foreach t in array array['companies', 'skills', 'skill_aliases', 'questions', 'question_aliases'] loop
    execute format('drop policy if exists members_all on %I', t);
    execute format('drop policy if exists members_read on %I', t);
    execute format('drop policy if exists owner_all on %I', t);
    execute format('create policy members_read on %I for select using ((select is_member()))', t);
    execute format('create policy owner_all on %I for all using ((select is_owner())) with check ((select is_owner()))', t);
  end loop;
end $$;

-- 2. llm_calls: read and add your own rows; never change or remove them.
drop policy if exists own_rows on llm_calls;
create policy own_read on llm_calls for select
  using (user_id = (select auth.uid()) and (select is_member()));
create policy own_insert on llm_calls for insert
  with check (user_id = (select auth.uid()) and (select is_member()));
alter table llm_calls add constraint llm_calls_not_negative check (
  cost_usd >= 0 and input_tokens >= 0 and output_tokens >= 0 and cache_read_tokens >= 0 and cache_write_tokens >= 0
);

-- 3. worker_runs: discovery runs (no user) and your own.
drop policy if exists members_read on worker_runs;
create policy members_read on worker_runs for select
  using ((select is_member()) and (user_id is null or user_id = (select auth.uid())));

-- 4. Resume PDFs: by the application the path names.
drop policy if exists resumes_own_read on storage.objects;
create policy resumes_own_read on storage.objects for select using (
  bucket_id = 'resumes'
  and exists (
    select 1 from public.applications a
    where a.user_id = (select auth.uid()) and objects.name = 'applications/' || a.id::text || '.pdf'
  )
);
