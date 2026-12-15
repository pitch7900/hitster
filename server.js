'use strict';
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const { WebSocketServer } = require('ws');
const { loadSource, listPresets, resolveTrack, showSlug, showCoverFile, norm } = require('./lib/sources');
const cache = require('./lib/cache');

cache.init();

const PORT = process.env.PORT || 3000;
// Playlist par défaut, écrite en dur dans playlists/hitster.json
const DEFAULT_PLAYLIST = 'file:hitster.json';
const WIN_CARDS = 10, START_TOKENS = 2, MAX_TOKENS = 5, BUY_COST = 3, MAX_PLAYERS = 10;

const app = express();
app.get('/health', (_req, res) => res.send('ok'));

// Extrait de la chanson en cours : URL opaque (jeton aléatoire), pour ne pas exposer l'identifiant Deezer
const audioTokens = new Map();
function audioToken(id) {
  const token = crypto.randomBytes(9).toString('hex');
  audioTokens.set(token, id);
  if (audioTokens.size > 3000) audioTokens.delete(audioTokens.keys().next().value);
  return token;
}
app.get('/audio/:token.mp3', (req, res) => {
  const f = cache.audioFile(audioTokens.get(req.params.token));
  if (!f) return res.sendStatus(404);
  res.set('Cache-Control', 'private, max-age=86400');
  res.type('audio/mpeg');
  res.sendFile(f); // gère les requêtes Range (lecture et retour en arrière)
});

// Pochettes : n'apparaissent dans l'état du jeu qu'après la révélation
app.get('/cover/:id.jpg', (req, res) => {
  const f = cache.coverFile(req.params.id);
  if (!f) return res.sendStatus(404);
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.type('image/jpeg');
  res.sendFile(f);
});
// Affiches des dessins animés (playlists à question « show ») : sous /cover/ pour rester accessibles aux invités (routeur Traefik hitster-guest).
// Comme les pochettes, leur URL n'est donnée aux clients qu'avec la carte révélée.
// Un dossier d'affiches par playlist : /cover/show/<playlist>/<slug>.jpg ↔ playlists/covers/<playlist>/<slug>.jpg
app.get('/cover/show/:set/:slug.jpg', (req, res) => {
  const f = showCoverFile(req.params.set, req.params.slug);
  if (!f) return res.sendStatus(404);
  res.set('Cache-Control', 'public, max-age=86400');
  res.type('image/jpeg');
  res.sendFile(f);
});
// Avatars des joueurs authentifiés, gardés en mémoire et servis sous une URL aléatoire (les invités les voient aussi).
// Deux sources : une image envoyée par leur navigateur (récupérée sur /auth/me/picture du service d'auth), ou l'URL d'une photo
// externe (compte Google) que le serveur télécharge lui-même, en liste blanche stricte (pas de SSRF).
const avatars = new Map(); // jeton -> { buf, type }
const AVATAR_MAX = 40 * 1024;
const AVATAR_HOSTS = /(^|\.)googleusercontent\.com$/i;
function imageType(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
function storeAvatar(player, buf) {
  const type = imageType(buf);
  if (buf.length < 100 || buf.length > AVATAR_MAX || !type) throw new Error('Image invalide.');
  if (player.avatar) avatars.delete(player.avatar);
  player.avatar = crypto.randomBytes(9).toString('hex');
  avatars.set(player.avatar, { buf, type });
  if (avatars.size > 1000) avatars.delete(avatars.keys().next().value);
}
async function fetchAvatarUrl(player, raw) {
  const u = new URL(String(raw));
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !AVATAR_HOSTS.test(u.hostname)) throw new Error('Source refusée.');
  const href = u.href.replace(/=s\d+(-c)?$/, '=s96-c'); // taille réduite côté Google
  const r = await fetch(href, { redirect: 'manual', signal: AbortSignal.timeout(4000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; HitsterWeb/1.0)' } });
  if (r.status !== 200 || Number(r.headers.get('content-length') || 0) > 200 * 1024) throw new Error('Téléchargement impossible.');
  storeAvatar(player, Buffer.from(await r.arrayBuffer()));
}
app.get('/avatar/:token.jpg', (req, res) => {
  const a = avatars.get(req.params.token);
  if (!a) return res.sendStatus(404);
  res.set({ 'Cache-Control': 'public, max-age=86400, immutable', 'X-Content-Type-Options': 'nosniff' });
  res.type(a.type).send(a.buf);
});

// Photos d'artistes : téléchargées une seule fois depuis le CDN Deezer, puis servies depuis le cache disque (HITSTER_CACHE)
const artistUrls = new Map(); // id d'artiste -> URL Deezer d'origine (remplie quand une question d'artiste est posée)
app.get('/artist/:id.jpg', async (req, res) => {
  let f = cache.artistFile(req.params.id);
  if (!f && artistUrls.has(req.params.id)) { await cache.downloadArtist(req.params.id, artistUrls.get(req.params.id)); f = cache.artistFile(req.params.id); }
  if (!f) return res.sendStatus(404);
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.type('image/jpeg');
  res.sendFile(f);
});
// ---------- Invités : accès à une salle par lien d'invitation, sans authentification Traefik ----------
// Traefik n'exempte d'authentification que /join/<code>/<jeton>, les fichiers statiques, les médias et /ws-guest.
// L'invitation (code + jeton secret de la salle) est vérifiée ici au niveau HTTP : un échec renvoie 404/403, visible
// dans le journal d'accès (CrowdSec peut bannir les sondages). En plus : limite d'échecs par IP.
const inviteFails = new Map(); // ip -> { n, until }
const FAIL_MAX = 10, FAIL_WINDOW_MS = 10 * 60e3;
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : req.socket.remoteAddress; // dernière entrée = celle ajoutée par Traefik
}
const blocked = (ip) => { const f = inviteFails.get(ip); return !!f && Date.now() < f.until && f.n >= FAIL_MAX; };
function noteFail(ip) {
  const f = inviteFails.get(ip);
  if (!f || Date.now() >= f.until) inviteFails.set(ip, { n: 1, until: Date.now() + FAIL_WINDOW_MS });
  else f.n++;
}
function inviteRoom(code, token) {
  const r = rooms.get(String(code || '').toUpperCase());
  if (!r) return null;
  const a = Buffer.from(String(token || '')), b = Buffer.from(r.invite);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? r : null;
}
// Page d'invitation : index.html + balises Open Graph, pour que l'aperçu du lien (WhatsApp, Signal, Telegram…)
// affiche « Partie Hitster <CODE> », une description et le logo.
const escAttr = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function invitePage(req, room) {
  const xfp = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = xfp === 'http' || xfp === 'https' ? xfp : req.protocol;
  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const base = /^[a-z0-9.-]+(:\d{1,5})?$/i.test(hostHeader) ? `${proto}://${hostHeader}` : ''; // hôte validé : il finit dans du HTML
  const title = `Partie Hitster ${room.code}`;
  const desc = 'Vous êtes invité(e) à une partie de Hitster : placez les chansons dans l’ordre chronologique. Touchez le lien pour rejoindre.';
  const meta = [
    ['og:type', 'website'], ['og:site_name', 'Hitster'], ['og:locale', 'fr_FR'], ['og:title', title], ['og:description', desc],
    ...(base ? [['og:url', `${base}/join/${room.code}/${room.invite}`], ['og:image', `${base}/img/logo.png`], ['og:image:width', '480'], ['og:image:height', '480']] : []),
  ].map(([k, v]) => `  <meta property="${k}" content="${escAttr(v)}">`);
  meta.push(`  <meta name="description" content="${escAttr(desc)}">`, '  <meta name="twitter:card" content="summary">');
  return fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
    .replace(/<title>.*?<\/title>/, () => `<title>${escAttr(title)}</title>`)
    .replace('</head>', () => meta.join('\n') + '\n</head>');
}
app.get('/join/:code/:token', (req, res) => {
  const ip = clientIp(req);
  if (blocked(ip)) return res.sendStatus(429);
  const room = inviteRoom(req.params.code, req.params.token);
  if (!room) { noteFail(ip); return res.sendStatus(404); }
  res.set('Cache-Control', 'no-store');
  res.type('html').send(invitePage(req, room));
});

app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const reject = (code, text) => { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroy(); };
  const url = new URL(req.url, 'http://x');
  let guestRoom = null;
  if (url.pathname === '/ws-guest') {
    const ip = clientIp(req);
    if (blocked(ip)) return reject(429, 'Too Many Requests');
    const r = inviteRoom(url.searchParams.get('room'), url.searchParams.get('t'));
    if (!r) { noteFail(ip); return reject(403, 'Forbidden'); }
    guestRoom = r.code;
  } else if (url.pathname !== '/ws') return reject(404, 'Not Found');
  wss.handleUpgrade(req, socket, head, (ws) => { ws.guest = !!guestRoom; ws.guestRoom = guestRoom; wss.emit('connection', ws, req); });
});

