# Hitster Web

Version web multijoueur de Hitster (règles « Original »), pensée pour jouer **à plusieurs en ligne, surtout sur mobile**. Un seul fournisseur de musique : l'**API publique Deezer** (extraits de 30 s uniquement). Interface en français.

Ce document est écrit pour qu'un développeur ou un agent IA puisse comprendre le projet et le modifier sans tout relire. Sections : [Lancer](#lancer) · [Règles](#règles-du-jeu) · [Architecture](#architecture) · [Structures de données](#structures-de-données) · [Protocole WebSocket](#protocole-websocket) · [Machine à états](#machine-à-états-et-minuteries) · [Invités](#invités-liens-dinvitation) · [Client](#client-public) · [Playlists](#playlists) · [Cache](#cache-disque) · [Conventions et pièges](#conventions-et-pièges)

## Lancer

Stack : Node 22 (alpine), Express 4, `ws`. Aucune étape de build front. Seules dépendances npm : `express`, `ws`.

### Prod (derrière Traefik)

`docker-compose.yml` : réseau externe `traefik-proxy`, TLS (`certresolver=le`) et SSO (`global-auth@docker`) gérés par Traefik, aucun port publié. Un second routeur `hitster-guest`, sans SSO, n'expose que les chemins des invités (voir [Invités](#invités-liens-dinvitation)). Site : https://hitster.dev.homeip.fr

```bash
docker compose up -d --build
```

Variables (fichier `.env`, modèle dans `.env.sample`) : `HITSTER_HOST`, `TRAEFIK_CERT_RESOLVER`, `AUTH_MIDDLEWARE`, `HITSTER_CACHE` (dossier de l'hôte monté sur `/cache`, défaut `./cache`).

### Dev / local

`docker-compose.dev.yml` tourne derrière le **Traefik local** (projet `hitster-dev`, conteneur `hitster-dev`, même `HITSTER_HOST` que la prod, TLS + SSO), avec le port `${PORT:-3000}` aussi publié et **tout le dossier du projet monté en volume** (`./:/app`, `node_modules` de l'image conservé par un volume anonyme). `node --watch` surveille `server.js`, `lib/` et `playlists/` ; `public/` est relu à chaque requête (F5). Sous Windows/Docker Desktop les événements de fichiers ne sont pas toujours transmis : en cas de doute, `docker restart hitster-dev`. Ne jamais le combiner avec `docker-compose.yml`, et le faire `down` avant de relancer la prod (même nom de service : sinon il écrase la prod, d'où des 404 sur Traefik).

```bash
docker compose -f docker-compose.dev.yml up -d --build   # https://hitster.dev.homeip.fr (ou http://localhost:3000)
docker compose -f docker-compose.dev.yml down
```

Sans Docker : `npm install && node server.js` (le cache va alors dans `./cache`).

Tests : il n'y a pas de suite de tests dans le dépôt. Pour vérifier une modification de la logique de jeu, écrire un script `ws` (client WebSocket, voir le protocole ci-dessous) et l'exécuter dans le conteneur de dev (`docker exec hitster-dev node /tmp/test.js`, le module est dans `/app/node_modules/ws`). Les réglages `BET_WINDOW_MS`, `NEXT_DELAY_MS`… imposent des tests de 15 à 30 s.

## Règles du jeu

2 jetons et 1 carte au départ ; le joueur dont la carte est la plus ancienne commence. Premier à **10 cartes** gagne.

Tour d'un joueur (« joueur actif ») :

1. **Placement** : il écoute l'extrait et place la carte dans sa ligne de temps (triée par année). **S'il n'a pas placé la carte 30 s après le début du tour (fin de l'extrait), il perd son tour** : la carte est révélée puis défaussée (`result.timeout`). Le bouton « Passer le titre » a été retiré de l'interface.
2. **Phase de mise** (`challenge`) : dès le placement, la fenêtre « Quel est l'artiste ? » s'ouvre chez le joueur actif (8 choix, chacun avec la **photo** et le nom de l'artiste : le bon + 7 artistes tirés de la playlist ; bonne réponse = +1 jeton, max 5, même si la carte est mal placée ; pas de bouton « Je ne sais pas », un artiste non choisi ne rapporte rien). Pendant ce temps, chaque autre joueur doit **miser** (bouton HITSTER sur un autre emplacement, 1 jeton, un seul pari par joueur, un emplacement ne peut être pris qu'une fois) ou **passer**.
3. **Révélation automatique** (aucun bouton pour les joueurs) :
   - dès que le joueur actif a répondu sur l'artiste **et** que tous les autres ont misé ou passé → 1,5 s plus tard ;
   - sinon 15 s après la réponse sur l'artiste ;
   - butoir : jamais au-delà de 30 s après le début du tour (fin de l'extrait), avec au moins 10 s après le placement. À cette échéance les indécis comptent comme « passé » et un artiste non choisi ne rapporte rien ;
   - les joueurs déconnectés, sans jeton ou sans emplacement libre ne sont pas attendus ;
   - l'hôte garde un bouton de secours « Forcer la révélation ».
4. **Résolution** : carte bien placée → le joueur actif la garde ; sinon, le premier pari (dans l'ordre de mise) bien placé la vole (HITSTER) ; sinon elle est défaussée. Le résultat artiste est ajouté.
5. **Fenêtre de résultat** (tous les joueurs) pendant ces 5 s : pochette, année, qui gagne la carte, mises perdues (−1 jeton), artiste trouvé ou raté, compte à rebours. Un clic sur le fond la ferme pour ce tour.
6. **Tour suivant automatique** 5 s après la révélation (bouton « Tour suivant (5 s) » de la page de jeu pour accélérer, joueur actif ou hôte).

**Arriver en cours de partie** : on peut rejoindre avec le code de la salle. Le nouvel arrivant attend la **fin du tour** (écran « Partie en cours »), puis reçoit 1 carte (jamais une carte déjà jouée dans la partie) et 2 jetons, comme au départ, sans rattrapage. Il est ajouté **en fin d'ordre de jeu** (le tour en cours n'est pas décalé) et un flash 🆕 prévient les autres dans le classement. Impossible si la partie est terminée.

Un joueur qui atteint 10 cartes gagne (fin de partie au tour suivant). L'achat d'une carte (3 jetons) et le passage de titre existent encore côté serveur (`buy`, `skip`) mais n'ont plus de bouton dans l'interface. Modes Pro, Expert et coopératif non implémentés.

## Architecture

```
server.js            Serveur unique : HTTP (statique, /health, /audio, /cover, /artist) + WebSocket /ws + logique de jeu
lib/sources.js       Accès Deezer : chargement des playlists, résolution d'un titre (id, extrait, pochette, année)
lib/cache.js         Cache disque (métadonnées, mp3, pochettes, photos d'artistes, listes)
public/index.html    Coquille : <audio id="player">, #app, #toast
public/app.js        Client sans framework : une fonction render() qui régénère #app (innerHTML) à chaque état reçu
public/style.css     Thème sombre, mobile d'abord
playlists/*.json     Playlists figées (voir plus bas)
scripts/*.js         Outils hors-ligne pour fabriquer/compléter une playlist (résolution Deezer, photos d'artistes)
Dockerfile, docker-compose*.yml, .env.sample, .dockerignore
```

Principes :

- **Le serveur est l'autorité** : tout l'état est dans `rooms` (en mémoire, Map `code → room`, perdu au redémarrage). Le client n'envoie que des intentions ; il ne calcule rien de ce qui compte.
- **Une vue par joueur** : après chaque action le serveur envoie à chaque joueur connecté son `state` (fonction `viewFor`). Les années et titres des cartes en jeu ne sont envoyés **qu'à la révélation** ; les 8 choix d'artiste (noms et photos) ne vont qu'au joueur actif.
- **File sérialisée par salle** : `room.queue` (chaîne de promesses). Toute action (`enqueue`) et tout minuteur (révélation auto, tour suivant auto) passent par elle, donc jamais deux mutations concurrentes. Après chaque étape : `scheduleReveal(room)` puis `broadcast(room)`. Une erreur levée par `handle()` (`throw new Error(msg)`) est renvoyée à l'émetteur seul (`{t:'error', msg}`).
- **Audio** : le serveur ne transmet jamais l'identifiant Deezer. Le client lit `/audio/<jeton aléatoire>.mp3` (mp3 du cache, requêtes Range gérées). Un seul appareil joue le son (celui du créateur par défaut ; les autres l'activent avec le bouton 🔇/🔊).
- Salles purgées après 6 h d'inactivité ; 4 lettres de code (sans I/O) ; 10 joueurs max ; au lobby on rejoint tout de suite ; en cours de partie l'arrivant passe par `room.waiting` (voir Règles).

