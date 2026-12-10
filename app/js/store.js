// Data pengguna: koleksi, riwayat, profil, pengaturan.
// Tamu: tersimpan di HP saja. Setelah masuk: digabung ke server lalu selalu tersinkron.
import * as api from "./api.js";

const keyOf = (src, id) => src + "|" + id;
const subs = new Set();
export const subscribe = (fn) => { subs.add(fn); return () => subs.delete(fn); };
const emit = () => subs.forEach((f) => { try { f(); } catch {} });

export const state = {
  lib: new Map(Object.entries(api.lsGet("lib", {}))),     // key → {source, comic_id, title, cover, notify, added_at}
  hist: new Map(Object.entries(api.lsGet("hist", {}))),   // key → {source, comic_id, title, cover, chapter, chapter_id, page, read_at}
  profile: api.lsGet("profile"),                          // {name, exp, role, verified}
  // autoHide: menu bacaan hilang saat menggulir · screenMode: "standard" | "fullscreen" (bilah status HP disembunyikan
  // saat layar bacaan diketuk) · nextDelay: jeda lanjut otomatis ke chapter berikutnya "off" | "1" | "2" | "3" | "5" (detik)
  // (menggantikan chapterEnd "menu"/"auto" sejak 1.8.3; bawaan 3 detik)
  settings: { readMode: "scroll", updView: "list", searchView: "grid", autoHide: true, screenMode: "standard", nextDelay: "3", dataSaver: "off", ...api.lsGet("settings", {}) },
};
// Menulis koleksi + riwayat ke penyimpanan HP itu berat (seluruh data diubah ke teks & riwayat diurutkan) dan dulu
// terjadi di setiap ganti halaman saat membaca. Kini digabung: paling sering sekali per 400 ms, dan langsung ditulis
// saat aplikasi ke latar belakang / ditutup, jadi tidak ada yang hilang.
const writeLocal = () => {
  saveT = 0;
  api.lsSet("lib", Object.fromEntries(state.lib));
  api.lsSet("hist", Object.fromEntries([...state.hist.entries()].sort((a, b) => (b[1].read_at || "").localeCompare(a[1].read_at || "")).slice(0, 300)));
  api.lsSet("profile", state.profile);
  api.lsSet("settings", state.settings);
};
let saveT = 0;
const saveLocal = () => { if (!saveT) saveT = setTimeout(writeLocal, 400); };
export const flushLocal = () => { if (saveT) { clearTimeout(saveT); writeLocal(); } };
addEventListener("pagehide", flushLocal);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushLocal(); });
export const setSetting = (k, v) => { state.settings[k] = v; saveLocal(); emit(); };
export const loggedIn = () => !!api.currentUser();

/* ---------- level & rank ---------- */
// 8 rank. tier = bingkai avatar kosmik yang dipakai (bingkai 5 tidak dipakai lagi), ri = urutan rank.
export const RANK_LIST = [
  ["Peasant", 1, 12, "#AEB6C4", 0], ["Apprentice", 13, 24, "#F0BE84", 1], ["Adventurer", 25, 37, "#FFA36B", 2],
  ["Fighter", 38, 50, "#6FC3F2", 3], ["Paladin", 51, 62, "#5DD39E", 4], ["Archmage", 63, 75, "#B48CFF", 6],
  ["Hero of Legend", 76, 87, "#FF9CC0", 7], ["Dragon Emperor", 88, 99, "#F2B33D", 8],
];
export const RANKS = RANK_LIST.map((r) => r[0]);
// EXP untuk naik dari Lv `lv` ke Lv lv+1 (lv 1..98). HARUS identik dengan NinoNime (data/Level.kt). Total Lv 99 = 500.000.
export const need = (lv) =>
  lv < 20 ? 100 + 40 * lv :              // 140 … 860
  lv < 50 ? 1000 + 125 * (lv - 20) :     // 1.000 … 4.625
  lv < 80 ? 4765 + 140 * (lv - 50) :     // 4.765 … 8.825
  lv < 90 ? 8985 + 160 * (lv - 80) :     // 8.985 … 10.425
  lv < 95 ? 10645 + 220 * (lv - 90) :    // 10.645 … 11.525
  lv < 98 ? 11825 + 300 * (lv - 95) :    // 11.825 … 12.425
  13425;                                 // Lv 98 → 99
