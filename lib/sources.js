'use strict';
// Source unique : l'API publique Deezer (liste de titres, extraits de 30 s, dates de sortie).
const fs = require('fs');
const path = require('path');
const cache = require('./cache');

const UA = 'Mozilla/5.0 (compatible; HitsterWeb/1.0)';
const DZ = 'https://api.deezer.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Deezer limite à 50 requêtes / 5 s : on espace les appels et on réessaie si le quota est atteint
let dzChain = Promise.resolve();
function dz(pathOrUrl) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : DZ + pathOrUrl;
  const run = async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await fetch(url, { headers: { 'User-Agent': UA } });
      const j = await r.json();
      if (!j || !j.error) return j;
      if (j.error.code !== 4 && j.error.code !== 100) throw new Error(j.error.message || 'Erreur Deezer');
      await sleep(1500 * (attempt + 1));
    }
    throw new Error('Quota Deezer dépassé');
  };
  const p = dzChain.then(run);
  dzChain = p.then(() => sleep(110), () => sleep(110));
  return p;
}

const norm = (s) =>
  String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/ - .*$/, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const yearOf = (d) => {
  const y = parseInt(String(d || '').slice(0, 4), 10);
  return y >= 1900 && y <= new Date().getFullYear() ? y : null;
};

// ---------- Listes de titres ----------

async function loadDeezerPlaylist(id) {
  const cached = cache.readList(id);
  if (cached) return cached;
  const value = await fetchDeezerPlaylist(id);
  cache.writeList(id, value);
  return value;
}

async function fetchDeezerPlaylist(id) {
  const meta = await dz(`/playlist/${id}`);
  const tracks = [];
  let url = `${DZ}/playlist/${id}/tracks?limit=100`;
  while (url && tracks.length < 2000) {
    const j = await dz(url);
    for (const t of j.data || []) {
      if (t.readable !== false && t.preview) {
        tracks.push({
          deezerId: t.id, artist: t.artist && t.artist.name, title: t.title_short || t.title,
          dur: t.duration || 0, album: t.album && t.album.title,
          artistPicture: (t.artist && t.artist.picture_medium) || undefined, artistId: (t.artist && t.artist.id) || undefined,
        });
      }
    }
    url = j.next;
  }
  if (!tracks.length) throw new Error('Playlist Deezer vide ou sans extraits disponibles.');
  return { title: meta.title || 'Playlist Deezer', tracks };
}

// JSON : {name, tracks:[{id|deezerId, artist, title, durationSec, year}]} ou tableau de titres
function parseJson(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('JSON invalide.'); }
  const arr = Array.isArray(data) ? data : data && data.tracks;
  if (!Array.isArray(arr)) throw new Error('JSON invalide : liste de titres attendue.');
  const tracks = [];
  for (const x of arr) {
    const deezerId = x && (x.deezerId || x.id);
    if (!deezerId || !x.artist || !x.title || x.playable === false) continue;
    tracks.push({
      deezerId, artist: String(x.artist), title: String(x.title), album: x.album,
      dur: Number(x.durationSec) || 0, year: Number(x.year) || undefined, difficulty: [1, 2, 3].includes(Number(x.difficulty)) ? Number(x.difficulty) : undefined, show: x.show ? String(x.show) : undefined,
      previewUrl: typeof x.previewUrl === 'string' && /^https:\/\//.test(x.previewUrl) ? x.previewUrl : undefined, // extrait hors Deezer (iTunes)
      coverUrl: typeof x.cover === 'string' && /^https:\/\//.test(x.cover) ? x.cover : undefined,
      artistPicture: typeof x.artistPicture === 'string' ? x.artistPicture : undefined, artistId: x.artistId || undefined,
    });
  }
  if (!tracks.length) throw new Error('Aucun titre exploitable dans le JSON.');
  const quiz = !Array.isArray(data) && (data.quiz === 'show' || data.quiz === 'movie') ? data.quiz : 'artist';
  return { title: (!Array.isArray(data) && data.name) || 'Liste personnalisée', quiz, tracks };
}

