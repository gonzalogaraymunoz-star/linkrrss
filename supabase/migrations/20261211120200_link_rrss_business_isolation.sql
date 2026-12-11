-- LINK RRSS - aislamiento por negocio (PREPARADA, NO APLICADA).
--
-- Situacion hoy: las 49 politicas (en 26 tablas) de link_rrss_* solo comprueban
-- public.link_world_is_member() (que el usuario sea miembro activo de LINK, rol
-- owner/admin/editor en app_members). Cualquier miembro ve y escribe los datos de
-- todos los negocios. El edge function link-rrss-zernio hace la misma comprobacion
-- (requireMember) y tampoco mira el negocio.
--
-- Que hace esta migracion:
--   1. Crea public.link_rrss_business_members: quien ve que negocio.
--   2. Crea helpers link_rrss_can_access_business() y link_rrss_business_of_*()
--      que traducen cada fila a su negocio (por profile -> source -> account ->
--      conversation -> message).
--   3. Reemplaza TODAS las politicas de las tablas link_rrss_* por cuatro
--      politicas por tabla (select/insert/update/delete) que exigen membresia LINK
--      Y acceso al negocio de esa fila.
--   4. Deja una semilla que conserva el acceso actual (todos los miembros activos
--      con acceso a todos los negocios). Gonzalo decide si la deja o la cambia por
--      asignaciones reales por negocio.
--
-- Antes de aplicar en produccion:
--   - Decidir quien ve cada negocio (ver docs/linkrrss-cambios-2026-12-11.md).
--   - Aplicar en una rama/staging y probar la app con un usuario no-owner.
--   - Si se borra el bloque "SEMILLA", solo el owner conserva acceso.
--
-- Rollback: las politicas anteriores estan descritas en el informe de auditoria
-- del 11 dic 2026; para volver atras, restaurar desde respaldo o reejecutar la
-- definicion previa de cada politica (todas usaban link_world_is_member()).

begin;

