'use strict';
// Ajoute à chaque titre d'une playlist JSON sa popularité Deezer (`rank`) puis calcule une difficulté par tiers.
// Usage : node scripts/add-rank.js [fichier.json ...] [--force] [--no-fetch]
//   fichiers par défaut : toutes les playlists de playlists/
//   --force    : redemande `rank` à Deezer même pour les titres qui l'ont déjà
//   --no-fetch : ne touche pas à Deezer, recalcule seulement `difficulty` d'après les `rank` présents
//
// Ajoute : rank (0..1 000 000, note de popularité Deezer, pas un nombre d'écoutes),
//          difficulty (1 facile = tiers des titres les plus populaires de CETTE playlist, 2 moyen, 3 difficile).
// Quantiles calculés par playlist (un rank de 400 000 est « connu » chez les génériques, pas chez les tubes pop).
// Les titres sans rank (iTunes, introuvables) n'ont pas de difficulté. `difficultySource: "manual"` protège une
// difficulté corrigée à la main. Reprenable : le fichier est réécrit tous les 25 titres.
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const force = args.includes('--force');
const noFetch = args.includes('--no-fetch');
const dir = path.join(__dirname, '..', 'playlists');
const named = args.filter((a) => !a.startsWith('--'));
const files = (named.length ? named : fs.readdirSync(dir).filter((f) => /^[\w.-]+\.json$/.test(f))).map((f) => path.resolve(fs.existsSync(f) ? f : path.join(dir, f)));

// Difficulté par tiers : rank >= 2/3 des titres → 1, >= 1/3 → 2, sinon 3
function computeDifficulty(tracks) {
  const ranked = tracks.filter((t) => t.playable !== false && Number.isFinite(t.rank) && t.rank > 0);
  const sorted = ranked.map((t) => t.rank).sort((a, b) => a - b);
  if (!sorted.length) return { easy: 0, mid: 0, hard: 0, cut: [null, null] };
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const lo = q(1 / 3), hi = q(2 / 3);
  const count = { easy: 0, mid: 0, hard: 0 };
  for (const t of ranked) {
    if (t.difficultySource === 'manual' && t.difficulty) continue;
    t.difficulty = t.rank >= hi ? 1 : t.rank >= lo ? 2 : 3;
    delete t.difficultySource;
    count[['', 'easy', 'mid', 'hard'][t.difficulty]]++;
  }
  return { ...count, cut: [lo, hi] };
}

(async () => {
  const { dz } = noFetch ? {} : require('../lib/sources');
  for (const file of files) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const tracks = Array.isArray(raw) ? raw : raw.tracks;
    const save = () => fs.writeFileSync(file, JSON.stringify(raw, null, 1) + '\n');
    const stats = { ok: 0, skipped: 0, error: 0 };
    const problems = [];
    if (!noFetch) {
      for (const [i, t] of tracks.entries()) {
        if (!t.id || t.playable === false || t.source === 'itunes' || (t.rank && !force)) { stats.skipped++; continue; }
        try {
          const d = await dz(`/track/${t.id}`);
          if (Number.isFinite(d.rank)) { t.rank = d.rank; stats.ok++; }
          else { stats.error++; problems.push(`#${i + 1} pas de rank : ${t.artist} - ${t.title}`); }
        } catch (e) {
          stats.error++;
          problems.push(`#${i + 1} erreur (${e.message}) : ${t.artist} - ${t.title}`);
        }
        if ((i + 1) % 25 === 0) { save(); console.log(`${path.basename(file)} ${i + 1}/${tracks.length}`); }
      }
    }
    const d = computeDifficulty(tracks);
    save();
    console.log(`\n${path.basename(file)} : ${stats.ok} rank ajoutés, ${stats.error} erreurs, ${stats.skipped} ignorés. Difficulté : ${d.easy} facile, ${d.mid} moyen, ${d.hard} difficile (seuils rank ${d.cut[0]} / ${d.cut[1]}).`);
    if (problems.length) console.log('À vérifier :\n' + problems.join('\n'));
  }
})();
