'use strict';
const $app = document.getElementById('app');
const audio = document.getElementById('player');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Icônes « line icons » (grille 24×24, trait arrondi, couleur = currentColor) : ic('nom', 'classe-couleur?')
// Un fichier par icône dans /img/icons/<nom>.svg (le tracé est dans <g id="i">), référencé par <use> : le trait, la couleur et le fill viennent du <svg> en ligne, donc du CSS.
const ic = (name, cls = '') => `<svg class="ico${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="/img/icons/${name}.svg#i"/></svg>`;

let ws, S = null, guestFails = 0;
let sess = JSON.parse(localStorage.getItem('hitster') || 'null');
let games = JSON.parse(localStorage.getItem('hitsterGames') || '[]'); // parties démarrées où ce navigateur a un joueur
let resumable = [];      // celles qu'on peut reprendre (confirmées par le serveur)
const saveGames = () => localStorage.setItem('hitsterGames', JSON.stringify(games));
let playHere = true;
let artistShownSeq = -1;     // seq du tour dont la fenêtre d’artiste est déjà affichée (pas de nouvelle animation à chaque état reçu)
let noticeSeen = new Set(); // avis de fin de partie déjà fermés ('final', 'sd') ; vidé au lobby
let revealClosed = -1;       // seq du tour dont la fenêtre de résultat a été fermée
let lastSeq = -1;
let lastRevealSeq = -1;
let seenBets = null;       // dernier état de mises déjà mis en avant
let waitingJoin = false; // arrivé en cours de partie : en attente de la fin du tour
const openTl = new Set(); // joueurs dont la ligne de temps est dépliée dans le classement
let closeAsk = null;      // code de la salle dont on demande la fermeture (modale de confirmation, accueil)
let plInfoOpen = null;    // fichier de la playlist dont la fenêtre « Informations » est ouverte (lobby, hôte), sinon null
let rulesOpen = false;   // fenêtre « Règles du jeu » ouverte (lobby) ?
// Avatars illustrés à choisir à l'inscription (DiceBear « Adventurer », CC BY 4.0 : /img/avatars/<id>.svg ; liste blanche côté serveur, à garder identique à FACES de server.js)
const FACES = ['a01','a02','a03','a04','a05','a06','a07','a08','a09','a10','a11','a12','a13','a14','a15','a16','a17','a18','a19','a20','a21','a22','a23','a24'];
const faceSrc = (f) => `/img/avatars/${f}.svg`;
// form.face : avatar choisi explicitement (mémorisé), sinon null = « par défaut » : la photo du service d'auth si elle existe, à défaut un avatar tiré au hasard
// Le tirage est mémorisé (hitsterFallbackFace) : un invité qui ne choisit rien garde le même avatar d'une invitation à l'autre
const fallbackFace = (() => {
  let f = localStorage.getItem('hitsterFallbackFace');
  if (!FACES.includes(f)) { f = FACES[Math.floor(Math.random() * FACES.length)]; try { localStorage.setItem('hitsterFallbackFace', f); } catch { /* stockage indisponible */ } }
  return f;
})();
let myPhoto = null; // photo proposée par le service d'auth (résultat de findMyPhoto + aperçu), null si aucune
// Avatar personnel (photo prise ou image importée sur cet appareil), réduit en JPEG 128×128 et gardé en data URL ; 'custom' dans form.face
let customAvatar = localStorage.getItem('hitsterCustomAvatar');
if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(customAvatar || '')) customAvatar = null;
const form = { face: FACES.includes(localStorage.getItem('hitsterFace')) || (localStorage.getItem('hitsterFace') === 'custom' && customAvatar) ? localStorage.getItem('hitsterFace') : null,
  name: localStorage.getItem('hitsterName') || '', code: (new URLSearchParams(location.search).get('room') || '').toUpperCase() };

// Lien d'invitation /join/<code>/<jeton> : accès invité (sans authentification), pour rejoindre uniquement
const inviteMatch = location.pathname.match(/^\/join\/([A-Z]{4})\/([A-Za-z0-9_-]{16,})$/);
const invite = inviteMatch ? { code: inviteMatch[1], token: inviteMatch[2] } : null;
let asGuest = !!invite; // passe à false si le navigateur a une session SSO valide : on se connecte alors comme un joueur authentifié
if (invite) {
  form.code = invite.code;
  if (sess && sess.code !== invite.code) { sess = null; localStorage.removeItem('hitster'); }
}

// ---------- Réseau ----------
function connect() {
  const path = asGuest ? `/ws-guest?room=${invite.code}&t=${encodeURIComponent(invite.token)}` : '/ws';
  let opened = false;
  ws = new WebSocket((location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + path);
  ws.onopen = () => { opened = true; guestFails = 0; if (sess) send({ t: 'rejoin', code: sess.code, playerId: sess.playerId }); else if (!asGuest && games.length) send({ t: 'resume', games }); };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === 'state') {
      S = m.s; waitingJoin = false;
      S.skew = Date.now() - S.now; // décalage d'horloge client/serveur
      trackArrivals();
      ensureAvatar();
      if (S.current && S.current.now) S.current.skew = Date.now() - S.current.now; // décalage d'horloge client/serveur
      sess = { code: S.code, playerId: S.you };
      localStorage.setItem('hitster', JSON.stringify(sess));
      games = games.filter((g) => g.code !== S.code);
      if (!S.guest && !['lobby', 'over'].includes(S.phase)) games.push({ code: S.code, playerId: S.you });
      saveGames();
      audioSync();
      render();
    } else if (m.t === 'games') {
      resumable = m.list; games = games.filter((g) => m.list.some((x) => x.code === g.code)); saveGames();
      if (!S) render();
    } else if (m.t === 'wait') {
      waitingJoin = true; S = null; render();
    } else if (m.t === 'error') {
      toast(m.msg);
      if (m.fatal) { sess = null; waitingJoin = false; localStorage.removeItem('hitster'); S = null; render(); }
    }
  };
  ws.onclose = () => {
    if (asGuest && !opened && ++guestFails >= 3) { toast('Invitation invalide ou expirée.'); return; } // refusée par le serveur : inutile d'insister
    setTimeout(connect, 1500);
  };
}
const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

/**
 * Affiche un message temporaire (toast) en bas de l'écran.
 * @param {string} msg - Texte à afficher à l'utilisateur.
 * @param {boolean} [ok=false] - Si vrai, affiche le bandeau en style succès (vert) plutôt qu'erreur (rouge).
 */
function toast(msg, ok = false) {
  const t = document.getElementById('toast');
  t.classList.remove('with-x'); t.textContent = msg; t.classList.toggle('ok', !!ok); t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => (t.hidden = true), 3500);
}

// Avertissement « son bloqué » (autoplay refusé) : à plusieurs dans la même pièce un seul appareil joue le son, les autres n'ont pas
// besoin de ce message. Le bouton « Ne plus afficher » le ferme pour la salle en cours : le code de la salle est retenu dans localStorage
// (clé SOUND_WARN_KEY), donc le bandeau revient dans une autre salle.
const SOUND_WARN_KEY = 'hitsterNoSoundWarn';
const soundWarnOff = () => { try { return !!S && localStorage.getItem(SOUND_WARN_KEY) === S.code; } catch { return false; } };
function soundWarning() {
  if (soundWarnOff()) return;
  const t = document.getElementById('toast');
  t.classList.remove('ok'); t.classList.add('with-x');
  t.innerHTML = `${ic('mute', 'ico-bad')}<span class="toast-msg">Son bloqué : touchez le bouton son en bas à droite pour l’activer.</span><button type="button" class="toast-x" aria-label="Ne plus afficher cet avertissement">Ne plus afficher</button>`;
  t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => (t.hidden = true), 7000);
}
document.getElementById('toast').addEventListener('click', (e) => {
  if (!e.target.closest('.toast-x')) return;
  try { if (S) localStorage.setItem(SOUND_WARN_KEY, S.code); } catch { /* stockage indisponible : fermé pour cette fois seulement */ }
  clearTimeout(toast.h); e.currentTarget.hidden = true;
});

// ---------- Arrivée d'un joueur dans le lobby : petit signal sonore + animation ----------
let knownIds = null, knownCode = null;
const freshIds = new Set();
let actx = null;
function ping() { // deux notes douces et brèves (Web Audio, pas de fichier)
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    [[784, 0], [1175, 0.11]].forEach(([f, d]) => {
      const t = actx.currentTime + d, o = actx.createOscillator(), g = actx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.07, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.connect(g); g.connect(actx.destination); o.start(t); o.stop(t + 0.25);
    });
  } catch { /* son indisponible : sans importance */ }
}
function beep(freq, dur) {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    const t = actx.currentTime, o = actx.createOscillator(), g = actx.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.08, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(actx.destination); o.start(t); o.stop(t + dur + 0.02);
  } catch { /* sans importance */ }
}
function trackArrivals() {
  if (S.phase === 'over') { knownIds = null; knownCode = null; return; }
  const ids = S.players.map((p) => p.id);
  if (knownIds && knownCode === S.code) {
    const added = ids.filter((id) => !knownIds.includes(id) && id !== S.you);
    if (added.length) {
      added.forEach((id) => { freshIds.add(id); setTimeout(() => freshIds.delete(id), S.phase === 'lobby' ? 1500 : 6000); });
      ping();
    }
  }
  knownIds = ids; knownCode = S.code;
}

// ---------- Audio (extraits Deezer de 30 s) ----------
function audioSync() {
  const cur = S && S.current;
  if (!cur) { audio.pause(); lastSeq = -1; return; }
  if (cur.seq !== lastSeq) {
    lastSeq = cur.seq;
    audio.src = cur.preview;
    if (playHere) audio.play().catch(soundWarning);
  }
}
/**
 * Synchronise le lecteur : anneau du disque = écoute de l’extrait, barre = durée du tour.
 */
