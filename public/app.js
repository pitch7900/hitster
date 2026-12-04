'use strict';
const $app = document.getElementById('app');
const audio = document.getElementById('player');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let ws, S = null;
let sess = JSON.parse(localStorage.getItem('hitster') || 'null');
let playHere = false;
let lastSeq = -1;
let plInput = '';          // contenu du champ playlist (conservé entre les rendus)
let lastRevealSeq = -1;
let seenBets = null;       // dernier état de mises déjà mis en avant
let viewOpen = false;     // panneau « autres lignes de temps » déplié ?
let viewId = null;        // joueur dont on consulte la ligne de temps
const form = { name: localStorage.getItem('hitsterName') || '', code: (new URLSearchParams(location.search).get('room') || '').toUpperCase() };

// ---------- Réseau ----------
function connect() {
  ws = new WebSocket((location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/ws');
  ws.onopen = () => { if (sess) send({ t: 'rejoin', code: sess.code, playerId: sess.playerId }); };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === 'state') {
      S = m.s;
      S.skew = Date.now() - S.now; // décalage d'horloge client/serveur
      trackArrivals();
      if (S.current && S.current.now) S.current.skew = Date.now() - S.current.now; // décalage d'horloge client/serveur
      sess = { code: S.code, playerId: S.you };
      localStorage.setItem('hitster', JSON.stringify(sess));
      audioSync();
      render();
    } else if (m.t === 'error') {
      toast(m.msg);
      if (m.fatal) { sess = null; localStorage.removeItem('hitster'); S = null; render(); }
    }
  };
  ws.onclose = () => setTimeout(connect, 1500);
}
const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => (t.hidden = true), 3500);
}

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
  if (S.phase !== 'lobby') { knownIds = null; knownCode = null; return; }
  const ids = S.players.map((p) => p.id);
  if (knownIds && knownCode === S.code) {
    const added = ids.filter((id) => !knownIds.includes(id) && id !== S.you);
    if (added.length) {
      added.forEach((id) => { freshIds.add(id); setTimeout(() => freshIds.delete(id), 1500); });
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
    if (playHere) audio.play().catch(() => toast('Cliquez sur « Son » pour autoriser la lecture.'));
  }
}
audio.addEventListener('timeupdate', () => {
  const p = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
  const bar = document.getElementById('prog'), disc = document.getElementById('disc');
  if (bar) bar.style.width = p + '%';
  if (disc) disc.style.setProperty('--p', p + '%');
});
function toggleSound() {
  playHere = !playHere;
  if (playHere) { if (audio.src) audio.play().catch(() => {}); } else audio.pause();
  render();
}

// ---------- Vues ----------
const me = () => S.players.find((p) => p.id === S.you);
const byId = (id) => S.players.find((p) => p.id === id);

function render() {
  // Fond vert pendant son propre tour (placement, défis, révélation)
  const myTurn = !!S && S.turnId === S.you && ['placing', 'challenge', 'reveal'].includes(S.phase);
  document.body.classList.toggle('my-turn', myTurn);
  if (!S) return renderHome();
  if (S.phase === 'lobby') return renderLobby();
  renderGame();
}

function renderHome() {
  $app.innerHTML = `
    <div class="home">
      <div class="center"><img class="logo" src="img/logo.svg" alt="Hitster" width="240" height="240"><h1 class="sr-only">Hitster web</h1>
      <p class="muted">Placez les chansons dans l’ordre chronologique.</p></div>
      <div class="panel home-card">
        <label for="name" class="muted">Votre pseudo</label>
        <input id="name" maxlength="20" placeholder="Pseudo" value="${esc(form.name)}" autocomplete="nickname">
        ${form.code ? '' : '<button class="big" data-act="create">Créer une partie</button><div class="or">ou rejoindre</div>'}
        <div class="join-row">
          <input id="code" maxlength="4" placeholder="CODE" autocapitalize="characters" autocomplete="off" value="${esc(form.code)}">
          <button class="${form.code ? 'big' : 'ghost'}" data-act="join">Rejoindre</button>
        </div>
        ${form.code ? '<div class="or">ou</div><button class="ghost" data-act="create">Créer ma propre partie</button>' : ''}
      </div>
    </div>`;
}

