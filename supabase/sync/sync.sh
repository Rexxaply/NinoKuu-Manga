#!/bin/bash
# Sinkron dua arah: server lokal ⇄ Supabase Cloud (cadangan). Lihat README.md di folder ini.
#   ~/sync.sh --dry   → hanya tampilkan apa yang akan berubah (tidak menulis apa pun)
#   ~/sync.sh         → jalankan
# Butuh ~/.sync-cloud.env (chmod 600). Aman dijalankan berulang; satu proses pada satu waktu.
set -euo pipefail
DRY=0; [ "${1:-}" = "--dry" ] && DRY=1
DIR=~/.sync; mkdir -p "$DIR"; chmod 700 "$DIR"
LOG=~/sync.log
exec 9>"$DIR/lock"; flock -n 9 || { echo "sinkron lain masih berjalan"; exit 0; }
[ -f ~/.sync-cloud.env ] || { echo "~/.sync-cloud.env belum ada"; exit 1; }
set -a; . ~/.sync-cloud.env; set +a
: "${CLOUD_PGHOST:?}" "${CLOUD_PGUSER:?}" "${CLOUD_PGPASSWORD:?}"
CLOUD_PGPORT=${CLOUD_PGPORT:-5432}; CLOUD_PGDATABASE=${CLOUD_PGDATABASE:-postgres}

local_sql() { docker exec -i supabase-db psql -X -q -v ON_ERROR_STOP=1 -U supabase_admin -d postgres -At "$@"; }
cloud_sql() { docker exec -i -e PGPASSWORD="$CLOUD_PGPASSWORD" -e PGSSLMODE=require supabase-db \
  psql -X -q -v ON_ERROR_STOP=1 -h "$CLOUD_PGHOST" -p "$CLOUD_PGPORT" -U "$CLOUD_PGUSER" -d "$CLOUD_PGDATABASE" -At "$@"; }
say() { echo "$(date '+%F %T') $*" | tee -a "$LOG"; }

L0=$(cat "$DIR/local_seq" 2>/dev/null || echo 0); C0=$(cat "$DIR/cloud_seq" 2>/dev/null || echo 0)
# Catatan perubahan diambil sebagai BARIS TEKS (satu catatan per baris, kolom dipisah tab), bukan satu dokumen JSON.
# Isi baris (kolom row) lewat skrip ini sebagai teks apa adanya: tidak pernah diurai ulang oleh Python, jadi
# angka ekstrem (1e5000, desimal 400 digit), JSON bersarang dalam, dsb. tidak bisa merusak sinkron (sebelumnya
# json.load/json.dump menolak angka >4300 digit, mengubah desimal besar jadi Infinity, dan sinkron macet selamanya).
# jsonb::text tidak pernah berisi tab/baris baru mentah (di dalam string selalu di-escape), jadi pemisah ini aman.
Q="select 'M' || E'\\t' || coalesce(max(seq), %s) from sync.changes where seq > %s
union all
select * from (select 'R' || E'\\t' || seq || E'\\t' || tbl || E'\\t' || op || E'\\t' || pk::text || E'\\t' || coalesce(row::text, 'null') from sync.changes where seq > %s order by seq) x"
local_sql -c "$(printf "$Q" "$L0" "$L0" "$L0")" > "$DIR/L.txt" || { say "GAGAL: server lokal tidak bisa dibaca"; exit 1; }
cloud_sql -c "$(printf "$Q" "$C0" "$C0" "$C0")" > "$DIR/C.txt" || { say "GAGAL: Cloud tidak bisa dibaca"; exit 1; }

# satukan: per kunci hanya keadaan terakhir; kunci yang berubah di kedua sisi → lokal menang
python3 - "$DIR" <<'PY'
import json, sys, collections
d = sys.argv[1]
bad = 0
def read(path):
    global bad
    mx, rows = 0, []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            if not line: continue
            p = line.split("\t", 5)
            if p[0] == "M" and len(p) == 2: mx = int(p[1])
            elif p[0] == "R" and len(p) == 6: rows.append({"tbl": p[2], "op": p[3], "pk": p[4], "row": p[5]})
            else: bad += 1
    return mx, rows
def last(rows):
    m = collections.OrderedDict()
    for r in rows:
        k = (r["tbl"], r["pk"]); m.pop(k, None); m[k] = r   # pk = teks jsonb kanonik, sama di kedua sisi
    return m