function updateAudioUi() {
  // Barre : horloge du tour (30 s depuis son début), indépendante de la lecture
  const c = S && S.current;
  const clip = c && c.clipMs ? c.clipMs : 30000;
  const elapsed = c && c.startedAt ? Date.now() - (c.skew || 0) - c.startedAt : 0;
  const turnP = Math.max(0, Math.min(100, (elapsed / clip) * 100));
  // Disque : progression de l'écoute de l'extrait (repart à zéro quand on réécoute)
  const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 30;
  const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const trackP = Math.min(100, (cur / dur) * 100);
  const bar = document.getElementById('prog'), disc = document.getElementById('disc');
  if (bar) bar.style.width = turnP + '%';
  if (disc) {
    disc.style.setProperty('--p', trackP + '%');
    disc.classList.toggle('playing', playHere && !audio.paused && !audio.ended);
  }
}
audio.addEventListener('timeupdate', updateAudioUi);
audio.addEventListener('play', updateAudioUi);
audio.addEventListener('pause', updateAudioUi);
audio.addEventListener('ended', updateAudioUi);
function toggleSound() {
  playHere = !playHere;
  if (playHere) { if (audio.src) audio.play().catch(() => { }); } else audio.pause();
  render();
}

// ---------- Vues ----------
const me = () => S.players.find((p) => p.id === S.you);
const byId = (id) => S.players.find((p) => p.id === id);

function render() {
  // Fond vert pendant son propre tour (placement, défis, révélation)
  const myTurn = !!S && S.turnId === S.you && ['placing', 'challenge', 'reveal'].includes(S.phase);
  document.body.classList.toggle('my-turn', myTurn);
  if (!S) return waitingJoin ? renderWaiting() : renderHome();
  if (S.phase === 'lobby') return renderLobby();
  renderGame();
}

function renderWaiting() {
  $app.innerHTML = `<div class="home"><div class="center"><img class="logo" src="img/logo.svg" alt="Hitster" width="160" height="160"></div>
    <div class="panel center"><h2>${ic('hourglass')} Partie en cours</h2><p class="muted">Vous rejoindrez la partie à la fin du tour, avec 1 carte et ${2} jetons.</p>
    <button class="ghost" data-act="leave">Annuler</button></div></div>`;
}

const chosenFace = () => form.face || (myPhoto ? '' : fallbackFace); // '' = photo du service d'auth
let avatarOpen = false; // fenêtre « Choisir mon avatar » ouverte (accueil / invitation) ?

/**
 * Bouton d'avatar placé devant le champ pseudo : montre l'avatar actuel et ouvre la fenêtre de choix.
 * @returns {string} Fragment HTML du bouton.
 */
function avatarButton() {
  const cur = chosenFace();
  const face = `<img src="${esc(cur === '' ? myPhoto.preview : cur === 'custom' ? customAvatar : faceSrc(cur))}" alt="">`;
  return `<button type="button" class="pick-av" data-act="avatarOpen" aria-label="Changer d’avatar" title="Changer d’avatar">${face}<span class="pick-edit" aria-hidden="true">${ic('pencil')}</span></button>`;
}

/**
 * Fenêtre de choix de l'avatar : la photo du service d'auth (avatar de base) en premier, puis les avatars illustrés.
 * @returns {string} Fragment HTML de la modale.
 */
function avatarModal() {
  const cur = chosenFace();
  const photoOpt = myPhoto ? `<button type="button" class="face-opt photo${cur === '' ? ' sel' : ''}" data-act="pickFace" data-f="" role="radio" aria-checked="${cur === ''}" aria-label="Ma photo de profil"><img src="${esc(myPhoto.preview)}" alt=""></button>` : '';
  const customOpt = customAvatar ? `<button type="button" class="face-opt${cur === 'custom' ? ' sel' : ''}" data-act="pickFace" data-f="custom" role="radio" aria-checked="${cur === 'custom'}" aria-label="Mon image personnelle"><img src="${esc(customAvatar)}" alt=""></button>` : '';
  const uploads = `<label class="face-opt upload" title="Prendre une photo" aria-label="Prendre une photo">${ic('camera')}<input class="av-file" type="file" accept="image/*" capture="user" hidden></label>
    <label class="face-opt upload" title="Importer une image de cet appareil" aria-label="Importer une image">${ic('image')}<input class="av-file" type="file" accept="image/*" hidden></label>`;
  return `<div class="overlay modal-bg" data-act="avatarClose"><div class="rules-modal" role="dialog" aria-modal="true" aria-labelledby="av-title">
    <button class="modal-x" data-act="avatarClose" aria-label="Fermer">${ic('close')}</button>
    <h2 id="av-title">Choisir mon avatar <a class="av-info" href="https://www.dicebear.com/styles/adventurer/" target="_blank" rel="noopener" title="Avatars « Adventurer » de Lisa Wischofsky, via DiceBear (CC BY 4.0)" aria-label="Crédits et licence des avatars (nouvelle fenêtre)">${ic('info')}</a></h2>
    <div class="face-grid" role="radiogroup" aria-label="Choisir un avatar">${photoOpt}${customOpt}${uploads}${FACES.map((f) => `<button type="button" class="face-opt${f === cur ? ' sel' : ''}" data-act="pickFace" data-f="${f}" role="radio" aria-checked="${f === cur}"><img src="${faceSrc(f)}" alt="" loading="lazy"></button>`).join('')}</div>
  </div></div>`;
}

function renderInvite() {
  $app.innerHTML = `
    <div class="home">
      <div class="center"><img class="logo" src="img/logo.svg" alt="Hitster" width="240" height="240"><h1 class="sr-only">Hitster web</h1>
      <p class="muted">Vous êtes invité(e) à la partie <b>${esc(invite.code)}</b>.</p></div>
      <div class="panel home-card">
        <label for="name" class="muted">Votre avatar et votre pseudo</label>
        <div class="name-row">${avatarButton()}<input id="name" maxlength="20" placeholder="Pseudo" value="${esc(form.name)}" autocomplete="nickname"></div>
        <button class="big" data-act="join">Rejoindre la partie</button>
      </div>
      ${avatarOpen ? avatarModal() : ''}
    </div>`;
}

function renderHome() {
  if (invite) return renderInvite();
  $app.innerHTML = `
    <div class="home">
      <div class="center"><img class="logo" src="img/logo.svg" alt="Hitster" width="240" height="240"><h1 class="sr-only">Hitster web</h1></div>
      <div class="panel home-card">
        <label for="name" class="muted">Votre avatar et votre pseudo</label>
        <div class="name-row">${avatarButton()}<input id="name" maxlength="20" placeholder="Pseudo" value="${esc(form.name)}" autocomplete="nickname"></div>
        ${form.code ? '' : '<button class="big" data-act="create">Créer une partie</button><div class="or">ou rejoindre</div>'}
        <div class="join-row">
          <input id="code" maxlength="4" placeholder="CODE" autocapitalize="characters" autocomplete="off" value="${esc(form.code)}">
          <button class="${form.code ? 'big' : 'ghost'}" data-act="join">Rejoindre</button>
        </div>
        ${form.code ? '<div class="or">ou</div><button class="ghost" data-act="create">Créer ma propre partie</button>' : ''}
      </div>
      <button class="ghost home-rules" data-act="rules" aria-label="Ouvrir les règles du jeu">Règles du jeu</button>
      ${closeAsk ? closeModal() : ''}
      ${avatarOpen ? avatarModal() : ''}
      ${rulesOpen ? rulesModal() : ''}
      ${resumable.length ? `<div class="panel home-card resume"><h2>Parties en cours</h2>${resumable.map((g) => `<div class="resume-row"><div><b>Salle ${esc(g.code)}</b>${g.host ? ' ' + ic('crown', 'ico-gold') : ''}<div class="muted">${g.players} joueur${g.players > 1 ? 's' : ''} · ${g.online} en ligne · vous : ${esc(g.name)}</div></div><div class="resume-btns"><button data-act="resume" data-code="${esc(g.code)}">Reprendre</button>${g.authOnline === 0 ? `<button class="ghost small" data-act="closeRoom" data-code="${esc(g.code)}" title="Aucun joueur connecté : fermer cette salle">Fermer la salle</button>` : ''}</div></div>`).join('')}</div>` : ''}
    </div>`;
}

// Confirmation de fermeture d'une salle (accueil)
function closeModal() {
  return `<div class="overlay modal-bg" data-act="closeCancelBg"><div class="rules-modal confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="close-title">
    <h2 id="close-title">Fermer la salle ${esc(closeAsk)} ?</h2>
    <p class="muted">La partie sera définitivement supprimée pour tous les joueurs. Cette action est irréversible.</p>
    <div class="confirm-btns"><button class="ghost" data-act="closeCancel">Annuler</button><button class="danger" data-act="closeConfirm">Fermer la salle</button></div>
  </div></div>`;
}

// Niveau de difficulté du lobby : l'hôte choisit, les autres voient le niveau retenu
const LEVEL_INFO = {
  easy: { label: 'Simple' },
  normal: { label: 'Normal' },
  hard: { label: 'Difficile' },
};
function levelPanel(isHost) {
  const cur = S.level || 'normal';
  const seg = Object.entries(LEVEL_INFO).map(([k, v]) => isHost
    ? `<button class="lvl ${k === cur ? 'on' : ''}" data-act="setLevel" data-level="${k}" aria-pressed="${k === cur}">${v.label}</button>`
    : `<span class="lvl ${k === cur ? 'on' : ''}">${v.label}</span>`).join('');
  return `<section class="lobby-card lobby-level">
    <div class="lvl-seg" role="group" aria-label="Niveau de difficulté">${seg}</div>
  </section>`;
}

/**
 * Génère le bloc HTML de la playlist sélectionnée pour la salle (lobby).
 * Affiche un vinyle stylisé, le titre et le nombre de titres, ainsi que les playlists prédéfinies pour l'hôte.
 * @param {boolean} isHost - Indique si le joueur courant est l'hôte de la salle.
 * @returns {string} Fragment HTML du panneau playlist.
 */