function playlistPanel(isHost) {
  const pl = S.playlist;
  let st = '<span class="muted">Aucune playlist chargée.</span>';
  if (pl.status === 'loading') st = '<span class="muted">Chargement…</span>';
  if (pl.status === 'ready') st = `<b style="color:var(--ok)">✓ ${esc(pl.title)}</b> <span class="muted">– ${pl.count} titres</span>`;
  if (pl.status === 'error') st = `<b style="color:var(--bad)">${esc(pl.error)}</b>`;
  return `<div class="panel lobby-pl"><h2>🎵 Playlist</h2><div class="pl-status">${st}</div>
    ${isHost ? `<details class="pl-change"${plInput ? ' open' : ''}><summary>Changer de playlist</summary>
      <div class="join-row"><input id="pl" placeholder="Lien Deezer" value="${esc(plInput)}">
      <button class="ghost small" data-act="setPlaylist">Charger</button></div></details>` : ''}</div>`;
}

function renderLobby() {
  const isHost = S.hostId === S.you;
  const link = `${location.origin}/?room=${S.code}`;
  $app.innerHTML = `
    <div class="lobby">
    <div class="panel center lobby-head"><img class="logo" src="img/logo.svg" alt="Hitster" width="120" height="120"><h1 class="sr-only">Hitster</h1>
      <div class="muted">Code de la partie</div><div class="code">${S.code}</div>
      <button class="ghost small" data-act="copyLink" data-link="${esc(link)}">🔗 Copier le lien d’invitation</button></div>
    <div class="panel"><h2>Joueurs (${S.players.length})</h2>
      <div class="players wrap">${S.players.map((p) => `<div class="chip ${p.connected ? '' : 'off'} ${freshIds.has(p.id) ? 'pop' : ''}">${esc(p.name)}${p.id === S.hostId ? ' 👑' : ''}${p.id === S.you ? ' <span class="badge">(vous)</span>' : ''}</div>`).join('')}</div></div>
    ${playlistPanel(isHost)}
    <div class="lobby-actions">
      ${isHost ? `<button class="big" data-act="start" ${S.playlist.status === 'ready' && !S.startAt ? '' : 'disabled'}>▶ Lancer la partie</button>` : '<div class="muted center">⏳ En attente de l’hôte…</div>'}
      <button class="ghost small" data-act="leave">Quitter</button>
    </div>
    <details class="panel others"><summary>Règles du jeu</summary>
      <p>Chacun démarre avec 1 carte et ${2} jetons. À son tour, on écoute un extrait et on le place dans sa ligne de temps. Les autres peuvent crier <b>HITSTER</b> (1 jeton) pour voler la carte en pariant sur un autre emplacement.
      Après avoir placé sa carte, on choisit l’artiste parmi 8 : bonne réponse = 1 jeton (max ${S.rules.maxTokens}). Ensuite les autres ont 15 s pour miser ou passer, puis la carte se retourne toute seule. 1 jeton = passer un titre. ${S.rules.buyCost} jetons = une carte gratuite.
      Le premier à ${S.rules.win} cartes gagne.</p></details></div>${S.startAt ? '<div class="overlay"><div class="overlay-box"><div>La partie commence dans</div><div class="bignum" id="startcount">3</div><div class="muted">Soyez prêts !</div></div></div>' : ''}`;
  const ta = document.getElementById('pl');
  if (ta) ta.addEventListener('input', () => (plInput = ta.value));
}

function timelineHtml(owner, opts = {}) {
  const tl = owner.timeline, cur = S.current;
  const isActiveBoard = opts.board;
  let h = '';
  for (let i = 0; i <= tl.length; i++) {
    h += slotHtml(i, owner, isActiveBoard);
    if (i < tl.length) {
      const c = tl[i];
      const hl = cur && cur.card && cur.card.id === c.id && S.phase === 'reveal' ? (cur.result.type === 'lost' ? '' : 'ok') : '';
      h += `<div class="card ${hl}"><img src="${esc(c.cover || '')}" alt=""><div class="year">${c.year}</div><div class="t">${esc(c.title)}</div><div class="a">${esc(c.artist)}</div></div>`;
    }
  }
  return `<div class="timeline ${opts.mini ? 'mini' : ''}">${h}</div>`;
}