## Structures de données

### Côté serveur (`server.js`)

```js
rooms: Map<string, Room>

Room = {
  code: 'EGBC',                  // 4 lettres majuscules
  invite: string,                // jeton secret d'invitation (16 car. base64url) : lien /join/<code>/<jeton>
  hostId: string,                // id du joueur hôte (réaffecté à un joueur authentifié s'il quitte au lobby, jamais à un invité)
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
  warming: boolean,              // préchargement de la pioche en cours
  waiting: Player[],             // arrivants en cours de partie, admis à la fin du tour (admitWaiting)
  drawn: Set<string>             // ids Deezer déjà tirés dans la partie : la pioche n'en redonne jamais deux fois le même
}

Player = {
  id: string,                    // aléatoire, sert de secret de reconnexion (localStorage client)
  name: string,                  // ≤ 20 caractères
  ws: WebSocket | null,          // null = déconnecté
  guest?: true,                  // arrivé par lien d'invitation (sans authentification Traefik)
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
  artistPics: (string|null)[] | null, // photos dans le même ordre : '/artist/<id>.jpg' (cache) ou URL Deezer ; null si inconnue
  artistGuess: { choice: string|null, correct: boolean, skipped?: true } | null,
  startedAt: number,             // début du tour (ms)
  hardEnd: number | null,        // butoir de révélation = max(startedAt+30 s, placement+10 s)
  deadline: number | null,       // fin de la fenêtre de 15 s après la réponse artiste
  timer: Timeout | null,         // minuteur de révélation auto
  nextAt: number,                // (après révélation) instant du tour suivant auto
  result: { type: 'kept'|'stolen'|'lost', by?: string, timeout?: true /* carte non placée à temps */, artist: {guess, correct, rewarded} | null } | null
}
```

Les titres de `room.tracks` portent aussi `artistId` et `artistPicture` (voir Playlists), utilisés pour les photos.

