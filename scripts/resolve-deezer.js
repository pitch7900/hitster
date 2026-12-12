'use strict';
// Retrouve chaque titre d'une playlist JSON sur Deezer et ajoute les métadonnées trouvées.
// Usage : node scripts/resolve-deezer.js [fichier.json] [--force]
//   fichier par défaut : playlists/hitster.json
//   --force : refait aussi les titres déjà résolus (statut "ok")
//
// Ne modifie JAMAIS "year", "yearSource" ni "album" (vos valeurs). Ajoute :
//   id, link, durationSec (si absent), cover, deezerTitle, deezerArtist, deezerAlbum, deezerYear, rank,
//   deezerStatus : "ok" | "no_preview" (trouvé mais sans extrait 30 s) | "not_found" | "error"
//   playable : false si pas d'extrait (le jeu ignore ces titres)
// L'URL de l'extrait n'est pas stockée : elle expire, le serveur la relit à la pioche.
// Reprenable : le fichier est réécrit tous les 25 titres.
const fs = require('fs');
const path = require('path');
const { dz, yearOf, norm } = require('../lib/sources');

const args = process.argv.slice(2);
const force = args.includes('--force');
const file = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(__dirname, '..', 'playlists', 'hitster.json'));
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => fs.writeFileSync(file, JSON.stringify(data, null, 1) + '\n');

// Versions à écarter, sauf si le titre voulu les contient lui-même
const BAD = /\b(live|remix|karaoke|instrumental|cover|tribute|originally performed|made famous|acoustic|demo)\b/i;
const FEAT = /\s*(?:&|,|\bfeat\.?|\bft\.?|\band\b|\bet\b|\bx\b)\s*/i;

function candidates(t, results, needPreview) {
  const nt = norm(t.title), na = norm(t.artist), first = norm(String(t.artist).split(FEAT)[0]);
  const wantBad = BAD.test(t.title);
  return results
    .filter((x) => x && x.title && x.artist && (!needPreview || (x.preview && x.readable !== false)))
    .filter((x) => {
      const xt = norm(x.title_short || x.title), xa = norm(x.artist.name);
      const titleOk = xt === nt || xt.startsWith(nt) || nt.startsWith(xt);
      const artistOk = xa.includes(first) || first.includes(xa) || xa.includes(na) || na.includes(xa);
      return titleOk && artistOk && (wantBad || !BAD.test(x.title));
    })
    .sort((a, b) => {
      const ea = norm(a.title_short || a.title) === nt ? 1 : 0, eb = norm(b.title_short || b.title) === nt ? 1 : 0;
      return eb - ea || (b.rank || 0) - (a.rank || 0); // titre exact d'abord, puis le plus populaire
    });
}

// ---- Recherche approchée (orthographe différente : « J't'emmène » / « Je t'emmène », « S.O.S. », « 2Be3 » / « 2 Be 3 »...)
const STOP = new Set(['le', 'la', 'les', 'un', 'une', 'de', 'du', 'des', 'd', 'l', 'j', 'je', 't', 'au', 'aux', 'et', 'the', 'a', 'an', 'of']);
const tokens = (s) => norm(String(s).replace(/(?<=\b[a-z])\.(?=[a-z]\b|\s|$)/gi, '')).split(' ').filter((w) => w && !STOP.has(w));
function similarity(a, b) {
  const A = new Set(tokens(a)), B = new Set(tokens(b));
  if (!A.size || !B.size) return 0;
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  return common / Math.max(A.size, B.size);
}
function artistLoose(a, b) {
  const ca = norm(a).replace(/ /g, ''), cb = norm(b).replace(/ /g, '');
  if (ca.includes(cb) || cb.includes(ca)) return true;
  const ta = new Set(norm(a).split(' ').filter((w) => w.length >= 4));
  return norm(b).split(' ').some((w) => w.length >= 4 && ta.has(w)); // « Matt Pokora » ~ « M. Pokora »
}
function fuzzyCandidates(t, pool) {
  const wantBad = BAD.test(t.title);
  return pool
    .filter((x) => x && x.title && x.artist && x.preview && x.readable !== false)
    .filter((x) => artistLoose(t.artist, x.artist.name) && (wantBad || !BAD.test(x.title)))
    .map((x) => ({ x, sim: similarity(t.title, x.title_short || x.title) }))
    .filter((c) => c.sim >= 0.6)
    .sort((a, b) => b.sim - a.sim || (b.x.rank || 0) - (a.x.rank || 0))
    .map((c) => c.x);
}