// Playlists figées du dossier playlists/ (nom affiché, nombre de titres jouables), relues seulement si un fichier change.
const PRESET_DIR = path.join(__dirname, '..', 'playlists');
const presetCache = new Map(); // fichier -> { mtime, info }
function listPresets() {
  let files = [];
  try { files = fs.readdirSync(PRESET_DIR).filter((f) => /^[\w.-]+\.json$/.test(f)); } catch { return []; }
  const out = [];
  for (const file of files) {
    try {
      const mtime = fs.statSync(path.join(PRESET_DIR, file)).mtimeMs;
      let hit = presetCache.get(file);
      if (!hit || hit.mtime !== mtime) {
        const v = parseJson(fs.readFileSync(path.join(PRESET_DIR, file), 'utf8'));
        const decades = {}; // décennie (ex. 1980) -> nombre de titres
        const levels = {}; // décennie -> [nb facile, nb moyen, nb difficile] (sans difficulté connue = moyen, comme buildDeck)
        for (const t of v.tracks) if (t.year) {
          const d = Math.floor(t.year / 10) * 10;
          decades[d] = (decades[d] || 0) + 1;
          (levels[d] = levels[d] || [0, 0, 0])[(t.difficulty || 2) - 1]++;
        }
        const years = v.tracks.map((t) => t.year).filter(Boolean).sort((a, b) => a - b);
        const mid = years.length >> 1;
        const median = years.length ? (years.length % 2 ? years[mid] : Math.round((years[mid - 1] + years[mid]) / 2)) : null;
        hit = { mtime, info: { file, name: v.title, count: v.tracks.length, decades, levels, median } };
        presetCache.set(file, hit);
      }
      out.push(hit.info);
    } catch { /* fichier illisible : ignoré */ }
  }
  // la playlist d'origine d'abord, puis l'ordre alphabétique
  return out.sort((a, b) => (b.file === 'hitster.json') - (a.file === 'hitster.json') || a.name.localeCompare(b.name, 'fr'));
}

// Affiches locales des dessins animés / films (playlists/covers/<playlist>/<slug>.jpg, voir scripts/fetch-show-covers.js)
const showSlug = (show) => norm(show).replace(/ /g, '-');
const showCoverFile = (set, slug) => {
  if (!/^[\w-]{1,60}$/.test(set)) return null;
  const f = path.join(PRESET_DIR, 'covers', set, slug + '.jpg');
  return /^[a-z0-9-]{1,100}$/.test(slug) && fs.existsSync(f) ? f : null;
};

const listCache = new Map();

