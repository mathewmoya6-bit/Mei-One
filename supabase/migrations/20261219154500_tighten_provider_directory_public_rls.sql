-- Remove legacy broad PUBLIC policies that are unnecessary for the provider directory.
-- Keep owner/admin operations available to authenticated users only.
drop policy if exists "provider subservices public own admin read" on public.partner_subservices;

drop policy if exists "partners_admin_all" on public.partners;
create policy "partners_admin_all"
on public.partners for all to authenticated
using (public.is_mei_admin())
with check (public.is_mei_admin());

drop policy if exists "partners_select_own" on public.partners;
create policy "partners_select_own"
on public.partners for select to authenticated
using (user_id = (select auth.uid()));

drop policy if exists "partners_insert_own" on public.partners;
create policy "partners_insert_own"
on public.partners for insert to authenticated
with check (user_id = (select auth.uid()) and status = 'pending' and is_online = false);

drop policy if exists "partners_update_own" on public.partners;
create policy "partners_update_own"
on public.partners for update to authenticated
using (user_id = (select auth.uid()))
with check (user_id = (select auth.uid()));