create table if not exists public.link_rrss_business_members (
  business_id uuid not null references public.link_world_businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'viewer' check (role in ('manager','viewer')),
  status text not null default 'active' check (status in ('active','suspended')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (business_id, user_id)
);

alter table public.link_rrss_business_members enable row level security;

drop policy if exists "rrss business members read own" on public.link_rrss_business_members;
create policy "rrss business members read own" on public.link_rrss_business_members
  for select to authenticated
  using (user_id = (select auth.uid()) or public.link_world_is_owner());

drop policy if exists "rrss business members manage by owner" on public.link_rrss_business_members;
create policy "rrss business members manage by owner" on public.link_rrss_business_members
  for all to authenticated
  using (public.link_world_is_owner())
  with check (public.link_world_is_owner());

-- Acceso al negocio: el owner de LINK ve todo; el resto, solo los negocios donde
-- figura como miembro activo.
create or replace function public.link_rrss_can_access_business(p_business_id uuid)
returns boolean
language sql stable security definer
set search_path = public, pg_temp
as $fn$
  select p_business_id is not null and (
    public.link_world_is_owner()
    or exists (
      select 1 from public.link_rrss_business_members m
       where m.business_id = p_business_id
         and m.user_id = (select auth.uid())
         and m.status = 'active'
    )
  );
$fn$;

-- Traduccion fila -> negocio.
create or replace function public.link_rrss_business_of_source(p_source_id uuid)
returns uuid language sql stable security definer set search_path = public, pg_temp as $fn$
  select p.business_id from public.link_rrss_sources s
    join public.link_rrss_profiles p on p.id = s.profile_id
   where s.id = p_source_id;
$fn$;

create or replace function public.link_rrss_business_of_account(p_account_id uuid)
returns uuid language sql stable security definer set search_path = public, pg_temp as $fn$
  select p.business_id from public.link_rrss_accounts a
    join public.link_rrss_sources s on s.id = a.source_id
    join public.link_rrss_profiles p on p.id = s.profile_id
   where a.id = p_account_id;
$fn$;

create or replace function public.link_rrss_business_of_conversation(p_conversation_id uuid)
returns uuid language sql stable security definer set search_path = public, pg_temp as $fn$
  select p.business_id from public.link_rrss_conversations c
    join public.link_rrss_accounts a on a.id = c.account_id
    join public.link_rrss_sources s on s.id = a.source_id
    join public.link_rrss_profiles p on p.id = s.profile_id
   where c.id = p_conversation_id;
$fn$;

create or replace function public.link_rrss_business_of_message(p_message_id uuid)
returns uuid language sql stable security definer set search_path = public, pg_temp as $fn$
  select p.business_id from public.link_rrss_messages m
    join public.link_rrss_conversations c on c.id = m.conversation_id
    join public.link_rrss_accounts a on a.id = c.account_id
    join public.link_rrss_sources s on s.id = a.source_id
    join public.link_rrss_profiles p on p.id = s.profile_id
   where m.id = p_message_id;
$fn$;

create or replace function public.link_rrss_business_of_post(p_post_id uuid)
returns uuid language sql stable security definer set search_path = public, pg_temp as $fn$
  select p.business_id from public.link_rrss_posts po
    join public.link_rrss_accounts a on a.id = po.account_id
    join public.link_rrss_sources s on s.id = a.source_id
    join public.link_rrss_profiles p on p.id = s.profile_id
   where po.id = p_post_id;
$fn$;

create or replace function public.link_rrss_business_of_studio_project(p_project_id uuid)
returns uuid language sql stable security definer set search_path = public, pg_temp as $fn$
  select business_id from public.link_rrss_studio_projects where id = p_project_id;
$fn$;

revoke all on function public.link_rrss_can_access_business(uuid) from public, anon;
revoke all on function public.link_rrss_business_of_source(uuid) from public, anon;
revoke all on function public.link_rrss_business_of_account(uuid) from public, anon;
revoke all on function public.link_rrss_business_of_conversation(uuid) from public, anon;
revoke all on function public.link_rrss_business_of_message(uuid) from public, anon;
revoke all on function public.link_rrss_business_of_post(uuid) from public, anon;
revoke all on function public.link_rrss_business_of_studio_project(uuid) from public, anon;
grant execute on function public.link_rrss_can_access_business(uuid) to authenticated;
grant execute on function public.link_rrss_business_of_source(uuid) to authenticated;
grant execute on function public.link_rrss_business_of_account(uuid) to authenticated;
grant execute on function public.link_rrss_business_of_conversation(uuid) to authenticated;
grant execute on function public.link_rrss_business_of_message(uuid) to authenticated;
grant execute on function public.link_rrss_business_of_post(uuid) to authenticated;
grant execute on function public.link_rrss_business_of_studio_project(uuid) to authenticated;

-- Reemplazo de politicas: se borran todas las de cada tabla de la lista y se
-- recrean cuatro con la comprobacion de negocio. Las tablas fuera de la lista
-- (link_rrss_agent_credentials, link_rrss_draft_upload_tokens) no tienen
-- politicas y siguen siendo solo de service_role.
do $migration$
declare
  spec record;
  pol record;
  expr text;
begin
  for spec in
    select * from (values
      ('link_rrss_profiles',                    'business_id'),
      ('link_rrss_sources',                     'public.link_rrss_business_of_source(id)'),
      ('link_rrss_accounts',                    'public.link_rrss_business_of_account(id)'),
      ('link_rrss_conversations',               'public.link_rrss_business_of_conversation(id)'),
      ('link_rrss_messages',                    'public.link_rrss_business_of_message(id)'),
      ('link_rrss_posts',                       'public.link_rrss_business_of_post(id)'),
      ('link_rrss_post_metric_history',         'public.link_rrss_business_of_post(post_id)'),
      ('link_rrss_account_memory',              'public.link_rrss_business_of_account(account_id)'),
      ('link_rrss_activity_cache',              'public.link_rrss_business_of_account(account_id)'),
      ('link_rrss_studio_assets',               'public.link_rrss_business_of_studio_project(project_id)'),
      ('link_rrss_account_incremental_state',   'business_id'),
      ('link_rrss_business_subdots',            'business_id'),
      ('link_rrss_comunescucha_events',         'business_id'),
      ('link_rrss_conversation_actions',        'business_id'),
      ('link_rrss_conversation_intelligence',   'business_id'),
      ('link_rrss_conversation_refresh_queue',  'business_id'),
      ('link_rrss_notifications',               'business_id'),
      ('link_rrss_operation_plans',             'business_id'),
      ('link_rrss_operation_tasks',             'business_id'),
      ('link_rrss_promotion_requests',          'business_id'),
      ('link_rrss_publication_drafts',          'business_id'),
      ('link_rrss_resolution_apparatus',        'business_id'),
      ('link_rrss_snapshots',                   'business_id'),
      ('link_rrss_studio_projects',             'business_id'),
      ('link_rrss_sync_runs',                   'business_id'),
      ('link_rrss_workspace_state',             'business_id')
    ) as t(tbl, expr)
  loop
    for pol in
      select policyname from pg_policies
       where schemaname = 'public' and tablename = spec.tbl
    loop
      execute format('drop policy %I on public.%I', pol.policyname, spec.tbl);
    end loop;

    expr := format('public.link_world_is_member() and public.link_rrss_can_access_business(%s)', spec.expr);

    execute format('create policy %I on public.%I for select to authenticated using (%s)',
      'rrss business select', spec.tbl, expr);
    execute format('create policy %I on public.%I for insert to authenticated with check (%s)',
      'rrss business insert', spec.tbl, expr);
    execute format('create policy %I on public.%I for update to authenticated using (%s) with check (%s)',
      'rrss business update', spec.tbl, expr, expr);
    execute format('create policy %I on public.%I for delete to authenticated using (%s)',
      'rrss business delete', spec.tbl, expr);
  end loop;
end
$migration$;

-- SEMILLA QUE CONSERVA EL ACCESO ACTUAL.
-- Sin este bloque, al aplicar la migracion solo el owner de LINK conserva acceso
-- a todos los negocios y el resto de los miembros se queda sin ver nada.
-- Borrar este bloque si Gonzalo decide arrancar con asignaciones reales.
insert into public.link_rrss_business_members (business_id, user_id, role)
select b.id, m.user_id, 'manager'
  from public.link_world_businesses b
  cross join public.app_members m
 where m.status = 'active'
on conflict (business_id, user_id) do nothing;

commit;

-- Control despues de aplicar:
--   select business_id, count(*) from public.link_rrss_business_members group by 1;
--   select tablename, policyname from pg_policies
--    where schemaname='public' and tablename like 'link\_rrss%' order by 1,2;
