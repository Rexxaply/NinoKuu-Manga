// Ninokuu · Edge Function "ninokuu-api"
// - Jelajah, detail, dan halaman chapter dari Komiku, Kiryuu, Shinigami, WestManga, BacaKomik
// - Proxy gambar bertanda tangan (hanya alamat yang dibuat server ini; bukan proxy terbuka)
// - Cron tiap 15 menit: cek chapter baru untuk komik yang loncengnya menyala, kirim notifikasi,
//   kirim pengumuman developer, bersihkan chat & notifikasi lama
// - Notifikasi HP lewat Firebase Cloud Messaging (secret FCM_SERVICE_ACCOUNT)
//
// Deploy: Supabase → Edge Functions → Deploy a new function → Via Editor
//         nama: ninokuu-api → tempel seluruh file ini → Deploy → matikan "Verify JWT".
// Parser sumber diturunkan dari edge function rexxa-manga (REXXA AI). Domain situs sering pindah:
// kalau satu sumber rusak, isi secret KOMIKU_SITE / KIRYUU_SITE / SHNGM_SITE / WEST_SITE dengan domain barunya.
import { createClient } from "npm:@supabase/supabase-js@2.76.1";

const VERSION = "1.9.3";
const NAME = "ninokuu-api";
const SOURCES = ["komiku", "kiryuu", "shinigami", "westmanga", "bacakomik"] as const;
type Source = typeof SOURCES[number];
// sumber yang sering menolak server (Cloudflare); aplikasi APK boleh melaporkan chapter-nya sendiri
const BLOCKED: Source[] = ["shinigami", "westmanga"];
// sumber yang chapter-nya boleh dilaporkan HP (lewat aplikasi terbuka atau cek latar belakang): yang selalu menolak
// server, plus Komiku (sejak Nov 2026 Cloudflare Komiku menolak server Supabase & Vercel; cron tetap mencoba)
const REPORTABLE: Source[] = [...BLOCKED, "komiku"];
// Cron server tidak lagi mencoba sumber BLOCKED: selalu ditolak Cloudflare (permintaan sia-sia, dan last_error-nya menimpa hasil
// laporan HP sehingga comic_state tampak gagal padahal chapter-nya baru dilaporkan). Chapter sumber ini datang dari laporan HP
// (bot Termux / aplikasi, action bg_report / report_chapters). Secret CRON_CHECK_BLOCKED=on menyalakan lagi pengecekan server.
const CRON_SKIP: readonly string[] = (Deno.env.get("CRON_CHECK_BLOCKED") || "").trim().toLowerCase() === "on" ? [] : BLOCKED;
const CRON_GAP = 10 * 60e3;   // cron dari luar paling cepat tiap 10 menit
const CHECK_PER_RUN = 40;     // maks. komik dicek per jalan cron (sisanya giliran berikutnya)
const CHECK_DELAY = 900;      // jeda antar komik (ms) agar tidak membebani situs
const PUSH_MAX = 2000;        // maks. perangkat per pengumuman per jalan cron

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (d: unknown, status = 200) =>
  new Response(JSON.stringify(d), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
// alamat yang dilihat aplikasi (self-hosted: SUPABASE_URL di dalam container hanya alamat internal, mis. http://api-gw:8000)
const PUBLIC_URL = (Deno.env.get("SUPABASE_PUBLIC_URL") || SUPABASE_URL).replace(/\/+$/, "");
function serviceKey() {
  // Kunci baru (sb_secret_...) diutamakan: PostgREST self-hosted menolak SERVICE_ROLE_KEY lama (HS256).
  const list: string[] = [];
  const one = Deno.env.get("SUPABASE_SECRET_KEY"); if (one) list.push(one);
  const many = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (many) {
    try { const j = JSON.parse(many); if (typeof j === "string") list.push(j); else Object.values(j).forEach((x) => { if (typeof x === "string") list.push(x); }); }
    catch { many.split(",").forEach((x) => { if (x.trim()) list.push(x.trim()); }); }
  }
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"); if (legacy) list.push(legacy);
  return list.find((x) => x.startsWith("sb_secret_")) || list[0] || "";
}
const SERVICE_KEY = serviceKey();
const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
// Nama function diambil dari alamat permintaan: kode yang sama dipasang sebagai ninokuu-api (global)
// dan ninokuu-api-dev (Ninokuu Dev). Alamat proxy gambar menunjuk ke function yang sedang dipakai.
let FN_NAME = NAME;
let SELF = `${PUBLIC_URL}/functions/v1/${FN_NAME}`;
const IS_DEV = () => FN_NAME.endsWith("-dev");

/* ---------- fetch aman ---------- */
const WEB_UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
const WEB_MAX_HTML = 8 * 1024 * 1024;      // dibaca bertahap; HTML yang lebih besar dipotong, JSON ditolak (batas memori Edge Function)
const WEB_MAX_IMG = 30 * 1024 * 1024;
const CUT_MARK = "\n<!-- dipotong Ninokuu -->";
const webErr = (msg: string, status = 502) => Object.assign(new Error(msg), { status });

async function fetchT(u: string | URL, init: RequestInit, timeoutMs?: number) {
  const ctl = new AbortController();
  // init.signal = pembatalan dari klien: bila klien putus, permintaan ke situs sumber (dan bacaan isinya) ikut dihentikan
  const ext = init.signal;
  if (ext) { if (ext.aborted) ctl.abort(); else ext.addEventListener("abort", () => ctl.abort(), { once: true }); }
  const t = timeoutMs ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  let r: Response;
  try { r = await fetch(u, { ...init, signal: ctl.signal }); }
  catch (e: any) {
    if (t) clearTimeout(t);
    if (ext?.aborted) throw webErr("dibatalkan", 499);
    throw webErr(e?.name === "AbortError" ? `timeout ${timeoutMs} ms` : `jaringan: ${e?.message || e}`);
  }
  // Batas waktu berlaku sampai ISI balasan selesai dibaca (bukan hanya sampai header datang): situs yang mengirim isi
  // sangat pelan tidak bisa menahan fungsi ini. Pengatur waktu dilepas saat isi habis dibaca atau dibatalkan.
  if (!t) return r;
  if (!r.body || [101, 204, 205, 304].includes(r.status)) { clearTimeout(t); return r; }
  const done = () => clearTimeout(t);
  const body = r.body.pipeThrough(new TransformStream({ flush: done }));
  ctl.signal.addEventListener("abort", done, { once: true });
  return new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
}
// ikuti pengalihan (redirect) sendiri, maks. 5 kali: setiap tujuan dicek safeUrl SEBELUM diminta,
// jadi situs luar tidak bisa mengalihkan server ke alamat internal
async function fetchSafe(u: URL, init: RequestInit, timeoutMs?: number): Promise<{ r: Response; url: URL }> {
  let cur = u, opt: RequestInit = { ...init, redirect: "manual" };
  for (let hop = 0; hop <= 5; hop++) {
    await assertPublicHost(cur);
    const r = await fetchT(cur, opt, timeoutMs);
    const loc = r.status >= 300 && r.status < 400 ? r.headers.get("Location") : null;
    if (!loc) return { r, url: cur };
    await r.body?.cancel().catch(() => {});
    cur = safeUrl(new URL(loc, cur).href);
    const m = String(opt.method || "GET").toUpperCase();
    if (r.status === 303 || ((r.status === 301 || r.status === 302) && m !== "GET" && m !== "HEAD")) opt = { ...opt, method: "GET", body: undefined };
  }
  throw webErr("Terlalu banyak pengalihan (redirect)", 400);
}
// baca isi balasan sedikit demi sedikit sampai batas: komik dengan ribuan chapter bisa membuat halaman
// sangat besar. HTML dipotong di batas (bagian awal sudah berisi info komik & chapter terbaru), JSON ditolak.
async function readCapped(r: Response, max: number, strict: boolean): Promise<string> {
  if (!r.body) return "";
  // potongan langsung diubah jadi teks (tidak menyimpan salinan byte), supaya hemat memori
  const rd = r.body.getReader(), dec = new TextDecoder(), out: string[] = []; let n = 0, cut = false;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    if (n + value.length > max) {
      if (strict) { await rd.cancel().catch(() => {}); throw webErr("Data dari sumber terlalu besar untuk dimuat"); }
      out.push(dec.decode(value.subarray(0, max - n))); n = max; cut = true; await rd.cancel().catch(() => {}); break;
    }
    out.push(dec.decode(value, { stream: true })); n += value.length;
  }
  if (!cut) out.push(dec.decode());
  if (cut) out.push(CUT_MARK);
  return out.join("");
}
// tolak alamat lokal/privat agar server tidak bisa dipakai mengintip jaringan internal
function safeUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(String(raw).trim()); } catch { throw webErr("Link tidak valid", 400); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw webErr("Link harus diawali http(s)://", 400);
  // titik di ujung ("localhost." / "example.com.") adalah nama yang sama; buang dulu sebelum diperiksa
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (u.username || u.password) throw webErr("Link tidak boleh berisi nama pengguna/sandi", 400);
  if (!h.includes(".") || /(^|\.)(localhost|localdomain|local|internal|intranet|corp|lan|home|arpa|test|invalid|example|onion)$/.test(h)
    || /^[\d.]+$/.test(h) || /\.(\d+|0x[0-9a-f]+)$/.test(h) || h.includes(":") || /(^|\.)supabase\.(co|in|net)$/.test(h))
    throw webErr("Alamat ini tidak diizinkan", 400);
  if (u.port && !["80", "443"].includes(u.port)) throw webErr("Port tidak diizinkan", 400);
  if (u.hostname.replace(/^\[|\]$/g, "").toLowerCase() !== h) u.hostname = h;
  u.hash = "";
  return u;
}
// Alamat IP yang tidak boleh dituju server (loopback, privat, link-local, CGNAT, multicast, dll.)
function isPrivateIp(ip: string): boolean {
  const s = ip.toLowerCase();
  const v4 = s.match(/^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = +v4[1], b = +v4[2], c = +v4[3];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && c === 0))) || (a === 198 && (b === 18 || b === 19));
  }
  const m = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);   // IPv4-mapped bentuk heksadesimal
  if (m) { const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16); return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
  if (s === "::" || s === "::1") return true;
  return /^(fc|fd|fe[89a-f]|ff)/.test(s) || /^(64:ff9b:|2001:0?:|2001:db8:|2002:)/.test(s);
}
// Nama domain yang menunjuk ke IP privat (mis. 127.0.0.1) lolos pemeriksaan nama di safeUrl, jadi alamat hasil DNS
// diperiksa juga sebelum setiap permintaan (termasuk tiap pengalihan). Hasil aman disimpan 5 menit.
// Catatan: ini mengecilkan celah, bukan menutup total (DNS bisa berganti antara pemeriksaan dan koneksi).
// Label chapter yang disimpan dari laporan memakai nomor hasil safeNum (String(n)), bukan teks bebas dari pelapor.
const dnsOk = new Map<string, number>();
const DOH = ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"];
async function dohResolve(h: string): Promise<string[]> {
  for (const base of DOH) {
    try {
      const out: string[] = [];
      for (const type of ["A", "AAAA"]) {
        const r = await fetch(`${base}?name=${encodeURIComponent(h)}&type=${type}`, { headers: { Accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) });
        if (!r.ok) throw new Error(String(r.status));
        const j = await r.json();
        for (const a of j?.Answer || []) if ((a.type === 1 || a.type === 28) && typeof a.data === "string") out.push(a.data);
      }
      return out;
    } catch { /* coba penyedia berikutnya */ }
  }
  throw webErr("Pemeriksaan DNS gagal, coba lagi", 503);
}
async function assertPublicHost(u: URL) {
  const h = u.hostname.replace(/^\[|\]$/g, "");
  if (isPrivateIp(h)) throw webErr("Alamat ini tidak diizinkan", 400);
  if ((dnsOk.get(h) || 0) > Date.now()) return;
  const resolve = (Deno as any).resolveDns;
  const addrs: string[] = [];
  if (typeof resolve === "function") {
    for (const type of ["A", "AAAA"]) {
      try { addrs.push(...((await resolve.call(Deno, h, type)) as string[])); } catch { /* tidak ada catatan jenis ini */ }
    }
  } else {
    // runtime tanpa API DNS: tanya lewat DNS-over-HTTPS (host tetap & tepercaya). Gagal → TOLAK (tidak lagi lolos tanpa cek).
    addrs.push(...(await dohResolve(h)));
  }
  if (!addrs.length) throw webErr("Nama situs tidak ditemukan", 400);
  if (addrs.some(isPrivateIp)) throw webErr("Alamat ini tidak diizinkan", 400);
  if (dnsOk.size > 500) dnsOk.clear();
  dnsOk.set(h, Date.now() + 5 * 60e3);
}
async function webFetch(raw: string | URL, opt: { referer?: string; json?: boolean; method?: string; body?: BodyInit; headers?: Record<string, string>; timeout?: number } = {}) {
  const u = safeUrl(String(raw));
  const headers: Record<string, string> = {
    "User-Agent": WEB_UA,
    Accept: opt.json ? "application/json, text/plain, */*" : "text/html,application/xhtml+xml,*/*;q=0.8",
    "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
    ...(opt.referer ? { Referer: opt.referer } : {}),
    ...(opt.headers || {}),
  };
  let r: Response, final: URL;
  try { ({ r, url: final } = await fetchSafe(u, { method: opt.method || "GET", headers, body: opt.body }, opt.timeout || 15000)); }
  catch (e: any) { if (e?.status === 400) throw e; throw webErr(`${u.hostname} tidak bisa dihubungi (${e.message})`); }
  const text = await readCapped(r, WEB_MAX_HTML, !!opt.json);
  if (!r.ok) {
    if ((r.status === 403 || r.status === 503) && /cloudflare|cf-ray|just a moment|challenge-platform/i.test(text + (r.headers.get("server") || "")))
      throw Object.assign(webErr(`${u.hostname} dilindungi Cloudflare dan menolak server.`, 403), { blocked: true });
    if (r.status === 404) throw webErr("Halaman tidak ditemukan (404)", 404);
    throw webErr(`${u.hostname} membalas HTTP ${r.status}`, r.status === 429 ? 429 : 502);
  }
  if (/<title>\s*Just a moment/i.test(text)) throw Object.assign(webErr(`${u.hostname} dilindungi Cloudflare dan menolak server.`, 403), { blocked: true });
  return { text, url: final.href, cut: text.endsWith(CUT_MARK), json: () => { try { return JSON.parse(text); } catch { throw webErr("Balasan server bukan JSON"); } } };
}