function slotHtml(i, owner, board) {
  if (!board) return '<div class="slot"></div>';
  const cur = S.current, imActive = S.turnId === S.you;
  if (S.phase === 'placing') {
    return imActive ? `<div class="slot pick" data-act="place" data-slot="${i}">＋</div>` : '<div class="slot"></div>';
  }
  if (S.phase === 'challenge') {
    const hit = cur.challenges.find((c) => c.slot === i);
    if (cur.slot === i) return `<div class="slot mine wide" data-focus="${i}">🎯<br>${esc(owner.name)}</div>`;
    if (hit) return `<div class="slot hit wide" data-focus="${i}">🔥 ${esc(byId(hit.playerId).name)}</div>`;
    const can = !imActive && me().tokens >= 1 && !cur.challenges.some((c) => c.playerId === S.you) && !cur.passes.includes(S.you);
    return can ? `<div class="slot hitbtn wide" data-act="hitster" data-slot="${i}">HITSTER!</div>` : '<div class="slot"></div>';
  }
  return '<div class="slot"></div>';
}

function statusText() {
  const a = byId(S.turnId), imActive = S.turnId === S.you, cur = S.current;
  if (S.phase === 'placing') return imActive ? 'À vous ! Écoutez, puis placez la carte dans votre ligne de temps.' : `${esc(a.name)} écoute et place la carte…`;
  if (S.phase === 'challenge') {
    const waiting = cur.pending.map((id) => esc(byId(id).name)).join(', ');
    const count = cur.deadline ? ` <span class="countdown" id="countdown">⏱</span>` : '';
    if (!cur.artistAnswered) return imActive ? `Carte placée. Choisissez l’artiste.${count}`
      : `${esc(a.name)} a placé sa carte. Criez HITSTER (1 jeton) ou passez !${count}`;
    const guessed = cur.myGuess ? ` 🎤 Votre réponse : <b>${esc(cur.myGuess)}</b>.` : '';
    if (!cur.pending.length) return `Tout le monde a décidé : la carte se retourne…`;
    if (imActive) return `Les autres peuvent encore miser.${count} En attente de : ${waiting}.${guessed}`;
    if (cur.pending.includes(S.you)) return `Ailleurs, selon vous ? Criez HITSTER (1 jeton) ou passez !${count}`;
    return `Vous avez décidé.${count} En attente de : ${waiting}.`;
  }
  if (S.phase === 'reveal') {
    const r = cur.result, c = cur.card;
    let res;
    if (r.type === 'kept') res = `<div class="result good">✅ ${esc(byId(r.by).name)} garde la carte.</div>`;
    else if (r.type === 'stolen') res = `<div class="result good">🔥 ${esc(byId(r.by).name)} vole la carte avec HITSTER !</div>`;
    else res = '<div class="result badr">❌ Mal placée : la carte est défaussée.</div>';
    const g = r.artist;
    if (g) {
      const who = esc(byId(S.turnId).name);
      if (g.correct) res += `<div class="result good">🎤 ${who} a trouvé l’artiste !${g.rewarded ? ' <b>+1 🪙</b>' : ' (jetons déjà au maximum)'}</div>`;
      else res += `<div class="result badr">🎤 ${who} a répondu « ${esc(g.guess)} » : raté.</div>`;
    }
    return `<div class="reveal">
      ${c.cover ? `<img class="reveal-cover" src="${esc(c.cover)}" alt="Pochette de ${esc(c.title)}">` : ''}
      <div class="reveal-info">
        <div class="reveal-year">${c.year}</div>
        <div class="reveal-title">${esc(c.title)}</div>
        <div class="reveal-artist">${esc(c.artist)}</div>
        ${res}
      </div></div>`;
  }
  return '';
}

function actionsHtml() {
  const imActive = S.turnId === S.you, isHost = S.hostId === S.you, m = me(), btn = [], host = [];
  if (S.phase === 'placing' && imActive) btn.push(`<button class="ghost" data-act="skip" ${m.tokens < 1 ? 'disabled' : ''}>Passer le titre 🪙</button>`);
  if (S.phase === 'challenge' && !imActive && S.current.pending.includes(S.you)) btn.push('<button class="gold" data-act="passBet">Passer (ne pas miser)</button>');
  if (S.phase === 'challenge' && isHost) host.push('<button class="ghost small" data-act="reveal">Forcer la révélation</button>');
  if (S.phase === 'reveal') {
    if (imActive || isHost) btn.push('<button data-act="next">Tour suivant <span id="nextcount"></span></button>');
    else btn.push('<span class="muted">Tour suivant <span id="nextcount"></span></span>');
  }
  if (['placing', 'challenge', 'reveal'].includes(S.phase) && !(imActive && S.phase === 'challenge'))
    btn.push(`<button class="ghost" data-act="buy" ${m.tokens < S.rules.buyCost ? 'disabled' : ''}>Acheter une carte ${'🪙'.repeat(S.rules.buyCost)}</button>`);
  if (isHost && ['placing', 'challenge'].includes(S.phase) && !imActive) host.push('<button class="ghost small" data-act="skipTurn">Passer le tour du joueur</button>');
  return `<div class="act-main">${btn.join('')}</div>` + (host.length ? `<div class="act-host">👑 ${host.join('')}</div>` : '');
}