Constantes (haut de `server.js`) : `WIN_CARDS=10, START_TOKENS=2, MAX_TOKENS=5, BUY_COST=3, MAX_PLAYERS=10, ARTIST_CHOICES=8, BET_WINDOW_MS=15000, REVEAL_DELAY_MS=1500, CLIP_MS=30000, MIN_BET_MS=10000, NEXT_DELAY_MS=5000, DEFAULT_PLAYLIST='file:hitster_700.json'`.

### Côté client : le message `state`

```js
{ t: 'state', s: {
  code, you /* mon playerId */, guest /* suis-je un invité ? */, invite /* jeton d'invitation, absent pour un invité */, hostId, phase, turnId /* id du joueur actif */,
  playlist, deckLeft, winnerId,
  rules: { win, maxTokens, buyCost },
  players: [{ id, name, tokens, connected, timeline: pub(Card)[] }],
  current: null | {                     // absent au lobby et à la fin
    seq, preview /* URL audio */, slot, challenges, passes, artistAnswered, now /* horloge serveur */,
    // phase 'challenge' :
    pending: string[],                  // joueurs qui peuvent encore miser/passer (connectés, ≥1 jeton, emplacement libre)
    deadline: number,                   // échéance de la révélation auto (horloge serveur)
    artistOptions?, artistPics?, myGuess?, // uniquement pour le joueur actif
    // phase 'reveal' :
    card: pub(Card), result, nextAt
  }
} }
```

Les horodatages (`deadline`, `nextAt`) sont en horloge serveur ; le client calcule `skew = Date.now() - current.now` pour afficher les comptes à rebours.

## Protocole WebSocket

