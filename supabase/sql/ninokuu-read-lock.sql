-- Ninokuu · Perbaikan balapan (race) pada pengaman 15 detik baca chapter (audit temuan 1).
-- Masalah: award_read_exp mengecek "ada chapter lain < 15 detik?" sebelum mengambil kunci, jadi banyak request paralel
-- bisa lolos bersamaan. Perbaikan: ambil kunci per pengguna (sama dengan grant_exp) SEBELUM pengecekan.
-- Jalankan sekali di SQL Editor Supabase Cloud (aman diulang). Hanya mengganti satu fungsi; tidak menyentuh data.

create or replace function public.award_read_exp()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare t text;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('exp:' || new.user_id::text));
  select h.title into t from public.history h where h.user_id = new.user_id and h.source = new.source and h.comic_id = new.comic_id;
  if exists (select 1 from public.read_log r where r.user_id = new.user_id and (r.source, r.comic_id, r.chapter) <> (new.source, new.comic_id, new.chapter)
             and r.read_at > new.read_at - interval '15 seconds') then
    return null;
  end if;
  perform public.grant_exp(new.user_id, 'read', null, pg_catalog.concat_ws(' · ', t, 'Ch. ' || new.chapter));
  return null;
end;
$$;
revoke all on function public.award_read_exp() from public, anon, authenticated;