function renderGame() {
  const m = me(), active = byId(S.turnId);
  if (S.phase === 'over') return renderOver();
  const showId = viewId && byId(viewId) ? viewId : S.you;
  const mystery = S.phase === 'placing' || S.phase === 'challenge';
  const scrolls = [...document.querySelectorAll('.timeline')].map((t) => t.scrollLeft); // conserve le défilement horizontal
  $app.innerHTML = `
    <div class="topbar">
      <div><b>HITSTER</b> <span class="badge">${S.code} · 🃏 pioche ${S.deckLeft}</span></div>
      <button class="ghost small" data-act="sound" title="${playHere ? 'Son activé ici' : 'Activer le son ici'}">${playHere ? '🔊' : '🔇'}</button>
    </div>
    <div class="players">${S.players.map((p) =>
      `<div class="chip ${p.id === S.turnId ? 'active' : ''} ${p.connected ? '' : 'off'}"><b>${esc(p.name)}</b>${chipStatus(p)}<span>🪙 ${p.tokens}</span><span>🃏 ${p.timeline.length}/${S.rules.win}</span></div>`).join('')}</div>
    <div class="panel">
      <div class="status">${statusText()}</div>
      ${mystery ? `<div class="mystery"><div class="disc" id="disc"></div>
        <div class="grow"><div class="bar"><i id="prog"></i></div>
        <button class="ghost small" data-act="replay">↻ Réécouter</button></div></div>` : ''}
      <div class="actions">${actionsHtml()}</div>
      <h2 class="tl-title">Ligne de temps de <b>${esc(active.name)}</b>${active.id === S.you ? ' <span class="you">(vous)</span>' : ''}</h2>
      ${timelineHtml(active, { board: true })}
    </div>
    <details class="panel others" ${viewOpen ? 'open' : ''}>
      <summary>Voir les lignes de temps</summary>
      <div class="tabs">${S.players.map((p) =>
        `<button class="small ${p.id === showId ? '' : 'ghost'}" data-act="view" data-id="${p.id}">${esc(p.id === S.you ? 'Moi' : p.name)}</button>`).join('')}</div>
      ${timelineHtml(byId(showId), { mini: true })}
    </details>
    <div class="center"><button class="ghost small" data-act="leave">Quitter la partie</button></div>
    ${artistModal()}`;
  document.querySelectorAll('.timeline').forEach((t, i) => { t.scrollLeft = scrolls[i] || 0; });
  const hit = document.querySelector('.timeline .card.ok');
  if (S.phase === 'reveal' && hit && lastRevealSeq !== S.current.seq) { // montre la carte gagnée une seule fois
    lastRevealSeq = S.current.seq;
    hit.scrollIntoView({ inline: 'center', block: 'nearest' });
  }
  focusBets();
  const det = document.querySelector('details.others');
  if (det) det.addEventListener('toggle', () => { viewOpen = det.open; });
  const p = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
  const bar = document.getElementById('prog'), disc = document.getElementById('disc');
  if (bar) bar.style.width = p + '%';
  if (disc) disc.style.setProperty('--p', p + '%');
}