Endpoints `/ws` (derrière le SSO Traefik) et `/ws-guest?room=<code>&t=<jeton>` (invités), messages JSON `{ t: <action>, ... }`. Le serveur répond par `{t:'state', s}` (à tous les joueurs après chaque action), `{t:'error', msg, fatal?}` (à l'émetteur) ou `{t:'wait', code}` (arrivant en attente de la fin du tour : il ne reçoit pas de `state` avant son admission, et ne peut envoyer que `leave`).

| Action (`t`) | Paramètres | Qui / quand | Effet |
|---|---|---|---|
| `create` | `name` | joueur authentifié (`/ws` uniquement ; refusé sur `/ws-guest`) | crée la salle, le joueur devient hôte, charge la playlist par défaut |
| `join` | `code`, `name` | lobby, ou partie en cours (pas terminée, pas pendant le décompte de départ) | au lobby : ajoute le joueur. En cours de partie : réponse `{t:'wait', code}`, le joueur rejoint à la fin du tour (admission immédiate si on est déjà en `reveal`) |
| `rejoin` | `code`, `playerId` | reconnexion (sur `/ws-guest` : seulement pour un joueur invité) | rattache la socket au joueur (état conservé) |
| `leave` | – | tous | quitte (retiré au lobby, sinon simplement déconnecté) |
| `setPlaylist` | `input` | hôte, lobby | charge une playlist (voir `loadSource`) |
| `start` | – | hôte, lobby | mélange, distribue 1 carte chacun, démarre le 1er tour |
| `place` | `slot` | actif, `placing` | fixe l'emplacement, crée `artistOptions`, passe en `challenge` |
| `skip` | – | actif, `placing` | −1 jeton, nouvelle carte (plus de bouton dans le client) |
| `guessArtist` | `index` | actif, `challenge` | enregistre le choix (validé côté serveur), démarre les 15 s |
| `passArtist` | – | actif, `challenge` | « Je ne sais pas » : encore géré par le serveur, mais plus de bouton dans le client |
| `hitster` | `slot` | non-actif, `challenge` | −1 jeton, pari sur un autre emplacement libre ; refusé si déjà misé/passé |
| `passBet` | – | non-actif, `challenge` | ne pas miser |
| `reveal` | – | **hôte seulement**, `challenge` | force la révélation (secours) |
| `next` | – | actif ou hôte, `reveal` | tour suivant tout de suite |
| `skipTurn` | – | hôte, `placing`/`challenge` | abandonne le tour d'un joueur absent |
| `buy` | – | tous sauf actif en `challenge`, jusqu'à la révélation | −3 jetons, +1 carte (plus de bouton dans le client) |
| `restart` | – | hôte, `over` | retour au lobby, scores remis à zéro |

Routes HTTP : `GET /health` (`ok`), `GET /join/:code/:jeton` (page d'invitation : `index.html` si code + jeton valides, sinon 404), `GET /audio/:token.mp3`, `GET /cover/:id.jpg`, `GET /artist/:id.jpg` (photo d'artiste : téléchargée une fois depuis le CDN Deezer puis servie depuis le cache disque), statiques de `public/`.

## Machine à états et minuteries

```
lobby ──start──▶ placing ──place──▶ challenge ──(révélation auto / forcée)──▶ reveal ──(next / auto 5 s)──▶ placing …
                    │ skip (nouvelle carte, reste en placing)                    │ buy peut terminer la partie
                    └────────────────────────────────────────────────────────────┴──▶ over ──restart──▶ lobby
```

- `scheduleReveal(room)` (rappelé après chaque action, connexion/déconnexion, et après le démarrage de partie et le tour suivant automatique) pose un seul `setTimeout` (`cur.timer`). En phase `placing` il vise `startedAt + CLIP_MS` : à l'échéance, `resolveTimeout` défausse la carte (tour perdu) et passe en `reveal`. En phase `challenge`, sur l'échéance utile : `readyEarly` (artiste répondu et plus d'indécis → `REVEAL_DELAY_MS`) sinon `revealAt(cur) = min(deadline si artiste répondu, hardEnd)`. Au déclenchement, la condition est **re-vérifiée dans la file** avant `resolveReveal`.
- `admitWaiting(room)` : appelé au début de `nextTurn` (et tout de suite si un `join` arrive pendant `reveal`). Pour chaque arrivant : `drawCard`, 1 carte, `START_TOKENS` jetons, `players.push` (en fin d'ordre, `room.turn` inchangé). `endGame` renvoie une erreur fatale aux arrivants encore en attente.
- `scheduleNext(room)` (appelé par `resolveReveal`) pose le minuteur de tour suivant ; il vérifie `room.cur === cur && phase === 'reveal'` avant `nextTurn`.
- `undecided(room)` = joueurs non-actifs connectés, sans pari, sans passe, avec `canBet` (≥ 1 jeton et un emplacement libre).
- `resolveReveal` : `slotOk(timeline, slot, year)` vérifie l'ordre chronologique (égalité d'année acceptée) ; `insertSorted` insère après les cartes de même année.

## Invités (liens d'invitation)

Le site est derrière le SSO Traefik (`global-auth`), mais on peut inviter des **anonymes** à rejoindre une salle existante ; seuls les utilisateurs authentifiés peuvent **créer** une salle.

- **Lien** : `https://<hôte>/join/<CODE>/<JETON>` (bouton « Copier le lien d'invitation » du lobby). Le jeton (`room.invite`, 16 caractères aléatoires) n'est envoyé qu'aux joueurs authentifiés (`state.invite`) : le code à 4 lettres seul ne suffit pas à entrer pour un anonyme (il se devinerait). Le jeton ne change pas pendant la vie de la salle.
- **Traefik** (labels des deux `docker-compose*.yml`) : le routeur principal `hitster` garde le SSO ; le routeur `hitster-guest` (priorité 1000, **sans** `global-auth`, avec un `ratelimit`) ne couvre que `/join/<CODE>/<JETON>` (regex), `/ws-guest`, `/app.js`, `/style.css`, `/img/`, `/audio/`, `/cover/`, `/artist/`. Le routeur `hitster` doit rester celui qui porte `global-auth` et le nom du projet : le service `auth` y lit l'hôte de l'application. CrowdSec (IP bannies + WAF) reste appliqué à tout l'entrypoint `websecure`, donc aussi aux invités. Dans un fichier compose, `# Hitster Web

Version web multijoueur de Hitster (règles « Original »), pensée pour jouer **à plusieurs en ligne, surtout sur mobile**. Un seul fournisseur de musique : l'**API publique Deezer** (extraits de 30 s uniquement). Interface en français.

Ce document est écrit pour qu'un développeur ou un agent IA puisse comprendre le projet et le modifier sans tout relire. Sections : [Lancer](#lancer) · [Règles](#règles-du-jeu) · [Architecture](#architecture) · [Structures de données](#structures-de-données) · [Protocole WebSocket](#protocole-websocket) · [Machine à états](#machine-à-états-et-minuteries) · [Invités](#invités-liens-dinvitation) · [Client](#client-public) · [Playlists](#playlists) · [Cache](#cache-disque) · [Conventions et pièges](#conventions-et-pièges)

## Lancer

Stack : Node 22 (alpine), Express 4, `ws`. Aucune étape de build front. Seules dépendances npm : `express`, `ws`.

### Prod (derrière Traefik)

`docker-compose.yml` : réseau externe `traefik-proxy`, TLS (`certresolver=le`) et SSO (`global-auth@docker`) gérés par Traefik, aucun port publié. Un second routeur `hitster-guest`, sans SSO, n'expose que les chemins des invités (voir [Invités](#invités-liens-dinvitation)). Site : https://hitster.dev.homeip.fr

```bash
docker compose up -d --build
```

Variables (fichier `.env`, modèle dans `.env.sample`) : `HITSTER_HOST`, `TRAEFIK_CERT_RESOLVER`, `AUTH_MIDDLEWARE`, `HITSTER_CACHE` (dossier de l'hôte monté sur `/cache`, défaut `./cache`).

### Dev / local

`docker-compose.dev.yml` tourne derrière le **Traefik local** (projet `hitster-dev`, conteneur `hitster-dev`, même `HITSTER_HOST` que la prod, TLS + SSO), avec le port `${PORT:-3000}` aussi publié et **tout le dossier du projet monté en volume** (`./:/app`, `node_modules` de l'image conservé par un volume anonyme). `node --watch` surveille `server.js`, `lib/` et `playlists/` ; `public/` est relu à chaque requête (F5). Sous Windows/Docker Desktop les événements de fichiers ne sont pas toujours transmis : en cas de doute, `docker restart hitster-dev`. Ne jamais le combiner avec `docker-compose.yml`, et le faire `down` avant de relancer la prod (même nom de service : sinon il écrase la prod, d'où des 404 sur Traefik).

```bash
docker compose -f docker-compose.dev.yml up -d --build   # https://hitster.dev.homeip.fr (ou http://localhost:3000)
docker compose -f docker-compose.dev.yml down
```

Sans Docker : `npm install && node server.js` (le cache va alors dans `./cache`).

Tests : il n'y a pas de suite de tests dans le dépôt. Pour vérifier une modification de la logique de jeu, écrire un script `ws` (client WebSocket, voir le protocole ci-dessous) et l'exécuter dans le conteneur de dev (`docker exec hitster-dev node /tmp/test.js`, le module est dans `/app/node_modules/ws`). Les réglages `BET_WINDOW_MS`, `NEXT_DELAY_MS`… imposent des tests de 15 à 30 s.

## Règles du jeu

2 jetons et 1 carte au départ ; le joueur dont la carte est la plus ancienne commence. Premier à **10 cartes** gagne.

Tour d'un joueur (« joueur actif ») :

1. **Placement** : il écoute l'extrait et place la carte dans sa ligne de temps (triée par année). **S'il n'a pas placé la carte 30 s après le début du tour (fin de l'extrait), il perd son tour** : la carte est révélée puis défaussée (`result.timeout`). Le bouton « Passer le titre » a été retiré de l'interface.
2. **Phase de mise** (`challenge`) : dès le placement, la fenêtre « Quel est l'artiste ? » s'ouvre chez le joueur actif (8 choix, chacun avec la **photo** et le nom de l'artiste : le bon + 7 artistes tirés de la playlist ; bonne réponse = +1 jeton, max 5, même si la carte est mal placée ; pas de bouton « Je ne sais pas », un artiste non choisi ne rapporte rien). Pendant ce temps, chaque autre joueur doit **miser** (bouton HITSTER sur un autre emplacement, 1 jeton, un seul pari par joueur, un emplacement ne peut être pris qu'une fois) ou **passer**.
3. **Révélation automatique** (aucun bouton pour les joueurs) :
   - dès que le joueur actif a répondu sur l'artiste **et** que tous les autres ont misé ou passé → 1,5 s plus tard ;
   - sinon 15 s après la réponse sur l'artiste ;
   - butoir : jamais au-delà de 30 s après le début du tour (fin de l'extrait), avec au moins 10 s après le placement. À cette échéance les indécis comptent comme « passé » et un artiste non choisi ne rapporte rien ;
   - les joueurs déconnectés, sans jeton ou sans emplacement libre ne sont pas attendus ;
   - l'hôte garde un bouton de secours « Forcer la révélation ».
4. **Résolution** : carte bien placée → le joueur actif la garde ; sinon, le premier pari (dans l'ordre de mise) bien placé la vole (HITSTER) ; sinon elle est défaussée. Le résultat artiste est ajouté.
5. **Fenêtre de résultat** (tous les joueurs) pendant ces 5 s : pochette, année, qui gagne la carte, mises perdues (−1 jeton), artiste trouvé ou raté, compte à rebours. Un clic sur le fond la ferme pour ce tour.
6. **Tour suivant automatique** 5 s après la révélation (bouton « Tour suivant (5 s) » de la page de jeu pour accélérer, joueur actif ou hôte).

**Arriver en cours de partie** : on peut rejoindre avec le code de la salle. Le nouvel arrivant attend la **fin du tour** (écran « Partie en cours »), puis reçoit 1 carte (jamais une carte déjà jouée dans la partie) et 2 jetons, comme au départ, sans rattrapage. Il est ajouté **en fin d'ordre de jeu** (le tour en cours n'est pas décalé) et un flash 🆕 prévient les autres dans le classement. Impossible si la partie est terminée.

Un joueur qui atteint 10 cartes gagne (fin de partie au tour suivant). L'achat d'une carte (3 jetons) et le passage de titre existent encore côté serveur (`buy`, `skip`) mais n'ont plus de bouton dans l'interface. Modes Pro, Expert et coopératif non implémentés.

## Architecture

```
server.js            Serveur unique : HTTP (statique, /health, /audio, /cover, /artist) + WebSocket /ws + logique de jeu
lib/sources.js       Accès Deezer : chargement des playlists, résolution d'un titre (id, extrait, pochette, année)
lib/cache.js         Cache disque (métadonnées, mp3, pochettes, photos d'artistes, listes)
public/index.html    Coquille : <audio id="player">, #app, #toast
public/app.js        Client sans framework : une fonction render() qui régénère #app (innerHTML) à chaque état reçu
public/style.css     Thème sombre, mobile d'abord
playlists/*.json     Playlists figées (voir plus bas)
scripts/*.js         Outils hors-ligne pour fabriquer/compléter une playlist (résolution Deezer, photos d'artistes)
Dockerfile, docker-compose*.yml, .env.sample, .dockerignore
```

Principes :

- **Le serveur est l'autorité** : tout l'état est dans `rooms` (en mémoire, Map `code → room`, perdu au redémarrage). Le client n'envoie que des intentions ; il ne calcule rien de ce qui compte.
- **Une vue par joueur** : après chaque action le serveur envoie à chaque joueur connecté son `state` (fonction `viewFor`). Les années et titres des cartes en jeu ne sont envoyés **qu'à la révélation** ; les 8 choix d'artiste (noms et photos) ne vont qu'au joueur actif.
- **File sérialisée par salle** : `room.queue` (chaîne de promesses). Toute action (`enqueue`) et tout minuteur (révélation auto, tour suivant auto) passent par elle, donc jamais deux mutations concurrentes. Après chaque étape : `scheduleReveal(room)` puis `broadcast(room)`. Une erreur levée par `handle()` (`throw new Error(msg)`) est renvoyée à l'émetteur seul (`{t:'error', msg}`).
- **Audio** : le serveur ne transmet jamais l'identifiant Deezer. Le client lit `/audio/<jeton aléatoire>.mp3` (mp3 du cache, requêtes Range gérées). Un seul appareil joue le son (celui du créateur par défaut ; les autres l'activent avec le bouton 🔇/🔊).
- Salles purgées après 6 h d'inactivité ; 4 lettres de code (sans I/O) ; 10 joueurs max ; au lobby on rejoint tout de suite ; en cours de partie l'arrivant passe par `room.waiting` (voir Règles).

## Structures de données

### Côté serveur (`server.js`)

```js
rooms: Map<string, Room>

Room = {
  code: 'EGBC',                  // 4 lettres majuscules
  invite: string,                // jeton secret d'invitation (16 car. base64url) : lien /join/<code>/<jeton>
  hostId: string,                // id du joueur hôte (réaffecté à un joueur authentifié s'il quitte au lobby, jamais à un invité)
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
  warming: boolean,              // préchargement de la pioche en cours
  waiting: Player[],             // arrivants en cours de partie, admis à la fin du tour (admitWaiting)
  drawn: Set<string>             // ids Deezer déjà tirés dans la partie : la pioche n'en redonne jamais deux fois le même
}

Player = {
  id: string,                    // aléatoire, sert de secret de reconnexion (localStorage client)
  name: string,                  // ≤ 20 caractères
  ws: WebSocket | null,          // null = déconnecté
  guest?: true,                  // arrivé par lien d'invitation (sans authentification Traefik)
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
  artistPics: (string|null)[] | null, // photos dans le même ordre : '/artist/<id>.jpg' (cache) ou URL Deezer ; null si inconnue
  artistGuess: { choice: string|null, correct: boolean, skipped?: true } | null,
  startedAt: number,             // début du tour (ms)
  hardEnd: number | null,        // butoir de révélation = max(startedAt+30 s, placement+10 s)
  deadline: number | null,       // fin de la fenêtre de 15 s après la réponse artiste
  timer: Timeout | null,         // minuteur de révélation auto
  nextAt: number,                // (après révélation) instant du tour suivant auto
  result: { type: 'kept'|'stolen'|'lost', by?: string, timeout?: true /* carte non placée à temps */, artist: {guess, correct, rewarded} | null } | null
}
```

Les titres de `room.tracks` portent aussi `artistId` et `artistPicture` (voir Playlists), utilisés pour les photos.

Constantes (haut de `server.js`) : `WIN_CARDS=10, START_TOKENS=2, MAX_TOKENS=5, BUY_COST=3, MAX_PLAYERS=10, ARTIST_CHOICES=8, BET_WINDOW_MS=15000, REVEAL_DELAY_MS=1500, CLIP_MS=30000, MIN_BET_MS=10000, NEXT_DELAY_MS=5000, DEFAULT_PLAYLIST='file:hitster_700.json'`.

### Côté client : le message `state`

```js
{ t: 'state', s: {
  code, you /* mon playerId */, guest /* suis-je un invité ? */, invite /* jeton d'invitation, absent pour un invité */, hostId, phase, turnId /* id du joueur actif */,
  playlist, deckLeft, winnerId,
  rules: { win, maxTokens, buyCost },
  players: [{ id, name, tokens, connected, timeline: pub(Card)[] }],
  current: null | {                     // absent au lobby et à la fin
    seq, preview /* URL audio */, slot, challenges, passes, artistAnswered, now /* horloge serveur */,
    // phase 'challenge' :
    pending: string[],                  // joueurs qui peuvent encore miser/passer (connectés, ≥1 jeton, emplacement libre)
    deadline: number,                   // échéance de la révélation auto (horloge serveur)
    artistOptions?, artistPics?, myGuess?, // uniquement pour le joueur actif
    // phase 'reveal' :
    card: pub(Card), result, nextAt
  }
} }
```

Les horodatages (`deadline`, `nextAt`) sont en horloge serveur ; le client calcule `skew = Date.now() - current.now` pour afficher les comptes à rebours.

## Protocole WebSocket

Endpoints `/ws` (derrière le SSO Traefik) et `/ws-guest?room=<code>&t=<jeton>` (invités), messages JSON `{ t: <action>, ... }`. Le serveur répond par `{t:'state', s}` (à tous les joueurs après chaque action), `{t:'error', msg, fatal?}` (à l'émetteur) ou `{t:'wait', code}` (arrivant en attente de la fin du tour : il ne reçoit pas de `state` avant son admission, et ne peut envoyer que `leave`).

| Action (`t`) | Paramètres | Qui / quand | Effet |
|---|---|---|---|
| `create` | `name` | joueur authentifié (`/ws` uniquement ; refusé sur `/ws-guest`) | crée la salle, le joueur devient hôte, charge la playlist par défaut |
| `join` | `code`, `name` | lobby, ou partie en cours (pas terminée, pas pendant le décompte de départ) | au lobby : ajoute le joueur. En cours de partie : réponse `{t:'wait', code}`, le joueur rejoint à la fin du tour (admission immédiate si on est déjà en `reveal`) |
| `rejoin` | `code`, `playerId` | reconnexion (sur `/ws-guest` : seulement pour un joueur invité) | rattache la socket au joueur (état conservé) |
| `leave` | – | tous | quitte (retiré au lobby, sinon simplement déconnecté) |
| `setPlaylist` | `input` | hôte, lobby | charge une playlist (voir `loadSource`) |
| `start` | – | hôte, lobby | mélange, distribue 1 carte chacun, démarre le 1er tour |
| `place` | `slot` | actif, `placing` | fixe l'emplacement, crée `artistOptions`, passe en `challenge` |
| `skip` | – | actif, `placing` | −1 jeton, nouvelle carte (plus de bouton dans le client) |
| `guessArtist` | `index` | actif, `challenge` | enregistre le choix (validé côté serveur), démarre les 15 s |
| `passArtist` | – | actif, `challenge` | « Je ne sais pas » : encore géré par le serveur, mais plus de bouton dans le client |
| `hitster` | `slot` | non-actif, `challenge` | −1 jeton, pari sur un autre emplacement libre ; refusé si déjà misé/passé |
| `passBet` | – | non-actif, `challenge` | ne pas miser |
| `reveal` | – | **hôte seulement**, `challenge` | force la révélation (secours) |
| `next` | – | actif ou hôte, `reveal` | tour suivant tout de suite |
| `skipTurn` | – | hôte, `placing`/`challenge` | abandonne le tour d'un joueur absent |
| `buy` | – | tous sauf actif en `challenge`, jusqu'à la révélation | −3 jetons, +1 carte (plus de bouton dans le client) |
| `restart` | – | hôte, `over` | retour au lobby, scores remis à zéro |

Routes HTTP : `GET /health` (`ok`), `GET /join/:code/:jeton` (page d'invitation : `index.html` si code + jeton valides, sinon 404), `GET /audio/:token.mp3`, `GET /cover/:id.jpg`, `GET /artist/:id.jpg` (photo d'artiste : téléchargée une fois depuis le CDN Deezer puis servie depuis le cache disque), statiques de `public/`.

## Machine à états et minuteries

```
lobby ──start──▶ placing ──place──▶ challenge ──(révélation auto / forcée)──▶ reveal ──(next / auto 5 s)──▶ placing …
                    │ skip (nouvelle carte, reste en placing)                    │ buy peut terminer la partie
                    └────────────────────────────────────────────────────────────┴──▶ over ──restart──▶ lobby
```

- `scheduleReveal(room)` (rappelé après chaque action, connexion/déconnexion, et après le démarrage de partie et le tour suivant automatique) pose un seul `setTimeout` (`cur.timer`). En phase `placing` il vise `startedAt + CLIP_MS` : à l'échéance, `resolveTimeout` défausse la carte (tour perdu) et passe en `reveal`. En phase `challenge`, sur l'échéance utile : `readyEarly` (artiste répondu et plus d'indécis → `REVEAL_DELAY_MS`) sinon `revealAt(cur) = min(deadline si artiste répondu, hardEnd)`. Au déclenchement, la condition est **re-vérifiée dans la file** avant `resolveReveal`.
- `admitWaiting(room)` : appelé au début de `nextTurn` (et tout de suite si un `join` arrive pendant `reveal`). Pour chaque arrivant : `drawCard`, 1 carte, `START_TOKENS` jetons, `players.push` (en fin d'ordre, `room.turn` inchangé). `endGame` renvoie une erreur fatale aux arrivants encore en attente.
- `scheduleNext(room)` (appelé par `resolveReveal`) pose le minuteur de tour suivant ; il vérifie `room.cur === cur && phase === 'reveal'` avant `nextTurn`.
- `undecided(room)` = joueurs non-actifs connectés, sans pari, sans passe, avec `canBet` (≥ 1 jeton et un emplacement libre).
- `resolveReveal` : `slotOk(timeline, slot, year)` vérifie l'ordre chronologique (égalité d'année acceptée) ; `insertSorted` insère après les cartes de même année.

 s'écrit `$`.
- **Contrôles côté application** (ne pas se reposer sur Traefik seul) :
  - `/ws` et `/ws-guest` sont deux endpoints du même serveur (`server.on('upgrade')`, `ws.guest`). Sur `/ws-guest`, le code et le jeton sont vérifiés **à la poignée de main HTTP** (403 sinon), pour que les échecs apparaissent dans le journal d'accès et que CrowdSec puisse bannir les sondages.
  - Un invité ne peut que `join` (toujours la salle de son invitation, le `code` du message est ignoré) et `rejoin` (seulement sous une identité invitée) ; `create` est refusé. Il n'est jamais hôte : si l'hôte quitte au lobby, le rôle va au premier joueur non invité, et s'il n'en reste aucun la salle est fermée.
  - Limite d'échecs par IP : 10 en 10 min (page `/join` et `/ws-guest`), puis 429. L'IP est la **dernière** entrée de `X-Forwarded-For` (celle ajoutée par Traefik).
- **Client** : sur `/join/…`, `invite` est lu dans l'URL ; écran d'accueil réduit (pseudo + « Rejoindre la partie »), WebSocket vers `/ws-guest`, trois échecs de connexion d'affilée = message « Invitation invalide ou expirée » sans insister. `index.html` a `<base href="/">` pour que `style.css`, `app.js` et `img/` se chargent sous `/join/…`. L'arrivée en cours de partie suit les mêmes règles que pour les autres joueurs.
- **Ce qu'un anonyme peut atteindre** : les fichiers statiques, les pochettes, photos d'artistes et extraits audio (jeton aléatoire), et un WebSocket qui exige une invitation valide. Il ne voit aucune donnée de jeu sans avoir rejoint une salle.

## Client (`public/`)

- `S` = dernier état reçu ; `render()` choisit `renderHome` (pas de `S`), `renderLobby`, `renderGame` (+ `renderOver`). Tout est réécrit en `innerHTML` : pour garder le défilement horizontal des lignes de temps, `renderGame` sauvegarde/restaure `scrollLeft` ; l'état d'interface persistant vit dans des variables globales (`viewId`, `viewOpen`, `plInput`, `seenBets`, `lastRevealSeq`…).
- Les clics passent par **un seul écouteur délégué** sur `#app` : tout élément avec `data-act="<action>"` envoie `{t: action}` (+ `data-slot`, `data-i`) ; les actions purement locales sont dans le `switch` (`sound`, `replay`, `view`, `copyLink`, `leave`…). Une action inconnue est envoyée telle quelle au serveur.
- Fond vert (`body.my-turn`) pendant son propre tour ; compte à rebours (`#countdown`, `#nextcount`) rafraîchi par un `setInterval` ; la ligne de temps se recentre (`focusBets`) sur le dernier emplacement placé/misé (`data-focus`).
- Page de jeu : code de la salle (bas gauche) et bouton son 🔊/🔇 (bas droite) fixes à l’écran (`.sticky-room`, `.sticky-sound`), état du tour, disque de progression de l’extrait avec le logo au centre (`.disc::after`), ligne de temps du joueur actif, puis encart **Classement** (trié par cartes, puis jetons ; un clic sur un joueur déplie/replie sa ligne de temps juste dessous, état gardé dans `openTl`) et, tout en bas, boutons pleine largeur (« 👑 Passer le tour du joueur » pour l'hôte, « Quitter la partie »).
- `revealModal()` : fenêtre de résultat de fin de tour pour tous. `artistModal()` : choix d'artiste avec photos (2 colonnes, repli sur l'initiale si pas de photo ou image en erreur).
- Animation du classement (`boardOrder`, `snapshotBoard`, `animateBoard`) : pendant la fenêtre de résultat l'ancien ordre reste affiché ; à sa disparition, la ligne qui monte glisse et clignote en vert.
- Le son est activé par défaut sur chaque appareil (`playHere = true`) ; le bouton 🔊/🔇 le coupe localement.
- Le champ playlist du lobby a un bouton « 📋 Coller » (`navigator.clipboard.readText`).
- Arrivée d'un joueur : `trackArrivals` suit les nouveaux ids dans toutes les phases (hors fin de partie) ; en jeu, sa ligne du classement clignote et porte le badge « 🆕 vient d'arriver » (`.joined`, `.newbadge`). Écran `renderWaiting()` pour l'arrivant en attente (`waitingJoin`).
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
  "artistId": 2025, "artistPicture": "https://cdn-images.dzcdn.net/images/artist/…/250x250-000000-80-0-0.jpg",  // photo de l'artiste (add-artist-pictures.js), null si aucune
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
- `node scripts/add-artist-pictures.js [fichier.json] [--force]` : ajoute `artistId` et `artistPicture` (via `/track/{id}`) sans toucher aux autres champs ; reprenable, écrit tous les 25 titres. Pour une playlist Deezer saisie par l'hôte, ces champs viennent directement de la liste.
- `node scripts/build-playlist.js [lien-playlist-deezer]` : génère `playlists/hitster.json` (fichier supprimé du dépôt, à recréer à la demande) depuis une playlist Deezer (respecte `yearSource: "manual"`) ; sans objet pour la liste par défaut, déjà figée.

## Cache disque

Dossier `CACHE_DIR` (`/cache` dans Docker, monté depuis `HITSTER_CACHE`) ; sans dossier inscriptible le jeu fonctionne sans cache (URL Deezer directes).

```
/cache/audio/<deezerId>.mp3     extrait de 30 s
/cache/covers/<deezerId>.jpg    pochette
/cache/artists/<artistId>.jpg   photo d'artiste (téléchargée une fois, servie par /artist/<id>.jpg)
/cache/meta/<deezerId>.json     { cover, duration, hasPreview, releaseYear, year? }
/cache/lists/<playlistId>.json  playlist Deezer (24 h)
```

Écritures atomiques (fichier temporaire + rename), identifiants validés (`^\d{1,15}$`). `warm(room)` précharge en arrière-plan les 3 prochains titres de la pioche pour que le tour suivant soit instantané.

## Conventions et pièges

- **Ne jamais envoyer au client** l'année, le titre ou l'artiste de la carte mystère avant la phase `reveal`, ni `artistOptions` à un autre joueur que l'actif, ni l'identifiant Deezer dans les URL d'extrait. Toute nouvelle donnée de `viewFor` doit passer ce test.
- Toute nouvelle action : l'ajouter dans le `switch` de `handle()` avec ses contrôles de phase et de rôle (lever `fail('…')`), puis dans le tableau du protocole ci-dessus ; rien ne doit muter l'état en dehors de la file `room.queue`. Tout nouveau minuteur doit re-vérifier l'état dans la file (comme `scheduleReveal`/`scheduleNext`).
- Toute nouvelle route HTTP ou action exposée aux invités doit être ajoutée **explicitement** au routeur `hitster-guest` (labels Traefik) ; tout ce qui n'y figure pas reste derrière le SSO. Ne jamais envoyer `room.invite` à un invité.
- Les années de la playlist sont une donnée éditoriale : ne pas les « corriger » automatiquement via Deezer.
- Textes d'interface en français, avec apostrophes typographiques (’) dans `app.js`.
- Les fichiers `.env` / `.env.sample` sont gérés à la main (non modifiables par l'agent dans cet environnement).
- Un seul appareil joue le son par défaut ; l'autoplay peut être bloqué par le navigateur tant que l'utilisateur n'a pas interagi (message « Cliquez sur “Son” »).