function playlistPanel(isHost) {
  const pl = S.playlist;
  const loading = pl.status === 'loading';
  const vinyl = (cls) => `<div class="pl-vinyl ${cls}" aria-hidden="true"><span></span></div>`;
  const state = (on) => !on ? '' : loading ? 'Chargement…' : pl.status === 'error' ? esc(pl.error || 'Erreur de chargement') : ic('check') + ' Sélectionnée';
  const presets = isHost ? (S.presets || []) : [];
  if (presets.length) {
    return `<section class="lobby-card lobby-pl">
      <div class="pl-presets">
        ${presets.map((p) => {
          const on = pl.source === 'file:' + p.file;
          return `<div class="pl-preset-row">
            <button class="pl-preset ${on ? 'on' : ''} ${on && loading ? 'is-loading' : ''} ${on && pl.status === 'error' ? 'is-error' : ''}" data-act="preset" data-file="${esc(p.file)}" aria-pressed="${on}">
              ${vinyl(on ? 'spin' : '')}
              <span class="pl-preset-text"><span class="pl-preset-name">${esc(p.name)}</span>
              <span class="pl-preset-count">${p.count} titres${on ? ` · ${state(true)}` : ''}</span></span>
            </button>
            <button class="pl-info-btn" data-act="plInfo" data-file="${esc(p.file)}" aria-label="Informations sur la playlist ${esc(p.name)}" title="Informations"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="7.5" r="1.4" fill="currentColor"/><path d="M12 11v6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></button>
          </div>`;
        }).join('')}
      </div>
    </section>`;
  }
  // non-hôte (ou aucune playlist prédéfinie) : simple affichage de la playlist choisie
  let title = 'Aucune playlist', sub = 'En attente de l’hôte', stateCls = '';
  if (loading) { title = 'Chargement…'; sub = 'Récupération des titres en cours'; stateCls = 'is-loading'; }
  if (pl.status === 'ready') { title = pl.title; sub = `${pl.count} titres prêts à jouer`; stateCls = 'is-ready'; }
  if (pl.status === 'error') { title = 'Erreur de chargement'; sub = pl.error; stateCls = 'is-error'; }
  return `<section class="lobby-card lobby-pl ${stateCls}">
    <div class="pl-row">
      ${vinyl(loading ? 'spin' : '')}
      <div class="pl-meta">
        <div class="pl-kicker">Playlist</div>
        <div class="pl-title">${esc(title)}</div>
        <div class="pl-sub">${esc(sub)}</div>
      </div>
    </div>
  </section>`;
}

/**
 * Génère la pastille d'avatar ronde d'un joueur (photo de profil si disponible, sinon initiale colorée).
 * @param {object} p - Objet joueur contenant name et éventuellement avatar.
 * @returns {string} Fragment HTML de l'avatar.
 */
function avatarHtml(p) {
  let h = 0;
  for (const c of p.name) h = (h * 31 + c.codePointAt(0)) % 360;
  const face = FACES.includes(p.face) ? `<img src="${faceSrc(p.face)}" alt="">` : '';
  return `<span class="avatar" style="--h:${h}">${face ? '' : esc([...p.name][0] || '?').toUpperCase()}${face}${p.avatar ? `<img src="${esc(p.avatar)}" alt="" onerror="this.remove()">` : ''}</span>`;
}

/**
 * Génère la carte d'un joueur dans la grille du lobby (avatar, statut en ligne, rôle hôte/vous).
 * @param {object} p - Objet joueur issu de l'état de la salle.
 * @returns {string} Élément de liste HTML représentant le joueur.
 */
function lobbyPlayerHtml(p) {
  const isHost = p.id === S.hostId, isMe = p.id === S.you;
  const tags = [];
  if (isHost) tags.push('<span class="role-tag host">Hôte</span>');
  if (isMe) tags.push('<span class="role-tag me">Vous</span>');
  if (!p.connected) tags.push('<span class="role-tag off">Hors ligne</span>');
  else if (!isHost && !isMe) tags.push(`<span class="role-tag ready">${p.guest ? 'Invité' : 'Prêt'}</span>`);
  const kick = S.hostId === S.you && !p.connected && !isMe
    ? `<button class="lp-kick" data-act="kick" data-id="${esc(p.id)}" title="Retirer ${esc(p.name)} de la partie" aria-label="Retirer ${esc(p.name)}">${ic('close')}</button>` : '';
  return `<li class="lobby-player ${p.connected ? '' : 'off'} ${isMe ? 'is-me' : ''} ${isHost ? 'is-host' : ''} ${freshIds.has(p.id) ? 'pop' : ''}" title="${p.connected ? 'En ligne' : 'Hors ligne'}">
    <div class="lp-av">${avatarHtml(p)}${isHost ? `<span class="crown-badge" title="Hôte" aria-label="Hôte">${ic('crown', 'ico-gold')}</span>` : ''}</div>
    <div class="lp-info">
      <div class="pl-name">${esc(p.name)}</div>
      <div class="lp-tags">${tags.join('')}</div>
    </div>${kick}
  </li>`;
}

