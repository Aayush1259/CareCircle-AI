-- People could change every column of their own row in public.users, including the
-- email that invites are matched against. The API uses the service key, so the
-- browser never needs to update this table.
drop policy if exists users_update_own on public.users;