async function loadSource(input) {
  input = String(input || '').trim();
  const hit = listCache.get(input);
  if (hit && Date.now() - hit.at < 3600e3) return hit.value;
  let value, cache = true;
  if (/^file:/.test(input)) {
    const name = path.basename(input.slice(5).trim());
    let text;
    try { text = fs.readFileSync(path.join(__dirname, '..', 'playlists', name), 'utf8'); }
    catch { throw new Error(`Fichier playlists/${name} introuvable.`); }
    value = parseJson(text);
    cache = false;
  } else if (/^\s*[[{]/.test(input)) {
    value = parseJson(input);
    cache = false;
  } else {
    let id = (input.match(/playlist\/(\d+)/) || [])[1] || (/^\d{4,}$/.test(input) ? input : null);
    if (!id && /^https?:\/\/.*(deezer|dzr)/.test(input)) { // lien court
      const r = await fetch(input, { redirect: 'follow', headers: { 'User-Agent': UA } });
      id = (r.url.match(/playlist\/(\d+)/) || [])[1];
    }
    if (!id) throw new Error('Collez un lien de playlist Deezer (https://www.deezer.com/.../playlist/123456).');
    value = await loadDeezerPlaylist(id);
  }
  value.tracks.forEach((t, i) => { t.key = `${t.deezerId}|${i}`; });
  if (cache) listCache.set(input, { at: Date.now(), value });
  return value;
}

// ---------- Année d'origine ----------
// L'API Deezer ne donne que la date de l'album du titre, souvent une réédition.
// On cherche les autres versions du même titre et on garde la date d'album la plus ancienne.

const albumCache = new Map();
async function albumYear(id) {
  if (!albumCache.has(id)) {
    const a = await dz(`/album/${id}`).catch(() => null);
    albumCache.set(id, a ? yearOf(a.release_date) : null);
  }
  return albumCache.get(id);
}

async function earliestYear(artist, title, dur) {
  const q = `artist:"${artist}" track:"${String(title).replace(/\s*[([].*?[)\]]/g, '').replace(/ - .*$/, '')}"`;
  const j = await dz(`/search/track?q=${encodeURIComponent(q)}&limit=100`).catch(() => null);
  const nt = norm(title), na = norm(artist);
  const albums = new Set();
  for (const x of (j && j.data) || []) {
    const xa = norm(x.artist && x.artist.name);
    if (norm(x.title_short || x.title) !== nt || !(xa.includes(na) || na.includes(xa))) continue;
    if (dur && Math.abs(x.duration - dur) > Math.max(12, dur * 0.08)) continue; // exclut live, remix
    if (x.album) albums.add(x.album.id);
  }
  const years = [];
  for (const a of [...albums].slice(0, 30)) { const y = await albumYear(a); if (y) years.push(y); }
  return years.length ? Math.min(...years) : null;
}

// ---------- Résolution d'un titre pour le jeu ----------

async function findByName(t) {
  const q = `artist:"${t.artist}" track:"${t.title}"`;
  const j = await dz(`/search/track?q=${encodeURIComponent(q)}&limit=15`);
  const nt = norm(t.title), na = norm(t.artist);
  const c = (j.data || []).filter((x) => x.preview && norm(x.title_short || x.title) === nt && norm(x.artist.name).includes(na));
  return c.length ? c[0].id : null;
}

// Titre dont l'extrait ne vient pas de Deezer (previewUrl, ex. iTunes) : mêmes mécanismes de cache, sans appel Deezer.
// L'année doit être fournie par le JSON (pas de calcul approximatif possible).
async function resolveExternal(t) {
  const id = t.deezerId;
  if (!t.year) return null;
  let preview = null, localAudio = true;
  if (!cache.audioFile(id) && !(await cache.downloadAudio(id, t.previewUrl))) { preview = t.previewUrl; localAudio = false; }
  let cover = t.coverUrl || null;
  if (cache.coverFile(id) || (t.coverUrl && (await cache.downloadCover(id, t.coverUrl)))) cover = `/cover/${id}.jpg`;
  return { id, title: t.title, artist: t.artist, show: t.show, year: t.year, preview, localAudio, cover };
}

// Retourne {id, title, artist, year, preview, cover} ou null.
// Avec le cache, un titre déjà joué ne coûte plus aucun appel Deezer : métadonnées et mp3 sont lus sur disque,
// et l'extrait est servi par notre serveur (/audio/{id}.mp3) au lieu de l'URL Deezer qui expire.
async function resolveTrack(t) {
  if (t.previewUrl) return resolveExternal(t);
  const id = t.deezerId || (await findByName(t));
  if (!id) return null;

  let meta = cache.readMeta(id);
  let fresh = null; // détail Deezer, seulement si nécessaire
  if (!meta) {
    fresh = await dz(`/track/${id}`);
    meta = {
      cover: fresh.album && (fresh.album.cover_medium || fresh.album.cover),
      duration: fresh.duration, hasPreview: !!fresh.preview, releaseYear: yearOf(fresh.release_date),
    };
    cache.writeMeta(id, meta);
  }
  if (!meta.hasPreview) return null;

  let preview, localAudio = true;
  if (cache.audioFile(id)) {
    preview = null; // servi par notre serveur
  } else {
    fresh = fresh || (await dz(`/track/${id}`)); // l'URL d'extrait expire : il faut une URL fraîche
    if (!fresh.preview) return null;
    if (await cache.downloadAudio(id, fresh.preview)) preview = null;
    else { preview = fresh.preview; localAudio = false; } // cache indisponible : URL Deezer directe
  }

  // Pochette : mise en cache puis servie par notre serveur
  let cover = meta.cover;
  if (cache.coverFile(id) || (await cache.downloadCover(id, meta.cover))) cover = `/cover/${id}.jpg`;

  let year = t.year || meta.year;
  if (!year) {
    const early = await earliestYear(t.artist, t.title, meta.duration);
    year = [meta.releaseYear, early].filter(Boolean).sort((a, b) => a - b)[0];
    if (!year) return null;
    cache.patchMeta(id, { year });
  }
  // localAudio : l'extrait est dans le cache, le serveur le publie sous une URL opaque (sans l'identifiant Deezer)
  return { id, title: t.title, artist: t.artist, show: t.show, year, preview, localAudio, cover };
}

module.exports = { loadSource, listPresets, showSlug, showCoverFile, resolveTrack, earliestYear, loadDeezerPlaylist, dz, yearOf, norm };
