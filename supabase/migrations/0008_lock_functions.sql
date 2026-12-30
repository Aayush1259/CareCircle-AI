-- 1. Fix where each function looks for tables, so nobody can point it at a fake one.
alter function public.current_app_user_id() set search_path = public, pg_temp;
alter function public.is_patient_owner(text) set search_path = public, pg_temp;
alter function public.has_patient_access(text) set search_path = public, pg_temp;
alter function public.get_patient_role(text) set search_path = public, pg_temp;
alter function public.has_patient_permission(text, text) set search_path = public, pg_temp;
alter function public.populate_clinical_note_doctor_identity() set search_path = public, pg_temp;
alter function public.set_updated_at() set search_path = public, pg_temp;
alter function public.default_access_permissions(text, text) set search_path = public, pg_temp;
-- These two need gen_random_bytes, which Supabase keeps in the extensions schema.
alter function public.generate_text_id(text) set search_path = public, extensions, pg_temp;
alter function public.generate_token(integer) set search_path = public, extensions, pg_temp;

-- 2. Visitors who are not signed in have no reason to call the access checks.
--    Signed-in people still need them, because the access rules use them.
revoke execute on function
  public.current_app_user_id(),
  public.is_patient_owner(text),
  public.has_patient_access(text),
  public.get_patient_role(text),
  public.has_patient_permission(text, text)
from public, anon;
grant execute on function
  public.current_app_user_id(),
  public.is_patient_owner(text),
  public.has_patient_access(text),
  public.get_patient_role(text),
  public.has_patient_permission(text, text)
to authenticated, service_role;
