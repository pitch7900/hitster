'use strict';
// Ajoute à une playlist figée des titres dont l'extrait de 30 s vient d'iTunes (API publique, sans clé), pour les morceaux
// absents de Deezer.
//   node scripts/itunes-track.js search "terme de recherche"          liste les candidats (id, artiste, titre, album, année, durée)
//   node scripts/itunes-track.js add <idiTunes> --year 1978 [--show "Maya l'abeille"] [--file dessins-animes.json] [--artist "…"] [--title "…"]
// L'année est TOUJOURS donnée à la main (iTunes donne la date de l'album, souvent une réédition).
// Dans le JSON, le titre porte previewUrl (extrait audio), link (lien Apple Music/iTunes permanent si disponible) et cover (URL) ; son id = 1e13 + idiTunes (aucun risque de collision avec un id Deezer).
const fs = require('fs');
const path = require('path');

const ITUNES_OFFSET = 1e13;
const UA = { 'User-Agent': 'HitsterWeb/1.0 (projet personnel)' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(url) {
  for (let i = 0; i < 5; i++) {
    try { const r = await fetch(url, { headers: UA }); if (r.ok) return (await r.json()).results || []; } catch { /* on réessaie */ }
    await sleep(3000 * (i + 1)); // l'API limite à ~20 requêtes/min
  }
  throw new Error('iTunes ne répond pas');
}

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : null; };

(async () => {
  const cmd = args.shift();
  if (cmd === 'search') {
    for (const term of args) {
      const rs = await api(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&country=fr&media=music&entity=song&limit=8`);
      console.log('##', term);
      rs.filter((r) => r.previewUrl).forEach((r) => console.log(`  ${r.trackId}|${r.artistName.slice(0, 40)}|${r.trackName.slice(0, 60)}|${r.collectionName.slice(0, 40)}|${(r.releaseDate || '').slice(0, 4)}|${Math.round(r.trackTimeMillis / 1000)}s`));
      await sleep(3500);
    }
    return;
  }
  if (cmd === 'add') {
    const id = args.shift();
    const year = Number(opt('--year'));
    const show = opt('--show');
    const artist = opt('--artist');
    const title = opt('--title');
    const file = path.join(__dirname, '..', 'playlists', path.basename(opt('--file') || 'dessins-animes.json'));
    if (!/^\d+$/.test(id || '') || !year) throw new Error('Usage : add <idiTunes> --year AAAA [--show …] [--file …]');
    const [r] = await api(`https://itunes.apple.com/lookup?id=${id}&country=fr`);
    if (!r || !r.previewUrl) throw new Error(`Titre ${id} introuvable ou sans extrait`);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const gid = ITUNES_OFFSET + Number(id);
    if (data.tracks.some((t) => t.id === gid)) { console.log('déjà présent :', r.artistName, '-', r.trackName); return; }
    const entry = {
      id: gid, artist: artist || r.artistName, title: title || r.trackName, album: r.collectionName, durationSec: Math.round(r.trackTimeMillis / 1000),
      year, yearSource: 'manual', source: 'itunes', ...(show ? { show } : {}),
      ...(r.trackViewUrl ? { link: r.trackViewUrl } : {}),
      previewUrl: r.previewUrl, cover: (r.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
    };
    data.tracks.push(entry);
    fs.writeFileSync(file, JSON.stringify(data, null, 1) + '\n');
    console.log(`ajouté : ${entry.artist} - ${entry.title} (${year})${show ? ' [' + show + ']' : ''}`);
    return;
  }
  console.log('Usage : search "terme" … | add <idiTunes> --year AAAA [--show …] [--file …] [--artist …] [--title …]');
})().catch((e) => { console.error(e.message); process.exit(1); });
