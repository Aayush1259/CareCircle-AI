insert into storage.buckets (id, name, public)
values ('carecircle-documents', 'carecircle-documents', false)
on conflict (id) do nothing;

-- Signed-in accounts get no direct access. The API checks who may open a file, then makes a one-hour link.
create policy "Service role can manage documents"
on storage.objects for all
to service_role
using (bucket_id = 'carecircle-documents')
with check (bucket_id = 'carecircle-documents');
