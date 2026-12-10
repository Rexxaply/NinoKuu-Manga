-- Ninokuu · EXP baca chapter +3 → +5 dan pengaman waktu baca. Satu EXP dengan NinoNime (profiles.exp, exp_log, add_exp).
-- Jalankan sekali di SQL Editor Supabase Cloud (aman diulang). JANGAN menjalankan ulang ninokuu-schema.sql utuh / sync-schema.sql di Cloud;
-- file ini hanya mengganti dua fungsi (grant_exp, award_read_exp), isinya sama dengan bagian 4 & 13 di ninokuu-schema.sql.
-- Tidak menyentuh fungsi NinoNime (nn_*) maupun level (level dihitung di aplikasi dari profiles.exp, tidak disimpan).
--
-- Aturan baru: Baca chapter sampai habis +5 EXP (batas tetap 100 chapter/hari = maks 500 EXP/hari).
-- Pengaman: bila pengguna ini sudah mencatat chapter LAIN < 15 detik sebelumnya, baris read_log tetap tersimpan
-- (chapter itu tidak bisa diklaim ulang) tetapi tanpa EXP, sehingga scroll kilat / panggilan REST berulang tidak menghasilkan EXP.

create or replace function public.grant_exp(p_uid uuid, p_kind text, p_once text, p_note text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  amt integer; cap integer; n integer;
  day_start timestamptz := (public.wib_today()::timestamp) at time zone 'Asia/Jakarta';
begin
  select r.a, r.c into amt, cap from (values ('read', 5, 100), ('like_comic', 5, 20), ('like_chapter', 3, 30), ('library', 3, 20))
    as r(k, a, c) where r.k = p_kind;
  if amt is null or p_uid is null then return 0; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('exp:' || p_uid::text));
  select pg_catalog.count(*) into n from public.exp_log l
    where l.user_id = p_uid and l.kind = p_kind and l.created_at >= day_start;
  if n >= cap then return 0; end if;
  if p_once is not null then
    insert into public.exp_once (user_id, k) values (p_uid, pg_catalog.left(p_once, 400)) on conflict do nothing;
    if not found then return 0; end if;
  end if;
  return public.add_exp(p_uid, p_kind, amt, p_note);
end;
$$;
revoke all on function public.grant_exp(uuid, text, text, text) from public, anon, authenticated;

create or replace function public.award_read_exp()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare t text;
begin
  -- kunci per pengguna SEBELUM pengecekan, supaya request paralel diproses satu per satu (kunci sama dengan grant_exp)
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