// Joueur authentifié : retrouve sa photo auprès du service d'auth et la partage avec les autres joueurs. Sources, dans l'ordre :
//  1. profile_picture_url de /auth/me.json : si c'est une URL externe (Google), le serveur la télécharge (liste blanche) ;
//  2. si c'est un chemin du service d'auth, ou à défaut /auth/me/picture (photo stockée par l'auth : Microsoft, initiales générées…),
//     le navigateur la récupère avec son cookie, la réduit en JPEG 96×96 et l'envoie.
// Sans service d'auth (ex. localhost) on garde l'initiale.
let avatarTriedFor = null;
async function findMyPhoto() {
  let url = null;
  try {
    const r = await fetch('/auth/me.json', { credentials: 'same-origin' });
    if (r.ok) url = (await r.json()).profile_picture_url || null;
  } catch { /* pas de service d'auth */ }
  // Photo hébergée par Google : le serveur la télécharge lui-même (liste blanche)
  try { if (url && /(^|\.)googleusercontent\.com$/i.test(new URL(url).hostname)) return { url, source: 'google' }; } catch { /* URL invalide */ }
  // Sinon le navigateur la récupère : chemin du service d'auth (cookie) ou URL externe lisible en CORS, puis /auth/me/picture
  for (const src of [url, '/auth/me/picture']) {
    if (!src) continue;
    const same = src.startsWith('/');
    try {
      const r = await fetch(src, same ? { credentials: 'same-origin' } : { mode: 'cors', credentials: 'omit' });
      if (r.ok && /^image\//.test(r.headers.get('content-type') || '')) return { blob: await r.blob(), source: src };
    } catch { /* source suivante */ }
  }
  return null;
}
// Accueil / invitation : charge la photo du service d'auth pour la proposer en premier choix d'avatar
async function loadMyPhoto() {
  if (asGuest || S) return;
  const photo = await findMyPhoto();
  if (!photo) return;
  photo.preview = photo.url || URL.createObjectURL(photo.blob);
  myPhoto = photo;
  if (!S) { keepHomeForm(); render(); }
}
/**
 * Recadre une image au carré et la réduit en JPEG (le serveur n'accepte que ≤ 40 Ko).
 * @param {Blob} blob - Image source (photo prise ou fichier importé).
 * @returns {Promise<string>} data URL JPEG 128×128.
 */
async function squareJpeg(blob, size = 128) {
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d'), side = Math.min(bmp.width, bmp.height);
  g.fillStyle = '#2a2142'; g.fillRect(0, 0, size, size); // fond pour les PNG transparents
  g.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  return c.toDataURL('image/jpeg', 0.82);
}
// Photo prise ou image importée depuis la fenêtre d'avatar : devient l'avatar « personnel » (mémorisé sur cet appareil)
$app.addEventListener('change', async (e) => {
  const input = e.target.closest('.av-file');
  if (!input || !input.files[0]) return;
  try {
    const url = await squareJpeg(input.files[0]);
    customAvatar = url; form.face = 'custom';
    localStorage.setItem('hitsterCustomAvatar', url); localStorage.setItem('hitsterFace', 'custom');
    avatarOpen = false; keepHomeForm(); render();
  } catch { toast('Image illisible, essayez-en une autre.'); }
});
async function ensureAvatar() {
  if (!S || avatarTriedFor === S.code + S.you) return;
  const mine = S.players.find((p) => p.id === S.you);
  if (!mine || mine.avatar || mine.face) return; // avatar illustré choisi à l'inscription : on ne cherche pas la photo
  if (S.guest && !(customAvatar && form.face === 'custom')) return; // un invité n'a pas de photo de profil
  avatarTriedFor = S.code + S.you;
  if (customAvatar && form.face === 'custom') return send({ t: 'avatar', data: customAvatar.split(',')[1] }); // image personnelle choisie à l'inscription
  try {
    const photo = myPhoto || await findMyPhoto();
    console.info('[hitster] photo de profil :', photo ? photo.source : 'aucune (initiale)');
    if (!photo) return;
    if (photo.url) return send({ t: 'avatar', url: photo.url });
    if (!photo.blob) return;
    send({ t: 'avatar', data: (await squareJpeg(photo.blob)).split(',')[1] });
  } catch { /* pas de photo : sans importance */ }
}

/**
 * Construit le bloc d'invitation du lobby : un bouton principal « Inviter des amis »
 * (partage natif si le navigateur le supporte, sinon copie automatique du lien)
 * accompagné d'un bouton dédié pour copier directement le lien.
 * @param {string} link - URL complète d'invitation à partager ou copier.
 * @returns {string} Fragment HTML du bloc d'invitation (vide pour un invité).
 */
function lobbyInviteHtml(link) {
  if (S.guest) return '';
  const shareIco = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.6" y1="13.5" x2="15.4" y2="17.5"/><line x1="15.4" y1="6.5" x2="8.6" y2="10.5"/></svg>';
  const copyIco = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  return `<div class="invite-box">
    <div class="invite-row">
      <button class="gold invite-btn" data-act="shareLink" data-link="${esc(link)}">${shareIco}<span>Inviter des amis</span></button>
      <button class="invite-copy" data-act="copyLink" data-link="${esc(link)}" title="Copier le lien" aria-label="Copier le lien">${copyIco}</button>
    </div>
  </div>`;
}

/**
 * Rendu complet de la page de lobby (salon d'attente avant le début de la partie),
 * optimisé pour smartphone avec barre supérieure légère, carte salle/code, grille de joueurs,
 * panneau playlist et barre d'action fixe en bas de l'écran.
 */
function renderLobby() {
  noticeSeen.clear(); // nouvelle partie : les avis de fin de partie peuvent s’afficher de nouveau
  const isHost = S.hostId === S.you;
  const host = byId(S.hostId);
  const link = S.invite ? `${location.origin}/join/${S.code}/${S.invite}` : `${location.origin}/?room=${S.code}`;
  const codeTiles = [...S.code].map((ch) => `<span class="code-tile">${esc(ch)}</span>`).join('');
  const soloHint = S.players.length === 1
    ? `<li class="lobby-slot-empty" ${S.guest ? '' : `data-act="shareLink" data-link="${esc(link)}" role="button" tabindex="0"`}>
        <span class="slot-plus" aria-hidden="true">${ic('plus')}</span>
        <span class="slot-txt">En attente d’amis…</span>
      </li>`
    : '';
  const ready = S.playlist.status === 'ready' && !S.startAt;
  $app.innerHTML = `
    <div class="lobby">
      <header class="lobby-top">
        <button class="pill-btn" data-act="leave" aria-label="Quitter la salle">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>
          <span>Quitter</span>
        </button>
        <div class="lobby-live"><span class="live-dot" aria-hidden="true"></span>Salon prêt</div>
        <button class="pill-btn" data-act="rules" aria-label="Voir les règles du jeu">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 5.5C4.5 4.2 8.5 4 12 6.5c3.5-2.5 7.5-2.3 10-1v13c-2.5-1.3-6.5-1.5-10 1-3.5-2.5-7.5-2.3-10-1z"/><path d="M12 6.5v13"/></svg>
          <span>Règles</span>
        </button>
      </header>

      <section class="lobby-card lobby-hero">
        <div class="hero-brand">
          <img class="logo" src="img/logo.svg" alt="Hitster" width="84" height="84">
          <h1 class="sr-only">Hitster</h1>
        </div>
        <div class="code-label">Code de la partie</div>
        <button class="code-trigger" data-act="copyCode" title="Copier le code" aria-label="Copier le code ${esc(S.code)}">
          <span class="code-tiles">${codeTiles}</span>
        </button>
        ${lobbyInviteHtml(link)}
      </section>

      <section class="lobby-card lobby-roster">
        <div class="card-head">
          <h2>Joueurs</h2>
          <span class="count-pill">${S.players.length} / ${S.rules.maxPlayers}</span>
        </div>
        <ul class="lobby-players">${S.players.map(lobbyPlayerHtml).join('')}${soloHint}</ul>
      </section>

      ${playlistPanel(isHost)}
      ${levelPanel(isHost)}
    </div>

    <div class="lobby-dock">
      <div class="lobby-dock-inner">
        ${isHost
      ? `<button class="lobby-start-btn" data-act="start" ${ready ? '' : 'disabled'}>
              <span class="play-tri" aria-hidden="true">▶</span>
              <span>${S.playlist.status === 'loading' ? 'Chargement de la playlist…' : 'Lancer la partie'}</span>
            </button>`
      : `<div class="lobby-wait-pill">
              <span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>
              <span>En attente de <b>${esc(host ? host.name : 'l’hôte')}</b>…</span>
            </div>`}
      </div>
    </div>

    ${rulesOpen ? rulesModal() : ''}${plInfoOpen && S.presets ? plInfoModal() : ''}${S.startAt ? startOverlay() : ''}`;
}

// Fenêtre « Informations » d'une playlist du lobby : répartition des titres par décennie et année médiane
function plInfoModal() {
  const p = (S.presets || []).find((x) => x.file === plInfoOpen);
  if (!p) return '';
  const ds = Object.keys(p.decades || {}).map(Number);
  let rows = '';
  if (ds.length) {
    const lo = Math.min(...ds), hi = Math.max(...ds);
    const max = Math.max(...Object.values(p.decades));
    for (let d = lo; d <= hi; d += 10) {
      const n = p.decades[d] || 0;
      const lv = (p.levels && p.levels[d]) || [0, 0, 0];
      const segs = lv.map((c, k) => c ? `<s class="lv${k + 1}" style="flex:${c}" title="${['Facile', 'Moyen', 'Difficile'][k]} : ${c}"></s>` : '').join('');
      const med = p.median && p.median >= d && p.median < d + 10;
      rows += `<div class="dec-row${med ? ' med' : ''}"><span class="dec-label">${d}s</span><span class="dec-bar"><i style="width:${(n / max * 100).toFixed(1)}%">${segs}</i>${med ? `<b class="dec-med" style="left:${((p.median - d) * 10).toFixed(0)}%" title="Année médiane : ${p.median}"></b>` : ''}</span><span class="dec-n">${n}</span></div>`;
    }
  }
  return `<div class="overlay modal-bg" data-act="closePlInfo"><div class="rules-modal" role="dialog" aria-modal="true" aria-labelledby="plinfo-title">
    <button class="modal-x" data-act="closePlInfo" aria-label="Fermer">${ic('close')}</button>
    <h2 id="plinfo-title">${esc(p.name)}</h2>
    <p class="muted">${p.count} titres${p.median ? ` · <span class="dec-legend">◆ année médiane ${p.median}</span>` : ''}</p>
    <h3>Répartition par décennie</h3>
    <p class="dec-key"><span class="lv1"></span>Facile <span class="lv2"></span>Moyen <span class="lv3"></span>Difficile</p>
    ${rows || '<p class="muted">Années inconnues.</p>'}
    <button class="big" data-act="closePlInfo">Fermer</button>
  </div></div>`;
}

function rulesModal() {
  const r = S ? S.rules : { win: 10, maxTokens: 5, buyCost: 3 }; // accueil : pas encore d’état de salle
  return `<div class="overlay modal-bg" data-act="closeRules"><div class="rules-modal" role="dialog" aria-modal="true" aria-labelledby="rules-title">
    <button class="modal-x" data-act="closeRules" aria-label="Fermer">${ic('close')}</button>
    <h2 id="rules-title">Règles du jeu</h2>
    <div class="rules-body">
    <h3>But</h3>
    <p>Atteindre <b>${r.win} cartes</b> dans sa ligne de temps déclenche la fin de la partie.</p>
    <h3>Fin de partie</h3>
    <p>Quand un joueur atteint ${r.win} cartes, c’est le <b>dernier tour</b> : la manche en cours est terminée pour que chacun ait joué autant de tours. Le gagnant est celui qui a le <b>plus de cartes</b>, puis le <b>plus de jetons</b> en cas d’égalité.</p>
    <p>Si l’égalité est parfaite, c’est la <b>mort subite</b> : seuls les ex æquo jouent encore (les autres sont exclus) et le premier qui termine un tour avec <b>une carte de différence</b> gagne.</p>
    <h3>Au départ</h3>
    <p>Chacun reçoit <b>1 carte</b> et <b>2 jetons</b> 🪙.</p>
    <h3>À son tour</h3>
    <ol>
      <li>On écoute l’extrait et on place la carte au bon endroit dans sa ligne de temps (du plus ancien au plus récent).</li>
      <li>On choisit ${quizInfo().thing} parmi 8 : une bonne réponse rapporte <b>1 jeton</b> (maximum ${r.maxTokens}).</li>
      <li>Les autres joueurs ont <b>15 s</b> pour miser ou passer, puis la carte se retourne toute seule.</li>
    </ol>
    <h3>Crier HITSTER</h3>
    <p>Un autre joueur peut miser <b>1 jeton</b> sur un autre emplacement. Si la carte du joueur actif est mal placée, le premier pari correct lui <b>vole</b> la carte.</p>
    <h3>Jetons</h3>
    <ul>
      <li><b>1 jeton</b> : miser HITSTER sur un autre emplacement (perdu si le pari est faux).</li>
      <li><b>+1 jeton</b> : trouver ${quizInfo().thing} de son propre titre.</li>
    </ul>
    <h3>Difficulté</h3>
    <p>L’hôte choisit le niveau au salon :</p>
    <ul>
      <li><b>Simple</b> : seulement des titres très connus ; les 7 autres choix sont très éloignés dans le temps (plus de 20 ans).</li>
      <li><b>Normal</b> : tous les titres, choix tirés au hasard.</li>
      <li><b>Difficile</b> : on tombe plus souvent sur des titres peu connus ; les autres choix sont de la même décennie que la bonne réponse.</li>
    </ul>
    </div>
    <button class="big" data-act="closeRules">Compris</button>
  </div></div>`;
}

/**
 * Génère le HTML de la ligne de temps d'un joueur (emplacements + cartes triées par année).
 * @param {object} owner - Joueur propriétaire de la ligne de temps.
 * @param {object} [opts={}] - Options d'affichage : `board` (ligne active interactive), `mini` (version compacte du classement).
 * @returns {string} Fragment HTML de la ligne de temps.
 */
function timelineHtml(owner, opts = {}) {
  const tl = owner.timeline, cur = S.current;
  const isActiveBoard = opts.board;
  let h = '';
  for (let i = 0; i <= tl.length; i++) {
    // cartes de même année : affichées à la suite, sans emplacement entre elles
    if (!(i > 0 && i < tl.length && tl[i - 1].year === tl[i].year)) h += slotHtml(i, owner, isActiveBoard);
    if (i < tl.length) {
      const c = tl[i];
      const hl = cur && cur.card && cur.card.id === c.id && S.phase === 'reveal' ? (cur.result.type === 'lost' ? '' : 'ok') : '';
      h += `<div class="card ${hl}"><img src="${esc(c.cover || '')}" alt="" loading="lazy"><div class="year">${c.year}</div><div class="t">${esc(c.title)}</div><div class="a">${esc(cardSub(c))}</div></div>`;
    }
  }
  return `<div class="timeline ${opts.mini ? 'mini' : ''}">${h}</div>`;
}

/**
 * Génère un emplacement entre deux cartes de la ligne de temps selon la phase du tour.
 * @param {number} i - Indice de l'emplacement (0..timeline.length).
 * @param {object} owner - Joueur propriétaire de la ligne de temps.
 * @param {boolean} board - Vrai si c'est la ligne de temps active du tour en cours.
 * @returns {string} Fragment HTML de l'emplacement.
 */
function slotHtml(i, owner, board) {
  if (!board) return '<div class="slot inert" aria-hidden="true"></div>';
  const cur = S.current, imActive = S.turnId === S.you;
  if (S.phase === 'placing') {
    return imActive
      ? `<button class="slot pick" data-act="place" data-slot="${i}" aria-label="Placer la carte ici"><span class="slot-plus-ring">${ic('plus')}</span><span class="slot-lbl">Placer</span></button>`
      : '<div class="slot inert" aria-hidden="true"></div>';
  }
  if (S.phase === 'challenge') {
    const hit = cur.challenges.find((c) => c.slot === i);
    if (cur.slot === i) return `<div class="slot mine wide" data-focus="${i}"><span class="slot-av">${avatarHtml(owner)}</span><span class="slot-who">${esc(owner.name)}</span></div>`;
    if (hit) return `<div class="slot hit wide" data-focus="${i}"><span class="slot-av">${avatarHtml(byId(hit.playerId))}</span><span class="slot-who">${esc(byId(hit.playerId).name)}</span></div>`;
    const can = !imActive && me().tokens >= 1 && !cur.challenges.some((c) => c.playerId === S.you) && !cur.passes.includes(S.you);
    return can
      ? `<button class="slot hitbtn wide" data-act="hitster" data-slot="${i}"><span class="slot-ico">${ic('flame', 'ico-hot')}</span><span class="slot-hit-txt">HITSTER</span><span class="slot-cost">−1 🪙</span></button>`
      : '<div class="slot inert" aria-hidden="true"></div>';
  }
  return '<div class="slot inert" aria-hidden="true"></div>';
}

/**
 * Génère la pilule de phase et l'éventuel badge de compte à rebours en haut de la carte de tour.
 * @returns {string} Fragment HTML de l'en-tête de phase.
 */
function phaseHeaderHtml() {
  const imActive = S.turnId === S.you, cur = S.current;
  let badge = '', cls = '';
  if (S.phase === 'placing') {
    badge = imActive ? ic('headphones') + ' À vous de jouer' : `${ic('headphones')} <span class="pill-txt">${esc(byId(S.turnId).name)} écoute et place sa carte…</span>`;
    cls = imActive ? 'is-me' : 'is-listen';
  } else if (S.phase === 'challenge') {
    badge = imActive ? quizInfo().badge : ic('flame', 'ico-hot') + ' Phase de mise';
    cls = 'is-bet';
  } else if (S.phase === 'reveal') {
    badge = ic('sparkles') + ' Révélation';
    cls = 'is-reveal';
  }
  const timer = S.phase === 'challenge' && cur && cur.deadline ? `<span class="timer-pill" id="countdown">${ic('clock')}</span>` : '';
  return `<div class="turn-head"><span class="phase-pill ${cls}">${badge}</span>${timer}</div>`;
}

/**
 * Génère le texte de statut principal ou le panneau de révélation du tour courant.
 * @returns {string} Fragment HTML décrivant l'état du tour.
 */
// Manche finale : un joueur a atteint 10 cartes, on termine la manche ; ex æquo : manche de départage entre les seuls joueurs concernés
function finalNote() {
  if (!S.endRound) return '';
  if (!S.finalists) return `<div class="status">${ic('flame', 'ico-hot')} <b>Dernier tour</b> : ${esc(namesOf(S.endBy))} ${S.endBy.length > 1 ? 'ont' : 'a'} ${S.rules.win} cartes, les autres tentent de le rattraper.</div>`;
  const out = S.finalists.includes(S.you) ? '' : ' Vous êtes exclu de cette manche.';
  return `<div class="status">${ic('flame', 'ico-hot')} <b>Mort subite</b> entre ${esc(namesOf(S.finalists))} : le premier à finir un tour avec une carte de plus gagne.${out}</div>`;
}

const namesOf = (ids) => ids.map((id) => (byId(id) || { name: '?' }).name).join(' et ');

// Fenêtre d'avertissement, une seule fois par avis : dernier tour (quelqu'un a 10 cartes) puis mort subite (égalité parfaite).
// Affichée dès la fin de la fenêtre de résultat du tour qui a déclenché l'avis, jamais par-dessus elle.
function noticeModal() {
  if (!S.endRound || ['reveal', 'over', 'lobby'].includes(S.phase)) return '';
  const key = S.finalists ? 'sd' : 'final';
  if (noticeSeen.has(key)) return '';
  const w = S.rules.win;
  const title = S.finalists ? 'Mort subite !' : 'Dernier tour !';
  const body = S.finalists
    ? `Égalité parfaite entre <b>${esc(namesOf(S.finalists))}</b>. Seuls ces joueurs jouent encore : le premier qui termine un tour avec <b>une carte de différence</b> gagne.${S.finalists.includes(S.you) ? '' : ' Vous êtes exclu de cette manche.'}`
    : `<b>${esc(namesOf(S.endBy))}</b> ${S.endBy.length > 1 ? 'ont' : 'a'} ${w} cartes, ceci est le <b>dernier tour</b> pour ${S.endBy.length > 1 ? 'les' : 'le'} tenter de ${S.endBy.length > 1 ? 'les' : 'le'} rattraper.`;
  return `<div class="modal modal-bg" data-act="closeNotice" data-key="${key}"><div class="modal-box" role="dialog" aria-modal="true" style="text-align:center">
    <h2>${ic('flame', 'ico-hot')} ${title}</h2>
    <p>${body}</p>
    <button class="big" data-act="closeNotice" data-key="${key}">Compris</button>
  </div></div>`;
}

function statusText() {
  const a = byId(S.turnId), imActive = S.turnId === S.you, cur = S.current;
  if (S.phase === 'placing') return '';
  if (S.phase === 'challenge') {
    const waiting = cur.pending.map((id) => esc(byId(id).name)).join(', ');
    if (!cur.artistAnswered) return imActive ? `Carte placée ! Choisissez ${quizInfo().thing} pour gagner +1 🪙.`
      : `<b>${esc(a.name)}</b> a placé sa carte. Criez <b>HITSTER</b> (1 🪙) ou passez !`;
    const guessed = cur.myGuess ? ` <span class="guess-pill">${ic('mic')} ${esc(cur.myGuess)}</span>` : '';
    if (!cur.pending.length) return 'Tout le monde a décidé : la carte se retourne…';
    if (imActive) return `En attente des mises : <b>${waiting}</b>.${guessed}`;
    if (cur.pending.includes(S.you)) return 'Ailleurs selon vous ? Touchez <b>HITSTER</b> (1 🪙) ou passez !';
    return `Décision enregistrée. En attente de : <b>${waiting}</b>.`;
  }
  if (S.phase === 'reveal') {
    const r = cur.result, c = cur.card;
    let res;
    if (r.type === 'kept') res = `<div class="result good">${ic('checkCircle')} ${esc(byId(r.by).name)} garde la carte.</div>`;
    else if (r.type === 'stolen') res = `<div class="result good">${ic('flame', 'ico-hot')} ${esc(byId(r.by).name)} vole la carte avec HITSTER !</div>`;
    else if (r.timeout) res = `<div class="result badr">${ic('clock')} Temps écoulé : la carte n’a pas été placée, elle est défaussée.</div>`;
    else res = `<div class="result badr">${ic('xCircle')} Mal placée : la carte est défaussée.</div>`;
    const g = r.artist;
    if (g) {
      const who = esc(byId(S.turnId).name);
      if (g.correct) res += `<div class="result good">${quizInfo().ico} ${who} a trouvé ${quizInfo().thing} !${g.rewarded ? ' <b>+1 🪙</b>' : ' (jetons déjà au maximum)'}</div>`;
      else res += `<div class="result badr">${quizInfo().ico} ${who} a répondu « ${esc(g.guess)} » : raté.</div>`;
    }
    return `<div class="reveal">
      ${c.cover ? `<img class="reveal-cover" src="${esc(c.cover)}" alt="Pochette de ${esc(c.title)}">` : ''}
      <div class="reveal-info">
        <div class="reveal-year">${c.year}</div>
        <div class="reveal-title">${esc(c.title)}</div>
        <div class="reveal-artist">${esc(cardSub(c))}</div>
        ${res}
      </div></div>`;
  }
  return '';
}

/**
 * Génère les boutons d'action contextuels du tour (passer sa mise, tour suivant, commandes de secours hôte).
 * @returns {string} Fragment HTML des actions disponibles (vide s'il n'y en a aucune).
 */
function actionsHtml() {
  const imActive = S.turnId === S.you, isHost = S.hostId === S.you, btn = [], host = [];
  if (S.phase === 'challenge' && !imActive && S.current.pending.includes(S.you)) btn.push('<button class="gold act-cta" data-act="passBet">Passer (ne pas miser)</button>');
  if (isHost && ['placing', 'challenge'].includes(S.phase) && !imActive) host.push(`<button class="pill-btn host-btn" data-act="skipTurn">${ic('crown', 'ico-gold')} Passer le tour</button>`);
  if (S.phase === 'challenge' && isHost) host.push(`<button class="pill-btn host-btn" data-act="reveal">${ic('crown', 'ico-gold')} Forcer la révélation</button>`);
  if (S.phase === 'reveal') {
    if (imActive || isHost) btn.push('<button class="act-cta primary" data-act="next">Tour suivant <span id="nextcount"></span></button>');
    else btn.push('<div class="next-wait">Tour suivant <span id="nextcount"></span></div>');
  }
  if (!btn.length && !host.length) return '';
  return `<div class="actions">${btn.length ? `<div class="act-main">${btn.join('')}</div>` : ''}${host.length ? `<div class="act-host">${host.join('')}</div>` : ''}</div>`;
}

/**
 * Génère le bloc du lecteur audio mystère (disque vinyle de progression + barre + temps).
 * @returns {string} Fragment HTML du lecteur audio.
 */
function mysteryPlayerHtml() {
  const playing = playHere && !audio.paused && !audio.ended;
  return `<div class="mystery">
    <button class="disc ${playing ? 'playing' : ''}" id="disc" data-act="replay" title="Réécouter l’extrait depuis le début" aria-label="Réécouter l’extrait"></button>
    <div class="mystery-meta">
      <div class="mystery-top">
        <span class="mystery-lbl">${playHere ? 'Extrait mystère · toucher le vinyle pour réécouter' : ic('mute') + ' Son coupé sur cet appareil'}</span>
      </div>
      <div class="bar"><i id="prog"></i></div>
    </div>
  </div>`;
}

/**
 * Génère une ligne du classement des joueurs (médaille, avatar, progression, jetons, cartes et timeline dépliable).
 * @param {object} p - Objet joueur issu de l'état.
 * @param {number} i - Rang 0-indexé dans le classement affiché.
 * @returns {string} Fragment HTML de l'entrée du classement.
 */
function scoreItemHtml(p, i) {
  const open = openTl.has(p.id);
  const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : String(i + 1);
  const pct = Math.min(100, Math.round((p.timeline.length / S.rules.win) * 100));
  return `<div class="score-item ${freshIds.has(p.id) ? 'joined' : ''} ${open ? 'is-open' : ''}" data-id="${p.id}" data-rank="${i}">
    <div class="score-row ${p.id === S.turnId ? 'active' : ''} ${p.id === S.you ? 'is-me' : ''} ${p.connected ? '' : 'off'}" data-act="toggleTl" data-id="${p.id}" role="button" aria-expanded="${open}" title="Voir la ligne de temps">
      <span class="rank ${i < 3 ? 'top' : ''}">${medal}</span>
      ${avatarHtml(p)}
      <div class="score-main">
        <div class="pname">
          <b>${esc(p.name)}</b>${p.id === S.you ? ' <span class="you">(vous)</span>' : ''}${freshIds.has(p.id) ? ` <span class="newbadge" title="Vient d’arriver">${ic('userPlus')} Nouveau</span>` : ''} ${chipStatus(p)}
        </div>
        <div class="score-prog" aria-hidden="true"><i style="width:${pct}%"></i></div>
      </div>
      <div class="score-stats">
        <span class="stat-pill tok">🪙 ${p.tokens}</span>
        <span class="stat-pill cards">${ic('cards')} ${p.timeline.length}/${S.rules.win}</span>
      </div>
      <span class="chev">${open ? '▾' : '▸'}</span>
    </div>
    ${open ? `<div class="score-drawer">${timelineHtml(p, { mini: true })}</div>` : ''}
  </div>`;
}

/**
 * Rendu complet de l'écran de jeu actif : carte du tour (statut, lecteur, actions, ligne de temps),
 * classement animé dépliable, barre basse ergonomique et modales de tour.
 */
function renderGame() {
  const m = me(), active = byId(S.turnId);
  if (S.phase === 'over') return renderOver();
  const mystery = S.phase === 'placing' || S.phase === 'challenge';
  const scrolls = [...document.querySelectorAll('.timeline')].map((t) => t.scrollLeft); // conserve le défilement horizontal
  const boxScroll = (document.querySelector('.modal-box') || {}).scrollTop || 0; // défilement de la fenêtre d’artiste
  const rm = revealModal(); // fenêtre de résultat (vide si fermée ou hors révélation)
  const oldBoard = snapshotBoard(); // positions du classement avant la réécriture, pour animer les changements de rang
  $app.innerHTML = `
    <div class="game">
      <section class="game-card game-stage">
        ${phaseHeaderHtml()}
        ${finalNote()}
        ${statusText() ? `<div class="status">${statusText()}</div>` : ''}
        ${betStrip()}
        ${noTokenNote()}
        ${mystery ? mysteryPlayerHtml() : ''}
        ${actionsHtml()}
        <div class="tl-head">
          <div class="tl-who">
            ${avatarHtml(active)}
            <div class="tl-who-txt">
              <div class="tl-who-name"><b>${esc(active.name)}</b>${active.id === S.you ? ' <span class="you">(vous)</span>' : ''}</div>
                          </div>
          </div>
          <div class="tl-badges">
            <span class="stat-pill tok">🪙 ${active.tokens}</span>
            <span class="stat-pill cards">${ic('cards')} ${active.timeline.length}/${S.rules.win}</span>
          </div>
        </div>
        ${timelineHtml(active, { board: true })}
      </section>

      <section class="game-card scoreboard">
        <div class="card-head">
          <h2>Classement</h2>
        </div>
        <div class="score-list">${boardOrder(!!rm).map(scoreItemHtml).join('')}</div>
      </section>
    </div>

    <div class="bottom-bar">
      <div class="bar-row">
        <button class="pill-btn bar-leave-pill" data-act="leave" aria-label="Quitter la partie">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>
          <span>Quitter</span>
        </button>
        <div class="bar-center">
          <span class="room-pill">${esc(S.code)}</span>
          ${m ? `<span class="me-pill" title="Vos cartes et jetons">${ic('cards')} ${m.timeline.length}/${S.rules.win} · 🪙 ${m.tokens}</span>` : ''}
        </div>
        <button class="bar-sound ${playHere ? 'is-on' : ''}" data-act="sound" title="${playHere ? 'Couper le son ici' : 'Activer le son ici'}" aria-label="${playHere ? 'Couper le son' : 'Activer le son'}">${ic(playHere ? 'volume' : 'mute')}</button>
      </div>
    </div>
    ${artistModal()}${rm}${noticeModal()}`;
  document.querySelectorAll('.timeline').forEach((t, i) => { t.scrollLeft = scrolls[i] || 0; });
  const box = document.querySelector('.modal-box');
  if (box && boxScroll) box.scrollTop = boxScroll;
  animateBoard(oldBoard);
  const hit = document.querySelector('.timeline .card.ok');
  if (S.phase === 'reveal' && hit && lastRevealSeq !== S.current.seq) { // montre la carte gagnée une seule fois
    lastRevealSeq = S.current.seq;
    hit.scrollIntoView({ inline: 'center', block: 'nearest' });
  }
  focusBets();
  updateAudioUi();
}

// Ordre affiché du classement. Pendant la fenêtre de résultat on garde l'ancien ordre (les chiffres, eux, sont à jour) :
// le changement de rang n'apparaît, avec son animation, qu'à la disparition de la fenêtre.
let shownOrder = [], shownCode = null;
function boardOrder(modalOpen) {
  const ranked = [...S.players].sort((a, b) => b.timeline.length - a.timeline.length || b.tokens - a.tokens);
  if (modalOpen && shownCode === S.code && shownOrder.length) {
    const byPid = new Map(S.players.map((p) => [p.id, p]));
    const kept = shownOrder.filter((id) => byPid.has(id)).map((id) => byPid.get(id));
    const extra = ranked.filter((p) => !shownOrder.includes(p.id));
    shownOrder = [...kept, ...extra].map((p) => p.id);
    return [...kept, ...extra];
  }
  shownCode = S.code; shownOrder = ranked.map((p) => p.id);
  return ranked;
}

// Animation du classement : une ligne qui monte glisse vers sa nouvelle place et clignote en vert ; celles qu'elle dépasse glissent vers le bas
function snapshotBoard() {
  const board = document.querySelector('.scoreboard');
  if (!board) return null;
  const top = board.getBoundingClientRect().top, rows = {};
  board.querySelectorAll('.score-item').forEach((r) => { rows[r.dataset.id] = { rank: +r.dataset.rank, y: r.getBoundingClientRect().top - top }; });
  return { code: S.code, rows };
}
function animateBoard(old) {
  const board = document.querySelector('.scoreboard');
  if (!old || !board || old.code !== S.code || !board.animate) return;
  const top = board.getBoundingClientRect().top;
  board.querySelectorAll('.score-item').forEach((r) => {
    const o = old.rows[r.dataset.id];
    if (!o || o.rank === +r.dataset.rank) return;
    const dy = o.y - (r.getBoundingClientRect().top - top);
    const up = +r.dataset.rank < o.rank;
    r.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], { duration: 700, easing: 'cubic-bezier(.2,.9,.3,1)' });
    if (up) { r.classList.add('rise'); setTimeout(() => r.classList.remove('rise'), 1800); }
  });
}

