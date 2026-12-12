'use strict';
// Fabrique une playlist figée à partir de PLUSIEURS playlists Deezer (titres avec extrait de 30 s, doublons retirés).
// Usage : node scripts/build-multi-playlist.js --name "Dessins animés" --out dessins-animes.json <lien-ou-id> [<lien-ou-id> …]
// Chaque titre reçoit un lien permanent "link" (https://www.deezer.com/track/<id>) pour faciliter la vérification/écoute.
// Les années sont celles de Deezer (la plus ancienne trouvée) : à relire. Pour en corriger une, modifier "year" et mettre
// "yearSource": "manual" : elle ne sera plus écrasée lors d'une régénération (le champ "show" existant est aussi conservé).
const fs = require('fs');
const path = require('path');
const { loadDeezerPlaylist, earliestYear, dz, yearOf } = require('../lib/sources');

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : null; };
const name = opt('--name');
const out = opt('--out');
const ids = args.map((a) => (a.match(/playlist\/(\d+)/) || [])[1] || (/^\d+$/.test(a) ? a : null)).filter(Boolean);
if (!name || !out || !ids.length) {
  console.error('Usage : node scripts/build-multi-playlist.js --name "Titre" --out fichier.json <lien-ou-id> …');
  process.exit(1);
}
const file = path.join(__dirname, '..', 'playlists', path.basename(out));

(async () => {
  const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { tracks: [] };
  const manual = new Map(previous.tracks.filter((t) => t.yearSource === 'manual').map((t) => [t.id, t]));

  const seen = new Set();
  const list = [];
  for (const id of ids) {
    const pl = await loadDeezerPlaylist(id);
    let added = 0;
    for (const t of pl.tracks) {
      if (seen.has(t.deezerId)) continue;
      seen.add(t.deezerId); list.push(t); added++;
    }
    console.log(`${pl.title} (${id}) : ${pl.tracks.length} titres avec extrait, ${added} nouveaux`);
  }

  const tracks = [];
  for (const [i, t] of list.entries()) {
    const kept = manual.get(t.deezerId);
    let year = kept && kept.year, source = kept ? 'manual' : 'deezer';
    if (!year) {
      try {
        const d = await dz(`/track/${t.deezerId}`);
        const early = await earliestYear(t.artist, t.title, d.duration);
        year = [yearOf(d.release_date), early].filter(Boolean).sort((a, b) => a - b)[0];
      } catch (e) { console.log('erreur :', t.artist, '-', t.title, e.message); }
    }
    if (!year) { console.log('sans année, ignoré :', t.artist, '-', t.title); continue; }
    tracks.push({
      id: t.deezerId, artist: t.artist, title: t.title, album: t.album, durationSec: t.dur, year, yearSource: source,
      link: `https://www.deezer.com/track/${t.deezerId}`,
      ...(t.artistId ? { artistId: t.artistId, artistPicture: t.artistPicture || null } : {}),
      ...(kept && kept.show ? { show: kept.show } : {}),
    });
    if ((i + 1) % 20 === 0) console.log(`${i + 1}/${list.length}`);
  }
  const outObj = { name, ...(previous.quiz ? { quiz: previous.quiz } : {}), tracks };
  fs.writeFileSync(file, JSON.stringify(outObj, null, 1) + '\n');
  console.log(`Écrit ${tracks.length} titres dans playlists/${path.basename(file)}`);
})();
