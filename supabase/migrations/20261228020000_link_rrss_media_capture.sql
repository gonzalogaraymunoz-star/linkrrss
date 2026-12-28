-- Captura de multimedia para el webhook de Zernio de LINK RRSS.
-- Acompana a la funcion link-rrss-zernio-media, que reenvia el evento a
-- link-rrss-zernio-webhook y ademas guarda los adjuntos en Storage.

alter table public.link_rrss_messages
  add column if not exists media jsonb not null default '[]'::jsonb;

insert into storage.buckets (id, name, public, file_size_limit)
values ('link-rrss-media', 'link-rrss-media', false, 26214400)
on conflict (id) do nothing;

drop policy if exists "link_rrss_media_read" on storage.objects;
create policy "link_rrss_media_read" on storage.objects
  for select to authenticated
  using (bucket_id = 'link-rrss-media');
