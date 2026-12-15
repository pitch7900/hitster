# Hitster Web

Version web multijoueur de Hitster (règles « Original »), pensée pour jouer **à plusieurs en ligne, surtout sur mobile**. Fournisseur de musique : l'**API publique Deezer** (extraits de 30 s uniquement) ; quelques titres absents de Deezer viennent de l'API publique **iTunes** (même durée d'extrait, voir [Playlists](#playlists)). Interface en français.

Ce document est écrit pour qu'un développeur ou un agent IA puisse comprendre le projet et le modifier sans tout relire. Sections : [Lancer](#lancer) · [Règles](#règles-du-jeu) · [Architecture](#architecture) · [Structures de données](#structures-de-données) · [Protocole WebSocket](#protocole-websocket) · [Machine à états](#machine-à-états-et-minuteries) · [Invités](#invités-liens-dinvitation) · [Client](#client-public) · [Playlists](#playlists) · [Cache](#cache-disque) · [Conventions et pièges](#conventions-et-pièges)

## Lancer

Stack : Node 22 (alpine), Express 4, `ws`. Aucune étape de build front. Seules dépendances npm : `express`, `ws`.

### Prod (derrière Traefik)

`docker-compose.yml` : réseau externe `traefik-proxy`, TLS (`certresolver=le`) et SSO (`global-auth@docker`) gérés par Traefik, aucun port publié. Un second routeur `hitster-guest`, sans SSO, n'expose que les chemins des invités (voir [Invités](#invités-liens-dinvitation)). Site : <https://hitster.dev.homeip.fr>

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

2 jetons et 1 carte au départ ; le joueur dont la carte est la plus ancienne commence, puis on suit l'ordre d'arrivée dans la salle (circulaire). Dès qu'un joueur atteint **10 cartes**, on termine la manche (voir « Fin de partie »).

**Démarrage** : au clic sur « Lancer », le serveur distribue tout de suite les cartes de départ, puis un **décompte de 5 s** s'affiche chez tous : « Vous êtes le premier / deuxième… à jouer », la carte de départ du joueur (pochette, année, titre, artiste) et l'ordre de jeu de tous (avec l'année de leur carte). Le premier tour commence à la fin du décompte. Pendant la distribution et le décompte, personne ne peut rejoindre ; un joueur qui quitte pendant le décompte est simplement retiré de l'ordre.

Tour d'un joueur (« joueur actif ») :

0. **Même année** : aucun emplacement (placement ou pari) n’existe entre deux cartes de même année de la ligne de temps (`slotAllowed` côté serveur, vérifié dans `place`, `hitster` et `canBet` ; le client ne l’affiche pas).
1. **Placement** : il écoute l'extrait et place la carte dans sa ligne de temps (triée par année). **S'il n'a pas placé la carte 30 s après le début du tour (fin de l'extrait), il perd son tour** : la carte est révélée puis défaussée (`result.timeout`). Le bouton « Passer le titre » a été retiré de l'interface.
2. **Phase de mise** (`challenge`) : dès le placement, la fenêtre « Quel est l'artiste ? » s'ouvre chez le joueur actif (8 choix, chacun avec la **photo** et le nom de l'artiste : le bon + 7 artistes tirés de la playlist ; bonne réponse = +1 jeton, max 5, même si la carte est mal placée ; pas de bouton « Je ne sais pas », un artiste non choisi ne rapporte rien). Pendant ce temps, chaque autre joueur doit **miser** (bouton HITSTER sur un autre emplacement, 1 jeton, un seul pari par joueur, un emplacement ne peut être pris qu'une fois) ou **passer**.
3. **Révélation automatique** (aucun bouton pour les joueurs) :
   - dès que le joueur actif a répondu sur l'artiste **et** que tous les autres ont misé ou passé → 1,5 s plus tard ;
   - sinon 15 s après la réponse sur l'artiste ;
   - butoir : jamais au-delà de 30 s après le début du tour (fin de l'extrait), avec au moins 10 s après le placement. À cette échéance les indécis comptent comme « passé » et un artiste non choisi ne rapporte rien ;
   - les joueurs déconnectés, sans jeton ou sans emplacement libre ne sont pas attendus ;
   - l'hôte garde un bouton de secours « Forcer la révélation ».
4. **Résolution** : carte bien placée → le joueur actif la garde ; sinon, le premier pari (dans l'ordre de mise) bien placé la vole (HITSTER) ; sinon elle est défaussée. Le résultat artiste est ajouté.
5. **Fenêtre de résultat** (tous les joueurs) pendant ces 5 s : pochette, année, qui gagne la carte, mises perdues (−1 jeton), artiste trouvé ou raté, compte à rebours. Chaque résultat tient sur une ligne (pastille + nom, verdict court : « Garde la carte », « Vole la carte », « −1 jeton », « Trouvé +1 🪙 »…). Un clic sur le fond la ferme pour ce tour.
6. **Tour suivant automatique** 5 s après la révélation (bouton « Tour suivant (5 s) » de la page de jeu pour accélérer, joueur actif ou hôte).

**Arriver en cours de partie** : on peut rejoindre avec le code de la salle. Le nouvel arrivant attend la **fin du tour** (écran « Partie en cours »), puis reçoit 1 carte (jamais une carte déjà jouée dans la partie) et 2 jetons, comme au départ, sans rattrapage. Il est ajouté **en fin d'ordre de jeu** (le tour en cours n'est pas décalé) et un badge vert « Nouveau » (icône joueur+) prévient les autres dans le classement. Impossible si la partie est terminée.

**Fin de partie** : quand un joueur atteint 10 cartes (`room.endRound`), la **manche en cours est terminée** (jusqu'au dernier joueur de l'ordre de jeu) pour que chacun ait joué autant de tours ; plus personne ne peut rejoindre. À la fin de la manche, `decideWinner` classe les joueurs : **plus de cartes, puis plus de jetons**. Si l'égalité est parfaite, c'est la **mort subite** : les ex æquo (`room.finalists`) jouent encore, les autres sont exclus (ni jeu ni pari), et après chaque manche complète entre eux le joueur qui a plus de cartes gagne (les jetons ne comptent plus) ; sinon on recommence. Le client avertit tout le monde par une modale, une seule fois chacune et jamais par-dessus la fenêtre de résultat : « <joueurs> a 10 cartes, ceci est le dernier tour pour le rattraper » (`noticeModal()`, `state.endBy` = ids des joueurs ayant déclenché la manche finale) puis « Mort subite ». Un bandeau (`finalNote()`) rappelle l'état en haut de la page de jeu. Le passage de titre existe encore côté serveur (`skip`) mais n'a plus de bouton dans l'interface ; l'achat de carte (`buy`) a été supprimé. Modes Pro, Expert et coopératif non implémentés.

## Architecture

```text
server.js            Serveur unique : HTTP (statique, /health, /audio, /cover, /artist) + WebSocket /ws + logique de jeu
lib/sources.js       Accès Deezer : chargement des playlists, résolution d'un titre (id, extrait, pochette, année)
lib/cache.js         Cache disque (métadonnées, mp3, pochettes, photos d'artistes, listes)
public/index.html    Coquille : <audio id="player">, #app, #toast
public/app.js        Client sans framework : une fonction render() qui régénère #app (innerHTML) à chaque état reçu
public/css/*.css     Feuilles de style par rôle (base, components, home, lobby, game, modals) — thème sombre, mobile d'abord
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
  endRound: boolean,             // un joueur a atteint WIN_CARDS : on finit la manche (nextTurn / decideWinner)
  endBy: string[],               // ids des joueurs qui ont déclenché la manche finale
  finalists: string[] | null,    // ex æquo en mort subite (ids) ; null sinon
  endRound: boolean,             // un joueur a atteint WIN_CARDS : on finit la manche (nextTurn/decideWinner)
  finalists: string[] | null,    // ex æquo en mort subite (ids) ; null sinon

  queue: Promise,                // file sérialisée (voir Architecture)
  touched: number,               // Date.now() du dernier broadcast (purge)
  warming: boolean,              // préchargement de la pioche en cours
  waiting: Player[],             // arrivants en cours de partie, admis à la fin du tour (admitWaiting)
  startAt: number | null,        // fin du décompte de départ (ms, horloge serveur) ; null hors décompte
  startOrder: string[] | null,   // ids des joueurs dans l'ordre de jeu, fixé par dealGame et annoncé pendant le décompte ; null sinon
  dealing: boolean,              // distribution des cartes de départ en cours (les join sont refusés)
  drawn: Set<string>             // ids Deezer déjà tirés dans la partie : la pioche n'en redonne jamais deux fois le même
  level: 'easy' | 'normal' | 'hard'  // difficulté choisie par l'hôte au lobby (défaut 'normal'), appliquée par buildDeck() à chaque dealGame
}

Player = {
  id: string,                    // aléatoire, sert de secret de reconnexion (localStorage client)
  name: string,                  // ≤ 20 caractères
  ws: WebSocket | null,          // null = déconnecté
  guest?: true,                  // arrivé par lien d'invitation (sans authentification Traefik)
  face?: string,                 // avatar illustré choisi à l'inscription (liste blanche FACES, ex. 'a07'), null sinon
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

Constantes (haut de `server.js`) : `WIN_CARDS=10, START_TOKENS=2, MAX_TOKENS=5, BUY_COST=3, MAX_PLAYERS=10, ARTIST_CHOICES=8, BET_WINDOW_MS=15000, REVEAL_DELAY_MS=1500, CLIP_MS=30000, MIN_BET_MS=10000, NEXT_DELAY_MS=5000, START_DELAY_MS=5000, DEFAULT_PLAYLIST='file:hitster.json'`.

### Côté client : le message `state`

```js
{ t: 'state', s: {
  code, you /* mon playerId */, guest /* suis-je un invité ? */, invite /* jeton d'invitation, absent pour un invité */, hostId, phase, turnId /* id du joueur actif */,
  startAt /* fin du décompte de départ (horloge serveur), null sinon */, startOrder /* ids dans l'ordre de jeu pendant le décompte, null sinon */,
  endRound /* manche finale en cours */, endBy /* ids des joueurs à 10 cartes */, finalists /* ids des joueurs en départage, ou null */, playlist, level /* 'easy' | 'normal' | 'hard' */, presets /* hôte au lobby seulement : [{file, name, count}] des playlists figées de playlists/ */, deckLeft, winnerId,
  rules: { win, maxTokens, buyCost, maxPlayers },
  players: [{ id, name, tokens, connected, guest, avatar /* '/avatar/<jeton>.jpg' ou null */, face /* id d'avatar illustré ou null */, timeline: pub(Card)[] }],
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
| --- | --- | --- | --- |
| `create` | `name`, `face?` | joueur authentifié (`/ws` uniquement ; refusé sur `/ws-guest`) | crée la salle, le joueur devient hôte, charge la playlist par défaut |
| `join` | `code`, `name`, `face?` | lobby, ou partie en cours (pas terminée, pas pendant le décompte de départ) | au lobby : ajoute le joueur. En cours de partie : réponse `{t:'wait', code}`, le joueur rejoint à la fin du tour (admission immédiate si on est déjà en `reveal`) |
| `resume` | `games` (`[{code, playerId}]`) | accueil, utilisateur authentifié (ignoré pour un invité) | répond `{t:'games', list}` : parmi ces parties, celles en cours (ni lobby ni terminée) où ce joueur existe et est hors ligne (`code`, `playerId`, `phase`, `players`, `online`, `host`, `name`) |
| `closeRoom` | `code`, `playerId` | accueil, joueur authentifié de la salle | ferme la salle (minuteurs neutralisés, joueurs restants notifiés) uniquement si plus aucun utilisateur authentifié n'est en ligne (`authOnline` dans `games`) |
| `rejoin` | `code`, `playerId` | reconnexion (sur `/ws-guest` : seulement pour un joueur invité) | rattache la socket au joueur (état conservé) |
| `leave` | – | tous | quitte (retiré au lobby, sinon simplement déconnecté) |
| `setPlaylist` | `input` | hôte, lobby | charge une playlist figée : uniquement `file:nom.json` (boutons « Playlists prêtes à jouer » du lobby), toute autre entrée (lien Deezer…) est refusée |
| `setLevel` | `level` (`easy`/`normal`/`hard`) | hôte, lobby (pas pendant le décompte) | choisit la difficulté de la pioche (voir `buildDeck`) |
| `kick` | `id` | hôte, lobby (pas pendant le décompte) | retire de la salle un joueur **déconnecté** (refusé si connecté ou si c'est l'hôte) ; il ne sera donc pas inclus dans la partie ; s'il se reconnecte il reçoit « Session expirée » et doit rejoindre avec le code |
| `start` | – | hôte, lobby | `dealGame` : mélange, distribue 1 carte chacun, fixe `startOrder` ; puis décompte de `START_DELAY_MS` (cartes et rangs visibles) ; puis `beginGame` démarre le 1er tour |
| `place` | `slot` | actif, `placing` | fixe l'emplacement, crée `artistOptions`, passe en `challenge` |
| `skip` | – | actif, `placing` | −1 jeton, nouvelle carte (plus de bouton dans le client) |
| `guessArtist` | `index` | actif, `challenge` | enregistre le choix (validé côté serveur), démarre les 15 s |
| `passArtist` | – | actif, `challenge` | « Je ne sais pas » : encore géré par le serveur, mais plus de bouton dans le client |
| `hitster` | `slot` | non-actif (hors exclus du départage), `challenge` | −1 jeton, pari sur un autre emplacement libre ; refusé si déjà misé/passé |
| `passBet` | – | non-actif, `challenge` | ne pas miser |
| `reveal` | – | **hôte seulement**, `challenge` | force la révélation (secours) |
| `next` | – | actif ou hôte, `reveal` | tour suivant tout de suite |
| `skipTurn` | – | hôte, `placing`/`challenge` | abandonne le tour d'un joueur absent |
| `avatar` | `data` (image en base64) **ou** `url` | tout joueur (`data`) ; `url` réservé aux utilisateurs authentifiés (un invité ne peut pas faire télécharger d'URL au serveur), toute phase | enregistre sa photo de profil ou son image personnelle (JPEG/PNG/WebP ≤ 40 Ko, format vérifié sur les octets de tête, une fois / 5 s) ; avec `url`, le serveur télécharge lui-même la photo si l'hôte est en `*.googleusercontent.com` (https, sans redirection), échec silencieux ; visible dans `players[].avatar` |
| `restart` | – | hôte, `over` | retour au lobby, scores remis à zéro |

Routes HTTP : `GET /health` (`ok`), `GET /join/:code/:jeton` (page d'invitation : `index.html` si code + jeton valides, sinon 404), `GET /audio/:token.mp3`, `GET /cover/:id.jpg`, `GET /cover/show/:playlist/:slug.jpg` (affiche d'un dessin animé de `playlists/covers/<playlist>/`, slug `[a-z0-9-]`, sous `/cover/` pour rester couverte par le routeur invité), `GET /avatar/:jeton.jpg` (photo de profil d'un joueur authentifié, en mémoire, jeton aléatoire, type MIME détecté), `GET /artist/:id.jpg` (photo d'artiste : téléchargée une fois depuis le CDN Deezer puis servie depuis le cache disque), statiques de `public/`.

## Difficulté

Au lobby, l'hôte choisit **Simple / Normal / Difficile** (carte sans titre sous les playlists, `levelPanel()`, action `setLevel`, `room.level`, visible en lecture seule par les autres joueurs). Le niveau s'applique à la construction de la pioche par `buildDeck(tracks, level)` (`server.js`), d'après le champ `difficulty` (1 facile … 3 difficile, voir [Playlists](#playlists) et `scripts/add-rank.js`) :

Le niveau agit à **deux endroits** : la **pioche** (quels titres sortent, et dans quel ordre) et les **7 leurres de la question bonus** (artiste, dessin animé ou film).

| Niveau | Pioche (`buildDeck`) | Leurres de la question bonus (`artistChoices`) |
| --- | --- | --- |
| **Simple** | uniquement les titres `difficulty: 1` (les plus connus) | uniquement des leurres éloignés de **plus de 20 ans** de l'année de la carte |
| **Normal** | tous les titres, mélangés (comportement d'origine) | tirage aléatoire pur |
| **Difficile** | tous les titres, tirage **pondéré** : difficiles d'abord, puis moyens, puis faciles | uniquement des leurres de la **même décennie** que la carte |

### Pioche

- **Simple** : filtre `difficulty === 1`, puis mélange. Si la playlist en compte moins de `EASY_MIN` (30), repli sur toute la playlist (sinon la partie serait trop courte).
- **Normal** : mélange uniforme de tous les titres.
- **Difficile** : tirage pondéré **sans remise** (méthode d'Efraimidis–Spirakis : clé `u^(1/poids)` avec `u` aléatoire dans ]0,1[, la pioche est triée par clé et `pop()` prend la plus grande). Poids `HARD_WEIGHT` : **3** pour un titre difficile, **2** pour un moyen ou sans difficulté connue (titres iTunes), **1** pour un facile. Ce n'est pas un filtre : tous les titres restent possibles, mais statistiquement les difficiles sortent en premier, puis les moyens, puis les faciles. Ordre de grandeur mesuré sur `hitster.json` : parmi les 300 premières cartes, environ 153 difficiles, 99 moyennes, 48 faciles ; parmi les 300 dernières, environ 233 faciles, 54 moyennes, 13 difficiles.
- Dans tous les cas, `room.drawn` empêche de retirer deux fois le même titre, et `buildDeck` est rappelé à chaque `dealGame` (donc à chaque nouvelle partie).

### Leurres de la question bonus

Pour chaque artiste (ou dessin animé / film) candidat de la playlist, on regarde les **années de ses titres dans la playlist** et on les compare à l'année de la carte :

- **Simple** : un candidat n'est retenu que si **aucun** de ses titres n'est à `FAR_YEARS` (20) ans ou moins de l'année de la carte. Ex. carte de 1985 : leurres uniquement d'artistes dont tous les titres sont avant 1965 ou après 2005.
- **Normal** : tirage aléatoire pur parmi toute la playlist (simulé : ~45 % de leurres éloignés de plus de 20 ans, ~16 % de la même décennie, c'est le hasard).
- **Difficile** : un candidat n'est retenu que si **au moins un** de ses titres est de la **même décennie** que la carte (carte de 1985 : leurres actifs dans les années 80). Le piège est que la bonne réponse est plausible parmi des artistes de la même époque.
- **Repli** : s'il n'y a pas assez de candidats satisfaisant le critère (petite playlist, décennie peu représentée), on complète avec les plus proches du critère : les plus éloignés en Simple, les plus proches en Difficile. Un candidat dont tous les titres sont sans année passe en dernier.
- Les noms restent distincts (jamais deux fois le même, pas de duo contenant la bonne réponse). Simulation (300 tirages par playlist) : 100 % de leurres éloignés en Simple, 97 à 100 % de la même décennie en Difficile.

Le niveau est conservé par la salle d'une partie à l'autre.

## Machine à états et minuteries

```text
lobby ──start──▶ placing ──place──▶ challenge ──(révélation auto / forcée)──▶ reveal ──(next / auto 5 s)──▶ placing …
                    │ skip (nouvelle carte, reste en placing)                    │ 10 cartes : manche finale, puis départage éventuel
                    └────────────────────────────────────────────────────────────┴──▶ over ──restart──▶ lobby
```

- `scheduleReveal(room)` (rappelé après chaque action, connexion/déconnexion, et après le démarrage de partie et le tour suivant automatique) pose un seul `setTimeout` (`cur.timer`). En phase `placing` il vise `startedAt + CLIP_MS` : à l'échéance, `resolveTimeout` défausse la carte (tour perdu) et passe en `reveal`. En phase `challenge`, sur l'échéance utile : `readyEarly` (artiste répondu et plus d'indécis → `REVEAL_DELAY_MS`) sinon `revealAt(cur) = min(deadline si artiste répondu, hardEnd)`. Au déclenchement, la condition est **re-vérifiée dans la file** avant `resolveReveal`.
- `admitWaiting(room)` : appelé au début de `nextTurn` (et tout de suite si un `join` arrive pendant `reveal`). Pour chaque arrivant : `drawCard`, 1 carte, `START_TOKENS` jetons, `players.push` (en fin de tableau, `room.turn` inchangé ; comme `beginGame` fait commencer le tableau au premier joueur, l'ordre du tableau est l'ordre de jeu et l'arrivant joue en dernier du tour courant). `endGame` renvoie une erreur fatale aux arrivants encore en attente.
- **Joueur actif déconnecté** : `placingDeadline(room, cur)` ramène l'échéance du placement de 30 s à `ABSENT_MS` (5 s, mémorisées dans `cur.absentAt` pour que les rappels de `scheduleReveal` ne la repoussent pas) tant qu'au moins un autre joueur est en ligne ; sa carte est défaussée (`result.timeout` + `result.absent`, « Déconnecté » dans la fenêtre de résultat). S'il se déconnecte après avoir placé, `readyEarly` n'attend plus sa réponse sur l'artiste, seulement les paris des autres. Si plus personne n'est en ligne, on garde le délai normal (pas de boucle rapide de tours). Reconnexion avant l'échéance : il reprend normalement.
- `scheduleNext(room)` (appelé par `resolveReveal`) pose le minuteur de tour suivant ; il vérifie `room.cur === cur && phase === 'reveal'` avant `nextTurn`.
- `undecided(room)` = joueurs non-actifs connectés, sans pari, sans passe, avec `canBet` (≥ 1 jeton et un emplacement libre).
- `resolveReveal` : `slotOk(timeline, slot, year)` vérifie l'ordre chronologique (égalité d'année acceptée) ; `insertSorted` insère après les cartes de même année.

## Invités (liens d'invitation)

Le site est derrière le SSO Traefik (`global-auth`), mais on peut inviter des **anonymes** à rejoindre une salle existante ; seuls les utilisateurs authentifiés peuvent **créer** une salle.

- **Lien** : `https://<hôte>/join/<CODE>/<JETON>` (gros bouton doré « Inviter des amis : copier le lien » du lobby). Le jeton (`room.invite`, 16 caractères aléatoires) n'est envoyé qu'aux joueurs authentifiés (`state.invite`) : le code à 4 lettres seul ne suffit pas à entrer pour un anonyme (il se devinerait). Le jeton ne change pas pendant la vie de la salle.
- **Traefik** (labels des deux `docker-compose*.yml`) : le routeur principal `hitster` garde le SSO ; le routeur `hitster-guest` (priorité 1000, **sans** `global-auth`, avec un `ratelimit`) ne couvre que `/join/<CODE>/<JETON>` (regex), `/ws-guest`, `/app.js`, `/css/`, `/img/`, `/audio/`, `/cover/`, `/artist/`, `/avatar/`. Le routeur `hitster` doit rester celui qui porte `global-auth` et le nom du projet : le service `auth` y lit l'hôte de l'application. CrowdSec (IP bannies + WAF) reste appliqué à tout l'entrypoint `websecure`, donc aussi aux invités. Dans un fichier compose, `$` s'écrit `$$`.
- **Contrôles côté application** (ne pas se reposer sur Traefik seul) :
  - `/ws` et `/ws-guest` sont deux endpoints du même serveur (`server.on('upgrade')`, `ws.guest`). Sur `/ws-guest`, le code et le jeton sont vérifiés **à la poignée de main HTTP** (403 sinon), pour que les échecs apparaissent dans le journal d'accès et que CrowdSec puisse bannir les sondages.
  - Un invité ne peut que `join` (toujours la salle de son invitation, le `code` du message est ignoré), `rejoin` (seulement sous une identité invitée) et `avatar` avec une image (`data`, jamais `url`) ; `create` est refusé. Il n'est jamais hôte : si l'hôte quitte au lobby, le rôle va au premier joueur non invité, et s'il n'en reste aucun la salle est fermée.
  - Limite d'échecs par IP : 10 en 10 min (page `/join` et `/ws-guest`), puis 429. L'IP est la **dernière** entrée de `X-Forwarded-For` (celle ajoutée par Traefik).
- **Client** : sur `/join/…`, `invite` est lu dans l'URL ; écran d'accueil réduit (pseudo + « Rejoindre la partie »), WebSocket vers `/ws-guest`, trois échecs de connexion d'affilée = message « Invitation invalide ou expirée » sans insister. `index.html` a `<base href="/">` pour que `css/*.css`, `app.js` et `img/` se chargent sous `/join/…`. L'arrivée en cours de partie suit les mêmes règles que pour les autres joueurs.
- **Aperçu du lien** (WhatsApp, Signal, Telegram… : leur robot lit la page sans être connecté, d'où l'exemption Traefik de `/join/…` et `/img/`) : `invitePage()` sert `index.html` avec `<title>Partie Hitster <CODE></title>` et des balises Open Graph (`og:title`, `og:description`, `og:image` = `/img/logo.png` 480×480 à fond noir, `og:url`). L'URL absolue vient de `X-Forwarded-Proto`/`X-Forwarded-Host` (hôte validé par regex : il est écrit dans du HTML). Les messageries mettent l'aperçu en cache par URL : un lien déjà partagé garde l'ancien aperçu.
- **Ce qu'un anonyme peut atteindre** : les fichiers statiques, les pochettes, photos d'artistes et extraits audio (jeton aléatoire), et un WebSocket qui exige une invitation valide. Il ne voit aucune donnée de jeu sans avoir rejoint une salle.

## Client (`public/`)

- `S` = dernier état reçu ; `render()` choisit `renderHome` (pas de `S`), `renderLobby`, `renderGame` (+ `renderOver`). Tout est réécrit en `innerHTML` : pour garder le défilement horizontal des lignes de temps, `renderGame` sauvegarde/restaure `scrollLeft` ; l'état d'interface persistant vit dans des variables globales (`viewId`, `viewOpen`, `plInput`, `seenBets`, `lastRevealSeq`…).
- Les clics passent par **un seul écouteur délégué** sur `#app` : tout élément avec `data-act="<action>"` envoie `{t: action}` (+ `data-slot`, `data-i`) ; les actions purement locales sont dans le `switch` (`sound`, `replay`, `view`, `copyLink`, `leave`…). Une action inconnue est envoyée telle quelle au serveur.
- Un joueur sans jeton (phase de mise, hors joueur actif) voit un encart rouge « Plus de jeton : vous ne pouvez pas miser » (`noTokenNote()`, icône `alert`).
- Pendant la phase de mise, l’emplacement choisi par le joueur actif et ceux des paris HITSTER affichent la **pastille (`avatarHtml`) du joueur** au-dessus de son nom (`.slot-av`), plus d’icône 🎯/🔥.
- Fond vert (`body.my-turn`) pendant son propre tour ; compte à rebours (`#countdown`, `#nextcount`) rafraîchi par un `setInterval` ; la ligne de temps se recentre (`focusBets`) sur le dernier emplacement placé/misé par un autre joueur (`data-focus` ; sa propre mise ne déplace pas la vue). Un **bandeau des mises** (`betStrip()`, `.bet-strip`) sous le texte d’état liste en phase de mise les joueurs qui peuvent encore miser : orange = a misé, grisé = a passé, sablier = décide encore ; il reste visible même quand les emplacements joués sont hors de l’écran.
- Page de jeu : état du tour, disque de progression de l’extrait avec le logo au centre (`.disc::after`), dont l’anneau montre l’écoute de l’extrait (repart à zéro quand on réécoute en cliquant sur le disque) ; la barre dessous montre la durée du tour (30 s depuis `startedAt`, envoyé dans `current.startedAt`/`clipMs`) et ne se remet jamais à zéro ; aucun temps chiffré n’est affiché, ligne de temps du joueur actif, puis encart **Classement** (trié par cartes, puis jetons ; pastille `avatarHtml` devant chaque nom, comme au lobby ; un clic sur un joueur déplie/replie sa ligne de temps juste dessous, état gardé dans `openTl`) et une **barre fixe en bas de l'écran** (`.bottom-bar`, à l'écart des boutons de jeu) : code de la salle, « Quitter la partie » (rouge) et bouton son 🔊/🔇. « 👑 Passer le tour du joueur » (hôte, hors de son tour) est dans les actions de l'hôte en haut de page, avec « Forcer la révélation ».
- `revealModal()` : fenêtre de résultat de fin de tour pour tous. `artistModal()` : choix d'artiste avec photos (la fenêtre étant réécrite à chaque état reçu, p. ex. quand un autre joueur mise, elle n'est animée qu'à son ouverture : `artistShownSeq` ajoute la classe `.still` qui coupe le fondu, et le défilement de `.modal-box` est conservé ; sinon elle scintille) (2 colonnes ; la taille des images `--pic` de `.artist-grid` se calcule d'après la hauteur de l'écran (`dvh`, de 44 à 88 px) pour que les 4 rangées tiennent sans défiler sur téléphone, repli sur l'initiale si pas de photo ou image en erreur). Avec une playlist `quiz: "show"`, `artistPics` contient les affiches `/cover/show/<slug>.jpg` des 8 dessins animés proposés (affichées en carré au-dessus du nom ; sans affiche, le nom seul).
- Animation du classement (`boardOrder`, `snapshotBoard`, `animateBoard`) : pendant la fenêtre de résultat l'ancien ordre reste affiché ; à sa disparition, la ligne qui monte glisse et clignote en vert.
- Le son est activé par défaut sur chaque appareil (`playHere = true`) ; si le navigateur bloque la lecture automatique, un bandeau neutre pleine largeur (icône son coupé, « Son bloqué : touchez le bouton son en bas à droite pour l’activer », `soundWarning()`, classe `#toast.with-x`) propose un bouton « Ne plus afficher » qui retient dans `localStorage` (`hitsterNoSoundWarn`) le code de la salle où il a été cliqué : le bandeau est masqué pour cette salle (rechargement compris, utile quand un seul appareil de la pièce joue le son) mais revient dans une autre salle ; le bouton 🔊/🔇 le coupe localement.
- La carte playlist du lobby affiche à l'hôte les **playlists prêtes à jouer** sous forme de gros boutons (un par playlist, disque vinyle devant, plus de bloc « Playlist active » séparé ; la choisie est mise en avant : bordure dorée, agrandie, disque qui tourne, « ✓ Sélectionnée »), les autres joueurs voient seulement la playlist choisie (`state.presets`, générées par `listPresets()` de `lib/sources.js` : tout `playlists/*.json`, `hitster.json` en premier, la sélection active en surbrillance ; action locale `preset` → `setPlaylist` avec `file:<nom>`) . Chaque playlist a, à sa droite, un bouton rond « i » en icône SVG (`.pl-info-btn`, `data-act="plInfo"`, `data-file`, état `plInfoOpen` = fichier ouvert) qui ouvre `plInfoModal()` : nombre de titres, année médiane et répartition des titres par décennie en barres horizontales (de la première à la dernière décennie, trous à 0), chaque barre découpée en segments proportionnels à la difficulté des titres (vert = 1 facile, orange = 2 moyen, rouge = 3 difficile, variables `--lvl1/2/3` ; sans difficulté connue = moyen) avec une légende ; `state.presets[].levels` (`{ 1980: [facile, moyen, difficile], … }`) vient de `listPresets()`. Les chiffres viennent de `state.presets[].decades` (`{ 1980: n, … }`) et `median`, calculés par `listPresets()` d'après `year` (mis en cache avec le fichier ; titres sans année ignorés). Il n'y a **plus de saisie de lien Deezer** dans l'interface (années Deezer peu fiables) : seules les playlists vérifiées de `playlists/` sont proposées, et le serveur refuse tout `setPlaylist` dont l'entrée n'est pas `file:<nom>.json`. Pour proposer une nouvelle playlist, il suffit de déposer un JSON dans `playlists/` (et, si elle est `quiz: "show"`, ses affiches dans `playlists/covers/<nom-du-json>/`, générées par `node scripts/fetch-show-covers.js <nom>.json`).
- Lobby : une pastille par joueur (`lobbyPlayerHtml`, `avatarHtml`) ; l'hôte voit sur chaque joueur **hors ligne** une petite croix rouge (`.lp-kick`, action `kick`) pour le retirer avant le lancement : avatar rond avec point vert (en ligne) ou gris (hors ligne, pastille atténuée), nom, 👑 pour l'hôte, « (vous) » discret ; titre « Joueurs n / max ». Un seul accès aux règles dans le lobby : le bouton « Règles » de l'en-tête (`data-act="rules"`), pas de doublon sous la playlist. L'accueil a aussi un bouton « Règles du jeu » (`.home-rules`) ouvrant la même modale (`rulesModal()`, valeurs par défaut 10/5/3 sans état de salle ; le titre et le bouton « Compris » restent fixes, le texte défile dans `.rules-body` avec une barre de défilement fine ; une courte rubrique « Difficulté » résume les 3 niveaux) ; `keepHomeForm()` garde le pseudo et le code saisis lors du nouveau rendu. L'avatar est la photo de profil si le joueur est authentifié et en a une ; sinon l'**avatar illustré** choisi à l'inscription ; à défaut l'initiale sur une couleur dérivée du pseudo.
- **Choix d'avatar** : sur l'accueil et la page d'invitation, un bouton rond (`avatarButton()`, avatar actuel + ✎) est placé **devant le champ pseudo** et ouvre une modale (`avatarModal()`, état `avatarOpen`, actions `avatarOpen`/`avatarClose`/`pickFace`) : grille de 24 avatars illustrés (`FACES` dans `app.js`, **à garder identique à `FACES` de `server.js`**, qui valide par liste blanche via `cleanFace`). Ce sont des SVG statiques `public/img/avatars/aNN.svg` (style « Adventurer » de Lisa Wischofsky via DiceBear, **CC BY 4.0 : attribution obligatoire**, signalée par un bouton ⓘ dans le titre de la modale (lien vers la page DiceBear du style, qui nomme l'autrice et la licence) et dans `public/img/avatars/LICENSE.txt` ; ne pas retirer), générés une fois par `scripts/gen-avatars.js` (`npm i --no-save @dicebear/core @dicebear/collection` d'abord ; aucune dépendance à l'exécution). Ils sont servis sous `/img/`, déjà ouvert aux invités. Si le service d'auth fournit une photo (`loadMyPhoto()` → `findMyPhoto()`, joueur authentifié uniquement), elle est **toujours la première case et l'avatar par défaut** ; choisir un avatar ferme la modale et l'envoie avec `create`/`join` (`players[].face`), ce qui empêche l'envoi de la photo (`ensureAvatar` ignore les joueurs qui ont un `face`). **Avatar personnel** : la fenêtre propose aussi 📷 « Prendre une photo » (`<input type=file capture="user">` : caméra sur mobile, sélecteur de fichier sur ordinateur) et 🖼️ « Importer une image ». `squareJpeg()` recadre l'image au carré et la réduit en JPEG 128×128 ; elle est gardée dans `localStorage` (`hitsterCustomAvatar`, choix `form.face = 'custom'`, case « Mon image personnelle » ensuite proposée dans la grille) et envoyée par `avatar` (`data`) par `ensureAvatar` une fois dans la salle, **y compris par les invités** (elle ne quitte l'appareil que pour le serveur, en mémoire sous un jeton aléatoire comme les autres avatars). Sans photo, un avatar est tiré au hasard par défaut (tirage mémorisé dans `hitsterFallbackFace`, donc stable d'une invitation à l'autre). Un choix explicite est mémorisé dans `localStorage` (`hitsterFace`), le pseudo dans `hitsterName` : un invité retrouve pseudo et avatar préremplis sur tout lien d'invitation du même site ; `avatarHtml` affiche l'image à la place de l'initiale. Styles : `.name-row`, `.pick-av`, `.face-grid`/`.face-opt` (`home.css`).
- Photo de profil : `ensureAvatar()` / `findMyPhoto()` (joueur authentifié uniquement). Sources dans l'ordre : (1) `profile_picture_url` de `/auth/me.json` — si c'est une URL externe (compte Google), l'action `avatar` avec `url` fait télécharger la photo par le serveur (liste blanche `googleusercontent.com`) ; (2) un chemin du service d'auth, une autre URL externe lisible en CORS, ou à défaut `/auth/me/picture` (photo stockée par l'auth : vraie photo Microsoft récupérée à la connexion, sinon initiales générées), que le navigateur récupère (avec son cookie pour le service d'auth) ; la source retenue s'affiche dans la console du navigateur (`[hitster] photo de profil : …`) (ces routes ne sont lisibles que par leur propriétaire ou un admin, d'où le relais), réduit en JPEG 96×96 et envoie (`data`). Le serveur ne fait confiance qu'au format (octets de tête) et à la taille ; `/avatar/` est dans le routeur invité pour que les invités voient les photos. Sans service d'auth (localhost), on garde l'initiale. Un `avatar` d'invité est refusé.
- Arrivée d'un joueur : `trackArrivals` suit les nouveaux ids dans toutes les phases (hors fin de partie) ; en jeu, sa ligne du classement clignote et porte le badge « Nouveau » en pastille verte avec icône `userPlus` (`.joined`, `.newbadge`, s'efface au bout de 6 s). Écran `renderWaiting()` pour l'arrivant en attente (`waitingJoin`).
- Session conservée dans `localStorage` (`hitster` = `{code, playerId}`, `hitsterName`) ; reconnexion automatique par `rejoin`.
- **Lien d'invitation ouvert par un utilisateur déjà connecté** : la page `/join/…` est servie sans SSO, donc `detectAuth()` sonde `/auth/me.json` (`redirect: 'manual'`) ; si la session est valide, le client se connecte sur `/ws` (identité complète : photo, hôte possible, parties en cours) et rejoint la salle du lien avec `join` ; sinon il reste invité sur `/ws-guest`.
- **Parties en cours** : `hitsterGames` mémorise les parties démarrées où ce navigateur a un joueur. « Quitter la partie » en cours de jeu ne retire pas le joueur côté serveur ; à l'accueil, un `resume` liste les parties encore existantes et un panneau « Parties en cours » propose « Reprendre » (→ `rejoin`) et, quand aucun utilisateur authentifié n'est en ligne dans la salle, « Fermer la salle » (→ `closeRoom`, après confirmation dans une modale). Retirée de la liste quand la salle disparaît, est terminée ou quittée depuis le lobby.
- Mise en page mobile d'abord (une colonne, lignes de temps défilantes, panneau « autres lignes de temps » repliable).
- **Styles** (`public/css/`, il n'y a plus de `style.css` unique) : six feuilles, chargées dans cet ordre par autant de `<link>` dans `index.html` (l'ordre compte : les suivantes s'appuient sur les précédentes) :
  - `base.css` : variables de thème (`:root` : `--bg`, `--panel`, `--panel2`, `--text`, `--muted`, `--accent`, `--accent2`, `--ok`, `--bad`, `--radius`), réinitialisation, fond commun, utilitaires.
  - `components.css` : briques réutilisables (panneaux, champs, boutons `ghost`/`gold`/`small`, avatars, pastilles, `#toast` et sa variante verte `#toast.ok`).
  - `home.css` : accueil, page d'invitation, panneau « Parties en cours ».
  - `lobby.css` : salon d'attente (style néon/vinyle, encart d'invitation `.invite-btn`, liste des joueurs, playlist, dock fixe en bas).
  - `game.css` : partie en cours (fond vert `body.my-turn`, lecteur, lignes de temps, classement, barre fixe du bas).
  - `modals.css` : modales (artiste, résultat, règles, confirmation) et décompte.
  - Règles : **mobile d'abord** (la mise en page de base est celle du téléphone ; `@media (max-width: 600px)` n'ajuste que des détails) ; **pas de `viewport-fit=cover`** dans `index.html` (sur iPhone, les barres flottantes de Safari mangeraient le haut et le bas de la page ; sans `cover`, Safari garde le contenu et les barres fixes dans la zone visible), hauteurs en `dvh` (avec repli `vh`) et `env(safe-area-inset-bottom)` conservé sur les barres fixes au cas où ; `theme-color` à `#14101f` (fond du thème). Toute nouvelle couleur passe par une variable de `base.css`.
  - **Icônes : style « line icons »** (au trait, comme Feather / Lucide). Toute nouvelle icône d'interface est un **fichier SVG** dans `public/img/icons/<nom>.svg` de grille `viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`, trait uniforme de 2 à 2,4, `stroke-linecap="round"` et `stroke-linejoin="round"`, `aria-hidden="true"` (le libellé accessible va sur le bouton, `aria-label`) ; la couleur vient du texte (`currentColor`) ou d'une variable de `base.css`. **Pas d'emoji** comme icône de bouton, car leur rendu varie selon la plateforme (exemples à suivre : chevron « Quitter », livre « Règles », « i » des playlists dans `app.js`). Pour s'inspirer d'une bibliothèque, Lucide (licence ISC) : copier le SVG voulu, aucune dépendance à l'exécution. Chaque icône est un fichier `public/img/icons/<nom>.svg` (racine `viewBox="0 0 24 24"` avec les attributs de trait, tracé dans un `<g id="i">`), accessible aux invités car `/img/` est déjà dans le routeur invité ; `ic()` (en tête de `app.js`) produit un `<svg class="ico">` en ligne contenant `<use href="/img/icons/<nom>.svg#i"/>`, de sorte que trait, `currentColor` et surcharges CSS (`stroke-width`, `fill`) sont hérités du `<svg>` en ligne (pas de `<img>` ni de `mask` : ils perdraient ces surcharges). Pour ajouter une icône : créer le fichier (copier un existant) puis l'utiliser via `ic('nom', 'classe-teinte?')` ; les teintes sont `.ico-ok` (vert), `.ico-bad` (rouge), `.ico-hot` (orange, variable `--hot` : flamme / HITSTER) et `.ico-gold` (doré : couronne, sablier) dans `components.css`, la taille suit `font-size` (`1.15em`). Une icône qui indique une action ou un état porte une teinte (✓ vert, ✗ rouge, flamme orange, couronne dorée, son coupé rouge). Les emojis volontairement conservés sont le jeton 🪙, les médailles 🥇🥈🥉 et le trophée 🏆 (identité visuelle du jeu) ; le compteur de cartes utilise l'icône `cards`.
  - **Pas de `:hover` « décoratif » sur les choix tactiles** : sur mobile, `:hover` reste collé après un toucher et colorerait une case sans clic (bug des choix d'artiste, corrigé). `.artist-choice` n'a donc plus de `:hover` (le clic ferme la modale) ; pour un autre bouton de choix, éviter `:hover` ou l'envelopper dans `@media (hover: hover) and (pointer: fine)`.
  - Ajouter une feuille : la déclarer dans `index.html` **et** vérifier que son chemin reste couvert par `PathPrefix(`/css/`)` du routeur invité Traefik, sinon les invités n'ont aucun style.

## Playlists

Le jeu ne lit que des **JSON figés** dans `playlists/` (la saisie d'un lien Deezer par l'hôte a été retirée de l'interface et refusée par le serveur). Par défaut : `hitster.json` (1139 titres, 1135 jouables) : 700 titres d’origine (années saisies à la main) + 439 titres issus des favoris Deezer de Pierre (playlist 5571550342, uniquement ceux avec extrait de 30 s ; les reprises ont été supprimées ou remplacées par l’original). Leurs années ont été revérifiées hors Deezer (dont l’année d’album est souvent celle d’une réédition) : `yearSource` vaut `"musicbrainz"` (date de première sortie MusicBrainz, 369 titres), `"wikipedia"` (5), `"manual"` (corrections à la main, vérifiées sur le web) ou `"deezer"` (46 titres non vérifiés, année d’album Deezer à contrôler).

**Question bonus configurable** : par défaut la fenêtre demande l'artiste. Une playlist peut mettre `"quiz": "show"` (dessin animé) ou `"quiz": "movie"` (film) à sa racine et un champ `"show"` (nom du dessin animé / film) sur **chaque** titre : la question devient « Quel est le dessin animé ? » ou « Quel est le film ? » (8 noms avec leur affiche quand elle existe ; `room.quiz`, `playlist.quiz` dans le `state`, `isShowQuiz()`/`answerOf()` dans `server.js`, `quizInfo()`/`cardSub()` dans `app.js`) et le dessin animé / film remplace l'artiste sous le titre des cartes. Si un titre n'a pas de `show`, la playlist retombe sur la question artiste. Exemples : `dessins-animes.json` (`"show"`), `films.json` (`"movie"`). Les noms des champs internes (`artistOptions`, `guessArtist`…) restent inchangés.

**Liens de vérification/écoute dans les JSON** : chaque titre de playlist contient un lien permanent pour pouvoir vérifier facilement ce qui sera joué (cliquable dans l'éditeur) : `"link": "https://www.deezer.com/track/<id>"` pour les titres Deezer, et `"previewUrl"` (extrait audio iTunes) + `"link"` (page Apple Music, si disponible) pour les titres iTunes. Les URLs directes d'extrait `.mp3` Deezer ne sont jamais stockées dans les JSON car leur jeton signé expire rapidement : le serveur demande une URL fraîche via `/track/{id}` puis met le `.mp3` en cache disque.

Forme du fichier :

```jsonc
{ "name": "…", "quiz": "show" /* ou "movie", optionnel */, "tracks": [{
  "artist": "Cyndi Lauper", "title": "True Colors",          // affichés et utilisés pour la recherche
  "show": "…",                                                // nom du dessin animé/film (si quiz = "show" ou "movie")
  "year": 1986, "yearSource": "manual",                       // ANNÉE DU JEU, remplie à la main : jamais écrasée par les scripts
  "album": "…", "durationSec": 226,
  "id": 608820,                                               // id Deezer (renseigné par resolve-deezer.js)
  "link": "https://www.deezer.com/track/608820",              // lien permanent d'écoute/vérification (Deezer ou Apple Music)
  "deezerStatus": "ok",                                       // ok | no_preview | not_found | error
  "previewUrl": "https://…m4a", "cover": "https://…600x600bb.jpg", "source": "itunes",   // titre hors Deezer (scripts/itunes-track.js) : id = 1e13 + id iTunes ; extrait et pochette téléchargés puis mis en cache comme les autres
  "playable": false,                                          // présent seulement si injouable : le jeu ignore ces titres
  "artistId": 2025, "artistPicture": "https://cdn-images.dzcdn.net/images/artist/…/250x250-000000-80-0-0.jpg",  // photo de l'artiste (add-artist-pictures.js), null si aucune
  "rank": 675746, "difficulty": 2, "difficultySource": "manual",  // rank = popularité Deezer (0..1 000 000, pas un nombre d’écoutes) ; difficulty 1 = facile (tiers au rank le plus élevé, titres les plus connus) / 2 = moyen / 3 = difficile (tiers au rank le plus bas, titres les moins connus), tiers propres à la playlist, voir add-rank.js ; difficultySource "manual" protège une valeur corrigée à la main
  "cover", "deezerTitle", "deezerArtist", "deezerAlbum", "deezerYear", "matchNote"  // métadonnées Deezer
}] }
```

`lib/sources.js` :

- `loadSource(input)` accepte `file:nom.json`, un JSON brut, un lien/ID de playlist Deezer (liste en cache 24 h). Les titres `playable === false` sont ignorés ; l'id vient de `deezerId || id`. Retourne `{ title, tracks }`.
- `resolveTrack(track)` → `Card` ou `null` : lit/écrit le cache, télécharge l'extrait (l'URL Deezer expire, on relit `/track/{id}`), télécharge la pochette, détermine l'année (`track.year` d'abord, sinon calcul approximatif). Si pas d'extrait : `null` et le titre suivant est pioché (jusqu'à 12 essais).
- `dz(path)` : appels Deezer espacés de 110 ms avec nouvelles tentatives sur dépassement de quota.
- Années : l'API Deezer ne donne que la date d'album (souvent une réédition), peu fiable → on utilise les années manuelles du JSON.

Scripts (Node 20+) :

- `node scripts/resolve-deezer.js [fichier.json] [--force]` : retrouve chaque titre sur Deezer, ajoute `id`, `link`, `cover`, `deezerStatus`… sans toucher à `year`, `yearSource`, `album` ni aux titres externes (`previewUrl` / `source: "itunes"`). Reprenable (écrit tous les 25 titres). Cherche d'abord exactement, puis en approché (`matchNote` signale les correspondances à vérifier).
- `node scripts/add-artist-pictures.js [fichier.json] [--force]` : ajoute `artistId` et `artistPicture` (via `/track/{id}`) sans toucher aux autres champs ; reprenable, écrit tous les 25 titres. Pour une playlist Deezer saisie par l'hôte, ces champs viennent directement de la liste.
- `node scripts/add-rank.js [fichier.json …] [--force] [--no-fetch]` : ajoute `rank` (popularité Deezer, via `/track/{id}` ; titres iTunes ignorés) puis calcule `difficulty` par tiers **propres à chaque playlist** (1 facile = tiers le plus populaire, 3 difficile). Sans fichier : toutes les playlists. `--no-fetch` recalcule seulement la difficulté d'après les `rank` existants ; les titres sans `rank` n'ont pas de difficulté ; `difficultySource: "manual"` protège une difficulté corrigée. Reprenable. Le jeu utilise `difficulty` pour le niveau de la partie (voir [Difficulté](#difficulté)).
- `node scripts/build-multi-playlist.js --name "Titre" --out fichier.json <lien> [<lien> …]` : fusionne plusieurs playlists Deezer (doublons d'id retirés, titres sans extrait ignorés) dans `playlists/fichier.json`, avec `link`, `artistId`/`artistPicture`. Années = celles de Deezer, à relire (surtout pour les génériques, souvent réenregistrés) ; `yearSource: "manual"` protège une année corrigée (et `show` / `quiz` existants) lors d'une régénération. Exemple : `playlists/dessins-animes.json`.
- `node scripts/itunes-track.js search "terme"` puis `add <idiTunes> --year AAAA [--show …] [--file …]` : ajoute à une playlist un titre absent de Deezer, avec l'extrait de 30 s d'iTunes (`previewUrl`, `link` permanent si disponible, `resolveExternal` dans `lib/sources.js`, sans appel Deezer, **année obligatoire** car iTunes ne donne que la date de l'album). Quota iTunes ≈ 20 requêtes/min.
- `node scripts/fetch-show-covers.js [fichier.json] [--force]` : télécharge l'affiche de chaque `show` (image principale de l'article Wikipédia) dans `playlists/covers/<playlist>/<slug>.jpg` (ex. `playlists/covers/dessins-animes/aladdin.jpg`, `playlists/covers/films/titanic.jpg` ; un dossier par playlist, nommé comme son fichier JSON sans `.json` : le serveur le déduit de `room.coverSet`, fixé par `loadPlaylist`) ; ne remplace jamais un fichier existant (sans `--force`), donc on peut y déposer ses propres images. Dans une playlist `quiz: "show"` ou `"movie"`, `drawCard` remplace la pochette d'album de la carte par `/cover/show/<playlist>/<slug>.jpg` si l'affiche existe (`showSlug`/`showCoverFile` de `lib/sources.js`) ; sinon la pochette d'album est conservée. Images redimensionnées à 500 px max (≈ 50 Ko) : en déposer de plus grosses ralentit le chargement sur mobile.
- `node scripts/build-playlist.js [lien-playlist-deezer]` : génère `playlists/hitster.json` depuis une playlist Deezer avec `link` (respecte `yearSource: "manual"`) ; sans objet pour la liste par défaut, déjà figée.

## Cache disque

Dossier `CACHE_DIR` (`/cache` dans Docker, monté depuis `HITSTER_CACHE`) ; sans dossier inscriptible le jeu fonctionne sans cache (URL Deezer directes).

```text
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
