-- Ninokuu · Kuota unggahan Storage per akun (audit keamanan 2026-12).
-- Jalankan SEKALI di Supabase SQL Editor (aman diulang). Berlaku untuk Ninokuu dan NinoNime (database sama).
--
-- Sebelumnya batas hanya per berkas (chat-images 30 MB, avatars ikut bucket), jadi satu akun bisa mengunggah tanpa henti
-- dan memenuhi kuota Storage/egress. Sekarang unggahan ditolak bila akun itu sudah melewati:
--   • chat-images : 50 berkas per 24 jam, total 500 MB di foldernya
--   • avatars     : 20 berkas per 24 jam, total 10 berkas di foldernya (foto lama yang tidak dipakai dihapus aplikasi/dev_cleanup)
-- Ubah angka di fungsi nk_storage_quota_ok bila perlu. Developer (is_dev) tidak dibatasi.
-- Catatan: ukuran berkas lama dibaca dari metadata objek yang sudah ada; berkas yang sedang diunggah dibatasi bucket (per berkas).

create or replace function public.nk_storage_quota_ok(p_bucket text)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  uid text := (select auth.uid())::text;
  n_day int; n_all int; bytes bigint;
begin
  if uid is null then return false; end if;
  if (select public.is_dev()) then return true; end if;
  select count(*) filter (where o.created_at > now() - interval '24 hours'),
         count(*),
         coalesce(sum((o.metadata->>'size')::bigint), 0)
    into n_day, n_all, bytes
    from storage.objects o
   where o.bucket_id = p_bucket and (storage.foldername(o.name))[1] = uid;
  if p_bucket = 'chat-images' then
    return n_day < 50 and bytes < 500 * 1024 * 1024;
  elsif p_bucket = 'avatars' then
    return n_day < 20 and n_all < 10;
  end if;
  return false;
end;
$$;
revoke all on function public.nk_storage_quota_ok(text) from public, anon;
grant execute on function public.nk_storage_quota_ok(text) to authenticated;

-- Semua kebijakan INSERT untuk dua bucket ini (termasuk milik NinoNime "nn_avatar_insert") ditulis ulang dengan kuota.
-- Kebijakan bersifat "permissive" (OR), jadi kebijakan lama tanpa kuota HARUS ikut diganti.
drop policy if exists "chat-images unggah ke folder sendiri" on storage.objects;
create policy "chat-images unggah ke folder sendiri" on storage.objects for insert to authenticated
  with check (bucket_id = 'chat-images' and (storage.foldername(name))[1] = (select auth.uid())::text
              and public.nk_storage_quota_ok('chat-images'));

drop policy if exists "avatars unggah ke folder sendiri" on storage.objects;
create policy "avatars unggah ke folder sendiri" on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text
              and public.nk_storage_quota_ok('avatars'));

drop policy if exists "nn_avatar_insert" on storage.objects;
create policy "nn_avatar_insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text
              and public.nk_storage_quota_ok('avatars'));

-- Cek setelah dijalankan (harus 3 baris, semua memuat nk_storage_quota_ok):
-- select policyname, with_check from pg_policies where schemaname = 'storage' and tablename = 'objects' and cmd = 'INSERT';