/* ---------- tanda tangan URL gambar ---------- */
let hmacKey: CryptoKey | null = null;
async function hmac(s: string) {
  if (!hmacKey) hmacKey = await crypto.subtle.importKey("raw", new TextEncoder().encode("ninokuu-img:" + (SERVICE_KEY || "dev")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(s)));
  return btoa(String.fromCharCode(...sig.slice(0, 18))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function signImg(u: string, ref: string, cover = false) {
  return `img=${encodeURIComponent(u)}&ref=${encodeURIComponent(ref)}${cover ? "&c=1" : ""}&sig=${await hmac((cover ? "c:" : "") + u + "\n" + ref)}`;
}
const coverUrl = async (u: string, ref: string) => (u ? `${SELF}?${await signImg(u, ref, true)}` : "");
async function checkSig(u: string, ref: string, sig: string, cover: boolean) {
  const want = await hmac((cover ? "c:" : "") + u + "\n" + ref);
  if (want.length !== sig.length) return false;
  let d = 0;
  for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return d === 0;
}
// Sampul Komiku: server gambarnya bisa mengecilkan sendiri (?w=lebar). Diukur 18-11-2026: sampul Solo Leveling
// asli 365 KB (720 px) → ?w=300 79 KB; Martial Peak 305 KB → 17 KB. Daftar memakai 300 px, halaman komik 500 px.
const komikuCover = (c: string, w = 300) => {
  if (!c) return c;
  try {
    const u = komikuImgHost(new URL(c)) || new URL(c);
    if (/^thumbnail\.komiku\./i.test(u.hostname)) { u.search = ""; u.searchParams.set("w", String(w)); }
    return u.href;
  } catch { return c; }
};
// Host gambar yang dipakai: sampul (thumbnail) → .to, sebab thumbnail.komiku.org sudah tidak ada di DNS (cek 13-12-2026);
// img/cover → .org. null bila alamatnya sudah benar atau bukan gambar Komiku.
function komikuImgHost(u: URL): URL | null {
  const m = u.hostname.toLowerCase().match(/^(thumbnail|img|cover)\.komiku\.([a-z]+)$/);
  const tld = m?.[1] === "thumbnail" ? "to" : "org";
  if (!m || m[2] === tld) return null;
  const x = new URL(u.href); x.hostname = `${m[1]}.komiku.${tld}`; return x;
}
// cadangan proxy bila gagal dimuat: host yang dipakai di atas; thumbnail.komiku.to sendiri → coba .org
function komikuImgAlt(u: URL): URL | null {
  if (u.hostname.toLowerCase() !== "thumbnail.komiku.to") return komikuImgHost(u);
  const x = new URL(u.href); x.hostname = "thumbnail.komiku.org"; return x;
}
// Proxy gambar memakai kuota Egress Supabase (setiap byte gambar dikirim ulang dari server).
// Sejak 1.4.0 aplikasi memuat gambar langsung dari situs aslinya; proxy hanya cadangan bila itu gagal.
// Rem darurat lewat secret IMG_PROXY: "on" (bawaan) · "cover" (hanya sampul) · "off" (matikan semua).
const IMG_PROXY = (Deno.env.get("IMG_PROXY") || "on").trim().toLowerCase();
// Pengecil gambar halaman (hemat kuota HP). Hanya aktif di server yang punya tenaga cukup (mis. laptop sendiri):
// secret IMG_RESIZE=on. Di Cloud tidak aktif, dan aplikasi diberi tahu lewat respons "pages" (rz).
const IMG_RESIZE = (Deno.env.get("IMG_RESIZE") || "off").trim().toLowerCase() === "on";
const RESIZE_MAX_PARALLEL = Math.max(1, Number(Deno.env.get("IMG_RESIZE_PARALLEL")) || 2);   // beban laptop dibatasi
let resizing = 0;
let waiting = 0;
const RESIZE_MAX_WAIT = 16;       // paling banyak gambar yang diunduh/mengantre sekaligus; lebih dari itu dikirim asli
const RESIZE_WAIT_MS = 6000;      // paling lama menunggu giliran pengecil
let magickMod: any = null;
async function loadMagick() {
  if (magickMod) return magickMod;
  // specifier harus tertulis lurus (bukan variabel) supaya paket npm ikut dibundel; tetap dimuat malas (hanya saat pertama dipakai)
  const m = await import("npm:@imagemagick/magick-wasm@0.0.30");
  const wasm = await Deno.readFile(new URL("magick.wasm", import.meta.resolve("npm:@imagemagick/magick-wasm@0.0.30")));
  await m.initializeImageMagick(wasm);
  return (magickMod = m);
}
// kecilkan ke lebar w (WebP, kualitas q). Mengembalikan null bila tidak perlu / gagal → pemanggil mengirim gambar asli.
async function shrink(bytes: Uint8Array, w: number, q: number): Promise<Uint8Array | null> {
  const t0 = Date.now();
  try {
    const m = await loadMagick();
    const out: Uint8Array | null = m.ImageMagick.read(bytes, (img: any) => {
      if (img.width <= w) { console.log(`resize lewati: lebar ${img.width} <= ${w}`); return null; }
      const h = Math.round(img.height * w / img.width);
      if (h > 16000) { console.log(`resize lewati: tinggi ${h} > 16000`); return null; }  // batas tinggi WebP; strip sangat panjang dikirim asli
      img.resize(w, h); img.quality = q;
      return img.write(m.MagickFormat.WebP, (d: Uint8Array) => d.slice());
    });
    if (out && out.length < bytes.length * 0.92) { console.log(`resize ok: ${Math.round(bytes.length / 1024)}KB -> ${Math.round(out.length / 1024)}KB (w=${w} q=${q}) ${Date.now() - t0}ms`); return out; }
    if (out) console.log(`resize lewati: hasil ${Math.round(out.length / 1024)}KB tidak lebih kecil dari ${Math.round(bytes.length / 1024)}KB`);
    return null;
  } catch (e: any) { console.log(`resize GAGAL: ${String(e?.message || e).slice(0, 200)} (${Date.now() - t0}ms)`); return null; }
}
// batasi byte yang dialirkan ke klien: gambar yang ternyata lebih besar dari batas dihentikan di tengah jalan
function capStream(body: ReadableStream<Uint8Array>, max: number) {
  let n = 0;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) { n += chunk.length; if (n > max) ctl.error(new Error("gambar terlalu besar")); else ctl.enqueue(chunk); },
  }));
}
async function proxyImage(u: string, ref: string, sig: string, cover: boolean, signal?: AbortSignal, w = 0, q = 0) {
  if (IMG_PROXY === "off" || (IMG_PROXY === "cover" && !cover)) return json({ error: "proxy gambar dimatikan (IMG_PROXY)" }, 403);
  if (!u || !sig || !(await checkSig(u, ref, sig, cover))) return json({ error: "tanda tangan gambar tidak valid" }, 403);
  let url: URL;
  try { url = safeUrl(u); } catch (e: any) { return json({ error: e.message }, 400); }
  const get = (x: URL) => fetchSafe(x, { signal, headers: { "User-Agent": WEB_UA, Accept: "image/avif,image/webp,image/*,*/*;q=0.8", ...(ref ? { Referer: ref } : {}) } }, 25000).then((v) => v.r).catch(() => null);
  let r = await get(url);
  // domain gambar Komiku bisa berganti / mati → coba domain satunya
  const alt = komikuImgAlt(url);
  if ((!r || !r.ok) && alt) { await r?.body?.cancel().catch(() => {}); r = await get(alt); }
  if (!r || !r.ok) return json({ error: `gagal memuat gambar${r ? " (" + r.status + ")" : ""}` }, 502);
  const type = r.headers.get("Content-Type") || "";
  // SVG dapat memuat skrip dan dilayani dari domain Supabase kita: tolak
  if ((!/^image\//i.test(type) && !/octet-stream/i.test(type)) || /svg/i.test(type)) { await r.body?.cancel().catch(() => {}); return json({ error: "bukan file gambar" }, 415); }
  const len = Number(r.headers.get("Content-Length"));
  if (Number.isFinite(len) && len > WEB_MAX_IMG) { await r.body?.cancel().catch(() => {}); return json({ error: "gambar terlalu besar" }, 413); }
  if (!r.body) return json({ error: "gambar kosong" }, 502);
  // hemat kuota HP: kecilkan bila diminta (w) dan server mengizinkan. Gambar diunduh dulu (paralel), lalu menunggu giliran
  // pengecil (maks. RESIZE_WAIT_MS); antrean penuh / terlalu lama / gagal → kirim gambar asli.
  if (IMG_RESIZE && !cover && w >= 300 && w <= 1600 && /^image\/(jpe?g|png|webp)/i.test(type) && waiting < RESIZE_MAX_WAIT) {
    waiting++;
    let buf: Uint8Array;
    try { buf = new Uint8Array(await new Response(capStream(r.body, WEB_MAX_IMG)).arrayBuffer()); } finally { waiting--; }
    let small: Uint8Array | null = null;
    if (buf.length > 60 * 1024) {
      const t0 = Date.now();
      waiting++;
      while (resizing >= RESIZE_MAX_PARALLEL && Date.now() - t0 < RESIZE_WAIT_MS && !signal?.aborted) await new Promise((ok) => setTimeout(ok, 40));
      waiting--;
      if (resizing < RESIZE_MAX_PARALLEL && !signal?.aborted) {
        const waited = Date.now() - t0;
        if (waited > 300) console.log(`resize antre: ${waited}ms`);
        resizing++;
        try { small = await shrink(buf, w, Math.min(90, Math.max(30, q || 60))); } finally { resizing--; }
      } else console.log(`resize lewati: antre penuh/lama (${Date.now() - t0}ms)`);
    }
    const body = small || buf;
    return new Response(body, { status: 200, headers: {
      ...CORS, "Content-Type": small ? "image/webp" : (type || "image/jpeg"), "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "X-Nk-Resized": small ? `${buf.length}>${small.length}` : "0",
    } });
  }
  // dialirkan (tanpa menampung seluruh gambar di memori); Content-Length bisa dibohongi, jadi byte dihitung juga
  return new Response(capStream(r.body, WEB_MAX_IMG), { status: 200, headers: {
    ...CORS, "Content-Type": type || "image/jpeg", "Cache-Control": cover ? "public, max-age=604800" : "public, max-age=86400",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox",
  } });
}

/* ---------- bantuan HTML ringan ---------- */
const decodeEnt = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
// ASCII saja yang dihuruf-kecilkan (panjang teks tetap sama, jadi indeksnya cocok dengan teks asli)
const lowerAscii = (s: string) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
// Regex seperti <tag[\s\S]*?</tag> bisa menjadi kuadratik pada HTML yang sengaja tidak menutup tag. Dua pemindai di bawah
// memakai indexOf (waktu linear); tag tanpa penutup menghentikan pemindaian.
function dropBlocks(s: string, tag: string): string {
  if (!s.includes("<")) return s;
  const low = lowerAscii(s), out: string[] = []; let i = 0;
  for (;;) {
    const a = low.indexOf("<" + tag, i);
    if (a < 0) { out.push(s.slice(i)); break; }
    out.push(s.slice(i, a));
    const b = low.indexOf("</" + tag, a), c = b < 0 ? -1 : low.indexOf(">", b);
    if (c < 0) break;
    i = c + 1;
  }
  return out.join("");
}
function* tagPairs(html: string, tag: string): Generator<{ attrs: string; inner: string }> {
  const low = lowerAscii(html), open = "<" + tag, close = "</" + tag;
  let i = 0;
  for (;;) {
    const a = low.indexOf(open, i);
    if (a < 0) return;
    const after = low.charAt(a + open.length);
    if (after && !/[\s>/]/.test(after)) { i = a + open.length; continue; }   // bukan tag ini (mis. <table untuk "t")
    const gt = low.indexOf(">", a);
    if (gt < 0) return;
    const e = low.indexOf(close, gt + 1);
    if (e < 0) return;
    const e2 = low.indexOf(">", e);
    yield { attrs: html.slice(a + open.length, gt), inner: html.slice(gt + 1, e) };
    if (e2 < 0) return;
    i = e2 + 1;
  }
}
const stripTags = (s: string) => decodeEnt(dropBlocks(s, "script").replace(/<[^<>]+>/g, " ")).replace(/\s+/g, " ").trim();
function attr(tag: string, name: string) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? decodeEnt((m[1] ?? m[2] ?? m[3] ?? "").trim()) : null;
}
const abs = (u: string | null, base: string) => { if (!u) return ""; try { return new URL(u.trim(), base).href; } catch { return ""; } };
function imgSrc(tag: string, base: string) {
  for (const a of ["data-lazy-src", "data-src", "data-cfsrc", "data-original", "src"]) {
    const v = attr(tag, a);
    if (v && !/^data:/i.test(v) && !/\.(svg|gif)(\?|$)/i.test(v)) return abs(v, base);
  }
  return "";
}
function block(html: string, openRe: RegExp): string {
  const m = openRe.exec(html);
  if (!m) return "";
  const tag = (m[0].match(/^<(\w+)/) || [])[1]?.toLowerCase() || "div";
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
  re.lastIndex = m.index + m[0].length;
  let depth = 1, x: RegExpExecArray | null;
  while ((x = re.exec(html))) {
    depth += x[1] ? -1 : 1;
    if (!depth) return html.slice(m.index, x.index + x[0].length);
  }
  return html.slice(m.index);
}
function metaContent(html: string, prop: string) {
  const t = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, "i"))?.[0];
  return t ? attr(t, "content") || "" : "";
}
const chTitleFrom = (name: string) => (name.match(/^\s*(?:chapter|chap|ch\.?|bab|episode|ep\.?)?\s*[\d.,]+\s*[-–:]\s*(.+)$/i)?.[1] || "").trim();
function chNumFrom(name: string, url = ""): string | null {
  const m = name.match(/(?:chapter|chap|ch\.?|bab|episode|ep\.?)\s*[-:#]?\s*(\d+(?:[.,]\d+)?)/i)
    || url.match(/(?:chapter|ch|bab|episode|ep)[-_]?(\d+(?:[-.]\d+)?)\/?$/i)
    || name.match(/(\d+(?:\.\d+)?)/);
  return m ? m[1].replace(/[,-]/, ".").replace(/^0+(?=\d)/, "") : null;
}
const MONTHS: Record<string, number> = { jan: 0, januari: 0, january: 0, feb: 1, februari: 1, february: 1, mar: 2, maret: 2, march: 2, apr: 3, april: 3, mei: 4, may: 4, jun: 5, juni: 5, june: 5, jul: 6, juli: 6, july: 6, agu: 7, agt: 7, agustus: 7, aug: 7, august: 7, sep: 8, sept: 8, september: 8, okt: 9, oktober: 9, oct: 9, october: 9, nov: 10, november: 10, des: 11, desember: 11, dec: 11, december: 11 };
function parseWebDate(s: string | null | undefined): string | null {
  const t = String(s || "").trim().toLowerCase();
  if (!t) return null;
  const rel = t.match(/(\d+)\s*(detik|second|sec|menit|minute|minggu|min|jam|hour|hari|day|week|bulan|month|tahun|year)/);
  if (rel) {
    const unit: Record<string, number> = { detik: 1e3, second: 1e3, sec: 1e3, menit: 6e4, minute: 6e4, min: 6e4, jam: 36e5, hour: 36e5, hari: 864e5, day: 864e5, minggu: 6048e5, week: 6048e5, bulan: 2592e6, month: 2592e6, tahun: 31536e6, year: 31536e6 };
    return new Date(Date.now() - +rel[1] * unit[rel[2]]).toISOString();
  }
  if (/kemarin|yesterday/.test(t)) return new Date(Date.now() - 864e5).toISOString();
  const d1 = t.match(/([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})/), d2 = t.match(/(\d{1,2})\s+([a-z]+)\.?,?\s+(\d{4})/);
  if (d1 && d1[1] in MONTHS) return new Date(Date.UTC(+d1[3], MONTHS[d1[1]], +d1[2])).toISOString();
  if (d2 && d2[2] in MONTHS) return new Date(Date.UTC(+d2[3], MONTHS[d2[2]], +d2[1])).toISOString();
  const p = Date.parse(t);
  return isNaN(p) ? null : new Date(p).toISOString();
}
const chNum = (ch: unknown): number | null => {
  const n = parseFloat(String(ch ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
};
function newestChapter(list: any[]) {
  return list.reduce((best: any, c: any) => (!best || (chNum(c.ch) ?? -1) > (chNum(best.ch) ?? -1) ? c : best), null);
}

type Status = "" | "ongoing" | "completed" | "hiatus";
// Urutan yang didukung tiap sumber (dari ekstensi Mihon/Keiyoushi; yang tidak didukung → "update"):
// komiku: update, popular · kiryuu: update, popular, az, za, rating · shinigami: update, popular, rating · westmanga: update, popular, az, za · bacakomik: update, popular, az, za
type Sort = "update" | "popular" | "az" | "za" | "rating";
const SORTS: Record<string, Sort[]> = { komiku: ["update", "popular"], kiryuu: ["update", "popular", "az", "rating"], shinigami: ["update", "popular", "rating"], westmanga: ["update", "popular", "az", "za"], bacakomik: ["update", "popular", "az", "za"] };
type Opt = { sort: Sort; type: "" | "manga" | "manhwa" | "manhua"; limit: number; genres: string[]; status: Status };
type Chapter = { id: string; ch: string | null; title: string; at: string | null; url: string };
type Detail = { manga: { id: string; title: string; cover: string; desc: string; status: string; tags: string[]; author: string; url: string; views?: number | null; score?: number | null; age?: string | null; publisher?: string }; chapters: Chapter[]; more?: { offset: number } | null };
// info tambahan (tiap sumber menamai field-nya berbeda; yang tidak ada dibiarkan kosong)
const normStatus = (s: unknown): string => {
  const t = String(s ?? "").toLowerCase();
  return /drop|cancel|discontinu|batal|berhenti/.test(t) ? "dropped" : /hiatus|jeda/.test(t) ? "hiatus"
    : /complet|tamat|end|finish|selesai/.test(t) ? "completed" : /ongoing|on going|berjalan|publishing|lanjut/.test(t) ? "ongoing" : "";
};
const toNum = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  const m = String(v ?? "").trim().toLowerCase().replace(/\s+/g, "").match(/^([\d.,]+)(k|rb|ribu|m|jt|juta)?/);
  if (!m) return null;
  const mul = m[2] ? (/^(k|rb|ribu)$/.test(m[2]) ? 1e3 : 1e6) : 1;
  const n = mul > 1 ? parseFloat(m[1].replace(",", ".")) : parseFloat(m[1].replace(/[.,](?=\d{3}(\D|$))/g, "").replace(",", "."));
  return Number.isFinite(n) ? Math.round(n * mul) : null;
};
// skor/rating komik dari sumber (skala 10). 0–10 apa adanya, 10–100 dibagi 10; selain itu dianggap tidak ada.
const toScore = (v: unknown): number | null => {
  if (v && typeof v === "object") v = (v as any).average ?? (v as any).avg ?? (v as any).value ?? (v as any).score;
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").trim().replace(",", "."));
  if (!Number.isFinite(n) || n <= 0) return null;
  const x = n <= 10 ? n : n <= 100 ? n / 10 : NaN;
  return Number.isFinite(x) ? Math.round(x * 10) / 10 : null;
};
const SCORE_KEYS = ["user_rate", "rating", "score", "rate", "rating_avg", "avg_rating", "average_rating", "rating_value", "ratingValue", "star", "stars"];
const pickScore = (...objs: any[]): number | null => {
  for (const o of objs) if (o && typeof o === "object") for (const k of SCORE_KEYS) { const n = toScore(o[k]); if (n != null) return n; }
  return null;
};
// batas umur pembaca ("13 Tahun (minimal)", "18+", "Dewasa") → "13+"; selain itu kosong
const toAge = (v: unknown): string | null => {
  const t = String(v ?? "").trim();
  const n = parseInt(t.match(/(\d{1,2})\s*(?:\+|tahun|th\b|thn|yo\b|years?)/i)?.[1] || t.match(/^\s*(\d{1,2})\s*$/)?.[1] || "", 10);
  if (n >= 3 && n <= 21) return n + "+";
  return /dewasa|adult|mature/i.test(t) ? "18+" : null;
};
const VIEW_KEYS = ["view_count", "views_count", "total_views", "total_view", "views", "view", "viewer", "viewers", "read_count", "total_read", "readers", "post_views", "hits"];
const pickViews = (...objs: any[]): number | null => {
  for (const o of objs) if (o && typeof o === "object") for (const k of VIEW_KEYS) { const n = toNum(o[k]); if (n != null && n > 0) return n; }
  return null;
};
const PUB_KEY = /publisher|penerbit|serializ|serialis|magazine|majalah/i;
const pickPublisher = (o: any): string => {
  if (!o || typeof o !== "object") return "";
  for (const [k, v] of Object.entries(o)) if (PUB_KEY.test(k)) {
    const s = Array.isArray(v) ? v.map((x: any) => (typeof x === "string" ? x : x?.name)).filter(Boolean).join(", ") : typeof v === "string" ? v : (v as any)?.name || "";
    if (s) return decodeEnt(stripTags(String(s))).slice(0, 120);
  }
  return "";
};

/* ---------- Shinigami (API JSON) ---------- */
let SHNGM_API = Deno.env.get("SHNGM_API") || "https://api.shinigami.io";
let SHNGM_SITE = Deno.env.get("SHNGM_SITE") || "https://s1.shinigami.mx";
const shngJson = async (path: string) =>
  (await webFetch(SHNGM_API + path, { json: true, referer: SHNGM_SITE + "/", headers: { Origin: SHNGM_SITE, DNT: "1", "Sec-GPC": "1" } })).json();
const shngCover = (o: any) => String(o?.cover_portrait_url || o?.cover_image_url || "");
const SHNG_STATUS: Record<number, string> = { 1: "ongoing", 2: "completed", 3: "hiatus" };
const shngId = (id: string) => { if (!/^[\w-]{6,64}$/.test(id)) throw webErr("ID Shinigami tidak valid", 400); return id; };
// judul alternatif dari API (nama kolomnya berbeda-beda), untuk menyaring hasil pencarian di aplikasi
const altOf = (m: any) => [m?.alternative_title, m?.alternative_titles, m?.alternative_name, m?.alternative, m?.alt_title, m?.native_title, m?.title_alt]
  .flat().filter((x) => typeof x === "string" && x.trim()).join(" · ").slice(0, 400);
async function shngBrowse(page: number, q: string, o: Opt) {
  const p = new URLSearchParams({ limit: String(o.limit), offset: String((page - 1) * o.limit), sort: o.sort === "popular" ? "popularity" : o.sort === "rating" ? "rating" : "latest", sort_order: "desc" });
  if (q) p.set("q", q);
  if (o.type) p.set("format", o.type);
  if (o.genres.length) { p.set("genre_include", o.genres.join(",")); p.set("genre_include_mode", "and"); }
  if (o.status) p.set("status", o.status);
  const j = await shngJson(`/v1/manga/list?${p}`);
  const items = await Promise.all((j?.data || []).filter((m: any) => m?.manga_id).map(async (m: any) => ({
    id: String(m.manga_id), title: String(m.title || ""), cover: await coverUrl(shngCover(m), SHNGM_SITE + "/"), type: o.type || "", score: pickScore(m, m.stats), alt: altOf(m),
  })));
  const more = j?.meta?.has_next;
  return { items, hasNext: typeof more === "boolean" ? more : items.length >= o.limit };
}
async function shngChapters(id: string): Promise<Chapter[]> {
  // API baru: maks. 2000 per permintaan, sisanya lewat meta.next_cursor
  let all: any[] = [], cur = "";
  for (let i = 0; i < 10; i++) {
    const j = await shngJson(`/v1/chapter/${shngId(id)}/list?limit=2000${cur ? `&cursor=${encodeURIComponent(cur)}` : ""}`);
    all = all.concat(j?.data || []);
    cur = j?.meta?.has_next && j.meta.next_cursor ? String(j.meta.next_cursor) : "";
    if (!cur) break;
  }
  return all.filter((c: any) => c?.chapter_id).map((c: any) => ({
    id: String(c.chapter_id), ch: c.chapter_number != null ? String(c.chapter_number).replace(/\.0+$/, "") : null,
    title: String(c.chapter_title || "").trim(), at: c.release_date ? new Date(c.release_date).toISOString() : null, url: `${SHNGM_SITE}/chapter/${c.chapter_id}`,
  }));
}
async function shngDetail(id: string): Promise<Detail> {
  const [j, chapters] = await Promise.all([shngJson(`/v1/manga/detail/${shngId(id)}`), shngChapters(id)]);
  const d = j?.data;
  if (!d) throw webErr("Seri Shinigami tidak ditemukan", 404);
  const tax = d.taxonomy || {};
  return {
    manga: {
      id, title: String(d.title || ""), cover: await coverUrl(shngCover(d), SHNGM_SITE + "/"), desc: String(d.description || "").trim(),
      status: SHNG_STATUS[Number(d.status)] || normStatus(d.status_name || d.status_label || d.status), tags: [...(tax.Genre || []), ...(tax.Format || [])].map((x: any) => x?.name).filter(Boolean).slice(0, 8),
      author: (tax.Author || []).map((x: any) => x?.name).filter(Boolean).join(", "), url: `${SHNGM_SITE}/series/${id}`,
      views: pickViews(d, d.stats, d.statistic), score: pickScore(d, d.stats, d.statistic), publisher: pickPublisher(tax) || pickPublisher(d),
    },
    chapters,
  };
}
async function shngPages(id: string) {
  const d = (await shngJson(`/v1/chapter/detail/${shngId(id)}`))?.data;
  const base = String(d?.base_url || ""), path = String(d?.chapter?.path || "");
  const files: string[] = d?.chapter?.data || [];
  return { ref: SHNGM_SITE + "/", images: files.map((f) => (/^https?:/i.test(f) ? f : base + path + f)) };
}

/* ---------- Komiku (HTML) ---------- */
let KOMIKU_SITE = Deno.env.get("KOMIKU_SITE") || "https://komiku.org";
let KOMIKU_API = Deno.env.get("KOMIKU_API") || "https://api.komiku.org";
// domain Komiku yang dikenal + domain dari Domain sumber
const komikuHostOk = (h: string) => /(^|\.)komiku\.(org|to|id)$/.test(h) || h === new URL(KOMIKU_SITE).hostname;
const komikuUrl = (id: string) => {
  const u = safeUrl(id);
  if (!komikuHostOk(u.hostname)) throw webErr("Link bukan dari Komiku", 400);
  return u.href;
};
async function komikuPage(srcPage: number, q: string, o: Opt) {
  const u = new URL(KOMIKU_API + "/manga/" + (srcPage > 1 ? `page/${srcPage}/` : ""));
  if (q) u.searchParams.set("s", q);
  u.searchParams.set("orderby", o.sort === "popular" ? "meta_value_num" : "modified");
  if (o.type) u.searchParams.set("tipe", o.type);
  if (o.genres[0]) u.searchParams.set("genre", o.genres[0]);
  if (o.genres[1]) u.searchParams.set("genre2", o.genres[1]);
  if (o.status === "ongoing" || o.status === "completed") u.searchParams.set("statusmanga", o.status === "ongoing" ? "ongoing" : "end");
  const html = (await webFetch(u.href, { referer: KOMIKU_SITE + "/" })).text;
  const items: any[] = [];
  for (const m of html.matchAll(/<div\b[^>]*class=["'][^"']*\bbge\b[^"']*["'][^>]*>/gi)) {
    const b = block(html.slice(m.index!), /<div\b[^>]*>/i);
    const a = [...b.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].find((x) => /<h3/i.test(x[2]));
    const title = stripTags(b.match(/<h3\b[^>]*>([\s\S]*?)<\/h3>/i)?.[1] || "");
    if (!a || !title) continue;
    const img = komikuCover(imgSrc(b.match(/<img\b[^>]*>/i)?.[0] || "", KOMIKU_SITE).replace(/\?.*$/, ""), 300);
    const tp = (stripTags(b.match(/class=["'][^"']*\btpe1_inf\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || "").match(/\b(manga|manhwa|manhua)\b/i)?.[1] || o.type || "").toLowerCase();
    items.push({ id: abs(a[1], KOMIKU_SITE), title, cover: await coverUrl(img, KOMIKU_SITE + "/"), type: tp });
  }
  // penanda "muat berikutnya" (hx-get) ikut tampil walau hasilnya sedikit; halaman yang tidak penuh = halaman terakhir
  return { items, hasNext: items.length >= 10 };
}
function komikuDate(s: string) {
  const t = s.trim(), m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? new Date(Date.UTC(+m[3], +m[2] - 1, +m[1])).toISOString() : parseWebDate(t);
}
async function komikuDetail(id: string): Promise<Detail> {
  const page = await webFetch(komikuUrl(id), { referer: KOMIKU_SITE + "/" });
  const h = page.text;
  // info komik ada di atas daftar chapter: cari di bagian itu saja (halaman komik ribuan chapter bisa berukuran MB)
  const listAt = h.search(/<table[^>]*id=["']Daftar_Chapter["']/i);
  const top = h.slice(0, Math.min(listAt > 0 ? listAt : h.length, 600000));
  const row = (label: string) => stripTags(top.match(new RegExp(`<td[^>]*>\\s*(?:<[^>]+>)*\\s*${label}[\\s\\S]*?<\\/td>\\s*<td[^>]*>([\\s\\S]*?)<\\/td>`, "i"))?.[1] || "");
  const title = stripTags(top.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || "").replace(/^komik\s+/i, "") || metaContent(top, "og:title");
  const cover = imgSrc((block(top, /<div[^>]*class=["'][^"']*\bims\b[^"']*["'][^>]*>/i).match(/<img\b[^>]*>/i) || top.match(/<img\b[^>]*itemprop=["']image["'][^>]*>/i) || [""])[0], page.url).replace(/\?.*$/, "");
  const desc = stripTags(block(top, /<(?:section|div)[^>]*id=["']Sinopsis["'][^>]*>/i).match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] || top.match(/<p[^>]*class=["']desc["'][^>]*>([\s\S]*?)<\/p>/i)?.[1] || "");
  const tags = [...block(top, /<ul[^>]*class=["'][^"']*\bgenre\b[^"']*["'][^>]*>/i).matchAll(/<li[^>]*class=["'][^"']*\bgenre\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi)].map((x) => stripTags(x[1])).filter(Boolean);
  const st = row("Status").toLowerCase();
  const chapters = komikuRows(block(listAt >= 0 ? h.slice(listAt) : h, /<table[^>]*id=["']Daftar_Chapter["'][^>]*>/i), page.url);
  // halaman lebih dari batas (komik ribuan chapter, mis. Martial Peak): chapter lama ada di bagian yang dipotong.
  // Aplikasi mengambil sisanya lewat action "more_chapters" mulai dari byte setelah baris chapter terakhir yang utuh.
  const more = page.cut && listAt >= 0 ? komikuNext(h, 0) : null;
  return {
    manga: { id: page.url, title, cover: await coverUrl(komikuCover(cover, 500), page.url), desc, tags: tags.slice(0, 8),
      status: normStatus(st), author: row("(?:Pengarang|Komikus|Author)"), url: page.url,
      publisher: row("(?:Penerbit|Publisher|Serialisasi|Serialization)").slice(0, 120),
      views: toNum(row("(?:Pembaca|Dibaca|Dilihat|Views?)")) ?? toNum(stripTags(top).match(/([\d.,]+\s*(?:rb|ribu|jt|juta|k|m)?)\s*(?:x\s*)?(?:dibaca|pembaca|views?)\b/i)?.[1] || ""),
      // Komiku tidak punya skor; yang ada batas umur pembaca ("13 Tahun (minimal)") → "13+"
      score: null, age: toAge(row("(?:Umur\\s*Pembaca|Usia\\s*Pembaca|Rating\\s*Usia|Batas\\s*Usia)")) },
    chapters,
    more,
  };
}
// baris chapter Komiku (<tr> berisi td.judulseries) dari potongan HTML mana pun
function komikuRows(html: string, base: string): Chapter[] {
  const out: Chapter[] = [];
  for (const tr of tagPairs(html, "tr")) {
    if (!/class=["'][^"']*\bjudulseries\b/i.test(tr.inner)) continue;
    const a = tr.inner.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const url = abs(a[1], base), name = stripTags(a[2]);
    out.push({ id: url, ch: chNumFrom(name, url), title: chTitleFrom(name), url,
      at: komikuDate(stripTags(tr.inner.match(/class=["'][^"']*\btanggalseries\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i)?.[1] || "")) });
  }
  return out;
}
// panjang UTF-8 tanpa membuat salinan byte (hemat memori)
function utf8Len(s: string, end = s.length) {
  let n = 0;
  for (let i = 0; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1; else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < end) { n += 4; i++; } else n += 3;
  }
  return n;
}
// posisi lanjutan: byte setelah baris chapter utuh terakhir; null bila tabel chapter sudah selesai di potongan ini
function komikuNext(text: string, start: number): { offset: number } | null {
  // baris terakhir bisa terpotong di tengah: pakai </tr> utuh terakhir yang berisi chapter
  const endRow = text.lastIndexOf("</tr>");
  if (endRow < 0 || text.lastIndexOf("judulseries", endRow) < 0) return null;
  if (/<\/table>/i.test(text.slice(endRow, endRow + 4000))) return null;
  return { offset: start + utf8Len(text, endRow + 5) };
}
const KOMIKU_CHUNK = 6 * 1024 * 1024;
const KOMIKU_OVERLAP = 8192;   // mundur sedikit supaya baris di batas potongan tidak terlewat (duplikat disaring aplikasi)
async function komikuMoreChapters(id: string, offset: number) {
  const url = safeUrl(komikuUrl(id));
  const from = Math.max(0, offset - KOMIKU_OVERLAP);
  const headers = { "User-Agent": WEB_UA, Accept: "text/html,application/xhtml+xml,*/*;q=0.8", "Accept-Language": "id-ID,id;q=0.9,en;q=0.8", Referer: KOMIKU_SITE + "/", Range: `bytes=${from}-` };
  let r: Response;
  try { ({ r } = await fetchSafe(url, { headers }, 20000)); }
  catch (e: any) { throw webErr(`${url.hostname} tidak bisa dihubungi (${e.message})`); }
  if (!r.ok || !r.body) { await r.body?.cancel().catch(() => {}); throw webErr(`${url.hostname} membalas HTTP ${r.status}`, 502); }
  // situs yang tidak mendukung Range mengirim halaman utuh (200): lewati byte yang sudah dibaca
  const skip = r.status === 206 ? 0 : from;
  const rd = r.body.getReader(), dec = new TextDecoder(), out: string[] = [];
  let seen = 0, got = 0, cut = false;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    let v = value;
    if (seen < skip) { const drop = Math.min(v.length, skip - seen); seen += drop; v = v.subarray(drop); if (!v.length) continue; }
    if (got + v.length > KOMIKU_CHUNK) { out.push(dec.decode(v.subarray(0, KOMIKU_CHUNK - got))); got = KOMIKU_CHUNK; cut = true; await rd.cancel().catch(() => {}); break; }
    out.push(dec.decode(v, { stream: true })); got += v.length;
  }
  if (!cut) out.push(dec.decode());
  if (seen < skip) return { chapters: [], more: null };
  const text = out.join("");
  return { chapters: komikuRows(text, url.href), more: cut ? komikuNext(text, from) : null };
}
async function komikuPages(id: string) {
  const page = await webFetch(komikuUrl(id), { referer: KOMIKU_SITE + "/" });
  if (!komikuHostOk(new URL(page.url).hostname)) throw webErr("Link bukan dari Komiku", 400);
  const box = block(page.text, /<(?:div|section)[^>]*id=["']Baca_Komik["'][^>]*>/i);
  return { ref: page.url, images: [...box.matchAll(/<img\b[^>]*>/gi)].map((m) => imgSrc(m[0], page.url)).filter((u) => u && !/komiku-promosi/i.test(u)) };
}

/* ---------- Kiryuu (situs baru kiryuu.net: Laravel + Inertia, bukan WordPress lagi) ----------
   Setiap halaman membawa datanya sebagai JSON di atribut data-page (props Inertia), jadi tidak perlu membaca tag HTML.
   ID komik = slug (/manga/<slug>); ID chapter = alamat halaman baca (/manga/<slug>/chapter/<nomor>).
   Komik Kiryuu yang tersimpan dengan ID angka dari situs WordPress lama tidak bisa dipetakan: cari ulang judulnya. */
let KIRYUU_SITE = (Deno.env.get("KIRYUU_SITE") || "https://kiryuu.net").replace(/\/+$/, "");
// Nama parameter katalog Kiryuu (diperiksa dari Index-*.js situs): diganti di sini bila situs mengubahnya.
const KIRYUU_Q = { search: "search", sort: "sort", type: "type[]", status: "status[]", genre: "genre[]" };
// nilai status di katalog Kiryuu: ongoing, tamat, hiatus; filter genre di situsnya hanya satu
const KIRYUU_STATUS_Q: Record<string, string> = { ongoing: "ongoing", completed: "tamat", hiatus: "hiatus" };
const KIRYUU_SORT: Record<string, string> = { update: "latest_update", popular: "popular", rating: "rating", az: "title" };
async function kiryuuProps(path: string): Promise<any> {
  const page = await webFetch(KIRYUU_SITE + path, { referer: KIRYUU_SITE + "/" });
  // pengalihan ke domain lain tidak boleh lolos: gambar yang ditandatangani harus dari halaman Kiryuu sungguhan
  if (!kiryuuHostOk(new URL(page.url).hostname)) throw webErr("Halaman bukan dari Kiryuu", 502);
  const i = page.text.indexOf('data-page="');
  const j = i < 0 ? -1 : page.text.indexOf('"', i + 11);
  if (j < 0 || page.cut) throw webErr("Kiryuu: format halaman berubah, data halaman tidak ditemukan", 502);
  try { return { props: JSON.parse(decodeEnt(page.text.slice(i + 11, j)))?.props || {}, url: page.url }; }
  catch { throw webErr("Kiryuu: data halaman tidak bisa dibaca", 502); }
}
const kiryuuSlug = (id: string) => {
  const v = String(id || "").replace(/^https?:\/\/[^/]+/i, "").replace(/^\/+|\/+$/g, "").replace(/^manga\//, "").split("/")[0];
  if (/^\d+$/.test(v)) throw webErr("Komik Kiryuu ini berasal dari situs lama. Cari lagi judulnya di Kiryuu.", 410);
  if (!/^[\w%][\w.%-]{0,299}$/.test(v)) throw webErr("ID Kiryuu tidak valid", 400);
  return v;
};
const kiryuuScore = (r: unknown): number | null => { const n = Number(r); return Number.isFinite(n) && n > 0 && n <= 10 ? Math.round(n * 10) / 10 : null; };
async function kiryuuSearchPage(srcPage: number, q: string, o: Opt): Promise<{ items: any[]; hasNext: boolean }> {
  const p = new URLSearchParams();
  if (srcPage > 1) p.set("page", String(srcPage));
  if (q) p.set(KIRYUU_Q.search, q);
  p.set(KIRYUU_Q.sort, KIRYUU_SORT[o.sort] || KIRYUU_SORT.update);
  if (o.type) p.append(KIRYUU_Q.type, o.type[0].toUpperCase() + o.type.slice(1));
  if (KIRYUU_STATUS_Q[o.status]) p.set(KIRYUU_Q.status, KIRYUU_STATUS_Q[o.status]);
  for (const g of o.genres.slice(0, 1)) p.append(KIRYUU_Q.genre, g);
  const { props } = await kiryuuProps("/manga?" + p);
  const list = props?.mangas;
  const items = await Promise.all((Array.isArray(list?.data) ? list.data : []).filter((m: any) => m?.slug && String(m.type || "") !== "Novel").map(async (m: any) => ({
    id: String(m.slug), title: decodeEnt(String(m.title || m.slug)), cover: await coverUrl(String(m.poster || ""), KIRYUU_SITE + "/"),
    type: String(m.type || "").toLowerCase(), score: kiryuuScore(m.rating),
  })));
  return { items, hasNext: !!list?.next_page_url };
}
// "Lookism Chapter 639" → "" (hanya nomor); judul sungguhan ("Chapter 12 - Pertemuan") tetap dipakai
const kiryuuChTitle = (t: unknown) => { const s = String(t || "").trim(); return /^(?:.*\s)?(?:chapter|ch\.?)\s*[\d.]+$/i.test(s) ? "" : s.slice(0, 200); };
function kiryuuChapterList(slug: string, m: any): Chapter[] {
  const out: Chapter[] = [];
  for (const c of Array.isArray(m?.chapters) ? m.chapters : []) {
    const n = String(c?.chapter_number ?? "").trim();
    if (!/^\d{1,6}(?:\.\d{1,3})?$/.test(n)) continue;
    const url = `${KIRYUU_SITE}/manga/${slug}/chapter/${n}`;
    const at = c.created_at && !isNaN(Date.parse(c.created_at)) ? new Date(c.created_at).toISOString() : null;
    out.push({ id: url, ch: n, title: kiryuuChTitle(c.title), at, url });
  }
  return out;
}
async function kiryuuChapters(id: string): Promise<Chapter[]> {
  const slug = kiryuuSlug(id);
  const { props } = await kiryuuProps(`/manga/${slug}`);
  if (!props?.manga?.id) throw webErr("Seri Kiryuu tidak ditemukan", 404);
  return kiryuuChapterList(String(props.manga.slug || slug), props.manga);
}
const KIRYUU_STATUS: Record<string, string> = { Ongoing: "ongoing", Completed: "completed", "On Hiatus": "hiatus", Hiatus: "hiatus", Cancelled: "dropped", Dropped: "dropped" };
async function kiryuuDetail(id: string): Promise<Detail> {
  const slug = kiryuuSlug(id);
  const { props } = await kiryuuProps(`/manga/${slug}`);
  const m = props?.manga;
  if (!m?.id) throw webErr("Seri Kiryuu tidak ditemukan", 404);
  const real = String(m.slug || slug);
  const genres = (Array.isArray(m.genres) ? m.genres : []).map((g: any) => decodeEnt(String(g?.name || ""))).filter(Boolean);
  const people = [m.author, m.artist].map((x: unknown) => String(x || "").trim()).filter((x: string) => x && x !== "-");
  return {
    manga: {
      id: real, title: decodeEnt(String(m.title || real)), cover: await coverUrl(String(m.poster || ""), KIRYUU_SITE + "/"),
      desc: stripTags(String(m.synopsis || "").replace(/\r?\n/g, "\n")).trim(),
      tags: [...genres, String(m.type || "")].filter(Boolean).slice(0, 8), status: KIRYUU_STATUS[String(m.status || "")] || normStatus(m.status),
      author: [...new Set(people)].join(", "), url: `${KIRYUU_SITE}/manga/${real}`,
      views: Number.isFinite(Number(m.views_count)) ? Number(m.views_count) : null, score: kiryuuScore(m.rating), publisher: "",
    },
    chapters: kiryuuChapterList(real, m),
  };
}
// Hanya domain Kiryuu yang dikenal: domain dari KIRYUU_SITE (bagian "kiryuu.xxx" ke kanan) + secret KIRYUU_HOSTS
// (dipisah koma, mis. "kiryuu.id,kiryuu.co") bila situs pindah domain. Tanpa daftar ini siapa pun yang mendaftarkan
// "kiryuu.apa-saja" bisa membuat server menandatangani gambar dari halaman buatannya.
const kiryuuHosts = () => {
  const out: string[] = [];
  try {
    const labels = new URL(KIRYUU_SITE).hostname.toLowerCase().split(".");
    const i = labels.findIndex((l) => l === "kiryuu");
    out.push(labels.slice(i >= 0 ? i : 0).join("."));
  } catch { /* KIRYUU_SITE tidak valid: hanya KIRYUU_HOSTS */ }
  (Deno.env.get("KIRYUU_HOSTS") || "").split(",").map((x) => x.trim().toLowerCase().replace(/^\.+/, "")).filter(Boolean).forEach((x) => out.push(x));
  return out;
};
let KIRYUU_HOSTS = kiryuuHosts();
const kiryuuHostOk = (h: string) => KIRYUU_HOSTS.some((d) => h === d || h.endsWith("." + d));
async function kiryuuPages(id: string) {
  const u = safeUrl(id);
  if (!kiryuuHostOk(u.hostname)) throw webErr("Link bukan dari Kiryuu", 400);
  const m = u.pathname.match(/^\/manga\/([\w%][\w.%-]{0,299})\/chapter\/(\d{1,6}(?:\.\d{1,3})?)\/?$/);
  if (!m) throw webErr("Alamat chapter Kiryuu tidak valid", 400);
  const { props, url } = await kiryuuProps(`/manga/${m[1]}/chapter/${m[2]}`);
  const imgs = (Array.isArray(props?.chapter?.images) ? props.chapter.images : []).slice().sort((x: any, y: any) => Number(x?.order || 0) - Number(y?.order || 0));
  const out: string[] = [];
  for (const x of imgs) {
    const raw = String(x?.r2_url || x?.image_path || "");
    try { const iu = new URL(raw, url); if (iu.protocol === "https:" && !out.includes(iu.href)) out.push(iu.href); } catch { /* alamat gambar rusak: lewati */ }
  }
  return { ref: url, images: out };
}

/* ---------- BacaKomik (WordPress, HTML; dari ekstensi Keiyoushi "BacaKomik") ---------- */
// ID komik = slug di /komik/<slug>/, ID chapter = slug halaman chapter (/<slug>/). Alamat situs bisa diganti lewat
// secret BACAKOMIK_SITE bila pindah domain; data lama tetap berlaku karena yang disimpan hanya slug.
let BK_SITE = (Deno.env.get("BACAKOMIK_SITE") || "https://bacakomik.my").replace(/\/+$/, "");
const bkSlug = (id: string) => { const v = String(id || "").replace(/^https?:\/\/[^/]+/i, "").replace(/^\/+|\/+$/g, "").replace(/^komik\//, ""); if (!/^[\w%.-]{1,200}$/.test(v)) throw webErr("ID BacaKomik tidak valid", 400); return v; };
const bkSlugOf = (href: string, comic: boolean) => { try { const p = new URL(href, BK_SITE).pathname.replace(/^\/+|\/+$/g, ""); return comic ? (p.match(/^komik\/([^/]+)$/)?.[1] || "") : (/^[^/]+$/.test(p) ? p : ""); } catch { return ""; } };
async function bkFetch(path: string) {
  const page = await webFetch(BK_SITE + path, { referer: BK_SITE + "/" });
  // pengalihan ke domain lain tidak boleh lolos (gambar yang ditandatangani harus dari halaman BacaKomik sungguhan)
  const h = new URL(page.url).hostname;
  if (!/(^|\.)bacakomik\.[a-z.]+$/i.test(h) && h !== new URL(BK_SITE).hostname) throw webErr("Halaman bukan dari BacaKomik", 502);
  return page;
}
const BK_SORT: Record<string, string> = { update: "update", popular: "popular", az: "title", za: "titlereverse" };
async function bkPage(srcPage: number, q: string, o: Opt) {
  const u = new URL(BK_SITE + "/daftar-komik/" + (srcPage > 1 ? `page/${srcPage}/` : ""));
  if (q) u.searchParams.set("title", q);
  u.searchParams.set("order", BK_SORT[o.sort] || "update");
  if (o.type) u.searchParams.set("type", o.type[0].toUpperCase() + o.type.slice(1));
  if (o.status) u.searchParams.set("status", o.status);
  for (const g of o.genres) u.searchParams.append("genre[]", g);
  const page = await bkFetch(u.pathname + u.search), html = page.text;
  const items: any[] = [];
  for (const m of html.matchAll(/<div\b[^>]*class=["'][^"']*\banimepost\b[^"']*["'][^>]*>/gi)) {
    const b = block(html.slice(m.index!), /<div\b[^>]*>/i);
    const href = b.match(/<a\b[^>]*href=["']([^"']+)["']/i)?.[1] || "", id = bkSlugOf(href, true);
    const title = stripTags(b.match(/<h4\b[^>]*>([\s\S]*?)<\/h4>/i)?.[1] || "");
    if (!id || !title) continue;
    const img = imgSrc(b.match(/<img\b[^>]*>/i)?.[0] || "", page.url);
    const tp = (b.match(/\btypeflag\s+(manga|manhwa|manhua)\b/i)?.[1] || o.type || "").toLowerCase();
    // skor = angka terakhir setelah judul di kartu (mis. 7.3)
    const after = b.slice(Math.max(0, b.search(/<\/h4>/i)));
    const sc = [...after.matchAll(/>\s*(\d{1,2}(?:[.,]\d{1,2})?)\s*</g)].pop()?.[1];
    items.push({ id, title, cover: await coverUrl(img, BK_SITE + "/"), type: tp, score: toScore(sc || "") });
  }
  // tautan halaman berikutnya bisa ikut tampil walau hasilnya sedikit; halaman yang tidak penuh = halaman terakhir
  return { items, hasNext: items.length >= 10 && /class=["'][^"']*\bnext\b[^"']*page-numbers|page-numbers[^"']*\bnext\b/i.test(html) };
}
function bkChapters(html: string, base: string): Chapter[] {
  const list = block(html, /<(?:ul|div)\b[^>]*id=["']chapter_list["'][^>]*>/i);
  const out: Chapter[] = [];
  for (const li of tagPairs(list, "li")) {
    const lc = block(li.inner, /<[a-z]+\b[^>]*class=["'][^"']*\blchx\b[^"']*["'][^>]*>/i) || li.inner;
    const a = lc.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const url = abs(a[1], base), id = bkSlugOf(url, false), name = stripTags(a[2]);
    if (!id) continue;
    const dt = stripTags(block(li.inner, /<[a-z]+\b[^>]*class=["'][^"']*\bdt\b[^"']*["'][^>]*>/i));
    out.push({ id, ch: chNumFrom(name, url), title: chTitleFrom(name), at: parseWebDate(dt), url });
  }
  return out;
}
async function bkDetail(id: string): Promise<Detail> {
  const slug = bkSlug(id), page = await bkFetch(`/komik/${slug}/`), h = page.text;
  const listAt = h.search(/id=["']chapter_list["']/i);
  const top = h.slice(0, listAt > 0 ? listAt : h.length);
  const info = block(top, /<div\b[^>]*class=["'][^"']*\binfoanime\b[^"']*["'][^>]*>/i) || top;
  // baris info: <span><b>Status:</b> Berjalan</span> dst.
  const spe = (label: string) => {
    for (const sp of tagPairs(info, "span")) { const t = stripTags(sp.inner); const m = t.match(new RegExp(`^\\s*(?:${label})\\s*:\\s*(.+)$`, "i")); if (m) return m[1].trim(); }
    return "";
  };
  const title = stripTags(top.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || "").replace(/^komik\s+/i, "") || metaContent(top, "og:title");
  const thumb = block(top, /<div\b[^>]*class=["'][^"']*\bthumb\b[^"']*["'][^>]*>/i);
  const cover = imgSrc(thumb.match(/<img\b[^>]*>/i)?.[0] || "", page.url);
  // skor: angka satu-satunya di antara sampul dan baris info (mis. 7.3); juga dicoba penanda rating yang umum
  const thumbAt = top.search(/class=["'][^"']*\bthumb\b/i), speAt = top.search(/class=["'][^"']*\bspe\b|Judul\s+Alternatif/i);
  const near = thumbAt >= 0 && speAt > thumbAt ? top.slice(thumbAt, speAt) : "";
  const score = toScore(near.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "").match(/>\s*(\d{1,2}(?:[.,]\d{1,2})?)\s*</)?.[1]
    || top.match(/itemprop=["']ratingValue["'][^>]*content=["']([\d.,]+)/i)?.[1] || "");
  const tags = [...block(info, /<div\b[^>]*class=["'][^"']*\bgenre-info\b[^"']*["'][^>]*>/i).matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].map((x) => stripTags(x[1])).filter(Boolean);
  const type = spe("Jenis\\s+Komik");
  const descBox = block(h, /<div\b[^>]*class=["'][^"']*\bentry-content-single\b[^"']*["'][^>]*>/i);
  const pText = [...descBox.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((x) => stripTags(x[1])).filter(Boolean).join("\n\n");
  const desc = (pText.split(/bercerita tentang\s+/i)[1] || pText || metaContent(top, "og:description")).trim();
  return {
    manga: { id: slug, title, cover: await coverUrl(cover, BK_SITE + "/"), desc, tags: [...tags, ...(type ? [type] : [])].slice(0, 8),
      status: normStatus(spe("Status")), author: spe("Author|Pengarang"), url: page.url, publisher: spe("Serialisasi").slice(0, 120),
      views: toNum(spe("Jumlah\\s+Pembaca")), score },
    chapters: bkChapters(h, page.url),
  };
}
async function bkPages(id: string) {
  const page = await bkFetch(`/${bkSlug(id)}/`);
  const html = dropBlocks(page.text, "noscript");
  const out: string[] = [];
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const t = m[0];
    if (!/\balt=["'][^"']*chapter/i.test(t)) continue;
    // sebagian gambar memakai cadangan di onerror="this.src='...'" (server gambar utama sering mati)
    const alt = t.match(/onerror=["'][^"']*src\s*=\s*\\?'([^'\\]+)\\?'/i)?.[1];
    const u = alt ? abs(alt, page.url) : imgSrc(t, page.url);
    if (u && !out.includes(u)) out.push(u);
  }
  return { ref: page.url, images: out };
}
async function bkFilters(): Promise<Filters> {
  const html = (await bkFetch("/daftar-komik/")).text, genres: { id: string; name: string }[] = [];
  for (const m of html.matchAll(/<input\b[^>]*name=["']genre\[\]["'][^>]*>\s*(?:<label\b[^>]*>([\s\S]*?)<\/label>)?/gi)) {
    const id = attr(m[0], "value"); if (!id || genres.some((g) => g.id === id)) continue;
    genres.push({ id, name: stripTags(m[1] || "") || id });
  }
  return { genres: genres.sort((a, b) => a.name.localeCompare(b.name)), status: ["ongoing", "completed", "hiatus"], maxGenres: 10 };
}

/* ---------- WestManga (API JSON + visit token) ---------- */
let WEST_SITES = (Deno.env.get("WEST_SITE") || "https://v1.westmanga.my,https://v1.westmanga.top").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean);
let westBase = WEST_SITES[0];
let westVisit: { token: string; exp: number } | null = null;
const WEST_TYPE: Record<string, string> = { JP: "manga", KR: "manhwa", CN: "manhua" };
const WEST_COUNTRY: Record<string, string> = { manga: "JP", manhwa: "KR", manhua: "CN" };
const westAbs = (u: string | null | undefined) => (!u ? "" : /^https?:/i.test(u) ? u : westBase + (u.startsWith("/") ? "" : "/") + u);
async function westVisitToken(force = false) {
  if (!force && westVisit && Date.now() < westVisit.exp - 5 * 60e3) return westVisit.token;
  try {
    const j = (await webFetch(`${westBase}/api/visit-token`, { json: true, referer: westBase + "/", headers: { "X-Requested-With": "XMLHttpRequest" } })).json();
    if (j?.status && j.token) { westVisit = { token: String(j.token), exp: j.expires_at ? Number(j.expires_at) * 1000 : Date.now() + 3600e3 }; return westVisit.token; }
  } catch (_) { /* tanpa token tetap dicoba */ }
  if (force) westVisit = null;
  return westVisit?.token || "";
}
async function westApi(path: string): Promise<any> {
  let lastErr: any = null;
  for (const base of [westBase, ...WEST_SITES.filter((b) => b !== westBase)]) {
    westBase = base;
    for (const force of [false, true]) {
      try {
        const tok = await westVisitToken(force);
        return (await webFetch(base + path, { json: true, referer: base + "/", headers: { "X-Requested-With": "XMLHttpRequest", ...(tok ? { "X-WM-Visit": tok } : {}) } })).json();
      } catch (e: any) {
        lastErr = e;
        if (!/\b(403|404)\b/.test(e?.message || "") || force) break;
      }
    }
  }
  throw lastErr || webErr("WestManga tidak bisa dihubungi", 502);
}
const westSlug = (s: string) => { if (!/^[\w.%-]{1,200}$/.test(s)) throw webErr("ID WestManga tidak valid", 400); return s; };
async function westBrowse(page: number, q: string, o: Opt) {
  const p = new URLSearchParams({ page: String(page), per_page: String(o.limit), type: "Comic", orderBy: o.sort === "popular" ? "Popular" : o.sort === "az" ? "Az" : o.sort === "za" ? "Za" : "Update" });
  if (q) p.set("q", q);
  if (o.type) p.set("country", WEST_COUNTRY[o.type]);
  if (o.status) p.set("status", o.status[0].toUpperCase() + o.status.slice(1));
  o.genres.forEach((g) => p.append("genre[]", g));
  const j = await westApi(`/api/contents?${p}`);
  const items = await Promise.all((j?.data || []).filter((m: any) => m?.slug).map(async (m: any) => ({
    id: String(m.slug), title: String(m.title || m.slug), cover: await coverUrl(westAbs(m.cover), westBase + "/"), type: WEST_TYPE[String(m.country_id || "")] || o.type || "", score: pickScore(m, m.stats), alt: altOf(m),
  })));
  const pg = j?.paginator || {};
  const last = pg.last_page != null ? Number(pg.last_page) : null;
  return { items, hasNext: last != null ? Number(pg.current_page || page) < last : items.length >= o.limit };
}
const WEST_STATUS: Record<string, string> = { ongoing: "ongoing", completed: "completed", hiatus: "hiatus" };
async function westDetail(id: string): Promise<Detail> {
  const d = (await westApi(`/api/comic/${encodeURIComponent(westSlug(id))}`))?.data;
  if (!d?.slug) throw webErr("Seri WestManga tidak ditemukan", 404);
  const type = WEST_TYPE[String(d.country_id || "")] || "";
  const chapters: Chapter[] = (d.chapters || []).filter((c: any) => c?.slug).map((c: any) => {
    const num = String(c.number ?? "").trim(), n = Number(num.replace(",", "."));
    return { id: String(c.slug), ch: num ? (Number.isFinite(n) ? String(n) : num) : null, title: "",
      at: c.updated_at?.time ? new Date(Number(c.updated_at.time) * 1000).toISOString() : null, url: `${westBase}/view/${c.slug}` };
  });
  return {
    manga: {
      id: String(d.slug), title: String(d.title || d.slug), cover: await coverUrl(westAbs(d.cover), westBase + "/"),
      desc: stripTags(String(d.sinopsis || "").replace(/<\/p>\s*<p[^>]*>/gi, "\n\n").replace(/<br\s*\/?>/gi, "\n")).trim(),
      tags: [...(type ? [type[0].toUpperCase() + type.slice(1)] : []), ...((d.genres || []).map((g: any) => g?.name).filter(Boolean))].slice(0, 8),
      status: WEST_STATUS[String(d.status || "").toLowerCase()] || normStatus(d.status), author: String(d.author || ""), url: `${westBase}/comic/${d.slug}`,
      views: pickViews(d, d.stats), score: pickScore(d, d.stats), publisher: pickPublisher(d),
    },
    chapters,
  };
}
async function westPages(id: string) {
  const d = (await westApi(`/api/v/${encodeURIComponent(westSlug(id))}`))?.data;
  return { ref: westBase + "/", images: (d?.images || []).map((x: string) => westAbs(x)).filter(Boolean) as string[] };
}

/* ---------- pintu per sumber ---------- */
const srcPerPage: Record<string, number> = {};
// Komiku & Kiryuu punya ukuran halaman sendiri: ambil halaman sumber yang menutupi rentang yang diminta lalu potong
// canLearn: ukuran halaman sumber hanya dipelajari dari penelusuran tanpa kata kunci/filter, supaya satu
// permintaan khusus tidak meracuni cache untuk semua orang.
async function windowed(src: string, page: number, limit: number, fetchPage: (sp: number) => Promise<{ items: any[]; hasNext: boolean }>, canLearn = true) {
  const cache = new Map<number, { items: any[]; hasNext: boolean }>();
  const get = async (sp: number) => { if (!cache.has(sp)) cache.set(sp, await fetchPage(sp)); return cache.get(sp)!; };
  const start = (page - 1) * limit, end = start + limit;
  let per = srcPerPage[src];
  if (!per) {
    const f = await get(1);
    if (!f.hasNext) return { items: f.items.slice(start, end), hasNext: f.items.length > end };
    per = Math.min(100, Math.max(1, f.items.length));
    if (canLearn) srcPerPage[src] = per;
  }
  const out: any[] = [];
  let hasNext = false;
  for (let sp = Math.floor(start / per) + 1; sp <= Math.floor((end - 1) / per) + 1; sp++) {
    const r = await get(sp), base = (sp - 1) * per;
    r.items.forEach((it, i) => { if (base + i >= start && base + i < end) out.push(it); });
    hasNext = base + r.items.length > end || r.hasNext;
    if (!r.hasNext || !r.items.length) { hasNext = base + r.items.length > end; break; }
  }
  return { items: out, hasNext };
}
async function browse(src: Source, page: number, q: string, o: Opt) {
  if (src === "shinigami") return await shngBrowse(page, q, o);
  const plain = !q && !o.genres.length && !o.type && !o.status;
  if (src === "komiku") return await windowed("komiku", page, o.limit, (sp) => komikuPage(sp, q, o), plain);
  if (src === "kiryuu") return await windowed("kiryuu", page, o.limit, (sp) => kiryuuSearchPage(sp, q, o), plain);
  if (src === "bacakomik") return await windowed("bacakomik", page, o.limit, (sp) => bkPage(sp, q, o), plain);
  return await westBrowse(page, q, o);
}
/* ---------- daftar filter per sumber (genre asli dari penyedia) ---------- */
type Filters = { genres: { id: string; name: string }[]; status: Status[]; maxGenres: number };
const KOMIKU_GENRES = "academy:Academy,action:Action,adaptation:Adaptation,adult:Adult,adventure:Adventure,apocalypse:Apocalypse,beasts:Beasts,blacksmith:Blacksmith,comedy:Comedy,cooking:Cooking,crime:Crime,crossdressing:Crossdressing,dark-fantasy:Dark Fantasy,demons:Demons,doujinshi:Doujinshi,drama:Drama,ecchi:Ecchi,entertainment:Entertainment,fantasy:Fantasy,game:Game,gender-bender:Gender Bender,genderswap:Genderswap,genius:Genius,ghosts:Ghosts,gore:Gore,gyaru:Gyaru,harem:Harem,historical:Historical,horror:Horror,isekai:Isekai,josei:Josei,knight:Knight,magic:Magic,magical-girls:Magical Girls,martial-art:Martial Art,martial-arts:Martial Arts,mature:Mature,mc-rebirth:MC Rebirth,mecha:Mecha,medical:Medical,military:Military,monster:Monster,monster-girls:Monster Girls,monsters:Monsters,murim:Murim,music:Music,mystery:Mystery,office-workers:Office Workers,one-shot:One Shot,police:Police,psychological:Psychological,regression:Regression,reincarnation:Reincarnation,revenge:Revenge,romance:Romance,school:School,school-life:School Life,sci-fi:Sci-fi,seinen:Seinen,sexual-violence:Sexual Violence,shoujo:Shoujo,shoujo-ai:Shoujo Ai,shounen:Shounen,shounen-ai:Shounen Ai,slice-of-life:Slice of Life,slow-life:Slow Life,smut:Smut,sports:Sports,strategy:Strategy,super-power:Super Power,supernatural:Supernatural,survival:Survival,sword-fight:Sword Fight,sword-master:Sword Master,system:System,thriller:Thriller,tragedy:Tragedy,trauma:Trauma,vampire:Vampire,villainess:Villainess,violence:Violence,xianxia:Xianxia,xuanhuan:Xuanhuan,yuri:Yuri";
const SHNG_GENRES = "action:Action,adaptation:Adaptation,adult:Adult,adventure:Adventure,comedy:Comedy,cooking:Cooking,crime:Crime,demons:Demons,drama:Drama,ecchi:Ecchi,fantasy:Fantasy,fight:Fight,game:Game,gender-bender:Gender Bender,harem:Harem,historical:Historical,horror:Horror,isekai:Isekai,josei-genre:Josei,love:Love,magic:Magic,martial-arts:Martial Arts,mature:Mature,mecha:Mecha,medical:Medical,murim:Murim,mystery:Mystery,philosophical:Philosophical,psychological:Psychological,regression:Regression,revenge:Revenge,romance:Romance,school-life:School Life,sci-fi:Sci-fi,seinen:Seinen,shoujo:Shoujo,shounen:Shounen,slice-of-life:Slice of Life,smut:Smut,sports:Sports,supernatural:Supernatural,thriller:Thriller,tragedy:Tragedy,violence:Violence,wuxia:Wuxia";
const parseList = (s: string) => s.split(",").map((x) => { const [id, ...n] = x.split(":"); return { id, name: n.join(":") }; });
const filterCache = new Map<string, { at: number; data: Filters }>();
async function filters(src: Source): Promise<Filters> {
  const hit = filterCache.get(src);
  if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.data;
  let data: Filters;
  if (src === "komiku") data = { genres: parseList(KOMIKU_GENRES), status: ["ongoing", "completed"], maxGenres: 2 };
  else if (src === "shinigami") data = { genres: parseList(SHNG_GENRES), status: ["ongoing", "completed", "hiatus"], maxGenres: 10 };
  else if (src === "bacakomik") data = await bkFilters();
  else if (src === "kiryuu") {
    const { props } = await kiryuuProps("/manga");
    data = { genres: (Array.isArray(props?.genres) ? props.genres : []).filter((t: any) => t?.slug && t?.name)
      .map((t: any) => ({ id: String(t.slug), name: decodeEnt(String(t.name)) })).sort((a: any, b: any) => a.name.localeCompare(b.name)), status: ["ongoing", "completed", "hiatus"], maxGenres: 1 };
  } else {
    const j = await westApi("/api/contents/genres");
    data = { genres: (j?.data || []).filter((g: any) => g?.id != null).map((g: any) => ({ id: String(g.id), name: String(g.name || g.slug) })).sort((a: any, b: any) => a.name.localeCompare(b.name)),
      status: ["ongoing", "completed", "hiatus"], maxGenres: 10 };
  }
  if (data.genres.length) filterCache.set(src, { at: Date.now(), data });
  return data;
}

async function detail(src: Source, id: string): Promise<Detail> {
  if (src === "shinigami") return await shngDetail(id);
  if (src === "komiku") return await komikuDetail(id);
  if (src === "kiryuu") return await kiryuuDetail(id);
  if (src === "bacakomik") return await bkDetail(id);
  return await westDetail(id);
}
async function chaptersOf(src: Source, id: string): Promise<Chapter[]> {
  if (src === "shinigami") return await shngChapters(id);
  if (src === "kiryuu") return await kiryuuChapters(id);
  return (await detail(src, id)).chapters;
}
async function pages(src: Source, chapterId: string) {
  const r = src === "shinigami" ? await shngPages(chapterId) : src === "komiku" ? await komikuPages(chapterId) : src === "kiryuu" ? await kiryuuPages(chapterId) : src === "bacakomik" ? await bkPages(chapterId) : await westPages(chapterId);
  if (!r.images.length) throw webErr("Tidak menemukan gambar di chapter ini. Mungkin chapter terkunci atau situsnya berubah.", 422);
  return { ref: r.ref, rz: IMG_RESIZE, images: await Promise.all(r.images.map(async (u) => ({ u, p: await signImg(u, r.ref) }))) };
}

/* ---------- Firebase Cloud Messaging ---------- */
let fcmAuth: { token: string; exp: number; project: string } | null = null;
const b64url = (x: string | Uint8Array) => {
  const bytes = typeof x === "string" ? new TextEncoder().encode(x) : x;
  let bin = ""; for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
async function fcmToken() {
  if (fcmAuth && Date.now() < fcmAuth.exp - 60e3) return fcmAuth;
  const raw = Deno.env.get("FCM_SERVICE_ACCOUNT");
  if (!raw) throw new Error("FCM_SERVICE_ACCOUNT missing: isi secret ini di Edge Functions → Secrets (Langkah 6).");
  let sa: any; try { sa = JSON.parse(raw); } catch { throw new Error("FCM_SERVICE_ACCOUNT bukan JSON yang valid. Tempel seluruh isi file kunci dari { sampai }."); }
  const pem = String(sa.private_key || "").replace(/\\n/g, "\n").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64url(JSON.stringify({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  }));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + b64url(sig) }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Login FCM gagal: ${j.error_description || j.error || r.status}`);
  fcmAuth = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000, project: String(sa.project_id) };
  return fcmAuth;
}
type Push = { title: string; body: string; url: string; tag: string; image?: string };
async function fcmSend(token: string, p: Push) {
  const a = await fcmToken();
  const message = {
    token,
    notification: { title: p.title, body: p.body, ...(p.image && /^https:\/\//.test(p.image) ? { image: p.image } : {}) },
    data: { url: p.url, tag: p.tag },
    android: { priority: "HIGH", ttl: "21600s", notification: { channel_id: "ninokuu", tag: p.tag, sound: "default", default_vibrate_timings: true } },
  };
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${a.project}/messages:send`, {
    method: "POST", headers: { Authorization: "Bearer " + a.token, "Content-Type": "application/json" }, body: JSON.stringify({ message }),
  });
  if (r.ok) return;
  const t = await r.text();
  // hanya token yang benar-benar tidak terdaftar lagi yang dihapus (bukan 404 karena proyek/kunci salah)
  // INVALID_ARGUMENT dipakai FCM juga untuk muatan yang salah, jadi hanya yang menyebut token tidak valid yang dihapus
  const gone = /UNREGISTERED|registration-token-not-registered|not a valid FCM registration token/i.test(t);
  let msg = `FCM ${r.status}: ${t.replace(/\s+/g, " ").slice(0, 180)}`;
  if (/SENDER_ID_MISMATCH|SenderId mismatch/i.test(t)) msg = `Kunci FCM_SERVICE_ACCOUNT milik proyek Firebase "${a.project}", tapi aplikasi memakai proyek Firebase lain. Buat kunci dari proyek Firebase yang sama dengan google-services.json aplikasi.`;
  else if (r.status === 404 && !gone) msg = `Proyek Firebase "${a.project}" tidak ditemukan atau Firebase Cloud Messaging API belum aktif. Periksa FCM_SERVICE_ACCOUNT.`;
  else if (r.status === 403 && /PERMISSION_DENIED|cloudmessaging|disabled/i.test(t)) msg = `Firebase Cloud Messaging API belum aktif di proyek "${a.project}" atau kunci tidak punya izin.`;
  throw Object.assign(new Error(msg), { gone });
}
// kirim ke banyak token sekaligus (8 paralel); token mati dihapus dari tabel devices
async function pushTokens(tokens: string[], p: Push) {
  let sent = 0;
  const errors: string[] = [];
  for (let i = 0; i < tokens.length; i += 8) {
    await Promise.all(tokens.slice(i, i + 8).map(async (t) => {
      try { await fcmSend(t, p); sent++; }
      catch (e: any) {
        if (e?.gone) await admin.from("devices").delete().eq("token", t);
        else if (errors.length < 5 && !errors.includes(e?.message)) errors.push(String(e?.message || e));
      }
    }));
  }
  return { sent, errors };
}
// Push ke aplikasi NinoNime (tabel nn_push_tokens). Pesan data-only: NinoNime menampilkan notifikasinya sendiri.
// Bentuk sama dengan yang dikirim Rexxa Bot (kind "ninokuu", id NEGATIF = -id baris notifications).
// Mengembalikan true bila FCM menerima pesan. Kegagalan APA PUN (termasuk proyek Firebase pengirim beda) → false,
// dan pemanggil membiarkan jalur lama (Rexxa Bot + push PWA) bekerja.
async function fcmSendNn(token: string, data: Record<string, string>): Promise<boolean> {
  try {
    const a = await fcmToken();
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${a.project}/messages:send`, {
      method: "POST", headers: { Authorization: "Bearer " + a.token, "Content-Type": "application/json" },
      body: JSON.stringify({ message: { token, android: { priority: "HIGH", ttl: "21600s" }, data } }),
    });
    if (r.ok) return true;
    const t = await r.text();
    if (/UNREGISTERED|registration-token-not-registered|not a valid FCM registration token/i.test(t)) await admin.from("nn_push_tokens").delete().eq("token", token);
    return false;
  } catch { return false; }
}
// token NinoNime per akun (maks. 100 akun per kueri, sama seperti tokensOf)
async function nnTokensOf(userIds: string[]) {
  const m = new Map<string, string[]>();
  for (let i = 0; i < userIds.length; i += 100) {
    const { data } = await admin.from("nn_push_tokens").select("user_id,token").in("user_id", userIds.slice(i, i + 100)).order("token").limit(1000);
    for (const d of (data || []) as any[]) (m.get(String(d.user_id)) || m.set(String(d.user_id), []).get(String(d.user_id))!).push(String(d.token));
  }
  return m;
}
// PostgREST membatasi satu balasan (db-max-rows, bawaan 1000 baris) tanpa pemberitahuan: daftar yang lebih panjang
// terpotong diam-diam. fetchAll membaca halaman demi halaman sampai habis; query WAJIB punya order() yang tetap.
async function fetchAll<T = any>(q: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>, max = 50000): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < max;) {
    const { data, error } = await q(from, from + 999);
    if (error) throw new Error(error.message);
    if (!data?.length) break;
    out.push(...data); from += data.length;
  }
  return out;
}
// maks. 10 perangkat per akun (dijaga database), jadi 100 akun per kueri tetap di bawah batas 1000 baris
async function tokensOf(userIds: string[]) {
  const out: string[] = [];
  for (let i = 0; i < userIds.length; i += 100) {
    const { data } = await admin.from("devices").select("token").in("user_id", userIds.slice(i, i + 100)).order("token").limit(1000);
    (data || []).forEach((d: any) => out.push(d.token));
  }
  return out;
}

/* ---------- chapter baru → notifikasi ---------- */
// gambar notifikasi diunduh oleh setiap HP penerima: pakai alamat asli sampul, bukan proxy (hemat Egress)
const rawImg = (u: string) => { try { const x = new URL(u); return /\/functions\/v1\/ninokuu-api(-dev)?$/.test(x.pathname) && x.searchParams.get("img") || u; } catch { return u; } };
const deepLink = (src: string, id: string) => `ninokuu://comic/${src}/${encodeURIComponent(id)}`;
// Gambar notifikasi diunduh oleh HP penerima, jadi hanya host sampul sumber yang dikenal (https, dan akar domainnya
// salah satu kata kunci di bawah atau domain di secret IMG_HOSTS) yang dipakai; selain itu notifikasi tanpa gambar.
const IMG_ROOTS = ["komiku", "kiryuu", "berkasdrive", "shngm", "shinigami", "westmanga", "bacakomik"];
const IMG_EXTRA = (Deno.env.get("IMG_HOSTS") || "").split(",").map((x) => x.trim().toLowerCase().replace(/^\.+/, "")).filter(Boolean);
function imgHostOk(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return false;
    const h = u.hostname.toLowerCase().replace(/\.+$/, ""), l = h.split(".");
    if (l.length < 2 || /^[\d.]+$/.test(h) || h.includes(":")) return false;
    // akar domain = label sebelum TLD; untuk TLD dua huruf dengan SLD umum (co.id, com.sg) satu label lebih ke kiri
    const sld = l.length >= 3 && l[l.length - 1].length === 2 && ["co", "com", "or", "ac", "go", "net", "org"].includes(l[l.length - 2]);
    if (IMG_ROOTS.includes(l[l.length - (sld ? 3 : 2)])) return true;
    return IMG_EXTRA.some((d) => h === d || h.endsWith("." + d));
  } catch { return false; }
}
async function notifyChapter(src: string, id: string, ch: string) {
  // Judul & sampul diambil dari koleksi MASING-MASING penerima. Satu pengguna tidak bisa menaruh judul/gambar
  // buatannya ke notifikasi orang lain.
  const fol = await fetchAll<any>((a, b) => admin.from("library").select("user_id,title,cover").eq("source", src).eq("comic_id", id).eq("notify", true)
    .order("user_id").range(a, b));
  const groups = new Map<string, { title: string; cover: string; users: string[] }>();
  const seen = new Set<string>();
  for (const f of fol) {
    const uid = String(f.user_id);
    if (seen.has(uid)) continue;
    seen.add(uid);
    const title = clip(f.title, 200).trim() || "Chapter baru";
    const cover = imgHostOk(rawImg(String(f.cover || ""))) ? clip(f.cover, 1000) : "";
    const k = title + "\n" + cover;
    (groups.get(k) || groups.set(k, { title, cover, users: [] }).get(k)!).users.push(uid);
  }
  if (!seen.size) return { users: 0, sent: 0 };
  const body = `Chapter ${clip(ch, 40)} sudah rilis`;
  let sent = 0;
  for (const g of groups.values()) {
    // Pengguna yang punya token NinoNime dikirimi langsung dari sini (tanpa menunggu Rexxa Bot) dan TIDAK dikirimi push PWA/APK Ninokuu,
    // supaya tidak dobel. Lonceng Ninokuu tetap terisi (baris notifications tetap dibuat untuk semua).
    // Baris mereka dibuat dengan pushed_at = now() agar Rexxa Bot tidak ikut mengirim; bila kirim langsung gagal, pushed_at dikosongkan lagi
    // dan semuanya kembali ke jalur lama (bot + push PWA).
    const nn = await nnTokensOf(g.users);
    const viaNn = new Set<string>();
    for (let i = 0; i < g.users.length; i += 500) {
      const part = g.users.slice(i, i + 500);
      const row = (u: string) => ({ user_id: u, title: g.title, body, source: src, comic_id: id, chapter: clip(ch, 40), cover: g.cover || null });
      const withPushed = (u: string) => nn.has(u) ? { ...row(u), pushed_at: new Date().toISOString() } : row(u);
      let ins = await admin.from("notifications").insert(part.map(withPushed)).select("id,user_id");
      if (ins.error && /pushed_at/.test(ins.error.message)) ins = await admin.from("notifications").insert(part.map(row)).select("id,user_id");
      const rows = (ins.data || []) as { id: number; user_id: string }[];
      const failed: number[] = [];
      for (let j = 0; j < rows.length; j += 8) {
        await Promise.all(rows.slice(j, j + 8).map(async (n) => {
          const toks = nn.get(String(n.user_id));
          if (!toks?.length) return;
          const data = { id: String(-Number(n.id)), title: g.title, body, kind: "ninokuu", anime_id: "", episode: "" };
          const oks = await Promise.all(toks.map((t) => fcmSendNn(t, data)));
          if (oks.some(Boolean)) { viaNn.add(String(n.user_id)); sent += oks.filter(Boolean).length; }
          else failed.push(Number(n.id));
        }));
      }
      if (failed.length) await admin.from("notifications").update({ pushed_at: null }).in("id", failed);
    }
    const rest = g.users.filter((u) => !viaNn.has(u));
    const r = await pushTokens(await tokensOf(rest), { title: g.title, body, url: deepLink(src, id), tag: `ch:${src}:${id}`.slice(0, 100), image: g.cover ? rawImg(g.cover) : undefined });
    sent += r.sent;
  }
  return { users: seen.size, sent };
}
// Nomor chapter dari sumber luar dibersihkan: hanya angka wajar (0 – 99999), dibulatkan 2 desimal.
const safeNum = (ch: unknown): number | null => { const n = chNum(ch); return n != null && n >= 0 && n < 100000 ? Math.round(n * 100) / 100 : null; };
// Klaim atomik di database (claim_chapter): dua cron / dua pelapor serentak tidak bisa sama-sama mengirim notifikasi.
// Hanya yang mendapat claimed = true yang mengirim. Kunjungan pertama hanya dicatat. Status chapter dimiliki server;
// judul/sampul dari pemanggil hanya dipakai saat baris dibuat dan tidak pernah dipakai untuk notifikasi orang lain.
async function claimAndNotify(src: Source, id: string, meta: { title: string; cover: string }, label: string | null, num: number | null, maxJump?: number) {
  const { data, error } = await admin.rpc("claim_chapter", {
    p_source: src, p_comic: id, p_title: clip(meta.title, 300), p_cover: meta.cover ? clip(meta.cover, 1000) : null,
    p_chapter: label == null ? null : clip(label, 40), p_num: num, p_max_jump: maxJump ?? null,
  });
  if (error) throw new Error("claim_chapter: " + error.message + " — jalankan ulang ninokuu-schema.sql versi terbaru di SQL Editor, lalu coba lagi.");
  const c = (data || {}) as { claimed?: boolean };
  const notified = c.claimed && label != null ? await notifyChapter(src, id, label) : null;
  return { newest: label, notified };
}
// bandingkan daftar chapter dengan catatan terakhir; kirim notifikasi bila ada nomor yang lebih tinggi
async function applyChapters(src: Source, id: string, list: Chapter[], meta: { title: string; cover: string }, opt: { maxJump?: number } = {}) {
  const top = newestChapter(list);
  const n = top ? safeNum(top.ch) : null;
  return await claimAndNotify(src, id, meta, top && n != null ? String(top.ch) : null, n, opt.maxJump);
}
async function checkChapters() {
  const libs = await fetchAll<any>((a, b) => admin.from("library").select("user_id, source, comic_id, title, cover").eq("notify", true)
    .order("user_id").order("source").order("comic_id").range(a, b), 20000);
  const byUser = new Map<string, any[]>();
  const comics = new Set<string>();
  for (const l of libs) {
    if (!(SOURCES as readonly string[]).includes(l.source) || CRON_SKIP.includes(l.source)) continue;
    comics.add(l.source + "|" + l.comic_id);
    (byUser.get(l.user_id) || byUser.set(l.user_id, []).get(l.user_id)!).push(l);
  }
  if (!comics.size) return { comics: 0, checked: 0, notified: 0 };
  const states = await fetchAll<any>((a, b) => admin.from("comic_state").select("source, comic_id, checked_at").order("source").order("comic_id").range(a, b), 100000);
  const staleOf = new Map<string, number>(states.map((s: any) => [s.source + "|" + s.comic_id, Date.parse(s.checked_at || "") || 0]));
  const stale = (l: any) => staleOf.get(l.source + "|" + l.comic_id) ?? 0;
  // Antrean adil: tiap putaran mengambil komik paling lama tidak dicek dari TIAP pengguna secara bergiliran, jadi satu akun
  // dengan ratusan lonceng tidak bisa menghabiskan jatah (CHECK_PER_RUN) yang seharusnya dibagi rata.
  const lists = [...byUser.values()].map((a) => a.sort((x, y) => stale(x) - stale(y))).sort((a, b) => stale(a[0]) - stale(b[0]));
  const cur = lists.map(() => 0), picked = new Set<string>(), queue: any[] = [];
  for (let more = true; more && queue.length < CHECK_PER_RUN;) {
    more = false;
    for (let j = 0; j < lists.length && queue.length < CHECK_PER_RUN; j++) {
      while (cur[j] < lists[j].length && picked.has(lists[j][cur[j]].source + "|" + lists[j][cur[j]].comic_id)) cur[j]++;
      if (cur[j] >= lists[j].length) continue;
      const c = lists[j][cur[j]++];
      picked.add(c.source + "|" + c.comic_id); queue.push(c); more = true;
    }
  }
  let checked = 0, notified = 0;
  const errors: string[] = [];
  for (const c of queue) {
    try {
      const r = await applyChapters(c.source, c.comic_id, await chaptersOf(c.source, c.comic_id), { title: c.title, cover: c.cover });
      checked++;
      if (r.notified) notified += r.notified.users;
    } catch (e: any) {
      const msg = String(e?.message || e).slice(0, 300);
      // hanya waktu cek & galatnya yang dicatat; nomor chapter terakhir tidak disentuh (tidak bisa mundur lalu memicu notifikasi ganda)
      await admin.from("comic_state").upsert({ source: c.source, comic_id: c.comic_id, checked_at: new Date().toISOString(), last_error: msg }, { onConflict: "source,comic_id" });
      if (errors.length < 5) errors.push(`${c.source}: ${msg}`);
    }
    await sleep(CHECK_DELAY);
  }
  return { comics: comics.size, checked, notified, errors };
}

/* ---------- pengumuman developer ---------- */
async function pushAnnouncements() {
  const { data: anns } = await admin.from("announcements").select("*").eq("push", true).is("pushed_at", null).order("created_at").limit(3);
  const out: any[] = [];
  for (const a of anns || []) {
    // tandai dulu agar tidak terkirim dua kali bila cron berjalan bersamaan
    const { data: claimed } = await admin.from("announcements").update({ pushed_at: new Date().toISOString() }).eq("id", a.id).is("pushed_at", null).select("id");
    if (!claimed?.length) continue;
    const users = await fetchAll<any>((x, y) => admin.from("profiles").select("id").eq("banned", false).order("id").range(x, y), 100000);
    const ids = users.map((u: any) => u.id as string);
    for (let i = 0; i < ids.length; i += 500) {
      // announcement_id: notifikasi ikut terhapus bila pengumuman ditarik developer
      const rows = ids.slice(i, i + 500).map((u: string) => ({ user_id: u, title: String(a.title).slice(0, 200), body: String(a.body || "Pengumuman dari Developer").slice(0, 500), announcement_id: a.id }));
      const { error } = await admin.from("notifications").insert(rows);
      // skema lama (belum ada kolom announcement_id) → simpan tanpa kolom itu
      if (error && /announcement_id/.test(error.message)) await admin.from("notifications").insert(rows.map(({ announcement_id: _x, ...r }: any) => r));
    }
    const tokens = (await tokensOf(ids)).slice(0, PUSH_MAX);
    const r = await pushTokens(tokens, { title: a.title, body: a.body || "Pengumuman dari Developer", url: "ninokuu://chat", tag: `ann:${a.id}` });
    out.push({ id: a.id, users: ids.length, sent: r.sent, errors: r.errors });
  }
  return out;
}

/* ---------- rilis baru → notifikasi ke semua HP ---------- */
// Tiap jalan cron (global saja; Ninokuu Dev tidak menjalankan cron) rilis APK terbaru di GitHub dicek. Versi yang lebih
// baru dari yang terakhir diumumkan → push sekali ke semua HP: ketuk = halaman unduh pembaruan (alamat https biasa, jadi
// aplikasi versi lama pun bisa membukanya). Jalan pertama hanya mencatat versi sekarang (tidak mengumumkan ulang).
// Tanpa kunci rahasia: API publik GitHub (cadangan: halaman rilisnya) dan cron_claim mencegah dua cron serentak.
const GH_REPO = Deno.env.get("GITHUB_REPO") || "Rexxaply/NinoKuu-Manga";
const UPDATE_PAGE = Deno.env.get("UPDATE_URL") || "https://ninokuu.site/update/";
const cmpVer = (a: string, b: string) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
async function latestRelease(): Promise<{ version: string; notes: string[] } | null> {
  try {
    const r = await fetchT(`https://api.github.com/repos/${GH_REPO}/releases/tags/apk-terbaru`, { headers: { Accept: "application/vnd.github+json", "User-Agent": "ninokuu-api" } }, 10000);
    if (r.ok) {
      const j = await r.json();
      const version = String(j?.name || "").match(/v(\d+\.\d+\.\d+)/i)?.[1];
      if (version) return { version, notes: String(j?.body || "").split(/\r?\n/).map((x) => x.trim()).filter((x) => /^[-*•]\s/.test(x)).map((x) => x.replace(/^[-*•]\s*/, "")) };
    } else await r.body?.cancel().catch(() => {});
  } catch { /* API GitHub dibatasi / tidak bisa dihubungi → halaman rilis */ }
  const html = (await webFetch(`https://github.com/${GH_REPO}/releases/tag/apk-terbaru`, { timeout: 12000 })).text;
  const version = html.match(/Ninokuu v(\d+\.\d+\.\d+) \(build \d+\)/i)?.[1];
  return version ? { version, notes: [] } : null;
}
async function announceRelease() {
  const rel = await latestRelease();
  if (!rel) return { skipped: "versi rilis tidak terbaca" };
  const { data: st } = await admin.from("server_state").select("v").eq("k", "release").maybeSingle();
  const last = String(st?.v?.version || "");
  if (last && cmpVer(rel.version, last) <= 0) return { version: rel.version, same: true };
  await admin.from("server_state").upsert({ k: "release", v: { version: rel.version, at: new Date().toISOString() }, updated_at: new Date().toISOString() });
  if (!last) return { version: rel.version, first: true };
  // isi notifikasi: dua poin pertama dari Ringkasan changelog (tanpa awalan "Baru:")
  const pts = rel.notes.filter((x) => !/^(Unduh|Pembaruan bisa)/i.test(x)).slice(0, 2).map((x) => x.replace(/^(Baru|Perbaikan)\s*:\s*/i, ""));
  const body = clip(pts.length ? pts.join(" · ") + ". Ketuk untuk memperbarui." : "Ketuk untuk mengunduh pembaruannya.", 230);
  const users = await fetchAll<any>((x, y) => admin.from("profiles").select("id").eq("banned", false).order("id").range(x, y), 100000);
  const tokens = (await tokensOf(users.map((u: any) => u.id as string))).slice(0, PUSH_MAX);
  if (!tokens.length || !Deno.env.get("FCM_SERVICE_ACCOUNT")) return { version: rel.version, sent: 0 };
  const r = await pushTokens(tokens, { title: `Ninokuu ${rel.version} tersedia`, body, url: UPDATE_PAGE, tag: "release" });
  return { version: rel.version, from: last, sent: r.sent, errors: r.errors };
}

/* ---------- bersih-bersih ---------- */
async function cleanup() {
  const { data: paths, error } = await admin.rpc("chat_cleanup", { older_than: "30 days" });
  let images = 0;
  if (!error) {
    const files = (Array.isArray(paths) ? paths : []).map((p: any) => (typeof p === "string" ? p : p?.chat_cleanup)).filter((p: any) => typeof p === "string" && p);
    for (let i = 0; i < files.length; i += 100) { await admin.storage.from("chat-images").remove(files.slice(i, i + 100)); images += Math.min(100, files.length - i); }
  }
  // gambar yatim (tidak dipakai pesan mana pun, > 1 hari): hapus lewat Storage API, maks. 200 per jalan
  let orphans = 0;
  const { data: orph, error: orphErr } = await admin.rpc("chat_orphan_images", { p_limit: 200 });
  if (!orphErr) {
    const names = (Array.isArray(orph) ? orph : []).map((x: any) => (typeof x === "string" ? x : x?.chat_orphan_images)).filter((x: any) => typeof x === "string" && x);
    for (let i = 0; i < names.length; i += 100) {
      const { error: rmErr } = await admin.storage.from("chat-images").remove(names.slice(i, i + 100));
      if (!rmErr) orphans += Math.min(100, names.length - i);
    }
  }
  const week = new Date(Date.now() - 7 * 864e5).toISOString();
  await admin.from("notifications").delete().lt("created_at", week);
  await admin.from("chapter_reports").delete().lt("created_at", week);
  return { chatError: error?.message || null, images, orphans, orphanError: orphErr?.message || null };
}

async function runCron(force: boolean) {
  const at = new Date().toISOString();
  if (force) {
    await admin.from("server_state").upsert({ k: "cron", v: { at, running: true }, updated_at: at });
  } else {
    // klaim atomik: dua pemanggil serentak tidak bisa sama-sama menjalankan cron
    const { data: ok, error } = await admin.rpc("cron_claim", { p_key: "cron", p_gap: `${Math.round(CRON_GAP / 1000)} seconds` });
    if (error) throw new Error("cron_claim belum ada. Jalankan ulang ninokuu-schema.sql versi terbaru di SQL Editor. [" + error.message + "]");
    if (!ok) {
      const { data: st } = await admin.from("server_state").select("v").eq("k", "cron").maybeSingle();
      const last = Date.parse(st?.v?.at || "") || 0;
      return { skipped: true, next_in_s: Math.max(1, Math.ceil((CRON_GAP - (Date.now() - last)) / 1000)) };
    }
  }
  const result: any = { at };
  for (const [k, fn] of [["chapters", checkChapters], ["announcements", pushAnnouncements], ["release", announceRelease], ["cleanup", cleanup]] as const) {
    try { result[k] = await (fn as () => Promise<unknown>)(); } catch (e: any) { result[k] = { error: String(e?.message || e) }; }
  }
  await admin.from("server_state").upsert({ k: "cron", v: { at, result }, updated_at: new Date().toISOString() });
  return result;
}

/* ---------- data chapter dari aplikasi (sumber yang memblokir server) ---------- */
const clip = (x: unknown, n: number) => String(x ?? "").slice(0, n);
function cleanChapters(x: unknown): Chapter[] {
  return (Array.isArray(x) ? x : []).slice(0, 3000).filter((c: any) => c && c.id).map((c: any) => ({
    id: clip(c.id, 300), ch: c.ch == null ? null : clip(c.ch, 20), title: clip(c.title, 150),
    at: c.at && !isNaN(Date.parse(c.at)) ? new Date(c.at).toISOString() : null, url: /^https:\/\//.test(String(c.url || "")) ? clip(c.url, 500) : "",
  }));
}

/* ---------- Domain sumber (tabel app_config "sources", diatur di Panel developer) ----------
   Urutan: Domain sumber → secret Supabase → bawaan. Dibaca ulang paling sering tiap 5 menit. Hanya https://nama.domain. */
const ENV_SITES = { SHNGM_API, SHNGM_SITE, KOMIKU_SITE, KOMIKU_API, KIRYUU_SITE, BK_SITE, WEST_SITES: [...WEST_SITES] };
let cfgAt = 0, cfgKey = "";
const cfgOrigin = (u: unknown) => { try { const x = new URL(String(u || "").trim()); return x.protocol === "https:" && x.hostname.includes(".") && !/^[\d.]+$/.test(x.hostname) && !x.username && (!x.port || x.port === "443") ? x.origin : ""; } catch { return ""; } };
async function applySourceConfig() {
  if (Date.now() - cfgAt < 5 * 60e3) return;
  cfgAt = Date.now();
  const { data, error } = await admin.from("app_config").select("value").eq("key", "sources").maybeSingle();
  if (error) return;   // tabel belum ada (skema lama) → tetap pakai secret/bawaan
  const v: any = data?.value || {};
  const key = JSON.stringify(v);
  if (key === cfgKey) return;
  cfgKey = key;
  const site = (s: string) => cfgOrigin(String(v?.[s]?.site || "").split(",")[0]), api = (s: string) => cfgOrigin(v?.[s]?.api);
  SHNGM_API = api("shinigami") || ENV_SITES.SHNGM_API; SHNGM_SITE = site("shinigami") || ENV_SITES.SHNGM_SITE;
  KOMIKU_API = api("komiku") || ENV_SITES.KOMIKU_API; KOMIKU_SITE = site("komiku") || ENV_SITES.KOMIKU_SITE;
  KIRYUU_SITE = site("kiryuu") || ENV_SITES.KIRYUU_SITE; KIRYUU_HOSTS = kiryuuHosts();
  BK_SITE = site("bacakomik") || ENV_SITES.BK_SITE;
  const ws = String(v?.westmanga?.site || "").split(",").map(cfgOrigin).filter(Boolean);
  WEST_SITES = ws.length ? ws : ENV_SITES.WEST_SITES;
  if (!WEST_SITES.includes(westBase)) { westBase = WEST_SITES[0]; westVisit = null; }
  srcPerPage.komiku = 0; srcPerPage.kiryuu = 0; srcPerPage.bacakomik = 0; filterCache.clear();
}

/* ---------- router ---------- */
const testPushAt = new Map<string, number>();
const isSource = (s: unknown): s is Source => (SOURCES as readonly string[]).includes(String(s));
// Laporan chapter dari HP (aplikasi terbuka atau cek latar belakang). Dipakai report_chapters & bg_report.
// trusted = HP developer (cek latar belakang untuk semua pengguna): komik cukup diikuti siapa pun, dan laporannya
// langsung dipercaya (tanpa menunggu pelapor kedua).
async function reportChapters(uid: string, body: any, trusted = false): Promise<Response> {
  const src = body.source, id = clip(body.comic_id, 600);
  if (!isSource(src) || !REPORTABLE.includes(src)) return json({ error: "sumber ini dicek langsung oleh server" }, 400);
  const { data: lib } = trusted
    ? await admin.from("library").select("title, cover").eq("source", src).eq("comic_id", id).eq("notify", true).limit(1).maybeSingle()
    : await admin.from("library").select("title, cover").eq("user_id", uid).eq("source", src).eq("comic_id", id).maybeSingle();
  if (!lib) return json({ error: "Komik ini tidak ada di koleksimu" }, 404);
  const { data: mine } = await admin.from("chapter_reports").select("created_at, num").eq("source", src).eq("comic_id", id).eq("user_id", uid).maybeSingle();
  if (mine?.created_at && Date.now() - Date.parse(mine.created_at) < 5 * 60e3) return json({ ok: true, skipped: true });
  const list = cleanChapters(body.chapters);
  if (!list.length) return json({ ok: true, found: 0 });
  const top = newestChapter(list), n = top ? safeNum(top.ch) : null;
  if (!top || n == null) return json({ ok: true, found: list.length, newest: null });
  const { error: upErr } = await admin.from("chapter_reports").upsert({ source: src, comic_id: id, user_id: uid, num: n, chapter: String(n), created_at: new Date().toISOString() }, { onConflict: "source,comic_id,user_id" });
  if (upErr) return json({ error: "chapter_reports: " + upErr.message + " — jalankan ulang ninokuu-schema.sql versi terbaru." }, 500);
  // Hemat kuota database: chapter terbaru sama dengan laporan pelapor ini sebelumnya → tidak ada yang baru, berhenti di
  // sini (dulu tiap laporan menjalankan 3 kueri lagi + klaim chapter; pengecek Termux melapor semua komik tiap 5 menit)
  if (trusted && mine && Number(mine.num) === n) return json({ ok: true, found: list.length, newest: top.ch, same: true });
  const { count } = await admin.from("library").select("user_id", { count: "exact", head: true }).eq("source", src).eq("comic_id", id).eq("notify", true);
  const need = trusted ? 1 : Math.min(2, Math.max(1, count || 1));
  const since = new Date(Date.now() - 24 * 3600e3).toISOString();
  const { data: reps } = await admin.from("chapter_reports").select("num, chapter").eq("source", src).eq("comic_id", id).gte("created_at", since)
    .order("num", { ascending: false }).limit(need);
  if (!reps || reps.length < need) return json({ ok: true, pending: true, newest: top.ch });
  const agreed = reps[need - 1];   // nomor tertinggi yang sudah dilaporkan setidaknya `need` orang berbeda
  return json({ ok: true, ...(await claimAndNotify(src, id, { title: lib.title, cover: lib.cover || "" }, String(agreed.chapter), Number(agreed.num), 20)) });
}
// Kunci cek latar belakang (per akun): HP menyimpannya untuk melapor chapter saat aplikasi ditutup, tanpa token
// login (token login kedaluwarsa & berganti; kunci ini hanya bisa membaca daftar komik berlonceng & melapor chapter).
async function sha256hex(t: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function bgUser(key: unknown): Promise<string | null> {
  const k = String(key || "");
  if (!/^[0-9a-f]{64}$/.test(k)) return null;
  const h = await sha256hex(k);
  const { data } = await admin.from("bg_keys").select("user_id").eq("key_hash", h).maybeSingle();
  if (data?.user_id) { admin.from("bg_keys").update({ used_at: new Date().toISOString() }).eq("user_id", data.user_id).then(() => {}, () => {}); return data.user_id; }
  // kunci kedua untuk pengecek di Termux (bot WhatsApp); kolom belum ada di skema lama → anggap tidak cocok
  const { data: t } = await admin.from("bg_keys").select("user_id").eq("termux_hash", h).maybeSingle();
  if (t?.user_id) admin.from("bg_keys").update({ termux_used_at: new Date().toISOString() }).eq("user_id", t.user_id).then(() => {}, () => {});
  return t?.user_id || null;
}
async function userOf(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data } = await admin.auth.getUser(token);
  return data?.user || null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const seg = url.pathname.split("/").filter(Boolean).find((x) => /^ninokuu-api(-dev)?$/.test(x));
  if (seg && seg !== FN_NAME) { FN_NAME = seg; SELF = `${PUBLIC_URL}/functions/v1/${FN_NAME}`; }
  try {
    if (req.method === "GET") {
      const img = url.searchParams.get("img");
      if (img) return await proxyImage(img, url.searchParams.get("ref") || "", url.searchParams.get("sig") || "", url.searchParams.get("c") === "1", req.signal, Number(url.searchParams.get("w")) || 0, Number(url.searchParams.get("q")) || 0);
      let fcmProject: string | null = null;
      try { fcmProject = JSON.parse(Deno.env.get("FCM_SERVICE_ACCOUNT") || "null")?.project_id || null; } catch { fcmProject = "json-tidak-valid"; }
      return json({ ok: true, name: FN_NAME, dev: IS_DEV(), version: VERSION, sources: SOURCES, serverKey: !!SERVICE_KEY, resize: IMG_RESIZE, fcm: !!Deno.env.get("FCM_SERVICE_ACCOUNT"), fcmProject });
    }
    if (!SERVICE_KEY) return json({ error: "Edge Function tidak menemukan kunci server Supabase (SUPABASE_SERVICE_ROLE_KEY)." }, 500);
    await applySourceConfig().catch(() => {});
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");

    // Dipanggil Supabase Cron tiap 15 menit. Dengan kunci server: selalu jalan; tanpa kunci: paling cepat tiap 10 menit.
    // Ninokuu Dev tidak menjalankan cron (notifikasi & pembersihan cukup dari function global, supaya tidak dobel)
    if ((action === "cron" || action === "run_cron") && IS_DEV()) return json({ ok: true, skipped: "dev" });
    if (action === "cron") {
      const bearer = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      return json({ ok: true, ...(await runCron(!!bearer && bearer === SERVICE_KEY)) });
    }

    // Jelajah & baca: terbuka untuk tamu
    if (action === "browse" || action === "detail" || action === "pages" || action === "filters" || action === "more_chapters" || action === "latest") {
      const src = body.source;
      if (!isSource(src)) return json({ error: "sumber tidak dikenal" }, 400);
      try {
        if (action === "browse") {
          const opt: Opt = {
            sort: (SORTS[src] || []).includes(body.sort) ? body.sort : "update",
            type: ["manga", "manhwa", "manhua"].includes(body.type) ? body.type : "",
            limit: Math.min(Math.max(5, Number(body.limit) || 20), 30),
            genres: (Array.isArray(body.genres) ? body.genres : []).map(String).filter((g: string) => /^[\w.-]{1,60}$/.test(g)).slice(0, src === "komiku" ? 2 : 10),
            status: ["ongoing", "completed", "hiatus"].includes(body.status) ? body.status : "",
          };
          const page = Math.min(Math.max(1, Number(body.page) || 1), 500);
          return json({ ok: true, source: src, page, ...(await browse(src, page, clip(body.q, 100).trim(), opt)) });
        }
        if (action === "filters") return json({ ok: true, source: src, ...(await filters(src)) });
        if (action === "detail") return json({ ok: true, source: src, ...(await detail(src, clip(body.comic_id, 2000))) });
        // chapter terbaru saja (untuk label "Terbaru" di Koleksi): jauh lebih kecil dari detail lengkap
        if (action === "latest") {
          const top = newestChapter(await chaptersOf(src, clip(body.comic_id, 2000)));
          return json({ ok: true, source: src, ch: top?.ch ?? null, at: top?.at ?? null });
        }
        if (action === "more_chapters") {
          const off = Number(body.offset);
          if (src !== "komiku") return json({ ok: true, source: src, chapters: [], more: null });
          if (!Number.isInteger(off) || off < 1 || off > 300 * 1024 * 1024) return json({ error: "offset tidak valid" }, 400);
          return json({ ok: true, source: src, ...(await komikuMoreChapters(clip(body.comic_id, 2000), off)) });
        }
        return json({ ok: true, source: src, ...(await pages(src, clip(body.chapter_id, 2000))) });
      } catch (e: any) {
        return json({ error: e?.message || String(e), blocked: !!e?.blocked }, e?.status || 502);
      }
    }

    // Cek latar belakang dari HP (aplikasi ditutup): daftar komik berlonceng yang perlu dicek HP, lalu laporannya
    if (action === "bg_list" || action === "bg_report") {
      // Hanya HP akun developer yang mengecek di latar belakang, untuk SEMUA komik berlonceng milik semua pengguna dari
      // sumber yang menolak server (Komiku, Shinigami, WestManga). Pengguna lain cukup menerima notifikasi.
      // Urutan: yang paling lama tidak dicek dulu, maks. 60 per putaran.
      const uid = await bgUser(body.key);
      if (!uid) return json({ error: "kunci latar belakang tidak valid" }, 401);
      const { data: me } = await admin.from("profiles").select("role").eq("id", uid).maybeSingle();
      if (me?.role !== "developer") return json({ error: "kunci latar belakang tidak valid" }, 401);
      if (action === "bg_report") return await reportChapters(uid, body, true);
      const { data } = await admin.from("library").select("source, comic_id").eq("notify", true).in("source", REPORTABLE).limit(10000);
      const all = new Map<string, { source: string; comic_id: string }>();
      for (const r of (data || []) as any[]) all.set(r.source + "|" + r.comic_id, { source: r.source, comic_id: r.comic_id });
      const { data: st } = await admin.from("chapter_reports").select("source, comic_id, created_at").eq("user_id", uid).in("source", REPORTABLE).limit(10000);
      const last = new Map(((st || []) as any[]).map((r) => [r.source + "|" + r.comic_id, Date.parse(r.created_at) || 0]));
      const items = [...all.entries()].sort((a, b) => (last.get(a[0]) || 0) - (last.get(b[0]) || 0)).slice(0, 60).map((x) => x[1]);
      return json({ ok: true, items });
    }

    const user = await userOf(req);
    if (!user) return json({ error: "Masuk dulu untuk memakai fitur ini." }, 401);

    // buat (atau ganti) kunci cek latar belakang; kunci lama di slot yang sama otomatis tidak berlaku.
    //   slot "app"    = pekerja latar belakang APK (bawaan)
    //   slot "termux" = pengecek di Termux (bot WhatsApp); berdiri sendiri, tidak mematikan kunci APK
    const rnd = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (action === "bg_key") {
      const { data: me } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
      if (me?.role !== "developer") return json({ error: "khusus developer" }, 403);
      const key = rnd(), hash = await sha256hex(key), now = new Date().toISOString();
      if (body.slot === "termux") {
        const { data: row } = await admin.from("bg_keys").select("user_id").eq("user_id", user.id).maybeSingle();
        // belum ada baris (APK belum pernah aktif): isi slot APK dengan kunci acak yang tidak pernah dibagikan
        const { error } = row
          ? await admin.from("bg_keys").update({ termux_hash: hash, termux_used_at: null }).eq("user_id", user.id)
          : await admin.from("bg_keys").insert({ user_id: user.id, key_hash: await sha256hex(rnd()), created_at: now, termux_hash: hash });
        if (error) return json({ error: "bg_keys: " + error.message + " — jalankan ulang ninokuu-schema.sql versi terbaru." }, 500);
        return json({ ok: true, key });
      }
      const { error } = await admin.from("bg_keys").upsert({ user_id: user.id, key_hash: hash, created_at: now }, { onConflict: "user_id" });
      if (error) return json({ error: "bg_keys: " + error.message + " — jalankan ulang ninokuu-schema.sql versi terbaru." }, 500);
      return json({ ok: true, key });
    }
    if (action === "bg_key_drop") {
      if (body.slot === "termux") { await admin.from("bg_keys").update({ termux_hash: null, termux_used_at: null }).eq("user_id", user.id); return json({ ok: true }); }
      // keluar akun di APK: kunci APK dimatikan, kunci Termux (bila ada) tetap jalan
      const { data: row, error } = await admin.from("bg_keys").select("termux_hash").eq("user_id", user.id).maybeSingle();
      if (!error && row?.termux_hash) await admin.from("bg_keys").update({ key_hash: await sha256hex(rnd()) }).eq("user_id", user.id);
      else await admin.from("bg_keys").delete().eq("user_id", user.id);
      return json({ ok: true });
    }
    // status kunci Termux untuk panel developer (kapan terakhir dipakai)
    if (action === "bg_key_info") {
      const { data: me } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
      if (me?.role !== "developer") return json({ error: "khusus developer" }, 403);
      const { data: row, error } = await admin.from("bg_keys").select("termux_hash, termux_used_at").eq("user_id", user.id).maybeSingle();
      if (error) return json({ ok: true, termux: false, schema: false });
      return json({ ok: true, termux: !!row?.termux_hash, used_at: row?.termux_used_at || null, schema: true });
    }

    // Staf menghapus gambar chat dengan kunci server. Moderator tidak punya izin Storage atas folder orang lain, jadi tanpa
    // ini gambar pesan yang disembunyikan / dihapus / milik akun yang diblokir tetap bisa dibuka lewat alamat publiknya.
    //  { paths: [...] }  → hanya gambar yang pesannya sudah disembunyikan atau sudah tidak ada
    //  { user_id }       → semua gambar akun yang sudah diblokir
    // Hierarki sama dengan mod_restrict: moderator hanya untuk pengguna biasa, developer juga untuk moderator.
    if (action === "purge_chat_images") {
      const { data: me } = await admin.from("profiles").select("role, banned").eq("id", user.id).maybeSingle();
      if (!me || me.banned || !["moderator", "developer"].includes(me.role)) return json({ error: "khusus moderator" }, 403);
      const roleOf = new Map<string, { role: string; banned: boolean } | null>();
      const allowed = async (uid: string) => {
        if (uid === user.id) return true;
        if (!roleOf.has(uid)) { const { data } = await admin.from("profiles").select("role, banned").eq("id", uid).maybeSingle(); roleOf.set(uid, data || null); }
        const t = roleOf.get(uid);
        return !t || t.role === "user" || (t.role === "moderator" && me.role === "developer");   // tanpa profil = akun sudah dihapus
      };
      const toRemove: string[] = []; let skipped = 0;
      if (typeof body.user_id === "string") {
        const uid = body.user_id;
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uid) || uid === user.id || !(await allowed(uid))) return json({ error: "tidak boleh menindak akun ini" }, 403);
        await allowed(uid);
        if (!roleOf.get(uid)?.banned) return json({ error: "akun ini belum diblokir" }, 409);
        for (let off = 0; off < 10000; off += 1000) {
          const { data: files, error: lsErr } = await admin.storage.from("chat-images").list(uid, { limit: 1000, offset: off });
          if (lsErr) return json({ error: "Storage: " + lsErr.message }, 502);
          (files || []).forEach((f: any) => { if (f?.name) toRemove.push(`${uid}/${f.name}`); });
          if ((files || []).length < 1000) break;
        }
      } else {
        const paths = [...new Set<string>((Array.isArray(body.paths) ? body.paths : []).map((x: unknown) => String(x)))].slice(0, 50);
        const valid = paths.filter((x) => /^[0-9a-f-]{36}\/[A-Za-z0-9._-]{1,200}$/.test(x));
        skipped += paths.length - valid.length;
        // pesan yang masih tampil tidak boleh kehilangan gambar lewat jalur ini
        const { data: live } = valid.length ? await admin.from("chat_messages").select("image_path").in("image_path", valid).eq("hidden", false) : { data: [] as any[] };
        const liveSet = new Set<string>((live || []).map((r: any) => String(r.image_path)));
        for (const x of valid) {
          if (liveSet.has(x) || !(await allowed(x.split("/")[0]))) skipped++; else toRemove.push(x);
        }
      }
      let removed = 0;
      for (let i = 0; i < toRemove.length; i += 100) {
        const { error: rmErr } = await admin.storage.from("chat-images").remove(toRemove.slice(i, i + 100));
        if (rmErr) return json({ ok: false, removed, skipped, error: "Storage: " + rmErr.message }, 502);
        removed += Math.min(100, toRemove.length - i);
      }
      return json({ ok: true, removed, skipped });
    }

    // APK melaporkan daftar chapter dari sumber yang menolak server (Shinigami/WestManga).
    // Laporan satu orang bisa salah/dipalsukan, jadi chapter baru baru diumumkan ke banyak orang setelah DUA pelapor berbeda
    // (atau satu, bila hanya satu orang yang memantau komik itu: dampaknya hanya ke dirinya) melaporkan nomor setinggi itu.
    if (action === "report_chapters") return await reportChapters(user.id, body);

    // Balasan pesan/komentar → notifikasi (+ push) ke penulis pesan yang dibalas. Dipanggil aplikasi pengirim setelah
    // pesannya tersimpan. Semua diperiksa ulang di sini: pesan milik pemanggil, baru (< 10 mnt), membalas pesan di ruang
    // yang sama milik orang lain; satu pesan = satu notifikasi (indeks unik user_id+msg_id). Teks spoiler disensor.
    if (action === "notify_reply") {
      const mid = Number(body.message_id);
      if (!Number.isSafeInteger(mid) || mid <= 0) return json({ ok: false, error: "message_id tidak valid" }, 400);
      const { data: m } = await admin.from("chat_messages").select("id,user_id,body,image_path,room,reply_to,hidden,created_at").eq("id", mid).maybeSingle();
      if (!m || m.user_id !== user.id || !m.reply_to || m.hidden || Date.now() - Date.parse(m.created_at) > 10 * 60e3) return json({ ok: true, skipped: true });
      const { data: par } = await admin.from("chat_messages").select("id,user_id,room").eq("id", m.reply_to).maybeSingle();
      if (!par || par.user_id === user.id || par.room !== m.room) return json({ ok: true, skipped: true });
      // tautan halaman: chat publik, komentar komik (#/k/sumber/id) atau komentar chapter (#/kc/sumber/id/chapter);
      // tautan dari aplikasi hanya dipakai bila benar-benar menunjuk ruang pesan itu
      let link = "#/chat";
      if (m.room !== "public") {
        const lk = /^#\/(k|kc)\/([a-z0-9]+)\/([^/]+)(?:\/([^/]+))?$/.exec(String(body.link || ""));
        let room = "";
        try { if (lk) room = lk[1] === "k" && !lk[4] ? `c:${lk[2]}:${decodeURIComponent(lk[3])}` : lk[1] === "kc" && lk[4] ? `ch:${lk[2]}:${decodeURIComponent(lk[3])}:${decodeURIComponent(lk[4])}` : ""; } catch { room = ""; }
        if (!lk || room !== m.room) return json({ ok: false, error: "Tautan ruang tidak cocok" }, 400);
        link = String(body.link);
      }
      const { data: me } = await admin.from("profiles").select("name").eq("id", user.id).maybeSingle();
      const who = clip(me?.name || "Seseorang", 40);
      const pub = m.room === "public", where = clip(String(body.where || "").replace(/\s+/g, " ").trim(), 80);
      const text = String(m.body || "").replace(/\|\|[\s\S]+?\|\|/g, "[spoiler]").replace(/\s+/g, " ").trim();
      const title = pub ? `${who} membalas pesanmu di chat publik` : `${who} membalas komentarmu${where ? ` di ${where}` : ""}`;
      const msg = clip(text || (m.image_path ? "Mengirim gambar" : "Membalas"), 200);
      const { data: ins, error: insErr } = await admin.from("notifications")
        .upsert({ user_id: par.user_id, title: clip(title, 200), body: msg, link, msg_id: mid }, { onConflict: "user_id,msg_id", ignoreDuplicates: true }).select("id");
      if (insErr) return json({ ok: false, error: insErr.message }, 500);
      if (!ins?.length) return json({ ok: true, skipped: "sudah" });
      let push = { sent: 0, errors: [] as string[] };
      if (Deno.env.get("FCM_SERVICE_ACCOUNT")) {
        const tokens = await tokensOf([par.user_id]);
        if (tokens.length) { try { push = await pushTokens(tokens, { title: clip(title, 120), body: msg, url: "ninokuu://go/" + encodeURIComponent(link), tag: `reply:${par.id}` }); } catch (e: any) { push.errors.push(String(e?.message || e)); } }
      }
      return json({ ok: true, sent: push.sent });
    }

    // Tes notifikasi ke HP sendiri (Lainnya → Kirim tes / Panel developer)
    if (action === "test_push") {
      // tiap tes memanggil FCM sekali per perangkat: maks. 1 tes per 30 detik per akun
      const nowMs = Date.now(), prevTest = testPushAt.get(user.id) || 0;
      if (nowMs - prevTest < 30e3) return json({ ok: false, error: `Tunggu ${Math.ceil((30e3 - (nowMs - prevTest)) / 1000)} detik sebelum tes lagi.` }, 429);
      if (testPushAt.size > 2000) testPushAt.clear();
      testPushAt.set(user.id, nowMs);
      // baca langsung (bukan tokensOf) supaya error izin database terlihat, tidak dikira "belum terdaftar"
      const { data: devs, error: dbErr } = await admin.from("devices").select("token").eq("user_id", user.id).order("updated_at", { ascending: false }).limit(10);
      if (dbErr) return json({ ok: false, devices: 0, error: `Server tidak bisa membaca tabel devices (${dbErr.message}). Jalankan ulang ninokuu-schema.sql di SQL Editor.` }, 500);
      const tokens = (devs || []).map((d: any) => String(d.token));
      if (!tokens.length) return json({ ok: false, devices: 0, error: "HP ini belum terdaftar untuk notifikasi. Buka aplikasi, izinkan notifikasi, lalu coba lagi." }, 404);
      let r: { sent: number; errors: string[] };
      try { r = await pushTokens(tokens, { title: "Tes notifikasi Ninokuu", body: "Notifikasi chapter baru akan muncul seperti ini.", url: "ninokuu://home", tag: "test" }); }
      catch (e: any) { return json({ ok: false, devices: tokens.length, sent: 0, error: String(e?.message || e) }); }
      return json({ ok: r.sent > 0, devices: tokens.length, ...r, ...(r.sent ? {} : { error: r.errors[0] || "HP ini tidak lagi terdaftar di Firebase. Buka aplikasi lalu coba lagi." }) });
    }

    // Developer: jalankan cron sekarang (mengabaikan jeda 10 menit)
    if (action === "run_cron") {
      const { data: me } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
      if (me?.role !== "developer") return json({ error: "khusus developer" }, 403);
      return json({ ok: true, ...(await runCron(true)) });
    }

    return json({ error: "action tidak dikenal" }, 400);
  } catch (e: any) {
    console.error(e);
    return json({ error: e?.message || String(e) }, e?.status && e.status >= 400 && e.status < 600 ? e.status : 500);
  }
});