const rankOf = (lv) => { let ri = 0; RANK_LIST.forEach((r, i) => { if (lv >= r[1]) ri = i; }); return ri; };
export function levelOf(p = state.profile) {
  if (!p) return { lv: 1, rank: RANKS[0], tier: 0, ri: 0, cur: 0, need: need(1), max: false };
  if (p.role === "developer") return { lv: 99, rank: RANKS[7], tier: 8, ri: 7, cur: 0, need: 0, max: true };
  let lv = 1, e = Math.max(0, Number(p.exp) || 0);
  while (lv < 99 && e >= need(lv)) { e -= need(lv); lv++; }
  const ri = rankOf(lv);
  return { lv, rank: RANKS[ri], tier: RANK_LIST[ri][4], ri, cur: e, need: need(lv), max: lv >= 99 };
}

/* ---------- koleksi ---------- */
export const inLib = (src, id) => state.lib.has(keyOf(src, id));
export const libItem = (src, id) => state.lib.get(keyOf(src, id));
export async function toggleLib(m) {
  const k = keyOf(m.source, m.comic_id);
  if (state.lib.has(k)) {
    const old = state.lib.get(k);
    state.lib.delete(k); saveLocal(); emit();
    if (loggedIn()) await api.rest(`library?source=eq.${enc(m.source)}&comic_id=eq.${enc(m.comic_id)}`, { method: "DELETE" }).catch((e) => { state.lib.set(k, old); saveLocal(); emit(); throw e; });
    return false;
  }
  const row = { source: m.source, comic_id: m.comic_id, title: m.title.slice(0, 300), cover: (m.cover || "").slice(0, 1000), notify: false, added_at: new Date().toISOString() };
  state.lib.set(k, row); saveLocal(); emit();
  if (loggedIn()) {
    await api.rest("library?on_conflict=user_id,source,comic_id", { method: "POST", body: row, prefer: "resolution=merge-duplicates,return=minimal" })
      .catch((e) => { state.lib.delete(k); saveLocal(); emit(); throw e; });
    refreshExp();
  }
  return true;
}
// Impor massal dari aplikasi lain (Lainnya → Impor): koleksi + posisi baca sekaligus. Yang sudah ada di koleksi
// dilewati; riwayat hanya ditimpa bila tanggal bacanya lebih baru. Ke server per 100 baris (bukan satu per komik).
export async function importBulk(libRows, histRows) {
  const base = Date.now(), addLib = [], addHist = [];
  libRows.forEach((m, i) => {
    const k = keyOf(m.source, m.comic_id); if (state.lib.has(k)) return;
    const row = { source: m.source, comic_id: m.comic_id, title: String(m.title || "").slice(0, 300), cover: String(m.cover || "").slice(0, 1000), notify: false,
      added_at: new Date(base - i * 1000).toISOString(), shelf: cleanShelf(m.shelf) || null };
    state.lib.set(k, { ...row, ...(m.type ? { type: m.type } : {}) }); addLib.push(row);
  });
  for (const h of histRows) {
    const k = keyOf(h.source, h.comic_id), cur = state.hist.get(k);
    if (cur && (cur.read_at || "") >= (h.read_at || "")) continue;
    state.hist.set(k, { ...cur, ...h }); addHist.push(state.hist.get(k));
  }
  if (!addLib.length && !addHist.length) return;
  saveLocal(); emit();
  if (!loggedIn()) return;
  for (let i = 0; i < addLib.length; i += 100)
    await api.rest("library?on_conflict=user_id,source,comic_id", { method: "POST", body: addLib.slice(i, i + 100), prefer: "resolution=ignore-duplicates,return=minimal" });
  for (let i = 0; i < addHist.length; i += 100)
    await api.rest("history?on_conflict=user_id,source,comic_id", { method: "POST", body: addHist.slice(i, i + 100).map(histRow), prefer: "resolution=merge-duplicates,return=minimal" });
  if (addLib.length) refreshExp();
}
// posisi baca tanpa id chapter (dari impor / sinkron perangkat lain): id-nya dilengkapi saat daftar chapter termuat,
// tanpa mengubah urutan riwayat
export function fillHistChapter(src, id, chId) {
  const h = state.hist.get(keyOf(src, id)); if (!h || h.chapter_id || !chId) return;
  h.chapter_id = chId; saveLocal(); emit();
}
/* ---------- rak (kategori koleksi buatan pengguna) ----------
   Satu komik di satu rak (atau tanpa rak). Nama rak = kolom library.shelf (ikut sinkron); rak yang masih kosong
   disimpan di setelan HP (settings.shelves) supaya tidak hilang sebelum diisi. */
