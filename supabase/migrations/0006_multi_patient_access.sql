-- One person can care for several patients, with a separate role for each one.

-- 1. A role for nurses and other paid carers.
alter table public.patient_access drop constraint if exists patient_access_member_role_check;
alter table public.patient_access add constraint patient_access_member_role_check
  check (member_role in ('primary_caregiver', 'secondary_caregiver', 'family_member', 'doctor', 'nurse', 'emergency_contact'));

-- 2. Only the patient's owner may change access rows. The earlier rule also let members edit their own row,
--    which would have let them raise their own permissions or point the row at another patient.
drop policy if exists patient_access_update on public.patient_access;
create policy patient_access_update on public.patient_access
for update
using (public.is_patient_owner(patient_id))
with check (public.is_patient_owner(patient_id));

-- 3. Nurses see the documents that secondary caregivers see.
drop policy if exists documents_select_secure on public.documents;
create policy documents_select_secure on public.documents
for select
using (
  case public.get_patient_role(patient_id)
    when 'primary_caregiver' then true
    when 'secondary_caregiver' then visible_to_secondary = true
    when 'nurse' then visible_to_secondary = true
    when 'doctor' then visible_to_doctor = true
    when 'family_member' then visible_to_family = true
    else false
  end
);

-- 4. Files are reached only through the API, which checks access and gives out a one-hour link.
--    The earlier rules let any signed-in account read every patient's files.
drop policy if exists "Authenticated users can view documents" on storage.objects;
drop policy if exists "Authenticated users can upload documents" on storage.objects;