// Centre la ligne de temps du joueur actif sur le dernier emplacement qui vient d'être choisi (carte placée ou mise d'un autre joueur)
function focusBets() {
  const cur = S.current;
  if (S.phase !== 'challenge' || !cur) { seenBets = -1; return; }
  const n = cur.challenges.length + (cur.slot !== null ? 1 : 0);
  const key = cur.seq + ':' + n;
  if (key === seenBets) return;
  seenBets = key;
  const slot = cur.challenges.length ? cur.challenges[cur.challenges.length - 1].slot : cur.slot;
  const el = document.querySelector(`.timeline [data-focus="${slot}"]`);
  if (el) el.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
}
// Icône d'état pendant la phase de mise
function chipStatus(p) {
  const cur = S.current;
  if (S.phase !== 'challenge' || !cur) return '';
  if (p.id === S.turnId) return cur.artistAnswered ? '<span title="a répondu">✅</span>' : '<span title="choisit l’artiste">⏳</span>';
  if (cur.challenges.some((c) => c.playerId === p.id)) return '<span title="a misé">🔥</span>';
  if (cur.passes.includes(p.id)) return '<span title="a passé">⏭️</span>';
  return cur.pending.includes(p.id) || !cur.artistAnswered ? '<span title="en attente">⏳</span>' : '';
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
  const secs = (t) => Math.max(0, Math.ceil((t + (S.current.skew || 0) - Date.now()) / 1000));
  const el = document.getElementById('countdown');
  if (el && S.current.deadline) el.textContent = `⏱ ${secs(S.current.deadline)} s`;
  const nx = document.getElementById('nextcount');
  if (nx && S.current.nextAt) nx.textContent = `(${secs(S.current.nextAt)} s)`;
}, 250);

// Fenêtre « Quel est l'artiste ? » : s'ouvre pour le joueur actif juste après le placement de sa carte
function artistModal() {
  const cur = S.current;
  if (S.phase !== 'challenge' || S.turnId !== S.you || !cur || !cur.artistOptions) return '';
  if (cur.artistAnswered) return '';
  const full = me().tokens >= S.rules.maxTokens;
  return `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="artist-title">
    <div class="modal-box">
      <h2 id="artist-title">🎤 Quel est l’artiste ?</h2>
      <p class="muted">${full ? 'Vos jetons sont au maximum : la bonne réponse ne rapportera rien.' : 'Bonne réponse : +1 🪙, même si la carte est mal placée.'}</p>
      <div class="artist-grid">${cur.artistOptions.map((a, i) =>
        `<button class="artist-choice" data-act="guessArtist" data-i="${i}">${esc(a)}</button>`).join('')}</div>
      <button class="ghost" data-act="dismissArtist">Je ne sais pas</button>
    </div></div>`;
}

function renderOver() {
  const w = byId(S.winnerId);
  const sorted = [...S.players].sort((a, b) => b.timeline.length - a.timeline.length);
  $app.innerHTML = `
    <div class="panel winner">🏆 <b>${esc(w ? w.name : '—')}</b> remporte la partie !</div>
    <div class="panel"><h2>Classement</h2>${sorted.map((p, i) => `<div>${i + 1}. <b>${esc(p.name)}</b> – ${p.timeline.length} cartes</div>`).join('')}</div>
    ${w ? `<div class="panel"><h2>Ligne de temps gagnante</h2>${timelineHtml(w, { mini: true })}</div>` : ''}
    <div class="row">${S.hostId === S.you ? '<button data-act="restart">Nouvelle partie</button>' : ''}<button class="ghost" data-act="leave">Quitter</button></div>`;
}

// ---------- Actions ----------
$app.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'create' || act === 'join') {
    form.name = document.getElementById('name').value.trim();
    const codeEl = document.getElementById('code');
    form.code = codeEl ? codeEl.value.trim().toUpperCase() : '';
    localStorage.setItem('hitsterName', form.name);
    if (act === 'create') { playHere = true; return send({ t: 'create', name: form.name }); }
    return send({ t: 'join', code: form.code, name: form.name });
  }
  switch (act) {
    case 'setPlaylist': return send({ t: 'setPlaylist', input: plInput });
    case 'place': case 'hitster': return send({ t: act, slot: +el.dataset.slot });
    case 'guessArtist': return send({ t: 'guessArtist', index: +el.dataset.i });
    case 'dismissArtist': return send({ t: 'passArtist' });
    case 'copyLink':
      return (navigator.clipboard ? navigator.clipboard.writeText(el.dataset.link) : Promise.reject())
        .then(() => toast('Lien copié !'), () => toast(el.dataset.link));
    case 'sound': return toggleSound();
    case 'replay': audio.currentTime = 0; return audio.play().catch(() => toast('Activez le son d’abord.'));
    case 'view': viewId = el.dataset.id; return render();
    case 'leave':
      send({ t: 'leave' }); sess = null; S = null; localStorage.removeItem('hitster'); audio.pause(); lastSeq = -1;
      return render();
    default: return send({ t: act });
  }
});

connect();
render();