const SHELF_MAX = 30;
export const cleanShelf = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, SHELF_MAX);
export function shelves() {
  const own = Array.isArray(state.settings.shelves) ? state.settings.shelves.map(cleanShelf).filter(Boolean) : [];
  const used = [...state.lib.values()].map((m) => cleanShelf(m.shelf)).filter(Boolean);
  const seen = new Set(), out = [];
  for (const n of [...own, ...used.sort((a, b) => a.localeCompare(b, "id"))]) { const k = n.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(n); } }
  return out;
}
const saveShelfList = (list) => setSetting("shelves", list.slice(0, 40));
export function addShelf(name) {
  name = cleanShelf(name); if (!name) return "";
  const cur = shelves(); const hit = cur.find((x) => x.toLowerCase() === name.toLowerCase());
  if (hit) return hit;
  saveShelfList([...cur, name]); return name;
}
const patchShelf = (filter, shelf) => loggedIn()
  ? api.rest(`library?${filter}`, { method: "PATCH", body: { shelf }, prefer: "return=minimal" }).catch((e) => {
    // database belum punya kolom shelf: rak tetap tersimpan di HP ini
    if (!/shelf/i.test(e?.message || "")) throw e;
  }) : Promise.resolve();
export async function setShelf(src, id, name) {
  const row = state.lib.get(keyOf(src, id)); if (!row) return;
  const old = row.shelf || null, v = cleanShelf(name) || null;
  if (v) addShelf(v);
  row.shelf = v; saveLocal(); emit();
  await patchShelf(`source=eq.${enc(src)}&comic_id=eq.${enc(id)}`, v).catch((e) => { row.shelf = old; saveLocal(); emit(); throw e; });
}
export async function renameShelf(from, to) {
  to = cleanShelf(to); if (!to || to === from) return;
  saveShelfList(shelves().map((x) => (x === from ? to : x)));
  for (const m of state.lib.values()) if (m.shelf === from) m.shelf = to;
  saveLocal(); emit();
  await patchShelf(`shelf=eq.${enc(from)}`, to);
}
export async function deleteShelf(name) {
  saveShelfList(shelves().filter((x) => x !== name));
  for (const m of state.lib.values()) if (m.shelf === name) m.shelf = null;
  saveLocal(); emit();
  await patchShelf(`shelf=eq.${enc(name)}`, null);
}
// lonceng: butuh login karena notifikasi dikirim server ke HP
export async function setNotify(m, on) {
  const k = keyOf(m.source, m.comic_id);
  if (!state.lib.has(k)) await toggleLib(m);
  const row = state.lib.get(k);
  row.notify = on; saveLocal(); emit();
  await api.rest(`library?source=eq.${enc(m.source)}&comic_id=eq.${enc(m.comic_id)}`, { method: "PATCH", body: { notify: on }, prefer: "return=minimal" })
    .catch((e) => { row.notify = !on; saveLocal(); emit(); throw e; });
}

// info tambahan yang hanya disimpan di HP: tipe komik & chapter terbaru (untuk label "New update")
export function updateLibMeta(src, id, meta) {
  const k = keyOf(src, id), row = state.lib.get(k);
  if (!row) return;
  const changed = Object.entries(meta).some(([kk, v]) => v != null && row[kk] !== v);
  if (!changed) return;
  Object.entries(meta).forEach(([kk, v]) => { if (v != null) row[kk] = v; });
  saveLocal(); emit();
}

