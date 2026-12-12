'use strict';
// Télécharge l'affiche de chaque dessin animé / film (champ "show") d'une playlist depuis Wikipédia (image principale de l'article)
// et la range dans playlists/covers/<playlist>/<slug>.jpg. Reprenable : les affiches déjà présentes sont conservées (--force pour refaire).
// Usage : node scripts/fetch-show-covers.js [fichier.json] [--force]
// Les articles sont trouvés par recherche ; si un titre est mal reconnu, ajouter son titre exact dans PAGES ci-dessous.
const fs = require('fs');
const path = require('path');
const { norm } = require('../lib/sources');

const args = process.argv.slice(2);
const force = args.includes('--force');
const file = path.join(__dirname, '..', 'playlists', args.find((a) => !a.startsWith('--')) || 'dessins-animes.json');
const outDir = path.join(__dirname, '..', 'playlists', 'covers', path.basename(file, '.json')); // un dossier par playlist
const UA = { 'User-Agent': 'HitsterWeb/1.0 (projet personnel; affiches des dessins animes)' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// show -> titre exact de l'article fr.wikipedia, ou « en:Titre » pour l'anglaise (sinon recherche « <show> film d'animation » / « série télévisée d'animation »)
const PAGES = { "Vaiana": "Vaiana, la légende du bout du monde", "Raiponce": "Raiponce (film)", "Mulan": "Mulan (film, 1998)", "Le Roi Lion": "Le Roi lion (film, 1994)", "Aladdin": "Aladdin (film, 1992)", "La Petite Sirène": "La Petite Sirène (film, 1989)", "Bernard et Bianca": "Les Aventures de Bernard et Bianca", "Dragons": "Dragons (film, 2010)", "Le Livre de la jungle": "en:The Jungle Book (1967 film)", "Peter Pan": "en:Peter Pan (1953 film)", "Les 101 Dalmatiens": "Les 101 Dalmatiens (film, 1961)", "Lilo & Stitch": "Lilo et Stitch (film, 2002)", "Zootopie": "Zootopie", "Pyjamasques": "en:PJ Masks", "La Belle et la Bête": "La Belle et la Bête (film, 1991)", "Là-haut": "Là-haut (film)", "Jayce et les conquérants de la lumière": "en:Jayce and the Wheeled Warriors", "Signé Cat’s Eyes": "en:Cat's Eye (manga)", "Lady Oscar": "en:The Rose of Versailles", "Capitaine Flam": "en:Captain Future (TV series)", "Albator": "en:Space Pirate Captain Harlock", "Dragon Ball Z": "Dragon Ball Z", "Belle et Sébastien": "Belle et Sébastien (série télévisée d'animation)", "Le Roi Lion II : L’Honneur de la tribu": "Le Roi lion 2 : L'Honneur de la tribu", "Teen Titans Go! Le Film": "en:Teen Titans Go! To the Movies", "Les Indestructibles": "Les Indestructibles (film)", "Barbapapa": "Barbapapa", "Les Popples": "en:Popples", "Les Minipouss": "en:The Littles", "Denver, le dernier dinosaure": "en:Denver, the Last Dinosaur", "Conan, le fils du futur": "en:Future Boy Conan", "Tom Sawyer": "en:The Adventures of Tom Sawyer (TV series)" };
const SERIES = new Set(['Les Simpson', 'Goldorak', 'Ulysse 31', 'Inspecteur Gadget', 'Jayce et les conquérants de la lumière', 'Les Mystérieuses Cités d’or',
  'Signé Cat’s Eyes', 'Lady Oscar', 'Candy', 'Belle et Sébastien', 'Les Mondes engloutis', 'Dragon Ball', 'Capitaine Flam', 'Ken le survivant', 'Albator',
  'Nicky Larson', 'Pokémon', 'Les Chevaliers du Zodiaque', 'Dragon Ball Z', 'Barbapapa', 'Les Popples', 'Les Minipouss', 'Denver, le dernier dinosaure',
  'Conan, le fils du futur', 'Tom Sawyer', 'Pyjamasques']);

async function getJson(url) {
  for (let i = 0; i < 6; i++) {
    try { const r = await fetch(url, { headers: UA }); if (r.ok) return await r.json(); } catch { /* on réessaie */ }
    await sleep(4000 * (i + 1));
  }
  throw new Error('échec ' + url);
}

async function findImage(show) {
  const q = PAGES[show] || `${show} ${SERIES.has(show) ? 'série télévisée d\'animation' : 'film d\'animation'}`;
  const lang = /^en:/.test(PAGES[show] || '') ? 'en' : 'fr';
  const title = (PAGES[show] || '').replace(/^en:/, '');
  const base = `https://${lang}.wikipedia.org/w/api.php?action=query&format=json&prop=pageimages&piprop=thumbnail&pithumbsize=500&redirects=1&`;
  const url = PAGES[show] ? `${base}titles=${encodeURIComponent(title)}` : `${base}generator=search&gsrlimit=1&gsrsearch=${encodeURIComponent(q)}`;
  const j = await getJson(url);
  const page = j.query && Object.values(j.query.pages)[0];
  return page && page.thumbnail ? { title: page.title, src: page.thumbnail.source } : { title: page ? page.title : null, src: null };
}

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const shows = [...new Set(data.tracks.map((t) => t.show).filter(Boolean))];
  const report = [];
  for (const show of shows) {
    const slug = norm(show).replace(/ /g, '-');
    const dest = path.join(outDir, slug + '.jpg');
    if (fs.existsSync(dest) && !force) { report.push(`= ${show}`); continue; }
    await sleep(1500);
    const img = await findImage(show);
    if (!img.src) { report.push(`✗ ${show}  (article : ${img.title || 'aucun'})`); console.log(report[report.length - 1]); continue; }
    await sleep(1500);
    let buf;
    for (let i = 0; i < 5 && !buf; i++) {
      const r = await fetch(img.src, { headers: UA });
      if (r.ok) buf = Buffer.from(await r.arrayBuffer()); else await sleep(4000 * (i + 1));
    }
    if (!buf) { report.push(`✗ ${show}  (téléchargement impossible)`); console.log(report[report.length - 1]); continue; }
    fs.writeFileSync(dest, buf);
    report.push(`✓ ${show}  ← « ${img.title} » ${slug}.jpg`);
    console.log(report[report.length - 1]);
  }
  console.log(`\n${report.filter((l) => l[0] !== '✗').length}/${shows.length} affiches`);
})();
