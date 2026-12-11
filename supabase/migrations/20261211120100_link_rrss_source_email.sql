-- LINK RRSS - guardar el correo del negocio.
--
-- Hoy LINKRRSS guarda por negocio la llave de API (en Vault) y las redes
-- conectadas, pero no el correo con que ese negocio abrio su cuenta en Zernio.
-- Se agregan dos columnas, ambas opcionales:
--   link_rrss_profiles.email : correo del negocio (el que se le muestra a LINK).
--   link_rrss_sources.email  : correo dueño de la cuenta Zernio de esa fuente,
--                              que es la que tiene la llave de API.
-- No se rellena nada hacia atras: se completa cuando se da de alta o se edita
-- la fuente (accion source.create del edge function link-rrss-zernio, campo
-- opcional "email").

alter table public.link_rrss_profiles add column if not exists email text;
alter table public.link_rrss_sources  add column if not exists email text;

comment on column public.link_rrss_profiles.email is
  'Correo del negocio en LINK RRSS (el que abrio la cuenta en Zernio). Opcional.';
comment on column public.link_rrss_sources.email is
  'Correo dueño de la cuenta Zernio asociada a esta fuente. Opcional.';

create index if not exists link_rrss_profiles_email_idx on public.link_rrss_profiles (lower(email));
create index if not exists link_rrss_sources_email_idx  on public.link_rrss_sources  (lower(email));

-- Control despues de aplicar:
-- select count(*) filter (where email is not null) as con_correo, count(*) as total
--   from public.link_rrss_sources;