/* ---------- riwayat & EXP ---------- */
export async function clearHistory() {
  const old = state.hist;
  state.hist = new Map(); saveLocal(); emit();
  if (loggedIn()) await api.rest("history?source=neq.__", { method: "DELETE" }).catch((e) => { state.hist = old; saveLocal(); emit(); throw e; });
}
// hapus satu komik dari riwayat (HP + akun). Gagal di server → dikembalikan.
export async function removeHistory(src, id) {
  const k = keyOf(src, id), row = state.hist.get(k); if (!row) return;
  state.hist.delete(k); histDirty.delete(k); saveLocal(); emit();
  if (loggedIn()) await api.rest(`history?source=eq.${encodeURIComponent(src)}&comic_id=eq.${encodeURIComponent(id)}`, { method: "DELETE" })
    .catch((e) => { state.hist.set(k, row); saveLocal(); emit(); throw e; });
}
export const histItem = (src, id) => state.hist.get(keyOf(src, id));
// Chapter yang pernah dibuka, per komik (disimpan di HP). Dipakai untuk tanda "sudah dibaca" di daftar chapter:
// hanya chapter yang benar-benar dibuka yang bertanda, bukan semua chapter di bawah chapter terakhir dibaca.
const READ_KEY = "readChs";
let readMap = (() => { const m = api.lsGet(READ_KEY, {}); return m && typeof m === "object" && !Array.isArray(m) ? m : {}; })();
export const chReadSet = (src, id) => new Set(readMap[keyOf(src, id)] || []);
export const readChsAll = () => readMap;
export function markChRead(src, id, chId) {
  if (!chId) return;
  const k = keyOf(src, id), a = readMap[k] || [];
  if (a.includes(chId)) return;
  delete readMap[k]; readMap[k] = [...a, String(chId)].slice(-3000);          // komik terbaru di akhir (yang lama dibuang dulu)
  const ks = Object.keys(readMap); while (ks.length > 500) delete readMap[ks.shift()];
  api.lsSet(READ_KEY, readMap);
}
export function mergeReadChs(src, id, ids) {
  const k = keyOf(src, id), a = new Set(readMap[k] || []);
  for (const x of ids) if (typeof x === "string" && x && x.length <= 300) a.add(x);
  readMap[k] = [...a].slice(-3000); api.lsSet(READ_KEY, readMap);
}
export const history = () => [...state.hist.values()].sort((a, b) => (b.read_at || "").localeCompare(a.read_at || ""));
let histTimer = null;
const histDirty = new Set();
export function saveHistory(h) {
  const k = keyOf(h.source, h.comic_id);
  state.hist.set(k, { ...state.hist.get(k), ...h, read_at: new Date().toISOString() });
  saveLocal(); emit();
  if (!loggedIn()) return;
  histDirty.add(k);
  // posisi halaman berubah terus saat membaca: dikirim paling sering 1× per 20 detik (bukan setiap ganti halaman).
  // Tetap aman: tersimpan di HP seketika, dan dikirim langsung saat keluar dari pembaca / aplikasi ke latar belakang.
  if (!histTimer) histTimer = setTimeout(() => { histTimer = null; flushHistory(); }, 20000);
}
export async function flushHistory() {
  clearTimeout(histTimer); histTimer = null;
  const rows = [...histDirty].map((k) => state.hist.get(k)).filter(Boolean).map(histRow);
  histDirty.clear();
  if (rows.length && loggedIn()) await api.rest("history?on_conflict=user_id,source,comic_id", { method: "POST", body: rows, prefer: "resolution=merge-duplicates,return=minimal" }).catch(() => {});
}
// toleran terhadap nilai bukan-string / bukan-angka (mis. dari backup yang rusak): satu entri buruk tidak boleh menggagalkan sinkronisasi semuanya
const histRow = (h) => ({ source: String(h.source), comic_id: String(h.comic_id), title: String(h.title || "").slice(0, 300), cover: String(h.cover || "").slice(0, 1000),
  chapter: String(h.chapter ?? "").slice(0, 40) || "?", page: Math.max(1, Math.min(10000, Math.trunc(Number(h.page)) || 1)), read_at: h.read_at });
// chapter dibaca sampai habis = sekali EXP (dicek server). Profil diperbarui setelahnya.
export async function awardRead(src, id, chapter) {
  if (!loggedIn() || chapter == null) return;
  await api.rest("read_log?on_conflict=user_id,source,comic_id,chapter", { method: "POST", body: { source: src, comic_id: id, chapter: String(chapter).slice(0, 40) }, prefer: "resolution=ignore-duplicates,return=minimal" }).catch(() => {});
  refreshExp();
}
// muat ulang profil; bila EXP bertambah, kabari layar (pil "+EXP" & progres level)
export async function refreshExp() {
  const before = Number(state.profile?.exp) || 0;
  const p = await loadProfile().catch(() => null);
  const after = Number(p?.exp) || 0;
  if (p && after > before) window.dispatchEvent(new CustomEvent("nk:exp", { detail: { from: before, to: after } }));
}

