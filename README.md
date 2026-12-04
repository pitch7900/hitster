# Hitster Web

Version web multijoueur de Hitster (règles « Original »), pensée pour jouer **à plusieurs en ligne, surtout sur mobile**. Un seul fournisseur de musique : l'**API publique Deezer** (extraits de 30 s uniquement). Interface en français.

Ce document est écrit pour qu'un développeur ou un agent IA puisse comprendre le projet et le modifier sans tout relire. Sections : [Lancer](#lancer) · [Règles](#règles-du-jeu) · [Architecture](#architecture) · [Structures de données](#structures-de-données) · [Protocole WebSocket](#protocole-websocket) · [Machine à états](#machine-à-états-et-minuteries) · [Client](#client-public) · [Playlists](#playlists) · [Cache](#cache-disque) · [Conventions et pièges](#conventions-et-pièges)

## Lancer

Stack : Node 22 (alpine), Express 4, `ws`. Aucune étape de build front. Seules dépendances npm : `express`, `ws`.

### Prod (derrière Traefik)

`docker-compose.yml` : réseau externe `traefik-proxy`, TLS (`certresolver=le`) et SSO (`global-auth@docker`) gérés par Traefik, aucun port publié. Site : https://hitster.dev.homeip.fr

```bash
docker compose up -d --build
```

