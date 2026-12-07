-- Resume PDFs made from the web app (Rebuild, or the resume made when you approve or answer) upload as the
-- signed-in member, and the resumes bucket only had a read rule: only the workers (service role) could write,
-- so Rebuild failed with "new row violates row-level security policy". A member can now write, and replace,
-- the PDF at the path of one of their own applications (applications/<id>.pdf), the same key the read rule uses.
drop policy if exists resumes_own_write on storage.objects;
create policy resumes_own_write on storage.objects for insert to authenticated with check (
  bucket_id = 'resumes'
  and (select is_member())
  and exists (
    select 1 from public.applications a
    where a.user_id = (select auth.uid()) and objects.name = 'applications/' || a.id::text || '.pdf'
  )
);

drop policy if exists resumes_own_update on storage.objects;
create policy resumes_own_update on storage.objects for update to authenticated
  using (
    bucket_id = 'resumes'
    and (select is_member())
    and exists (
      select 1 from public.applications a
      where a.user_id = (select auth.uid()) and objects.name = 'applications/' || a.id::text || '.pdf'
    )
  )
  with check (
    bucket_id = 'resumes'
    and (select is_member())
    and exists (
      select 1 from public.applications a
      where a.user_id = (select auth.uid()) and objects.name = 'applications/' || a.id::text || '.pdf'
    )
  );
