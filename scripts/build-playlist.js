'use strict';
// Génère playlists/hitster.json depuis la playlist Deezer officielle (uniquement les titres avec extrait de 30 s).
// Usage : node scripts/build-playlist.js [id-ou-lien-playlist-deezer]
// Chaque titre reçoit un lien permanent "link" (https://www.deezer.com/track/<id>) pour faciliter la vérification/écoute.
// Les années sont celles de Deezer (date d'album la plus ancienne trouvée) : à relire.
// Pour corriger un titre, modifier "year" et mettre "yearSource": "manual" : il ne sera plus écrasé.
const fs = require('fs');
const path = require('path');
const { loadDeezerPlaylist, earliestYear, dz, yearOf } = require('../lib/sources');

const input = process.argv[2] || '12204287271';
const id = (input.match(/playlist\/(\d+)/) || [])[1] || input;
const file = path.join(__dirname, '..', 'playlists', 'hitster.json');

(async () => {
  const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { tracks: [] };
  const manual = new Map(previous.tracks.filter((t) => t.yearSource === 'manual').map((t) => [t.id, t]));

  const pl = await loadDeezerPlaylist(id);
  console.log(`${pl.title} : ${pl.tracks.length} titres avec extrait`);
  const tracks = [];
  for (const [i, t] of pl.tracks.entries()) {
    const kept = manual.get(t.deezerId);
    let year = kept && kept.year, source = kept ? 'manual' : 'deezer';
    if (!year) {
      const d = await dz(`/track/${t.deezerId}`);
      const early = await earliestYear(t.artist, t.title, d.duration);
      year = [yearOf(d.release_date), early].filter(Boolean).sort((a, b) => a - b)[0];
    }
    if (!year) { console.log('sans année, ignoré :', t.artist, '-', t.title); continue; }
    tracks.push({
      id: t.deezerId, artist: t.artist, title: t.title, album: t.album, durationSec: t.dur, year, yearSource: source,
      link: `https://www.deezer.com/track/${t.deezerId}`,
    });
    if ((i + 1) % 20 === 0) console.log(`${i + 1}/${pl.tracks.length}`);
  }
  const out = { name: pl.title, tracks };
  fs.writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
  console.log(`Écrit ${tracks.length} titres dans playlists/hitster.json`);
})();
