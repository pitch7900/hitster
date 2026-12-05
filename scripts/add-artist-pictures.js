'use strict';
// Ajoute à chaque titre d'une playlist JSON l'id et la photo de son artiste (API Deezer, /track/{id}).
// Usage : node scripts/add-artist-pictures.js [fichier.json] [--force]
//   fichier par défaut : playlists/hitster_700.json
//   --force : refait aussi les titres qui ont déjà une photo
//
// Ajoute : artistId, artistPicture (URL 250×250 du CDN Deezer, ou null si l'artiste n'a pas de photo).
// Ne touche à aucun autre champ. Reprenable : le fichier est réécrit tous les 25 titres.
const fs = require('fs');
const path = require('path');
const { dz } = require('../lib/sources');

const args = process.argv.slice(2);
const force = args.includes('--force');
const file = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(__dirname, '..', 'playlists', 'hitster_700.json'));
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => fs.writeFileSync(file, JSON.stringify(data, null, 1) + '\n');

// Deezer renvoie une adresse sans identifiant d'image (« /artist//250x250… ») quand l'artiste n'a pas de photo
const realPicture = (url) => (url && !/\/artist\/\/|\/artist\/[^/]*\/?$/.test(url) ? url : null);

(async () => {
  const stats = { ok: 0, none: 0, skipped: 0, error: 0 };
  const problems = [];
  for (const [i, t] of data.tracks.entries()) {
    if (!t.id || t.playable === false) { stats.skipped++; continue; }
    if (t.artistPicture !== undefined && !force) { stats.skipped++; continue; }
    try {
      const d = await dz(`/track/${t.id}`);
      const a = d.artist || {};
      t.artistId = a.id || null;
      t.artistPicture = realPicture(a.picture_medium);
      if (t.artistPicture) stats.ok++;
      else { stats.none++; problems.push(`#${i + 1} pas de photo : ${t.artist}`); }
    } catch (e) {
      stats.error++;
      problems.push(`#${i + 1} erreur (${e.message}) : ${t.artist} - ${t.title}`);
    }
    if ((i + 1) % 25 === 0) { save(); console.log(`${i + 1}/${data.tracks.length}`); }
  }
  save();
  console.log(`\nTerminé : ${stats.ok} photos, ${stats.none} sans photo, ${stats.error} erreurs, ${stats.skipped} ignorés.`);
  if (problems.length) console.log('\nÀ vérifier :\n' + problems.join('\n'));
})();