/* ---------- like komik & chapter (chapter "" = seri komik) ---------- */
export async function likeInfo(src, id, chapter = "") {
  return api.rpc("like_info", { p_source: src, p_comic: id, p_chapter: String(chapter ?? "") }).catch(() => null);
}
export async function setLike(src, id, chapter, title, on) {
  if (!loggedIn()) throw new Error("Masuk dulu untuk memberi like.");
  const ch = String(chapter ?? "").slice(0, 40);
  if (on) await api.rest("likes?on_conflict=user_id,source,comic_id,chapter", { method: "POST", body: { source: src, comic_id: id, chapter: ch, title: (title || "").slice(0, 300) }, prefer: "resolution=ignore-duplicates,return=minimal" });
  else await api.rest(`likes?source=eq.${enc(src)}&comic_id=eq.${enc(id)}&chapter=eq.${enc(ch)}`, { method: "DELETE" });
  if (on) refreshExp();
}

/* ---------- profil ---------- */
export async function loadProfile() {
  const u = api.currentUser();
  if (!u) return null;
  // avatar_path baru ada setelah skema terbaru dijalankan → coba ulang tanpa kolom itu
  const rows = await api.rest(`profiles?id=eq.${u.id}&select=name,exp,role,verified,avatar_path`)
    .catch(() => api.rest(`profiles?id=eq.${u.id}&select=name,exp,role,verified`));
  state.profile = rows?.[0] || null; saveLocal(); emit();
  return state.profile;
}
export async function setName(name) {
  const u = api.currentUser();
  await api.rest(`profiles?id=eq.${u.id}`, { method: "PATCH", body: { name }, prefer: "return=minimal" });
  state.profile = { ...state.profile, name }; saveLocal(); emit();
}

/* ---------- sinkron saat masuk ---------- */
export async function syncAfterLogin() {
  await loadProfile();
  // kirim data tamu yang belum ada di server, lalu ambil versi server
  const libRows = [...state.lib.values()].map(({ source, comic_id, title, cover, notify, added_at, shelf }) => ({ source, comic_id, title, cover, notify: !!notify, added_at, shelf: shelf || null }));
  if (libRows.length) await api.rest("library?on_conflict=user_id,source,comic_id", { method: "POST", body: libRows, prefer: "resolution=ignore-duplicates,return=minimal" }).catch(() => {});
  const histRows = [...state.hist.values()].map(histRow);
  if (histRows.length) await api.rest("history?on_conflict=user_id,source,comic_id", { method: "POST", body: histRows, prefer: "resolution=merge-duplicates,return=minimal" }).catch(() => {});
  await pull();
}
export async function pull() {
  if (!loggedIn()) return;
  // koleksi maks. 10.000 komik (sama dengan batas di database). Diambil per 1000 baris: server PostgREST bawaan
  // Supabase memotong jawaban di 1000 baris per permintaan, jadi koleksi besar harus diambil bertahap.
  const libQ = async (cols) => {
    const out = [];
    for (let off = 0; off < 10000; off += 1000) {
      const part = await api.rest(`library?select=${cols}&order=added_at.desc,comic_id.asc&limit=1000&offset=${off}`);
      out.push(...(part || []));
      if (!part || part.length < 1000) break;
    }
    return out;
  };
  const [lib, hist] = await Promise.all([
    // kolom shelf (rak) belum ada di database lama: ambil tanpa rak, rak di HP dipertahankan
    libQ("source,comic_id,title,cover,notify,added_at,shelf").catch((e) => (/shelf/i.test(e?.message || "") ? libQ("source,comic_id,title,cover,notify,added_at") : Promise.reject(e))),
    api.rest("history?select=source,comic_id,title,cover,chapter,page,read_at&order=read_at.desc&limit=300"),
  ]);
  const oldLib = state.lib;
  state.lib = new Map((lib || []).map((r) => { const k = keyOf(r.source, r.comic_id); return [k, { ...oldLib.get(k), ...r }]; }));
  const local = state.hist;
  state.hist = new Map((hist || []).map((r) => { const k = keyOf(r.source, r.comic_id); return [k, { ...local.get(k), ...r }]; }));
  saveLocal(); emit();
}
export function clearUserData() {
  state.lib = new Map(); state.hist = new Map(); state.profile = null; saveLocal(); emit();
}
const enc = (s) => encodeURIComponent(s);