const rooms = new Map();

// ---------- Utilitaires ----------
const uid = () => crypto.randomBytes(8).toString('hex');
function newCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += letters[crypto.randomInt(letters.length)];
    if (!rooms.has(c)) return c;
  }
}
// Niveaux de difficulté (choisis par l'hôte au lobby) : la pioche se construit d'après `difficulty` des titres (1 facile … 3 difficile)
const LEVELS = ['easy', 'normal', 'hard'];
const EASY_MIN = 30;                       // sous ce nombre de titres faciles, le niveau « simple » retombe sur toute la playlist
const HARD_WEIGHT = { 1: 1, 2: 2, 3: 3 };  // niveau « difficile » : un titre difficile a 3 fois plus de chances d'être tiré tôt qu'un facile
function buildDeck(tracks, level) {
  if (level === 'easy') {
    const easy = tracks.filter((t) => t.difficulty === 1);
    if (easy.length >= EASY_MIN) return shuffle(easy);
  }
  if (level === 'hard') {
    // tirage pondéré sans remise (Efraimidis-Spirakis) : clé = u^(1/poids), on pioche par la fin (pop) donc les plus grandes clés d'abord
    return tracks.map((t) => ({ t, k: Math.pow((crypto.randomInt(1, 2 ** 31)) / 2 ** 31, 1 / (HARD_WEIGHT[t.difficulty] || 2)) }))
      .sort((a, b) => a.k - b.k).map((x) => x.t);
  }
  return shuffle(tracks.slice());
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
// Emplacement jouable : jamais entre deux cartes de même année (le placement y serait indécidable)
const slotAllowed = (tl, slot) => slot === 0 || slot === tl.length || tl[slot - 1].year !== tl[slot].year;
const slotOk = (tl, slot, y) => (slot === 0 || tl[slot - 1].year <= y) && (slot === tl.length || y <= tl[slot].year);
function insertSorted(tl, card) {
  let i = 0;
  while (i < tl.length && tl[i].year <= card.year) i++;
  tl.splice(i, 0, card);
}
const pub = (c) => ({ id: c.id, title: c.title, artist: c.artist, show: c.show, year: c.year, cover: c.cover });
// Avatars illustrés (DiceBear « Adventurer », CC BY 4.0, public/img/avatars/<id>.svg, générés par scripts/gen-avatars.js) : liste blanche, à garder identique à FACES de public/app.js
const FACES = ['a01','a02','a03','a04','a05','a06','a07','a08','a09','a10','a11','a12','a13','a14','a15','a16','a17','a18','a19','a20','a21','a22','a23','a24'];
const cleanFace = (f) => (FACES.includes(f) ? f : null);
const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);