// Centre la ligne de temps du joueur actif sur le dernier emplacement qui vient d'être choisi (carte placée ou mise d'un autre joueur)
function focusBets() {
  const cur = S.current;
  if (S.phase !== 'challenge' || !cur) { seenBets = -1; return; }
  const n = cur.challenges.length + (cur.slot !== null ? 1 : 0);
  const key = cur.seq + ':' + n;
  if (key === seenBets) return;
  seenBets = key;
  // on privilège la dernière mise d'un AUTRE joueur : sa propre mise ne doit pas faire perdre de vue celles des autres
  const others = cur.challenges.filter((c) => c.playerId !== S.you);
  const last = others.length ? others[others.length - 1] : cur.challenges[cur.challenges.length - 1];
  const slot = last ? last.slot : cur.slot;
  const el = document.querySelector(`.timeline [data-focus="${slot}"]`);
  if (el) el.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
}
// Icône d'état pendant la phase de mise (affichée dans le classement, voir scoreItemHtml)
function chipStatus(p) {
  const cur = S.current;
  if (S.phase !== 'challenge' || !cur) return '';
  if (p.id === S.turnId) return cur.artistAnswered ? `<span title="a répondu">${ic('checkCircle', 'ico-ok')}</span>` : `<span title="choisit l’artiste">${ic('hourglass', 'ico-gold')}</span>`;
  if (cur.challenges.some((c) => c.playerId === p.id)) return `<span title="a misé">${ic('flame', 'ico-hot')}</span>`;
  if (cur.passes.includes(p.id)) return `<span title="a passé">${ic('skip')}</span>`;
  return cur.pending.includes(p.id) || !cur.artistAnswered ? `<span title="en attente">${ic('hourglass', 'ico-gold')}</span>` : '';
}
// Avertissement pour le joueur qui ne peut pas miser faute de jeton (phase de mise, hors joueur actif)
function noTokenNote() {
  const m = me();
  if (S.phase !== 'challenge' || !m || S.turnId === S.you || m.tokens >= 1) return '';
  if (S.finalists && !S.finalists.includes(S.you)) return ''; // exclu de la mort subite : déjà signalé
  return `<div class="no-token" role="alert">${ic('alert', 'ico-bad')} <b>Plus de jeton</b> : vous ne pouvez pas miser.</div>`;
}
// Bandeau des mises (phase de mise) : qui a misé, passé ou doit encore décider, visible quel que soit le défilement de la ligne de temps
// (les emplacements joués peuvent être hors de l'écran, surtout une fois ses propres boutons HITSTER disparus)
function betStrip() {
  const cur = S.current;
  if (S.phase !== 'challenge' || !cur) return '';
  const chips = S.players.filter((p) => p.id !== S.turnId).map((p) => {
    const bet = cur.challenges.some((c) => c.playerId === p.id);
    const pass = cur.passes.includes(p.id);
    if (!bet && !pass && !cur.pending.includes(p.id)) return ''; // ne peut pas miser (hors ligne, sans jeton, aucun emplacement libre)
    const st = bet ? 'bet' : pass ? 'pass' : 'wait';
    const ico = bet ? ic('flame', 'ico-hot') : pass ? ic('skip') : ic('hourglass', 'ico-gold');
    const txt = bet ? 'a misé' : pass ? 'a passé' : 'décide…';
    return `<span class="bet-chip ${st}" title="${esc(p.name)} : ${txt}">${avatarHtml(p)}<b>${esc(p.name)}</b>${ico}</span>`;
  }).join('');
  return chips ? `<div class="bet-strip" aria-label="Mises des joueurs">${chips}</div>` : '';
}
// Écran de décompte avant le début de la partie : rang de jeu du joueur, sa carte de départ et l'ordre de tous les joueurs
const ORDINALS = ['premier', 'deuxième', 'troisième', 'quatrième', 'cinquième', 'sixième', 'septième', 'huitième', 'neuvième', 'dixième'];
function startOverlay() {
  const order = S.startOrder || [];
  const rank = order.indexOf(S.you);
  const me = byId(S.you), card = me && me.timeline[0];
  const rankTxt = rank < 0 ? '' : `Vous êtes le <b>${ORDINALS[rank] || (rank + 1) + 'ᵉ'}</b> à jouer`;
  const list = order.map((id, i) => {
    const p = byId(id);
    if (!p) return '';
    return `<li class="${id === S.you ? 'me' : ''}"><span class="n">${i + 1}</span>${avatarHtml(p)}<span class="nm">${esc(p.name)}${id === S.you ? ' <small>(vous)</small>' : ''}</span><span class="yr">${p.timeline[0] ? p.timeline[0].year : ''}</span></li>`;
  }).join('');
  const cardHtml = card
    ? `<div class="start-card">${card.cover ? `<img src="${esc(card.cover)}" alt="">` : ''}
        <div class="start-card-txt"><div class="kick">Votre carte de départ</div><div class="year">${card.year}</div>
        <div class="t">${esc(card.title)}</div><div class="a">${esc(cardSub(card))}</div></div></div>`
    : '';
  return `<div class="overlay"><div class="overlay-box start-box">
    <div class="start-top"><div class="kick">La partie commence dans</div><div class="bignum" id="startcount">5</div></div>
    ${rankTxt ? `<div class="start-rank">${rankTxt}</div>` : ''}
    ${cardHtml}
    ${list ? `<div class="kick start-order-title">Ordre de jeu <span>· le plus ancien commence</span></div><ol class="start-order">${list}</ol>` : ''}
  </div></div>`;
}
// Décompte avant le début de la partie (affiché pour tous, un tic sonore par seconde)
let lastTick = null;
function startTick() {
  const el = document.getElementById('startcount');
  if (!el || !S || !S.startAt) { lastTick = null; return; }
  const n = Math.max(1, Math.ceil((S.startAt + (S.skew || 0) - Date.now()) / 1000));
  if (el.textContent !== String(n)) el.textContent = n;
  if (n !== lastTick) { lastTick = n; beep(n === 1 ? 988 : 659, 0.12); }
}
// Compte à rebours de la fenêtre de mise
setInterval(() => {
  startTick();
  if (!S || !S.current) return;
  updateAudioUi();
  const secs = (t) => Math.max(0, Math.ceil((t + (S.current.skew || 0) - Date.now()) / 1000));
  const el = document.getElementById('countdown');
  if (el && S.current.deadline) el.innerHTML = `${ic('clock')} ${secs(S.current.deadline)} s`;
  const nx = document.getElementById('nextcount');
  if (nx && S.current.nextAt) nx.textContent = `(${secs(S.current.nextAt)} s)`;
  const mc = document.getElementById('modalcount');
  if (mc && S.current.nextAt) mc.textContent = `${secs(S.current.nextAt)} s`;
}, 250);

