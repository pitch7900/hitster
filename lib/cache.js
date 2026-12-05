'use strict';
// Cache disque : métadonnées des titres, extraits audio (mp3 de 30 s) et listes de playlists Deezer.
// Dossier : CACHE_DIR (dans Docker : /cache, monté depuis HITSTER_CACHE). Sans dossier inscriptible,
// le jeu fonctionne comme avant, sans cache.
const fs = require('fs');
const path = require('path');

const DIR = path.resolve(process.env.CACHE_DIR || path.join(__dirname, '..', 'cache'));
const dirs = {
  audio: path.join(DIR, 'audio'), covers: path.join(DIR, 'covers'),
  meta: path.join(DIR, 'meta'), lists: path.join(DIR, 'lists'), artists: path.join(DIR, 'artists'),
};
const UA = 'Mozilla/5.0 (compatible; HitsterWeb/1.0)';
let enabled = false;

function init() {
  try {
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    const probe = path.join(DIR, '.write-test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    enabled = true;
    console.log(`Cache actif : ${DIR} (${fs.readdirSync(dirs.audio).length} extraits, ${fs.readdirSync(dirs.covers).length} pochettes)`);
  } catch (e) {
    enabled = false;
    console.warn(`Cache désactivé (${DIR} non inscriptible : ${e.code || e.message})`);
  }
  return enabled;
}

const safeId = (id) => (/^\d{1,15}$/.test(String(id)) ? String(id) : null);

function readJson(file, maxAgeMs) {
  if (!enabled) return null;
  try {
    if (maxAgeMs && Date.now() - fs.statSync(file).mtimeMs > maxAgeMs) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return null; }
}

function writeJson(file, obj) {
  if (!enabled) return;
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, file);
  } catch (e) { console.warn('Écriture du cache impossible :', e.message); }
}

// Métadonnées d'un titre : {cover, duration, hasPreview, releaseYear, year}
const readMeta = (id) => (safeId(id) ? readJson(path.join(dirs.meta, `${safeId(id)}.json`)) : null);
const writeMeta = (id, meta) => { if (safeId(id)) writeJson(path.join(dirs.meta, `${safeId(id)}.json`), meta); };
const patchMeta = (id, patch) => writeMeta(id, { ...(readMeta(id) || {}), ...patch });

// Listes de playlists Deezer (valables 24 h)
const readList = (id) => readJson(path.join(dirs.lists, `${String(id).replace(/\D/g, '')}.json`), 24 * 3600e3);
const writeList = (id, value) => writeJson(path.join(dirs.lists, `${String(id).replace(/\D/g, '')}.json`), value);

// Fichiers binaires : extraits audio (mp3) et pochettes (jpg)
const KINDS = { audio: { dir: 'audio', ext: 'mp3' }, cover: { dir: 'covers', ext: 'jpg' }, artist: { dir: 'artists', ext: 'jpg' } };

function file(kind, id) {
  const s = safeId(id);
  if (!enabled || !s) return null;
  const f = path.join(dirs[KINDS[kind].dir], `${s}.${KINDS[kind].ext}`);
  return fs.existsSync(f) ? f : null;
}

const downloads = new Map(); // kind:id -> promesse (évite deux téléchargements simultanés du même fichier)
function download(kind, id, url) {
  const s = safeId(id);
  if (!enabled || !s || !url) return Promise.resolve(false);
  const key = `${kind}:${s}`;
  if (downloads.has(key)) return downloads.get(key);
  const p = (async () => {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA } });
      if (!r.ok) return false;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 500) return false; // réponse d'erreur, pas un fichier valide
      const f = path.join(dirs[KINDS[kind].dir], `${s}.${KINDS[kind].ext}`);
      const tmp = `${f}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, f);
      return true;
    } catch { return false; }
    finally { downloads.delete(key); }
  })();
  downloads.set(key, p);
  return p;
}

module.exports = {
  init, isEnabled: () => enabled, readMeta, writeMeta, patchMeta, readList, writeList,
  audioFile: (id) => file('audio', id), coverFile: (id) => file('cover', id), artistFile: (id) => file('artist', id),
  downloadAudio: (id, url) => download('audio', id, url), downloadCover: (id, url) => download('cover', id, url), downloadArtist: (id, url) => download('artist', id, url),
  DIR,
};