async function search(t) {
  const clean = String(t.title).replace(/\s*[([].*?[)\]]/g, '').replace(/\s+-\s+.*$/, '').trim() || t.title;
  const queries = [
    `artist:"${t.artist}" track:"${clean}"`,
    `${t.artist} ${clean}`,
    `track:"${clean}"`,
  ];
  let found = null;
  const pool = [];
  for (const q of queries) {
    const j = await dz(`/search/track?q=${encodeURIComponent(q)}&limit=50`).catch(() => null);
    const results = (j && j.data) || [];
    pool.push(...results);
    const withPreview = candidates(t, results, true);
    if (withPreview.length) return { pick: withPreview[0], preview: true };
    const any = candidates(t, results, false);
    if (any.length && !found) found = any[0]; // existe, mais sans extrait : on continue à chercher une autre version
  }
  if (found) return { pick: found, preview: false };
  const fuzzy = fuzzyCandidates(t, pool); // dernier recours : correspondance approchée, signalée dans le JSON
  return fuzzy.length ? { pick: fuzzy[0], preview: true, fuzzy: true } : null;
}

async function fill(t, hit) {
  const d = await dz(`/track/${hit.pick ? hit.pick.id : t.id}`);
  const preview = !!d.preview;
  t.id = d.id;
  t.link = d.link || `https://www.deezer.com/track/${d.id}`;
  if (!t.durationSec) t.durationSec = d.duration || null;
  t.cover = (d.album && (d.album.cover_medium || d.album.cover)) || t.cover;
  t.deezerTitle = d.title_short || d.title;
  t.deezerArtist = d.artist && d.artist.name;
  t.deezerAlbum = d.album && d.album.title;
  if (t.deezerYear == null) t.deezerYear = yearOf(d.release_date);
  t.rank = d.rank;
  t.deezerStatus = preview ? 'ok' : 'no_preview';
  if (preview) delete t.playable; else t.playable = false;
  if (hit.fuzzy) t.matchNote = `titre approché : « ${t.deezerArtist} - ${t.deezerTitle} » (à vérifier)`;
  else if (hit.pick) delete t.matchNote;
}

(async () => {
  const stats = { ok: 0, no_preview: 0, not_found: 0, error: 0, skipped: 0 };
  const problems = [];
  for (const [i, t] of data.tracks.entries()) {
    if (t.previewUrl || t.source === 'itunes') { stats.skipped++; continue; } // titre externe (ex. iTunes) : ne pas écraser
    if (t.deezerStatus === 'ok' && !force) { stats.skipped++; continue; }
    try {
      if (t.id && !force) {
        await fill(t, { pick: null }); // id connu : on complète seulement les métadonnées
      } else {
        const hit = await search(t);
        if (!hit) { t.deezerStatus = 'not_found'; t.id = null; t.playable = false; stats.not_found++; problems.push(`#${i + 1} introuvable : ${t.artist} - ${t.title}`); continue; }
        await fill(t, hit);
      }
      stats[t.deezerStatus]++;
      if (t.deezerStatus === 'no_preview') problems.push(`#${i + 1} sans extrait : ${t.artist} - ${t.title}`);
      if (t.matchNote) problems.push(`#${i + 1} ${t.artist} - ${t.title} → ${t.matchNote}`);
    } catch (e) {
      t.deezerStatus = 'error'; stats.error++;
      problems.push(`#${i + 1} erreur (${e.message}) : ${t.artist} - ${t.title}`);
    }
    if ((i + 1) % 25 === 0) { save(); console.log(`${i + 1}/${data.tracks.length}`); }
  }
  save();
  const playable = data.tracks.filter((t) => t.id && t.playable !== false).length;
  console.log(`\nTerminé : ${stats.ok} ok, ${stats.no_preview} sans extrait, ${stats.not_found} introuvables, ${stats.error} erreurs, ${stats.skipped} déjà résolus.`);
  console.log(`Jouables (extrait 30 s) : ${playable}/${data.tracks.length}`);
  if (problems.length) console.log('\nÀ vérifier :\n' + problems.join('\n'));
})();
