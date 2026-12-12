// Génère les avatars « Adventurer » de DiceBear (CC BY 4.0, Lisa Wischofsky) dans public/img/avatars/*.svg et la liste des identifiants.
// Usage : npm i --no-save @dicebear/core @dicebear/collection && node scripts/gen-avatars.js
// Les fichiers générés sont versionnés : le jeu n'a aucune dépendance à DiceBear à l'exécution.
const fs = require('fs');
const path = require('path');
const { createAvatar } = require('@dicebear/core');
const { adventurer } = require('@dicebear/collection');

const SEEDS = ['Mimi', 'Felix', 'Luna', 'Oscar', 'Pepper', 'Milo', 'Zoe', 'Biscuit', 'Nala', 'Ziggy', 'Coco', 'Max',
  'Ruby', 'Leo', 'Pixel', 'Jazz', 'Olive', 'Teddy', 'Sunny', 'Boogie', 'Daisy', 'Rocky', 'Maya', 'Groove'];
const COLORS = ['ffd5dc', 'ffdfbf', 'c0aede', 'd1d4f9', 'b6e3f4', 'c1f0d0', 'fff1a8'];
const dir = path.join(__dirname, '..', 'public', 'img', 'avatars');
fs.mkdirSync(dir, { recursive: true });
const ids = SEEDS.map((seed, i) => {
  const id = 'a' + String(i + 1).padStart(2, '0');
  const svg = createAvatar(adventurer, { seed, backgroundColor: [COLORS[i % COLORS.length]], radius: 50, size: 128 }).toString();
  fs.writeFileSync(path.join(dir, id + '.svg'), svg);
  return id;
});
console.log(ids.length + ' avatars : ' + JSON.stringify(ids));