lm, lr = read(f"{d}/L.txt"); cm, cr = read(f"{d}/C.txt")
l, c = last(lr), last(cr)
both = [k for k in c if k in l]
to_cloud = list(l.values()); to_local = [v for k, v in c.items() if k not in l]
# satu objek JSON per baris (dipakai bila satu batch gagal dan harus dicoba per baris), lalu larik utuh
obj = lambda r: '{"tbl":%s,"pk":%s,"op":%s,"row":%s}' % (json.dumps(r["tbl"]), r["pk"], json.dumps(r["op"]), r["row"])
for name, rows in (("to_cloud", to_cloud), ("to_local", to_local)):
    lines = [obj(r) for r in rows]
    with open(f"{d}/{name}.rows", "w", encoding="utf-8") as f: f.write("".join(x + "\n" for x in lines))
    with open(f"{d}/{name}.json", "w", encoding="utf-8") as f: f.write("[" + ",".join(lines) + "]")
open(f"{d}/max", "w").write(f"{lm} {cm}\n")
cnt = lambda rows: ", ".join(f"{t} {n}" for t, n in collections.Counter(r["tbl"].split(".")[-1] + ("(hapus)" if r["op"] == "D" else "") for r in rows).most_common()) or "-"
print(f"lokal→Cloud {len(to_cloud)}: {cnt(to_cloud)}")
print(f"Cloud→lokal {len(to_local)}: {cnt(to_local)}")
if both: print(f"bentrok {len(both)} (lokal menang): " + "; ".join(f"{k[0]} {k[1]}" for k in both[:10]))
if bad: print(f"PERHATIAN: {bad} baris catatan tidak dikenali dan dilewati", file=sys.stderr)
PY

if [ "$DRY" = 1 ]; then echo "(simulasi: tidak ada yang ditulis)"; exit 0; fi

send_batch() {  # $1 = local|cloud, $2 = berkas berisi larik JSON → cetak hasil sync.apply
  # Penanda dollar-quote dibuat acak tiap kali dan dipastikan tidak muncul di data, supaya teks pengguna
  # (mis. pesan chat berisi "$sync_9f3a$") tidak bisa menutup literal lebih awal dan merusak/menghentikan sinkron.
  local tag
  while :; do
    tag="sync_$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"
    grep -qF "\$$tag\$" "$2" || break
  done
  { echo "begin; set local session_replication_role = replica; select sync.apply(\$$tag\$"; cat "$2"; echo "\$$tag\$::jsonb); commit;"; } \
    | if [ "$1" = local ]; then local_sql; else cloud_sql; fi
}
ping_db() { if [ "$1" = local ]; then local_sql -c 'select 1'; else cloud_sql -c 'select 1'; fi; }
apply_to() {  # $1 = local|cloud, $2 = berkas larik JSON, $3 = berkas yang sama, satu objek per baris
  [ "$(cat "$2")" = "[]" ] && { echo '{"ok": 0, "error": 0}'; return; }
  send_batch "$1" "$2" && return 0
  # Satu batch gagal seluruhnya (mis. satu baris tidak bisa di-cast). Jangan biarkan sinkron macet selamanya:
  # coba tiap baris sendiri-sendiri; baris yang tetap gagal disimpan di $DIR/dilewati.jsonl dan dilewati.
  # Kalau sisi tujuan memang tidak bisa dihubungi, berhenti tanpa memajukan penanda (dicoba lagi pada putaran berikut).
  say "batch ke $1 gagal; mencoba per baris" >&2   # ke stderr: stdout fungsi ini dipakai sebagai hasil
  local ok=0 err=0 line one="$DIR/one.json" res
  while IFS= read -r line; do
    printf '[%s]' "$line" > "$one"
    if res=$(send_batch "$1" "$one" 2>/dev/null) || { sleep 2; res=$(send_batch "$1" "$one" 2>/dev/null); }; then
      ok=$((ok + 1))
    else
      if ! ping_db "$1" >/dev/null 2>&1; then
        rm -f "$one"; return 1   # tujuan tidak bisa dihubungi: bukan salah data
      fi
      printf '%s\t%s\n' "$(date '+%F %T')" "$line" | cut -c1-2000 >> "$DIR/dilewati.jsonl"
      say "baris dilewati ($1): ${line:0:120}" >&2
      err=$((err + 1))
    fi
  done < "$3"
  rm -f "$one"
  echo "{\"ok\": $ok, \"error\": $err}"
}
RC=$(apply_to cloud "$DIR/to_cloud.json" "$DIR/to_cloud.rows") || { say "GAGAL menerapkan ke Cloud (tidak ada yang berubah di Cloud)"; exit 1; }
RL=$(apply_to local "$DIR/to_local.json" "$DIR/to_local.rows") || { say "GAGAL menerapkan ke lokal (Cloud sudah diperbarui; ulangi nanti)"; exit 1; }
read LM CM < "$DIR/max"; echo "$LM" > "$DIR/local_seq"; echo "$CM" > "$DIR/cloud_seq"
say "sinkron OK · ke Cloud $RC · ke lokal $RL"