/**
 * Retourne les libellés et l'icône de la question bonus posée au joueur actif selon le mode de la playlist (`artist`, `show` ou `movie`).
 * @returns {{ show: boolean, question: string, thing: string, badge: string, ico: string }} Métadonnées d'affichage de la question.
 */
function quizInfo() {
  const q = S && S.playlist && S.playlist.quiz;
  if (q === 'movie') return { show: true, question: 'Quel est le film ?', thing: 'le film', badge: ic('film') + ' Film & mises', ico: ic('film') };
  if (q === 'show') return { show: true, question: 'Quel est le dessin animé ?', thing: 'le dessin animé', badge: ic('tv') + ' Titre & mises', ico: ic('tv') };
  return { show: false, question: 'Quel est l’artiste ?', thing: 'l’artiste', badge: ic('mic') + ' Artiste & mises', ico: ic('mic') };
}
// Ligne affichée sous le titre d'une carte : le dessin animé s'il y en a un, sinon l'artiste
const cardSub = (c) => c.show || c.artist;

// Fenêtre « Quel est l'artiste ? » : s'ouvre pour le joueur actif juste après le placement de sa carte
function artistModal() {
  const cur = S.current;
  if (S.phase !== 'challenge' || S.turnId !== S.you || !cur || !cur.artistOptions) return '';
  if (cur.artistAnswered) return '';
  const full = me().tokens >= S.rules.maxTokens;
  const still = artistShownSeq === cur.seq; // déjà ouverte : réécriture sans rejouer le fondu (sinon scintillement à chaque pari des autres)
  artistShownSeq = cur.seq;
  return `<div class="modal${still ? ' still' : ''}" role="dialog" aria-modal="true" aria-labelledby="artist-title">
    <div class="modal-box">
      <h2 id="artist-title">${quizInfo().ico} ${quizInfo().question}</h2>
      <p class="muted">${full ? 'Vos jetons sont au maximum : la bonne réponse ne rapportera rien.' : 'Bonne réponse : +1 🪙, même si la carte est mal placée.'}</p>
      <div class="artist-grid">${cur.artistOptions.map((a, i) => {
    const pic = cur.artistPics && cur.artistPics[i];
    return `<button class="artist-choice" data-act="guessArtist" data-i="${i}">
          ${quizInfo().show ? (pic ? `<span class="show-poster"><img src="${esc(pic)}" alt="" onerror="this.parentNode.remove()"></span>` : '') : `<span class="artist-photo" data-initial="${esc([...a][0] || '?')}">${pic ? `<img src="${esc(pic)}" alt="" onerror="this.remove()">` : ''}</span>`}
          <span class="artist-name">${esc(a)}</span></button>`;
  }).join('')}</div>
    </div></div>`;
}