Variables (fichier `.env`, modèle dans `.env.sample`) : `HITSTER_HOST`, `TRAEFIK_CERT_RESOLVER`, `AUTH_MIDDLEWARE`, `HITSTER_CACHE` (dossier de l'hôte monté sur `/cache`, défaut `./cache`).

### Dev / local

`docker-compose.dev.yml` tourne derrière le **Traefik local** (projet `hitster-dev`, conteneur `hitster-dev`, même `HITSTER_HOST` que la prod, TLS + SSO), avec le port `${PORT:-3000}` aussi publié et les sources montées en volume. Ne jamais le combiner avec `docker-compose.yml`, et le faire `down` avant de relancer la prod (même nom de service : sinon il écrase la prod, d'où des 404 sur Traefik).

```bash
docker compose -f docker-compose.dev.yml up -d --build   # https://hitster.dev.homeip.fr (ou http://localhost:3000)
docker compose -f docker-compose.dev.yml down
```

Sans Docker : `npm install && node server.js` (le cache va alors dans `./cache`).

Tests : il n'y a pas de suite de tests dans le dépôt. Pour vérifier une modification de la logique de jeu, écrire un script `ws` (client WebSocket, voir le protocole ci-dessous) et l'exécuter dans le conteneur de dev (`docker exec hitster-dev node /tmp/test.js`, le module est dans `/app/node_modules/ws`). Les réglages `BET_WINDOW_MS`, `NEXT_DELAY_MS`… imposent des tests de 15 à 30 s.

## Règles du jeu

2 jetons et 1 carte au départ ; le joueur dont la carte est la plus ancienne commence. Premier à **10 cartes** gagne.

Tour d'un joueur (« joueur actif ») :

1. **Placement** : il écoute l'extrait et place la carte dans sa ligne de temps (triée par année). Il peut passer le titre pour 1 jeton (nouvelle carte).
2. **Phase de mise** (`challenge`) : dès le placement, la fenêtre « Quel est l'artiste ? » s'ouvre chez le joueur actif (8 choix : le bon + 7 artistes tirés de la playlist ; bonne réponse = +1 jeton, max 5, même si la carte est mal placée ; « Je ne sais pas » = réponse sans récompense). Pendant ce temps, chaque autre joueur doit **miser** (bouton HITSTER sur un autre emplacement, 1 jeton, un seul pari par joueur, un emplacement ne peut être pris qu'une fois) ou **passer**.
3. **Révélation automatique** (aucun bouton pour les joueurs) :
   - dès que le joueur actif a répondu sur l'artiste **et** que tous les autres ont misé ou passé → 1,5 s plus tard ;
   - sinon 15 s après la réponse sur l'artiste ;
   - butoir : jamais au-delà de 30 s après le début du tour (fin de l'extrait), avec au moins 10 s après le placement. À cette échéance les indécis comptent comme « passé » et un artiste non choisi ne rapporte rien ;
   - les joueurs déconnectés, sans jeton ou sans emplacement libre ne sont pas attendus ;
   - l'hôte garde un bouton de secours « Forcer la révélation ».
4. **Résolution** : carte bien placée → le joueur actif la garde ; sinon, le premier pari (dans l'ordre de mise) bien placé la vole (HITSTER) ; sinon elle est défaussée. Le résultat artiste est ajouté.
5. **Tour suivant automatique** 5 s après la révélation (bouton « Tour suivant (5 s) » pour accélérer, joueur actif ou hôte).

Hors tour : acheter une carte = 3 jetons (placée directement, triée). Un joueur qui atteint 10 cartes gagne. Modes Pro, Expert et coopératif non implémentés.

## Architecture

```
server.js            Serveur unique : HTTP (statique, /health, /audio, /cover) + WebSocket /ws + logique de jeu
lib/sources.js       Accès Deezer : chargement des playlists, résolution d'un titre (id, extrait, pochette, année)
lib/cache.js         Cache disque (métadonnées, mp3, pochettes, listes)
public/index.html    Coquille : <audio id="player">, #app, #toast
public/app.js        Client sans framework : une fonction render() qui régénère #app (innerHTML) à chaque état reçu
public/style.css     Thème sombre, mobile d'abord
playlists/*.json     Playlists figées (voir plus bas)
scripts/*.js         Outils hors-ligne pour fabriquer/compléter une playlist
Dockerfile, docker-compose*.yml, .env.sample, .dockerignore
```

Principes :

- **Le serveur est l'autorité** : tout l'état est dans `rooms` (en mémoire, Map `code → room`, perdu au redémarrage). Le client n'envoie que des intentions ; il ne calcule rien de ce qui compte.
- **Une vue par joueur** : après chaque action le serveur envoie à chaque joueur connecté son `state` (fonction `viewFor`). Les années et titres des cartes en jeu ne sont envoyés **qu'à la révélation** ; les 8 choix d'artiste ne vont qu'au joueur actif.
- **File sérialisée par salle** : `room.queue` (chaîne de promesses). Toute action (`enqueue`) et tout minuteur (révélation auto, tour suivant auto) passent par elle, donc jamais deux mutations concurrentes. Après chaque étape : `scheduleReveal(room)` puis `broadcast(room)`. Une erreur levée par `handle()` (`throw new Error(msg)`) est renvoyée à l'émetteur seul (`{t:'error', msg}`).
- **Audio** : le serveur ne transmet jamais l'identifiant Deezer. Le client lit `/audio/<jeton aléatoire>.mp3` (mp3 du cache, requêtes Range gérées). Un seul appareil joue le son (celui du créateur par défaut ; les autres l'activent avec le bouton 🔇/🔊).
- Salles purgées après 6 h d'inactivité ; 4 lettres de code (sans I/O) ; 10 joueurs max ; on ne peut rejoindre qu'au lobby.

## Structures de données

### Côté serveur (`server.js`)

```js
rooms: Map<string, Room>

Room = {
  code: 'EGBC',                  // 4 lettres majuscules
  hostId: string,                // id du joueur hôte (réaffecté s'il quitte au lobby)
  players: Player[],             // ordre de jeu
  phase: 'lobby' | 'placing' | 'challenge' | 'reveal' | 'over',
  playlist: { status: 'none'|'loading'|'ready'|'error', title?, count?, source?, error? },
  tracks: Track[],               // titres chargés de la playlist (voir Playlists)
  deck: Track[],                 // pioche mélangée ; on prend avec pop()
  turn: number,                  // index dans players du joueur actif
  cur: Turn | null,              // tour en cours
  seq: number,                   // compteur de cartes tirées (identifie la chanson courante côté client)
  winnerId: string | null,
  queue: Promise,                // file sérialisée (voir Architecture)
  touched: number,               // Date.now() du dernier broadcast (purge)
  warming: boolean               // préchargement de la pioche en cours
}

Player = {
  id: string,                    // aléatoire, sert de secret de reconnexion (localStorage client)
  name: string,                  // ≤ 20 caractères
  ws: WebSocket | null,          // null = déconnecté
  tokens: number,                // 0..MAX_TOKENS (5)
  timeline: Card[]               // toujours triée par year croissante
}

Card = { id, title, artist, year, preview, localAudio, cover }
// id = id Deezer ; preview = '/audio/<jeton>.mp3' (ou URL Deezer si pas de cache) ; cover = '/cover/<id>.jpg'
// Dans les lignes de temps et l'état envoyé aux clients, la carte est réduite à pub(c) = { id, title, artist, year, cover }

Turn = {                         // room.cur, recréé par newTurnState() à chaque tirage
  card: Card,                    // la carte mystère (year secret jusqu'à la révélation)
  seq: number,
  slot: number | null,           // emplacement choisi par le joueur actif (0..timeline.length)
  challenges: { playerId, slot }[],   // paris HITSTER, dans l'ordre
  passes: string[],              // ids des joueurs qui ont passé
  artistOptions: string[] | null,     // 8 noms, créés au placement
  artistGuess: { choice: string|null, correct: boolean, skipped?: true } | null,
  startedAt: number,             // début du tour (ms)
  hardEnd: number | null,        // butoir de révélation = max(startedAt+30 s, placement+10 s)
  deadline: number | null,       // fin de la fenêtre de 15 s après la réponse artiste
  timer: Timeout | null,         // minuteur de révélation auto
  nextAt: number,                // (après révélation) instant du tour suivant auto
  result: { type: 'kept'|'stolen'|'lost', by?: string, artist: {guess, correct, rewarded} | null } | null
}
```

Constantes (haut de `server.js`) : `WIN_CARDS=10, START_TOKENS=2, MAX_TOKENS=5, BUY_COST=3, MAX_PLAYERS=10, ARTIST_CHOICES=8, BET_WINDOW_MS=15000, REVEAL_DELAY_MS=1500, CLIP_MS=30000, MIN_BET_MS=10000, NEXT_DELAY_MS=5000, DEFAULT_PLAYLIST='file:hitster_700.json'`.

### Côté client : le message `state`

```js
{ t: 'state', s: {
  code, you /* mon playerId */, hostId, phase, turnId /* id du joueur actif */,
  playlist, deckLeft, winnerId,
  rules: { win, maxTokens, buyCost },
  players: [{ id, name, tokens, connected, timeline: pub(Card)[] }],
  current: null | {                     // absent au lobby et à la fin
    seq, preview /* URL audio */, slot, challenges, passes, artistAnswered, now /* horloge serveur */,
    // phase 'challenge' :
    pending: string[],                  // joueurs qui peuvent encore miser/passer (connectés, ≥1 jeton, emplacement libre)
    deadline: number,                   // échéance de la révélation auto (horloge serveur)
    artistOptions?, myGuess?,           // uniquement pour le joueur actif
    // phase 'reveal' :
    card: pub(Card), result, nextAt
  }
} }
```

Les horodatages (`deadline`, `nextAt`) sont en horloge serveur ; le client calcule `skew = Date.now() - current.now` pour afficher les comptes à rebours.

## Protocole WebSocket

Endpoint `/ws`, messages JSON `{ t: <action>, ... }`. Le serveur répond par `{t:'state', s}` (à tous les joueurs après chaque action) ou `{t:'error', msg, fatal?}` (à l'émetteur).

| Action (`t`) | Paramètres | Qui / quand | Effet |
|---|---|---|---|
| `create` | `name` | n'importe qui | crée la salle, le joueur devient hôte, charge la playlist par défaut |
| `join` | `code`, `name` | lobby uniquement | ajoute le joueur |
| `rejoin` | `code`, `playerId` | reconnexion | rattache la socket au joueur (état conservé) |
| `leave` | – | tous | quitte (retiré au lobby, sinon simplement déconnecté) |
| `setPlaylist` | `input` | hôte, lobby | charge une playlist (voir `loadSource`) |
| `start` | – | hôte, lobby | mélange, distribue 1 carte chacun, démarre le 1er tour |
| `place` | `slot` | actif, `placing` | fixe l'emplacement, crée `artistOptions`, passe en `challenge` |
| `skip` | – | actif, `placing` | −1 jeton, nouvelle carte |
| `guessArtist` | `index` | actif, `challenge` | enregistre le choix (validé côté serveur), démarre les 15 s |
| `passArtist` | – | actif, `challenge` | « Je ne sais pas » (réponse sans récompense), démarre les 15 s |
| `hitster` | `slot` | non-actif, `challenge` | −1 jeton, pari sur un autre emplacement libre ; refusé si déjà misé/passé |
| `passBet` | – | non-actif, `challenge` | ne pas miser |
| `reveal` | – | **hôte seulement**, `challenge` | force la révélation (secours) |
| `next` | – | actif ou hôte, `reveal` | tour suivant tout de suite |
| `skipTurn` | – | hôte, `placing`/`challenge` | abandonne le tour d'un joueur absent |
| `buy` | – | tous sauf actif en `challenge`, jusqu'à la révélation | −3 jetons, +1 carte |
| `restart` | – | hôte, `over` | retour au lobby, scores remis à zéro |

Routes HTTP : `GET /health` (`ok`), `GET /audio/:token.mp3`, `GET /cover/:id.jpg`, statiques de `public/`.

## Machine à états et minuteries

```
lobby ──start──▶ placing ──place──▶ challenge ──(révélation auto / forcée)──▶ reveal ──(next / auto 5 s)──▶ placing …
                    │ skip (nouvelle carte, reste en placing)                    │ buy peut terminer la partie
                    └────────────────────────────────────────────────────────────┴──▶ over ──restart──▶ lobby
```

- `scheduleReveal(room)` (rappelé après chaque action, connexion/déconnexion) pose un seul `setTimeout` (`cur.timer`) sur l'échéance utile : `readyEarly` (artiste répondu et plus d'indécis → `REVEAL_DELAY_MS`) sinon `revealAt(cur) = min(deadline si artiste répondu, hardEnd)`. Au déclenchement, la condition est **re-vérifiée dans la file** avant `resolveReveal`.
- `scheduleNext(room)` (appelé par `resolveReveal`) pose le minuteur de tour suivant ; il vérifie `room.cur === cur && phase === 'reveal'` avant `nextTurn`.
- `undecided(room)` = joueurs non-actifs connectés, sans pari, sans passe, avec `canBet` (≥ 1 jeton et un emplacement libre).
- `resolveReveal` : `slotOk(timeline, slot, year)` vérifie l'ordre chronologique (égalité d'année acceptée) ; `insertSorted` insère après les cartes de même année.

## Client (`public/`)

- `S` = dernier état reçu ; `render()` choisit `renderHome` (pas de `S`), `renderLobby`, `renderGame` (+ `renderOver`). Tout est réécrit en `innerHTML` : pour garder le défilement horizontal des lignes de temps, `renderGame` sauvegarde/restaure `scrollLeft` ; l'état d'interface persistant vit dans des variables globales (`viewId`, `viewOpen`, `plInput`, `seenBets`, `lastRevealSeq`…).
- Les clics passent par **un seul écouteur délégué** sur `#app` : tout élément avec `data-act="<action>"` envoie `{t: action}` (+ `data-slot`, `data-i`) ; les actions purement locales sont dans le `switch` (`sound`, `replay`, `view`, `copyLink`, `leave`…). Une action inconnue est envoyée telle quelle au serveur.
- Fond vert (`body.my-turn`) pendant son propre tour ; compte à rebours (`#countdown`, `#nextcount`) rafraîchi par un `setInterval` ; la ligne de temps se recentre (`focusBets`) sur le dernier emplacement placé/misé (`data-focus`).
- Session conservée dans `localStorage` (`hitster` = `{code, playerId}`, `hitsterName`) ; reconnexion automatique par `rejoin`.
- Mise en page mobile d'abord (une colonne, lignes de temps défilantes, panneau « autres lignes de temps » repliable).

## Playlists

Le jeu ne lit que des **JSON figés** dans `playlists/` (ou un lien de playlist Deezer saisi par l'hôte). Par défaut : `hitster_700.json` (700 titres, 696 jouables).

Forme du fichier :

```jsonc
{ "name": "…", "tracks": [{
  "artist": "Cyndi Lauper", "title": "True Colors",          // affichés et utilisés pour la recherche
  "year": 1986, "yearSource": "manual",                       // ANNÉE DU JEU, remplie à la main : jamais écrasée par les scripts
  "album": "…", "durationSec": 226,
  "id": 608820,                                               // id Deezer (renseigné par resolve-deezer.js)
  "deezerStatus": "ok",                                       // ok | no_preview | not_found | error
  "playable": false,                                          // présent seulement si injouable : le jeu ignore ces titres
  "link", "cover", "deezerTitle", "deezerArtist", "deezerAlbum", "deezerYear", "rank", "matchNote"  // métadonnées Deezer
}] }
```

`lib/sources.js` :

- `loadSource(input)` accepte `file:nom.json`, un JSON brut, un lien/ID de playlist Deezer (liste en cache 24 h). Les titres `playable === false` sont ignorés ; l'id vient de `deezerId || id`. Retourne `{ title, tracks }`.
- `resolveTrack(track)` → `Card` ou `null` : lit/écrit le cache, télécharge l'extrait (l'URL Deezer expire, on relit `/track/{id}`), télécharge la pochette, détermine l'année (`track.year` d'abord, sinon calcul approximatif). Si pas d'extrait : `null` et le titre suivant est pioché (jusqu'à 12 essais).
- `dz(path)` : appels Deezer espacés de 110 ms avec nouvelles tentatives sur dépassement de quota.
- Années : l'API Deezer ne donne que la date d'album (souvent une réédition), peu fiable → on utilise les années manuelles du JSON.

Scripts (Node 20+) :

- `node scripts/resolve-deezer.js [fichier.json] [--force]` : retrouve chaque titre sur Deezer, ajoute `id`, `cover`, `deezerStatus`… sans toucher à `year`, `yearSource`, `album`. Reprenable (écrit tous les 25 titres). Cherche d'abord exactement, puis en approché (`matchNote` signale les correspondances à vérifier).
- `node scripts/build-playlist.js [lien-playlist-deezer]` : génère `playlists/hitster.json` (fichier supprimé du dépôt, à recréer à la demande) depuis une playlist Deezer (respecte `yearSource: "manual"`) ; sans objet pour la liste par défaut, déjà figée.

## Cache disque

Dossier `CACHE_DIR` (`/cache` dans Docker, monté depuis `HITSTER_CACHE`) ; sans dossier inscriptible le jeu fonctionne sans cache (URL Deezer directes).

```
/cache/audio/<deezerId>.mp3     extrait de 30 s
/cache/covers/<deezerId>.jpg    pochette
/cache/meta/<deezerId>.json     { cover, duration, hasPreview, releaseYear, year? }
/cache/lists/<playlistId>.json  playlist Deezer (24 h)
```

Écritures atomiques (fichier temporaire + rename), identifiants validés (`^\d{1,15}$`). `warm(room)` précharge en arrière-plan les 3 prochains titres de la pioche pour que le tour suivant soit instantané.

## Conventions et pièges

- **Ne jamais envoyer au client** l'année, le titre ou l'artiste de la carte mystère avant la phase `reveal`, ni `artistOptions` à un autre joueur que l'actif, ni l'identifiant Deezer dans les URL d'extrait. Toute nouvelle donnée de `viewFor` doit passer ce test.
- Toute nouvelle action : l'ajouter dans le `switch` de `handle()` avec ses contrôles de phase et de rôle (lever `fail('…')`), puis dans le tableau du protocole ci-dessus ; rien ne doit muter l'état en dehors de la file `room.queue`. Tout nouveau minuteur doit re-vérifier l'état dans la file (comme `scheduleReveal`/`scheduleNext`).
- Les années de la playlist sont une donnée éditoriale : ne pas les « corriger » automatiquement via Deezer.
- Textes d'interface en français, avec apostrophes typographiques (’) dans `app.js`.
- Les fichiers `.env` / `.env.sample` sont gérés à la main (non modifiables par l'agent dans cet environnement).
- Un seul appareil joue le son par défaut ; l'autoplay peut être bloqué par le navigateur tant que l'utilisateur n'a pas interagi (message « Cliquez sur “Son” »).