// ---------- Salles ----------
function createRoom() {
  const room = {
    code: newCode(), invite: crypto.randomBytes(12).toString('base64url'), hostId: null, players: [], phase: 'lobby',
    playlist: { status: 'none' }, level: 'normal', tracks: [], deck: [], waiting: [], drawn: new Set(),
    turn: 0, cur: null, seq: 0, winnerId: null, endRound: false, endBy: [], finalists: null, queue: Promise.resolve(), touched: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

function viewFor(room, pid) {
  const active = room.players[room.turn];
  const me = room.players.find((p) => p.id === pid), isGuest = !!(me && me.guest);
  let current = null;
  if (room.cur && room.phase !== 'lobby' && room.phase !== 'over') {
    current = {
      seq: room.cur.seq, preview: room.cur.card.preview, slot: room.cur.slot,
      challenges: room.cur.challenges, artistAnswered: !!room.cur.artistGuess,
      passes: room.cur.passes, now: Date.now(),
      startedAt: room.cur.startedAt, clipMs: CLIP_MS, // horloge du tour (barre de progression de 30 s)
    };
    if (room.phase === 'reveal') current.nextAt = room.cur.nextAt;
    if (room.phase === 'challenge') {
      current.pending = undecided(room).map((p) => p.id); // peuvent miser/passer dès le placement de la carte
      current.deadline = revealAt(room.cur); // échéance de la révélation automatique
    }
    // Les 8 artistes ne sont envoyés qu'au joueur dont c'est le tour, une fois sa carte placée
    if (room.phase === 'challenge' && active && active.id === pid) {
      current.artistOptions = room.cur.artistOptions;
      current.artistPics = room.cur.artistPics;
      current.myGuess = room.cur.artistGuess ? room.cur.artistGuess.choice : null;
    }
    if (room.phase === 'reveal') { current.card = pub(room.cur.card); current.result = room.cur.result; }
  }
  return {
    code: room.code, you: pid, guest: isGuest, invite: isGuest ? undefined : room.invite, hostId: room.hostId, phase: room.phase, startAt: room.startAt || null, now: Date.now(),
    startOrder: room.startAt && room.startOrder ? room.startOrder.filter((id) => room.players.some((p) => p.id === id)) : null, // ordre de jeu annoncé pendant le décompte
    turnId: active ? active.id : null, current,
    playlist: room.playlist, level: room.level, presets: room.phase === 'lobby' && pid === room.hostId ? listPresets() : undefined, deckLeft: room.deck.length, winnerId: room.winnerId, endRound: !!room.endRound, endBy: room.endBy, finalists: room.finalists,
    rules: { win: WIN_CARDS, maxTokens: MAX_TOKENS, buyCost: BUY_COST, maxPlayers: MAX_PLAYERS },
    players: room.players.map((p) => ({
      id: p.id, name: p.name, tokens: p.tokens, connected: !!p.ws, guest: !!p.guest, avatar: p.avatar ? '/avatar/' + p.avatar + '.jpg' : null, face: p.face || null, timeline: p.timeline.map(pub),
    })),
  };
}

function broadcast(room) {
  room.touched = Date.now();
  for (const p of room.players) if (p.ws) send(p.ws, { t: 'state', s: viewFor(room, p.id) });
}

// ---------- Pioche ----------
async function drawCard(room) {
  for (let tries = 0; tries < 12 && room.deck.length; tries++) {
    const t = room.deck.pop();
    if (room.drawn.has(String(t.deezerId))) continue; // déjà joué (ex. même titre présent deux fois dans la playlist)
    try {
      const c = await resolveTrack(t);
      if (c) {
        room.drawn.add(String(t.deezerId));
        c.preview = c.localAudio ? `/audio/${audioToken(c.id)}.mp3` : c.preview;
        if (isShowQuiz(room) && c.show && showCoverUrl(room, c.show)) c.cover = showCoverUrl(room, c.show); // affiche du dessin animé / film à la place de la pochette d'album
        warm(room);
        return c;
      }
    } catch (e) { console.warn('résolution échouée:', t.artist, t.title, e.message); }
  }
  return null;
}

// Prépare en arrière-plan les prochains titres de la pioche (métadonnées, extrait et pochette) pour que le tour suivant soit instantané
function warm(room) {
  if (room.warming || !cache.isEnabled()) return;
  room.warming = true;
  (async () => {
    for (const t of room.deck.slice(-3).reverse()) {
      try { await resolveTrack(t); } catch { /* sans importance */ }
    }
  })().finally(() => { room.warming = false; });
}

/**
 * Indique si la salle utilise un quiz basé sur le champ `show` (dessin animé ou film) plutôt que sur l'artiste.
 * @param {object} room - État de la salle courante.
 * @returns {boolean} `true` si le mode de quiz est `'show'` ou `'movie'`.
 */
const isShowQuiz = (room) => room.quiz === 'show' || room.quiz === 'movie';

// URL de l'affiche d'un dessin animé ou d'un film dans le dossier de la playlist active (room.coverSet), null si absente
const showCoverUrl = (room, show) => (room.coverSet && showCoverFile(room.coverSet, showSlug(show)) ? `/cover/show/${room.coverSet}/${showSlug(show)}.jpg` : null);

async function loadPlaylist(room, input) {
  room.playlist = { status: 'loading' };
  broadcast(room);
  try {
    const src = await loadSource(input);
    room.tracks = src.tracks;
    room.coverSet = input.replace(/^file:/, '').replace(/\.json$/, ''); // dossier d'affiches : playlists/covers/<nom de la playlist>/
    // quiz : 'artist' (défaut), 'show' (dessin animé) ou 'movie' (film), utilisant le champ "show" des titres
    room.quiz = (src.quiz === 'show' || src.quiz === 'movie') && src.tracks.every((t) => t.show) ? src.quiz : 'artist';
    room.playlist = { status: 'ready', title: src.title, count: src.tracks.length, source: input.slice(0, 200), quiz: room.quiz };
  } catch (e) {
    room.playlist = { status: 'error', error: e.message };
  }
  broadcast(room);
}

// ---------- Déroulement ----------
// Distribution : mélange la pioche, donne 1 carte et START_TOKENS jetons à chacun et fixe l'ordre de jeu (room.startOrder :
// ids des joueurs, le premier est celui dont la carte est la plus ancienne). Faite AVANT le décompte de départ pour que
// chacun voie sa carte et son rang pendant ces secondes ; le premier tour ne commence qu'à la fin (beginGame).
async function dealGame(room) {
  if (room.playlist.status !== 'ready') throw new Error('Chargez une playlist d’abord.');
  room.deck = buildDeck(room.tracks, room.level);
  room.drawn = new Set(); room.waiting = [];
  room.winnerId = null; room.cur = null; room.seq = 0; room.endRound = false; room.endBy = []; room.finalists = null;
  const players = room.players.slice(); // la distribution est asynchrone : on travaille sur un instantané
  for (const p of players) { p.timeline = []; p.tokens = START_TOKENS; }
  for (const p of players) {
    const c = await drawCard(room);
    if (!c) throw new Error('Impossible de trouver assez de titres sur Deezer.');
    p.timeline.push(c);
  }
  // Le joueur dont la carte est la plus ancienne commence
  let first = 0;
  players.forEach((p, i) => { if (p.timeline[0].year < players[first].timeline[0].year) first = i; });
  room.startOrder = players.map((_, i) => players[(first + i) % players.length].id);
}

// Fin du décompte : le premier joueur encore présent de startOrder ouvre la partie (certains ont pu quitter pendant le décompte)
async function beginGame(room) {
  const order = (room.startOrder || []).filter((id) => room.players.some((p) => p.id === id));
  room.startOrder = null;
  if (!order.length) return;
  // On fait commencer le tableau au premier joueur : l'ordre de jeu = l'ordre du tableau, donc un arrivant en cours de partie
  // (ajouté en fin de tableau) joue bien en dernier du tour courant.
  const i = room.players.findIndex((p) => p.id === order[0]);
  room.players = [...room.players.slice(i), ...room.players.slice(0, i)];
  room.turn = 0;
  await startTurn(room);
}

async function startTurn(room) {
  const card = await drawCard(room);
  if (!card) return endGame(room);
  room.cur = newTurnState(card, ++room.seq);
  room.phase = 'placing';
}

const newTurnState = (card, seq) => ({ card, seq, slot: null, challenges: [], passes: [], artistOptions: null, artistGuess: null, deadline: null, hardEnd: null, startedAt: Date.now(), timer: null, result: null });

// ---------- Révélation automatique ----------
// Dès que le joueur actif a placé la carte ET répondu sur l'artiste, les autres ont BET_WINDOW_MS pour miser ou passer.
// La carte se retourne quand tous ont décidé (court délai) ou quand le temps est écoulé.
const BET_WINDOW_MS = 15000, REVEAL_DELAY_MS = 1500;
// Butoir : on n'attend jamais au-delà de la fin de l'extrait (30 s après le début du tour), avec au moins MIN_BET_MS après le placement.
// À cette échéance la carte se retourne, même si l'artiste n'a pas été choisi (aucune récompense) ou si des joueurs n'ont ni misé ni passé.
const CLIP_MS = 30000, MIN_BET_MS = 10000;
// Joueur actif déconnecté pendant le placement : on ne lui laisse que ABSENT_MS (au lieu des 30 s de l'extrait) avant de défausser sa carte,
// tant qu'au moins un autre joueur est en ligne. L'instant de départ (cur.absentAt) est mémorisé pour que les rappels de scheduleReveal ne le repoussent pas.
const ABSENT_MS = 5000;
const anyoneOnline = (room) => room.players.some((p) => p.ws);
function placingDeadline(room, cur) {
  const active = room.players[room.turn];
  if (active && !active.ws && anyoneOnline(room)) {
    if (!cur.absentAt) cur.absentAt = Date.now();
    return Math.min(cur.startedAt + CLIP_MS, cur.absentAt + ABSENT_MS);
  }
  cur.absentAt = null;
  return cur.startedAt + CLIP_MS;
}
const revealAt = (cur) => Math.min(cur.artistGuess ? cur.deadline : Infinity, cur.hardEnd);
// Joueur actif absent : on n'attend plus sa réponse sur l'artiste (elle ne viendra pas), seulement les paris des autres
const readyEarly = (room) => (!!room.cur.artistGuess || (!room.players[room.turn].ws && anyoneOnline(room))) && undecided(room).length === 0;

// En manche de départage, seuls les joueurs à égalité (room.finalists) jouent et peuvent miser ; les autres sont exclus
const inPlay = (room, p) => !room.finalists || room.finalists.includes(p.id);
function canBet(room, p) {
  if (!inPlay(room, p)) return false;
  const cur = room.cur, tl = room.players[room.turn].timeline;
  const free = Array.from({ length: tl.length + 1 }, (_, i) => i).some((s) => slotAllowed(tl, s) && s !== cur.slot && !cur.challenges.some((c) => c.slot === s));
  return p.tokens >= 1 && free;
}
// Joueurs connectés qui n'ont ni misé ni passé et qui pourraient encore miser
function undecided(room) {
  const cur = room.cur, active = room.players[room.turn];
  return room.players.filter((p) => p !== active && p.ws
    && !cur.passes.includes(p.id) && !cur.challenges.some((c) => c.playerId === p.id) && canBet(room, p));
}
function scheduleReveal(room) {
  const cur = room.cur;
  if (!cur) return;
  if (cur.timer) { clearTimeout(cur.timer); cur.timer = null; }
  if (room.phase === 'placing') { // extrait terminé sans placement : le joueur actif perd son tour
    cur.timer = setTimeout(() => {
      cur.timer = null;
      room.queue = room.queue.then(() => {
        if (room.cur !== cur || room.phase !== 'placing') return;
        if (Date.now() >= placingDeadline(room, cur) - 50) resolveTimeout(room);
        else scheduleReveal(room);
      }).catch((e) => console.warn('temps écoulé:', e.message)).then(() => broadcast(room));
    }, Math.max(0, placingDeadline(room, cur) - Date.now()));
    return;
  }
  if (room.phase !== 'challenge') return;
  const wait = readyEarly(room) ? REVEAL_DELAY_MS : Math.max(0, revealAt(cur) - Date.now());
  cur.timer = setTimeout(() => {
    cur.timer = null;
    room.queue = room.queue.then(() => {
      if (room.cur !== cur || room.phase !== 'challenge') return;
      if (readyEarly(room) || Date.now() >= revealAt(cur) - 50) resolveReveal(room);
      else scheduleReveal(room);
    }).catch((e) => console.warn('révélation auto:', e.message)).then(() => broadcast(room));
  }, wait);
}

// Question « quel est l'artiste ? » (ou dessin animé / film si isShowQuiz) : la bonne réponse + 7 autres de la playlist (noms distincts).
// Le niveau de la salle règle l'écart d'époque entre la bonne réponse et les leurres (année de la carte contre les années de leurs titres) :
//  - easy : leurres éloignés de plus de FAR_YEARS ans (aucun de leurs titres dans la fenêtre) → réponse évidente ;
//  - normal : tirage aléatoire pur ;
//  - hard : leurres de la même décennie que la carte (au moins un de leurs titres dans cette décennie).
// Si le critère ne fournit pas assez de leurres, on complète par les plus proches du critère (les plus éloignés en easy, les plus proches en hard).
const ARTIST_CHOICES = 8;
const FAR_YEARS = 20;
const answerOf = (room, x) => (isShowQuiz(room) ? x.show : x.artist);
function artistChoices(room, card) {
  const right = norm(answerOf(room, card));
  const pool = new Map(); // nom normalisé -> { name, years: années de ses titres dans la playlist }
  for (const t of room.tracks) {
    const n = norm(answerOf(room, t));
    if (!n || n === right || n.includes(right) || right.includes(n)) continue; // pas de doublon ni de duo contenant la bonne réponse
    let e = pool.get(n);
    if (!e) pool.set(n, e = { name: answerOf(room, t), years: [] });
    if (t.year) e.years.push(t.year);
  }
  let cands = shuffle([...pool.values()]);
  const y = card.year;
  if (Number.isFinite(y) && (room.level === 'easy' || room.level === 'hard')) {
    const gap = (e) => (e.years.length ? Math.min(...e.years.map((v) => Math.abs(v - y))) : null); // écart minimal, null si année inconnue
    const dec = Math.floor(y / 10);
    const fits = room.level === 'easy' ? (e) => gap(e) > FAR_YEARS : (e) => e.years.some((v) => Math.floor(v / 10) === dec);
    const sign = room.level === 'easy' ? -1 : 1; // easy : du plus éloigné au plus proche ; hard : l'inverse
    const rank = (e) => (gap(e) === null ? Infinity : sign * gap(e));
    const ok = cands.filter(fits);
    const rest = cands.filter((e) => !fits(e)).sort((a, b) => rank(a) - rank(b));
    cands = ok.concat(rest);
  }
  return shuffle([answerOf(room, card), ...cands.slice(0, ARTIST_CHOICES - 1).map((e) => e.name)]);
}

// Photos des artistes proposés (même ordre que les noms) ; null si la playlist n'en fournit pas
function artistPictures(room, names) {
  if (isShowQuiz(room)) return names.map((n) => showCoverUrl(room, n)); // affiches des dessins animés ou films proposés
  const pics = new Map();
  for (const t of room.tracks) if (t.artistPicture && !pics.has(norm(t.artist))) pics.set(norm(t.artist), t);
  return names.map((n) => {
    const t = pics.get(norm(n));
    if (!t) return null;
    const id = String(t.artistId || '');
    if (!cache.isEnabled() || !/^\d{1,15}$/.test(id)) return t.artistPicture; // sans cache : URL Deezer directe
    artistUrls.set(id, t.artistPicture);
    cache.downloadArtist(id, t.artistPicture); // préchauffe le cache (dédoublonné) ; ignoré si déjà présent
    return `/artist/${id}.jpg`;
  });
}

// Arrivants en cours de partie : ils attendent la fin du tour, puis reçoivent 1 carte (jamais déjà jouée) et START_TOKENS jetons, en fin d'ordre de jeu
async function admitWaiting(room) {
  const list = room.waiting.splice(0);
  for (const p of list) {
    if (!p.ws) continue; // parti pendant l'attente
    if (room.players.length >= MAX_PLAYERS) { send(p.ws, { t: 'error', msg: 'Partie pleine.', fatal: true }); continue; }
    const c = await drawCard(room);
    if (!c) { send(p.ws, { t: 'error', msg: 'Plus de titres disponibles.', fatal: true }); continue; }
    p.timeline = [c]; p.tokens = START_TOKENS;
    room.players.push(p); // en fin d'ordre : room.turn ne bouge pas
  }
}

function endGame(room) {
  for (const p of room.waiting.splice(0)) send(p.ws, { t: 'error', msg: 'La partie est terminée.', fatal: true });
  room.phase = 'over';
  if (!room.winnerId) {
    const best = [...room.players].sort(rankCmp)[0];
    room.winnerId = best ? best.id : null;
  }
}

// Classement de fin de partie : plus de cartes, puis plus de jetons
const rankCmp = (a, b) => b.timeline.length - a.timeline.length || b.tokens - a.tokens;

// Le tour qui vient de se jouer est-il le dernier de la manche ? (dernier joueur du tableau, ou dernier finaliste en départage)
function roundOver(room) {
  if (!room.finalists) return room.turn === room.players.length - 1;
  let last = -1;
  room.players.forEach((p, i) => { if (room.finalists.includes(p.id)) last = i; });
  return room.turn === last;
}

// Fin d'une manche finale : désigne le vainqueur parmi les joueurs en lice, ou retient les ex æquo pour la mort subite.
// Manche finale : plus de cartes, puis plus de jetons. Mort subite (room.finalists défini) : seul l'écart de cartes compte.
function decideWinner(room) {
  const cmp = room.finalists ? (a, b) => b.timeline.length - a.timeline.length : rankCmp;
  const pool = room.players.filter((p) => inPlay(room, p)).sort(cmp);
  const tied = pool.filter((p) => cmp(p, pool[0]) === 0);
  if (tied.length === 1) return tied[0];
  room.finalists = tied.map((p) => p.id);
  return null;
}

// Le joueur actif n'a pas placé la carte avant la fin de l'extrait : carte défaussée, tour perdu
function resolveTimeout(room) {
  const absent = !room.players[room.turn].ws; // joueur actif déconnecté (sinon : trop lent)
  room.cur.result = { type: 'lost', timeout: true, ...(absent ? { absent: true } : {}), artist: null };
  room.phase = 'reveal';
  scheduleNext(room);
}

function resolveReveal(room) {
  const cur = room.cur, active = room.players[room.turn], y = cur.card.year;
  if (slotOk(active.timeline, cur.slot, y)) {
    insertSorted(active.timeline, cur.card);
    cur.result = { type: 'kept', by: active.id };
  } else {
    cur.result = { type: 'lost' };
    for (const ch of cur.challenges) {
      const thief = room.players.find((p) => p.id === ch.playerId);
      if (thief && slotOk(active.timeline, ch.slot, y)) {
        insertSorted(thief.timeline, cur.card);
        cur.result = { type: 'stolen', by: thief.id };
        break;
      }
    }
  }
  // Bonne réponse sur l'artiste : +1 jeton (plafonné), même si la carte est mal placée
  const g = cur.artistGuess;
  cur.result.artist = null;
  if (g && !g.skipped) {
    const rewarded = g.correct && active.tokens < MAX_TOKENS;
    if (rewarded) active.tokens += 1;
    cur.result.artist = { guess: g.choice, correct: g.correct, rewarded };
  }
  // Un joueur atteint 10 cartes : on termine la manche pour que tous aient joué autant de tours (voir nextTurn)
  if (!room.endRound) {
    const by = room.players.filter((p) => p.timeline.length >= WIN_CARDS);
    if (by.length) { room.endRound = true; room.endBy = by.map((p) => p.id); }
  }
  room.phase = 'reveal';
  scheduleNext(room);
}

// Après la révélation, le tour suivant démarre tout seul au bout de NEXT_DELAY_MS (le bouton « Tour suivant » reste utilisable)
const NEXT_DELAY_MS = 5000;
const START_DELAY_MS = 5000; // décompte avant le début de la partie (cartes déjà distribuées, rang et carte affichés)
function scheduleNext(room) {
  const cur = room.cur;
  cur.nextAt = Date.now() + NEXT_DELAY_MS;
  setTimeout(() => {
    room.queue = room.queue.then(async () => {
      if (room.cur === cur && room.phase === 'reveal') await nextTurn(room);
    }).catch((e) => console.warn('tour suivant auto:', e.message)).then(() => { scheduleReveal(room); broadcast(room); });
  }, NEXT_DELAY_MS);
}

async function nextTurn(room) {
  if (room.endRound && roundOver(room)) {
    const w = decideWinner(room); // sinon room.finalists = joueurs à égalité, qui jouent une manche de départage
    if (w) { room.winnerId = w.id; return endGame(room); }
  }
  if (!room.endRound) await admitWaiting(room); // pas d'arrivant pendant la manche finale
  do room.turn = (room.turn + 1) % room.players.length; while (!inPlay(room, room.players[room.turn]));
  await startTurn(room);
}

// ---------- Messages ----------
async function handle(room, player, m) {
  const isHost = player.id === room.hostId;
  const active = room.players[room.turn];
  const isActive = active && active.id === player.id;
  const fail = (msg) => { throw new Error(msg); };

  switch (m.t) {
    case 'setPlaylist':
      if (!isHost || room.phase !== 'lobby' || room.startAt || room.dealing) fail('Réservé à l’hôte, dans le lobby.');
      // seules les playlists figées et vérifiées de playlists/ sont acceptées (plus de lien Deezer libre : années peu fiables)
      if (!/^file:[\w.-]+\.json$/.test(String(m.input || ''))) fail('Playlist non autorisée.');
      await loadPlaylist(room, String(m.input));
      return;

    case 'setLevel':
      if (!isHost || room.phase !== 'lobby' || room.startAt || room.dealing) fail('Réservé à l’hôte, dans le lobby.');
      if (!LEVELS.includes(m.level)) fail('Niveau inconnu.');
      room.level = m.level;
      return;

    case 'kick': { // l'hôte retire du lobby un joueur déconnecté (sinon il serait inclus dans la partie)
      if (!isHost || room.phase !== 'lobby' || room.startAt || room.dealing) fail('Réservé à l’hôte, dans le lobby.');
      const target = room.players.find((x) => x.id === m.id);
      if (!target) fail('Joueur introuvable.');
      if (target.id === player.id) fail('Vous ne pouvez pas vous retirer vous-même.');
      if (target.ws) fail('Ce joueur est connecté.');
      room.players = room.players.filter((x) => x !== target);
      return;
    }

    case 'start': // distribue les cartes, puis décompte de START_DELAY_MS (rang + carte affichés) avant le premier tour
      if (!isHost || room.phase !== 'lobby') fail('Réservé à l’hôte, dans le lobby.');
      if (room.startAt) fail('Le démarrage est déjà en cours.');
      if (room.playlist.status !== 'ready') fail('Chargez une playlist d’abord.');
      room.dealing = true; // pendant la distribution, personne ne peut rejoindre (il n'aurait pas de carte)
      try { await dealGame(room); } catch (e) {
        for (const p of room.players) p.timeline = [];
        throw e;
      } finally { room.dealing = false; }
      room.startAt = Date.now() + START_DELAY_MS;
      setTimeout(() => {
        room.queue = room.queue.then(async () => {
          try { if (room.phase === 'lobby') await beginGame(room); } finally { room.startAt = null; room.startOrder = null; }
        }).catch((e) => { for (const p of room.players) send(p.ws, { t: 'error', msg: e.message }); })
          .then(() => { scheduleReveal(room); broadcast(room); });
      }, START_DELAY_MS);
      return;

    case 'place': {
      if (!isActive || room.phase !== 'placing') fail('Ce n’est pas le moment.');
      const slot = Number(m.slot);
      if (!Number.isInteger(slot) || slot < 0 || slot > active.timeline.length) fail('Emplacement invalide.');
      if (!slotAllowed(active.timeline, slot)) fail('Impossible entre deux cartes de la même année.');
      room.cur.slot = slot;
      room.cur.hardEnd = Math.max(room.cur.startedAt + CLIP_MS, Date.now() + MIN_BET_MS);
      room.cur.artistOptions = artistChoices(room, room.cur.card);
      room.cur.artistPics = artistPictures(room, room.cur.artistOptions);
      room.phase = 'challenge';
      return;
    }

    case 'skip':
      if (!isActive || room.phase !== 'placing') fail('Ce n’est pas le moment.');
      if (player.tokens < 1) fail('Pas assez de jetons.');
      player.tokens -= 1;
      {
        const c = await drawCard(room);
        if (!c) return endGame(room);
        room.cur = newTurnState(c, ++room.seq);
      }
      return;

    case 'hitster': {
      if (room.phase !== 'challenge' || isActive) fail('Impossible maintenant.');
      const slot = Number(m.slot);
      const tl = active.timeline;
      if (!Number.isInteger(slot) || slot < 0 || slot > tl.length) fail('Emplacement invalide.');
      if (!slotAllowed(tl, slot)) fail('Impossible entre deux cartes de la même année.');
      if (!inPlay(room, player)) fail('Vous êtes exclu de la manche de départage.');
      if (player.tokens < 1) fail('Pas assez de jetons.');
      if (slot === room.cur.slot) fail('Même emplacement que le joueur actif.');
      if (room.cur.challenges.some((c) => c.slot === slot)) fail('Un jeton est déjà posé ici.');
      if (room.cur.challenges.some((c) => c.playerId === player.id)) fail('Vous avez déjà posé un jeton.');
      if (room.cur.passes.includes(player.id)) fail('Vous avez déjà passé.');
      player.tokens -= 1;
      room.cur.challenges.push({ playerId: player.id, slot });
      return;
    }

    case 'passBet': // ne pas miser
      if (room.phase !== 'challenge' || isActive) fail('Impossible maintenant.');
      if (room.cur.passes.includes(player.id) || room.cur.challenges.some((c) => c.playerId === player.id)) fail('Vous avez déjà décidé.');
      room.cur.passes.push(player.id);
      return;

    case 'passArtist': // « Je ne sais pas » : compte comme une réponse, sans récompense
      if (!isActive || room.phase !== 'challenge' || !room.cur.artistOptions) fail('Impossible maintenant.');
      if (room.cur.artistGuess) fail('Vous avez déjà répondu.');
      room.cur.artistGuess = { choice: null, correct: false, skipped: true };
      room.cur.deadline = Date.now() + BET_WINDOW_MS;
      return;

    case 'reveal': // secours : seul l'hôte peut forcer la révélation
      if (!isHost || room.phase !== 'challenge') fail('Impossible maintenant.');
      resolveReveal(room);
      return;

    case 'guessArtist': { // le joueur actif choisit un artiste (index dans la liste proposée)
      if (!isActive || room.phase !== 'challenge' || !room.cur.artistOptions) fail('Impossible maintenant.');
      if (room.cur.artistGuess) fail('Vous avez déjà répondu.');
      const i = Number(m.index);
      if (!Number.isInteger(i) || i < 0 || i >= room.cur.artistOptions.length) fail('Choix invalide.');
      const choice = room.cur.artistOptions[i];
      room.cur.artistGuess = { choice, correct: norm(choice) === norm(answerOf(room, room.cur.card)) };
      room.cur.deadline = Date.now() + BET_WINDOW_MS;
      return;
    }

    case 'next':
      if (!(isActive || isHost) || room.phase !== 'reveal') fail('Impossible maintenant.');
      await nextTurn(room);
      return;

    case 'skipTurn': // l'hôte débloque un joueur absent
      if (!isHost || !['placing', 'challenge'].includes(room.phase)) fail('Impossible maintenant.');
      if (room.cur) room.cur.result = { type: 'lost' };
      await nextTurn(room);
      return;

    case 'avatar': // photo de profil ou image personnelle (une fois toutes les 5 s au plus) ; un invité ne peut envoyer que sa propre image (data), jamais une URL à télécharger
      if (player.guest && typeof m.url === 'string') fail('Réservé aux utilisateurs connectés.');
      if (player.avatarAt && Date.now() - player.avatarAt < 5000) return;
      player.avatarAt = Date.now();
      if (typeof m.url === 'string') { // photo externe : téléchargée hors de la file (ne bloque pas la partie), sans erreur visible si elle échoue
        fetchAvatarUrl(player, m.url).then(() => broadcast(room)).catch((e) => console.warn('avatar:', e.message));
        return;
      }
      storeAvatar(player, Buffer.from(String(m.data || ''), 'base64'));
      return;

    case 'restart':
      if (!isHost || room.phase !== 'over') fail('Réservé à l’hôte.');
      room.phase = 'lobby'; room.cur = null; room.winnerId = null; room.endRound = false; room.endBy = []; room.finalists = null;
      room.players.push(...room.waiting.splice(0).filter((p) => p.ws));
      for (const p of room.players) { p.timeline = []; p.tokens = START_TOKENS; }
      return;

    default:
      fail('Action inconnue.');
  }
}

function enqueue(room, player, m) {
  room.queue = room.queue
    .then(() => handle(room, player, m))
    .catch((e) => send(player.ws, { t: 'error', msg: e.message }))
    .then(() => { scheduleReveal(room); broadcast(room); });
}

// ---------- WebSocket ----------
wss.on('connection', (ws) => {
  let room = null, player = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const bind = (r, p) => {
    if (p.ws && p.ws !== ws) { try { p.ws.close(); } catch { /* ignore */ } }
    room = r; player = p; p.ws = ws;
  };

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;

    if (m.t === 'create') {
      if (ws.guest) return send(ws, { t: 'error', msg: 'Créer une partie est réservé aux utilisateurs connectés.' });
      const name = cleanName(m.name);
      if (!name) return send(ws, { t: 'error', msg: 'Entrez un pseudo.' });
      const r = createRoom();
      const p = { id: uid(), name, face: cleanFace(m.face), ws: null, tokens: START_TOKENS, timeline: [] };
      r.players.push(p); r.hostId = p.id; bind(r, p);
      if (DEFAULT_PLAYLIST) loadPlaylist(r, DEFAULT_PLAYLIST);
      return broadcast(r);
    }

    if (m.t === 'join') {
      const r = rooms.get(ws.guest ? ws.guestRoom : String(m.code || '').toUpperCase().trim());
      const name = cleanName(m.name);
      if (!r) return send(ws, { t: 'error', msg: 'Partie introuvable.' });
      if (!name) return send(ws, { t: 'error', msg: 'Entrez un pseudo.' });
      if (r.startAt || r.dealing) return send(ws, { t: 'error', msg: 'La partie démarre, réessayez dans un instant.' });
      if (r.players.length + r.waiting.length >= MAX_PLAYERS) return send(ws, { t: 'error', msg: 'Partie pleine.' });
      const p = { id: uid(), name, face: cleanFace(m.face), ws: null, tokens: START_TOKENS, timeline: [], guest: ws.guest };
      if (r.phase === 'lobby') { r.players.push(p); bind(r, p); return broadcast(r); }
      // Partie en cours : on attend la fin du tour (pas de changement de joueurs pendant un tour)
      if (r.phase === 'over' || r.winnerId || r.endRound) return send(ws, { t: 'error', msg: 'La partie est terminée.' });
      r.waiting.push(p); bind(r, p);
      send(ws, { t: 'wait', code: r.code });
      if (r.phase === 'reveal') { // déjà entre deux tours : admission immédiate (dans la file de la salle)
        r.queue = r.queue
          .then(() => { if (r.phase === 'reveal' && !r.endRound) return admitWaiting(r); })
          .catch((e) => console.warn('admission:', e.message))
          .then(() => broadcast(r));
      }
      return;
    }

    if (m.t === 'resume') { // parties en cours que ce navigateur a quittées et où il peut revenir (jamais pour un invité)
      if (ws.guest || !Array.isArray(m.games)) return;
      const list = [];
      for (const g of m.games.slice(0, 10)) {
        const r = rooms.get(String(g && g.code || '').toUpperCase());
        const p = r && r.players.find((x) => x.id === (g && g.playerId));
        if (!p || p.guest || p.ws || r.phase === 'lobby' || r.phase === 'over') continue;
        list.push({ code: r.code, playerId: p.id, phase: r.phase, players: r.players.length, online: r.players.filter((x) => x.ws).length, authOnline: r.players.filter((x) => x.ws && !x.guest).length, host: r.hostId === p.id, name: p.name });
      }
      return send(ws, { t: 'games', list });
    }

    if (m.t === 'closeRoom') { // ferme une salle où plus aucun utilisateur authentifié n'est en ligne (demandé par un de ses joueurs authentifiés)
      if (ws.guest) return;
      const r = rooms.get(String(m.code || '').toUpperCase());
      const p = r && r.players.find((x) => x.id === m.playerId);
      if (!p || p.guest) return send(ws, { t: 'error', msg: 'Salle introuvable.' });
      if (r.players.some((x) => x.ws && !x.guest)) return send(ws, { t: 'error', msg: 'Un joueur est encore en ligne dans cette salle.' });
      if (r.cur && r.cur.timer) { clearTimeout(r.cur.timer); r.cur.timer = null; }
      r.cur = null; r.phase = 'over'; // neutralise les minuteurs en attente
      for (const g of [...r.players, ...r.waiting]) send(g.ws, { t: 'error', msg: 'La partie a été fermée.', fatal: true });
      rooms.delete(r.code);
      return;
    }

    if (m.t === 'rejoin') {
      const r = rooms.get(ws.guest ? ws.guestRoom : String(m.code || '').toUpperCase());
      const p = r && r.players.find((x) => x.id === m.playerId);
      if (!p || (ws.guest && !p.guest)) return send(ws, { t: 'error', msg: 'Session expirée.', fatal: true });
      bind(r, p);
      return broadcast(r);
    }

    if (m.t === 'leave' && room && player) {
      if (room.phase === 'lobby') {
        room.players = room.players.filter((x) => x !== player);
        const next = room.players.find((x) => !x.guest); // un invité ne devient jamais hôte
        if (room.hostId === player.id && next) room.hostId = next.id;
        if (!next) { // plus aucun joueur authentifié : la salle est fermée
          for (const g of room.players) send(g.ws, { t: 'error', msg: 'La partie a été fermée.', fatal: true });
          room.players = [];
          rooms.delete(room.code);
        }
      }
      player.ws = null;
      const r = room; room = null; player = null;
      scheduleReveal(r);
      return broadcast(r);
    }

    if (room && player && room.waiting.includes(player)) {
      if (m.t === 'leave') { room.waiting = room.waiting.filter((x) => x !== player); player.ws = null; room = null; player = null; }
      return;
    }
    if (room && player) enqueue(room, player, m);
  });

  ws.on('close', () => {
    if (room && player && room.waiting.includes(player)) { room.waiting = room.waiting.filter((x) => x !== player); return; }
    if (room && player && player.ws === ws) { player.ws = null; scheduleReveal(room); broadcast(room); }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
  for (const [ip, f] of inviteFails) if (Date.now() >= f.until) inviteFails.delete(ip);
  for (const [code, r] of rooms) {
    if (Date.now() - r.touched > 6 * 3600e3) rooms.delete(code);
  }
}, 30000);

server.listen(PORT, () => console.log(`Hitster en écoute sur le port ${PORT}`));