/**
 * Génère la fenêtre modale de fin de tour (résultat du placement, paris perdus, artiste et compte à rebours).
 * @returns {string} Fragment HTML de la modale de révélation, ou chaîne vide si fermée/hors phase reveal.
 */
function revealModal() {
  const cur = S.current;
  if (S.phase !== 'reveal' || !cur || !cur.result || revealClosed === cur.seq) return '';
  const r = cur.result, c = cur.card, active = byId(S.turnId);
  // Une ligne = pastille + nom (à gauche) et verdict très court (à droite)
  const line = (cls, p, verdict) => `<div class="result ${cls}"><span class="who">${avatarHtml(p)}<b>${esc(p.name)}${p.id === S.you ? ' <i>(vous)</i>' : ''}</b></span><span class="verdict">${verdict}</span></div>`;
  const tone = r.type === 'lost' ? 'is-bad' : 'is-good';
  let h = '';
  if (r.type === 'kept') h += line('good', active, ic('checkCircle', 'ico-ok') + ' Garde la carte');
  else if (r.type === 'stolen') h += line('good', byId(r.by), ic('flame', 'ico-hot') + ' Vole la carte');
  else if (r.timeout) h += line('badr', active, r.absent ? ic('xCircle', 'ico-bad') + ' Déconnecté' : ic('clock') + ' Trop lent');
  else h += line('badr', active, ic('xCircle', 'ico-bad') + ' Carte perdue');
  for (const ch of cur.challenges) {
    if (r.type === 'stolen' && ch.playerId === r.by) continue;
    h += line('badr', byId(ch.playerId), '🪙 −1 jeton');
  }
  const g = r.artist;
  if (g) {
    if (g.correct) h += line('good', active, `${quizInfo().ico} Trouvé${g.rewarded ? ' +1 🪙' : ''}`);
    else h += line('badr', active, `${quizInfo().ico} Raté`);
  }
  return `<div class="modal modal-bg" data-act="closeReveal"><div class="modal-box reveal-modal ${tone}" role="dialog" aria-modal="true">
    ${c.cover ? `<img class="reveal-cover" src="${esc(c.cover)}" alt="">` : ''}
    <div class="reveal-year">${c.year}</div>
    <div class="reveal-title">${esc(c.title)}</div>
    <div class="reveal-artist">${esc(cardSub(c))}</div>
    <div class="reveal-results">${h}</div>
    <div class="reveal-foot"><span class="reveal-timer">Tour suivant dans <b id="modalcount"></b></span></div>
  </div></div>`;
}