# bersihkan catatan lama yang sudah terkirim (simpan 3 hari)
local_sql -c "delete from sync.changes where seq <= $LM and at < now() - interval '3 days'" >/dev/null || true
cloud_sql -c "delete from sync.changes where seq <= $CM and at < now() - interval '3 days'" >/dev/null || true

# berkas gambar (foto profil & gambar chat) yang dirujuk tapi belum ada di salah satu sisi
if [ -n "${CLOUD_URL:-}" ] && [ -n "${CLOUD_SECRET_KEY:-}" ]; then
  LK=$(grep '^SUPABASE_SECRET_KEY=' ~/supabase/docker/.env | cut -d= -f2- | tr -d '"')
  REF="select 'avatars/' || avatar_path from public.profiles where avatar_path is not null union select 'chat-images/' || image_path from public.chat_messages where image_path is not null"
  HAS="select bucket_id || '/' || name from storage.objects where bucket_id in ('avatars', 'chat-images')"
  local_sql -c "$REF" | sort -u > "$DIR/ref"; local_sql -c "$HAS" | sort -u > "$DIR/has_l"; cloud_sql -c "$HAS" | sort -u > "$DIR/has_c"
  ct() { case "${1##*.}" in jpg|jpeg) echo image/jpeg;; png) echo image/png;; webp) echo image/webp;; gif) echo image/gif;; *) echo application/octet-stream;; esac; }
  n=0
  okpath() { printf '%s' "$1" | grep -Eq '^(avatars|chat-images)/[A-Za-z0-9_-]+(/[A-Za-z0-9._-]+)+$' && ! printf '%s' "$1" | grep -q '\.\.'; }
  # dibaca per baris (bukan $(...) yang dipecah di spasi), dan path aneh dilewati
  while IFS= read -r f; do  # ada di Cloud, belum di lokal
    okpath "$f" || { say "path dilewati: $(printf '%q' "$f")"; continue; }
    curl -sf "$CLOUD_URL/storage/v1/object/public/$f" -o "$DIR/f.bin" && curl -sf -X POST "http://localhost:8000/storage/v1/object/$f" \
      -H "apikey: $LK" -H "Content-Type: $(ct "$f")" -H "x-upsert: true" --data-binary @"$DIR/f.bin" -o /dev/null && n=$((n+1)) || say "berkas gagal ke lokal: $f"
  done < <(comm -23 "$DIR/ref" "$DIR/has_l")
  while IFS= read -r f; do  # ada di lokal, belum di Cloud
    okpath "$f" || { say "path dilewati: $(printf '%q' "$f")"; continue; }
    curl -sf "http://localhost:8000/storage/v1/object/public/$f" -o "$DIR/f.bin" && curl -sf -X POST "$CLOUD_URL/storage/v1/object/$f" \
      -H "apikey: $CLOUD_SECRET_KEY" -H "Content-Type: $(ct "$f")" -H "x-upsert: true" --data-binary @"$DIR/f.bin" -o /dev/null && n=$((n+1)) || say "berkas gagal ke Cloud: $f"
  done < <(comm -23 "$DIR/ref" "$DIR/has_c")
  rm -f "$DIR/f.bin"; [ "$n" -gt 0 ] && say "berkas gambar disalin: $n"
fi
ERR=$(local_sql -c "select count(*) from sync.errors where at > now() - interval '1 hour'")
ERRC=$(cloud_sql -c "select count(*) from sync.errors where at > now() - interval '1 hour'")
[ "$ERR$ERRC" != "00" ] && say "PERHATIAN: ada baris gagal diterapkan (lokal $ERR, Cloud $ERRC) → lihat tabel sync.errors"
exit 0
