-- Row rules that check who you are once per query, not once per row.
--
-- Every policy called is_member(), is_owner() or auth.uid() bare, which Postgres runs again for each row it looks
-- at (each call reads users). On worker_runs (54,000 discovery runs) that passed the 8-second statement limit, so
-- Admin > Health, Admin > Companies and Search stopped loading. Wrapped as (select is_member()), the call is worked
-- out once per query and reused. Who can see or change what is exactly the same: only how often it's checked.
--
-- Each policy is rewritten in place (alter policy), its USING and WITH CHECK kept as they are but for the wrapping;
-- a call already wrapped is left alone, so running this twice changes nothing.
do $$
declare
  p record;
  using_expr text;
  check_expr text;
begin
  for p in
    select schemaname, tablename, policyname, qual, with_check
    from pg_policies
    where schemaname = 'public'
      and (qual ~ '(is_member|is_owner)\(\)|auth\.uid\(\)' or with_check ~ '(is_member|is_owner)\(\)|auth\.uid\(\)')
  loop
    using_expr := regexp_replace(p.qual, '(?<!SELECT )(is_member\(\)|is_owner\(\)|auth\.uid\(\))', '(select \1)', 'g');
    check_expr := regexp_replace(p.with_check, '(?<!SELECT )(is_member\(\)|is_owner\(\)|auth\.uid\(\))', '(select \1)', 'g');
    if using_expr is not null and check_expr is not null then
      execute format('alter policy %I on %I.%I using (%s) with check (%s)', p.policyname, p.schemaname, p.tablename, using_expr, check_expr);
    elsif using_expr is not null then
      execute format('alter policy %I on %I.%I using (%s)', p.policyname, p.schemaname, p.tablename, using_expr);
    elsif check_expr is not null then
      execute format('alter policy %I on %I.%I with check (%s)', p.policyname, p.schemaname, p.tablename, check_expr);
    end if;
  end loop;
end
$$;

-- Health's "recent samples": discovery's latest runs that kept samples, newest first, without reading them all.
create index if not exists worker_runs_samples_idx on worker_runs (worker, started_at desc) where samples is not null;