/**
 * Rendu de l'écran de fin de partie : bannière podium du vainqueur, classement complet avec avatars,
 * ligne de temps gagnante et dock d'action fixe en bas.
 */
function renderOver() {
  const w = byId(S.winnerId);
  const sorted = [...S.players].sort((a, b) => b.timeline.length - a.timeline.length || b.tokens - a.tokens);
  const isHost = S.hostId === S.you;
  $app.innerHTML = `
    <div class="game over-view">
      <section class="game-card winner-hero">
        <div class="winner-trophy" aria-hidden="true">🏆</div>
        ${w ? `<div class="winner-av">${avatarHtml(w)}</div>` : ''}
        <div class="winner-kicker">Victoire !</div>
        <div class="winner-name">${esc(w ? w.name : '—')}</div>
        <p class="winner-sub">remporte la partie avec <b>${w ? w.timeline.length : 0} cartes</b></p>
      </section>

      <section class="game-card">
        <div class="card-head">
          <h2>Classement final</h2>
          <span class="goal-pill">${sorted.length} joueur${sorted.length > 1 ? 's' : ''}</span>
        </div>
        <div class="over-list">
          ${sorted.map((p, i) => `<div class="over-row ${p.id === S.winnerId ? 'is-win' : ''}">
            <span class="rank ${i < 3 ? 'top' : ''}">${i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : i + 1}</span>
            ${avatarHtml(p)}
            <span class="pname"><b>${esc(p.name)}</b>${p.id === S.you ? ' <span class="you">(vous)</span>' : ''}</span>
            <span class="stat-pill tok">🪙 ${p.tokens}</span>
            <span class="stat-pill cards">${ic('cards')} ${p.timeline.length}</span>
          </div>`).join('')}
        </div>
      </section>

      ${w ? `<section class="game-card">
        <div class="card-head">
          <h2>Ligne de temps gagnante</h2>
          <span class="goal-pill">${w.timeline.length} titres</span>
        </div>
        ${timelineHtml(w, { mini: true })}
      </section>` : ''}
    </div>

    <div class="lobby-dock">
      <div class="lobby-dock-inner over-dock-row">
        <button class="pill-btn bar-leave-pill" data-act="leave">Quitter</button>
        ${isHost ? '<button class="lobby-start-btn" data-act="restart"><span class="play-tri" aria-hidden="true">▶</span><span>Nouvelle partie</span></button>' : '<div class="lobby-wait-pill grow"><span class="eq" aria-hidden="true"><i></i><i></i><i></i></span><span>En attente d’une nouvelle partie…</span></div>'}
      </div>
    </div>`;
}

// ---------- Actions ----------
// À l’accueil, conserve le pseudo et le code saisis avant un nouveau rendu (ouverture/fermeture des règles)
function keepHomeForm() {
  if (S) return;
  const n = document.getElementById('name'), c = document.getElementById('code');
  if (n) form.name = n.value.trim();
  if (c && !invite) form.code = c.value.trim().toUpperCase();
}
$app.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'create' || act === 'join') {
    form.name = document.getElementById('name').value.trim();
    const codeEl = document.getElementById('code');
    form.code = invite ? invite.code : codeEl ? codeEl.value.trim().toUpperCase() : '';
    localStorage.setItem('hitsterName', form.name);
    if (act === 'create' && invite) return; // les invités ne créent pas de partie
    if (act === 'create') { playHere = true; return send({ t: 'create', name: form.name, face: chosenFace() }); }
    return send({ t: 'join', code: form.code, name: form.name, face: chosenFace() });
  }
  switch (act) {
    case 'avatarOpen': keepHomeForm(); avatarOpen = true; return render();
    case 'avatarClose':
      if (e.target !== el && el.classList.contains('modal-bg')) return; // clic dans la fenêtre : ne pas fermer
      avatarOpen = false; return render();
    case 'pickFace': // choix local, la fenêtre se referme (keepHomeForm : le pseudo saisi est conservé)
      form.face = el.dataset.f || null; // '' = photo du service d'auth
      if (form.face) localStorage.setItem('hitsterFace', form.face); else localStorage.removeItem('hitsterFace');
      avatarOpen = false; return render();
    case 'setLevel': return send({ t: 'setLevel', level: el.dataset.level });
    case 'preset':
      return send({ t: 'setPlaylist', input: 'file:' + el.dataset.file });
    case 'closeNotice': // avis « dernier tour » / « mort subite »
      if (e.target !== el && el.classList.contains('modal-bg')) return;
      noticeSeen.add(el.dataset.key); return render();
    case 'closeReveal': // on peut fermer la fenêtre de résultat (ex. pour acheter une carte) ; elle ne revient pas pour ce tour
      if (e.target !== el && el.classList.contains('modal-bg')) return;
      revealClosed = S.current.seq; return render();
    case 'place': case 'hitster': return send({ t: act, slot: +el.dataset.slot });
    case 'guessArtist': return send({ t: 'guessArtist', index: +el.dataset.i });
    case 'dismissArtist': return send({ t: 'passArtist' });
    case 'copyCode':
      return (navigator.clipboard ? navigator.clipboard.writeText(S.code) : Promise.reject())
        .then(() => toast(`Code ${S.code} copié !`, true), () => toast(`Code : ${S.code}`, true));
    case 'shareLink':
      if (typeof navigator.share === 'function') {
        return navigator.share({
          title: `Partie Hitster ${S.code}`,
          text: `Rejoins ma partie de Hitster (salle ${S.code}) !`,
          url: el.dataset.link,
        }).catch((err) => {
          if (err && err.name === 'AbortError') return;
          if (navigator.clipboard) navigator.clipboard.writeText(el.dataset.link).then(() => toast('Lien copié !', true), () => toast(el.dataset.link));
        });
      }
    // repli sur la copie classique si le partage natif n'est pas disponible
    case 'copyLink':
      return (navigator.clipboard ? navigator.clipboard.writeText(el.dataset.link) : Promise.reject())
        .then(() => toast('Lien copié !', true), () => toast(el.dataset.link));
    case 'rules': keepHomeForm(); rulesOpen = true; return render();
    case 'closeRules':
      if (e.target !== el && el.classList.contains('modal-bg')) return; // clic dans la fenêtre : ne pas fermer
      rulesOpen = false; keepHomeForm(); return render();
    case 'plInfo': plInfoOpen = el.dataset.file; return render();
    case 'closePlInfo':
      if (e.target !== el && el.classList.contains('modal-bg')) return;
      plInfoOpen = null; return render();
    case 'sound': return toggleSound();
    case 'replay': if (!playHere) { playHere = true; render(); } audio.currentTime = 0; return audio.play().catch(() => toast('Activez le son d’abord.'));
    case 'toggleTl': // déplie / replie la ligne de temps d'un joueur dans le classement
      if (!openTl.delete(el.dataset.id)) openTl.add(el.dataset.id);
      return render();
    case 'leave':
      if (S && ['lobby', 'over'].includes(S.phase)) { games = games.filter((g) => g.code !== S.code); saveGames(); }
      rulesOpen = false;
      send({ t: 'leave' }); sess = null; S = null; waitingJoin = false; localStorage.removeItem('hitster'); audio.pause(); lastSeq = -1;
      if (games.length) send({ t: 'resume', games });
      return render();
    case 'closeRoom': closeAsk = el.dataset.code; return render();
    case 'closeCancelBg': if (e.target !== el) return; // clic sur le fond seulement
    // falls through
    case 'closeCancel': closeAsk = null; return render();
    case 'closeConfirm': { // ferme une salle sans aucun joueur authentifié en ligne
      const g = games.find((x) => x.code === closeAsk);
      closeAsk = null;
      if (!g) return render();
      send({ t: 'closeRoom', code: g.code, playerId: g.playerId });
      games = games.filter((x) => x !== g); saveGames(); resumable = resumable.filter((x) => x.code !== g.code);
      return render();
    }
    case 'resume': { // reprend une partie en cours quittée
      const g = games.find((x) => x.code === el.dataset.code);
      if (!g) return;
      sess = { code: g.code, playerId: g.playerId }; return send({ t: 'rejoin', code: g.code, playerId: g.playerId });
    }
    case 'kick': return send({ t: 'kick', id: el.dataset.id });
    default: return send({ t: act });
  }
});

// Lien d'invitation ouvert par quelqu'un de déjà connecté (SSO) : on le laisse jouer sous son identité (photo, droits complets)
// plutôt qu'en invité. La page d'invitation étant servie sans authentification, on sonde /auth/me.json (redirection = pas connecté).
async function detectAuth() {
  try {
    const r = await fetch('/auth/me.json', { credentials: 'same-origin', redirect: 'manual', signal: AbortSignal.timeout(3000) });
    if (r.ok && /json/.test(r.headers.get('content-type') || '')) { await r.json(); asGuest = false; }
  } catch { /* anonyme (ou pas de service d'auth) : on reste invité */ }
}
(invite ? detectAuth() : Promise.resolve()).then(() => { connect(); loadMyPhoto(); });
render();
