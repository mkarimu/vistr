// Vistr client — one page for PC browsers, Android (installed web app or Capacitor APK).
(() => {
  'use strict';

  const E = window.VistrEngine;
  const A_Z = 'abcdefghijklmnopqrstuvwxyz';
  // The letters on the drums: the current game's language (Spanish adds Ñ).
  const abc = () => S.match?.rules?.alphabet || E.LANGS[S.match?.lang || S.lang]?.alphabet || A_Z;
  // Some menu languages (Chinese, Hindi) translate the app's text but have no word list of
  // their own yet: gameplay quietly falls back to English for them. `glang` gives the real
  // language to play in; `S.lang` (and the picker) stays whatever the person chose to read.
  const glang = (l = S.lang) => E.LANGS[l] ? l : 'en';
  const isNative = !!window.Capacitor?.isNativePlatform?.();
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const app = $('#app');
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const saved = (k, v) => {
    try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (_) { return null; }
  };

  // A player is shown by username when they have one, else as "Player 12".
  const who = (code, name) => name ? name : t('Player {p}', { p: code });
  const whoCode = code => { const o = (S.match?.players || []).find(p => String(p.playerCode) === String(code)) || (S.players || []).find(p => String(p.playerCode) === String(code)); return who(code, o?.name); };

  const S = {
    // Server address: one set by hand on the "can't reach" screen, else the one built into
    // the app (config.js), else the address this page came from (PC browser).
    server: saved('vistr.serverOverride') || window.VISTR_SERVER || (isNative ? 'http://localhost:3000' : location.origin),
    token: saved('vistr.token') || (() => { try { return sessionStorage.getItem('vistr.token'); } catch (_) { return null; } })(),
    // Standalone (default): solo games on this device, no server needed.
    // Live: signed in to the server, visible to others, two-player games.
    mode: saved('vistr.mode') === 'live' ? 'live' : 'standalone',
    player: null,
    level: [4, 5, 6, 7].includes(Number(saved('vistr.level'))) ? Number(saved('vistr.level')) : 5,
    intensity: ['learner', 'intermediate', 'advanced'].includes(saved('vistr.intensity')) ? saved('vistr.intensity') : 'learner',
    // Language of the whole game: the words played (or, for a menu-only language, just the app's text).
    lang: (E.LANGS[saved('vistr.lang')] || (window.VISTR_I18N || {})[saved('vistr.lang')]) ? saved('vistr.lang')
      : (navigator.languages || [navigator.language || 'en']).map(l => String(l).slice(0, 2).toLowerCase())
          .find(l => E.LANGS[l] || (window.VISTR_I18N || {})[l]) || 'en',
    screen: null,
    classroom: null,     // { teacher, taught[], joined[] } from /api/classes/mine, once signed in live
    match: null,
    events: null,
    game: null,         // { current, draft[], changed, focus, locked, seq, chain[] }
    clockTimer: null,
    clockSkew: 0,
    inviteTimer: null,
  };

  // AbortSignal.timeout is missing on older Android WebViews, so build the timeout by hand.
  function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) return AbortSignal.timeout(ms);
    const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal;
  }

  // ───────────────────────── text in the player's language ─────────────────────────
  // English is written in the code; client/i18n.js has the other languages, keyed by
  // the English text. {name} parts are filled in. Anything missing stays English.
  const I18N = window.VISTR_I18N || {};
  const fill = (s, v) => (v ? String(s).replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m)) : String(s));
  function t(en, v) { const x = (I18N[S.lang] || {})[en]; return fill(x ?? en, v); }
  // Server messages arrive in English: exact matches first, then patterns like "Player {p} ...".
  const patterns = {};
  function tr(en) {
    const table = I18N[S.lang]; if (!table || !en) return en;
    if (table[en]) return table[en];
    if (!patterns[S.lang]) patterns[S.lang] = Object.keys(table).filter(k => k.includes('{')).map(k => {
      const names = [];
      const rx = new RegExp('^' + k.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{(\w+)\}/g, (_, n) => { names.push(n); return '(.+?)'; }) + '$');
      return { rx, names, out: table[k] };
    });
    for (const p of patterns[S.lang]) {
      const m = en.match(p.rx);
      if (m) return fill(p.out, Object.fromEntries(p.names.map((n, i) => [n, m[i + 1]])));
    }
    return en;
  }
  // Screens come from the HTML templates in English: translate their text and labels.
  const original = new WeakMap();
  function translateDom(root) {
    if (!root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.parentElement?.closest('script, style, [data-no-t]')) continue;
      if (!original.has(n)) original.set(n, n.nodeValue);
      const en = original.get(n), key = en.trim();
      if (!key || !/[A-Za-z]/.test(key)) continue;
      const x = t(key);
      n.nodeValue = x === key ? en : en.replace(key, x);
    }
    for (const el of root.querySelectorAll ? [root, ...root.querySelectorAll('[placeholder], [aria-label], [title], [alt]')] : []) {
      for (const at of ['placeholder', 'aria-label', 'title', 'alt']) {
        if (!el.hasAttribute || !el.hasAttribute(at)) continue;
        const k = `data-en-${at}`;
        if (!el.hasAttribute(k)) el.setAttribute(k, el.getAttribute(at));
        el.setAttribute(at, t(el.getAttribute(k)));
      }
    }
  }

  // ───────────────────────── API ─────────────────────────
  async function api(method, path, body) {
    const r = await fetch(S.server.replace(/\/$/, '') + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(S.token ? { Authorization: `Bearer ${S.token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401 && S.token) { sessionEnded(data.code === 'other-device' ? 'other-device' : ''); throw new Error(data.code === 'other-device' ? t('You signed in on another device, so this one was signed out.') : t('Your session ended. Sign in again.')); }
    if (!r.ok && !('outcome' in data)) {
      const err = new Error(data.error ? tr(data.error) : t('The server answered {n}.', { n: r.status }));
      err.status = r.status; throw err;
    }
    return data;
  }

  // ───────────────────────── standalone games (on this device) ─────────────────────────
  const Local = {
    data: {}, timer: null,
    // Word lists per language: English in words/, others in words/<lang>/.
    D(lang) { return (this.data[lang] = this.data[lang] || { words: {}, starts: {}, common: {}, easy: {}, pools: {}, blocked: null }); },
    async load(L, lang = S.lang) {
      lang = glang(lang);
      const d = this.D(lang);
      if (d.words[L]) return;
      const base = lang === 'en' ? 'words/' : `words/${lang}/`;
      const get = f => fetch(base + f).then(r => { if (!r.ok) throw new Error(t('Could not load the word list.')); return r.text(); });
      const opt = f => get(f).catch(() => '');   // optional lists
      const [w, st, common, easy, blocked] = await Promise.all([get(`words_${L}.txt`), get(`start_${L}.txt`), opt(`common_${L}.txt`), opt(`easy_${L}.txt`), d.blocked ? null : opt('blocked.txt')]);
      const lines = t => t.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
      const set = new Set(lines(w));
      set.alphabet = E.LANGS[lang].alphabet;
      d.words[L] = set;
      d.starts[L] = lines(st);
      d.common[L] = common ? new Set(lines(common)) : null;
      d.easy[L] = easy ? new Set(lines(easy)) : null;
      if (blocked !== null) d.blocked = new Set(lines(blocked || ''));
    },
    opts(L, intensity, lang) { const d = this.D(lang); return { blocked: d.blocked, common: d.common[L], easy: d.easy[L], intensity }; },
    pick(L, intensity, lang) {
      const d = this.D(lang), key = `${L}:${intensity}`;
      if (!d.pools[key]) d.pools[key] = E.poolFor(d.starts[L], this.opts(L, intensity, lang), d.words[L]);
      return E.pickStart(d.words[L], d.pools[key], this.opts(L, intensity, lang));
    },
    hint(m) {
      if (m.status !== 'playing') return { error: t('The round is not running.') };
      return E.hint(m.state, this.D(m.lang).words[m.level], this.opts(m.level, m.intensity, m.lang));
    },
    skip(m) {
      if (m.status !== 'playing' || Date.now() > m.endsAt) return { error: t('Time is up.') };
      return E.applySkip(m.state, () => this.pick(m.level, m.intensity, m.lang));
    },
    newMatch(L, intensity, lang = S.lang) {
      lang = glang(lang);
      return { local: true, id: 'local', level: L, intensity, lang, mode: 'single', status: 'pending', rules: E.publicRules(undefined, intensity, lang),
        players: [{ me: true, playerCode: 'You', ready: false, online: true, score: 0 }] };
    },
    start(m) {
      const st = this.pick(m.level, m.intensity, m.lang);
      m.state = E.newPlayer(st, m.intensity, m.lang);
      m.startWord = st.word; m.status = 'playing';
      m.serverNow = Date.now(); m.endsAt = Date.now() + E.RULES.round * 1000;
      m.players[0] = { ...m.players[0], ready: true, jackpotsFound: 0, jackpotsTotal: st.jackpots.length, streak: 0, skipsLeft: E.RULES.maxSkips, hintsLeft: E.status(m.state).hintsLeft };
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.finish(m, 'time'), E.RULES.round * 1000);
    },
    submit(m, word) {
      if (m.status !== 'playing' || Date.now() > m.endsAt) return { error: t('Time is up.') };
      return E.applyMove(m.state, word, this.D(m.lang).words[m.level], () => this.pick(m.level, m.intensity, m.lang));
    },
    finish(m, reason) {
      if (m.status === 'over') return;
      clearTimeout(this.timer);
      m.status = 'over';
      const p = m.state;
      m.players[0].score = p.score;
      const top = this.topTen(m.level, m.intensity, m.lang);
      top.push({ score: p.score, finishedAt: Date.now(), chain: [m.startWord, ...p.chain.filter(c => c.valid).map(c => c.word)] });
      top.sort((a, b) => b.score - a.score || a.finishedAt - b.finishedAt);
      saved(this.topKey(m.level, m.intensity, m.lang), JSON.stringify(top.slice(0, 10)));
      Plays.add();
      if (S.match === m) { showResults({ reason, local: true, match: m, topTen: this.topTen(m.level, m.intensity, m.lang), board: [] }); Ads.afterRound(); }
    },
    topKey(L, intensity, lang = 'en') { return lang === 'en' ? `vistr.top.${L}.${intensity}` : `vistr.top.${lang}.${L}.${intensity}`; },
    topTen(L, intensity, lang = 'en') {
      // Scores saved before intensities existed count as Intermediate (English).
      const key = saved(this.topKey(L, intensity, lang)) ?? (lang === 'en' && intensity === 'intermediate' ? saved(`vistr.top.${L}`) : null);
      try { return JSON.parse(key || '[]'); } catch (_) { return []; }
    },
  };

  async function startSolo(level, assignment) {
    if (S.mode === 'live') {
      const r = await api('POST', '/api/match/single', { level, intensity: S.intensity, lang: glang(), ...(assignment ? { classId: assignment.classId, groupId: assignment.groupId } : {}) });
      S.match = r.match;
    } else {
      await Local.load(level, S.lang);
      S.match = Local.newMatch(level, S.intensity, S.lang);
    }
    showReady();
  }

  // Status badge + Offline/Online buttons on the home screen.
  function setNet(state) {
    const pill = $('#appbar .net-pill');
    if (pill) {
      pill.dataset.net = state === 'waking' ? 'connecting' : state;
      $('[data-net-text]', pill).textContent = t({ online: 'Online', offline: 'Offline', connecting: 'Connecting…', waking: 'Waking server…' }[state]);
      if (pill.tagName === 'BUTTON') {
        pill.disabled = state === 'connecting' || state === 'waking';
        pill.title = t(state === 'online' ? 'Tap to go offline' : 'Tap to go online');
      }
    }
    const go = $('[data-action=go-online]');
    if (go) {
      const id = S.player?.code || saved('vistr.lastId');
      const busy = state === 'connecting' || state === 'waking';
      go.classList.toggle('connecting', busy);
      go.disabled = busy;
      $('[data-go-title]', go).textContent = state === 'waking' ? t('Waking up the server…') : busy ? t('Connecting…') : id ? t('Go online as Player {p}', { p: id }) : t('Go online');
    }
    $('.together')?.classList.toggle('is-live', state === 'online');
  }

  // A hosted server on a free plan sleeps when nobody plays and takes up to a
  // minute to wake. Keep knocking for a while before calling it unreachable.
  // (A PC on the home Wi-Fi never sleeps, so it isn't waited for.)
  const hostedServer = () => /^https:\/\//.test(S.server || '');
  async function wakeServer() {
    if (!hostedServer() || navigator.onLine === false) return false;
    setNet('waking');
    const until = Date.now() + 90_000;
    while (Date.now() < until) {
      if (await reachable(S.server, 15_000).catch(() => false)) return true;
      await new Promise(r => setTimeout(r, 3000));
    }
    return false;
  }

  // ───────────────────────── switching Offline ⇄ Online ─────────────────────────
  // background: started by the app itself while the player may be busy; never
  // pulls them out of a game.
  async function goLive(opts = {}) {
    setNet('connecting');
    const started = Date.now();
    let ok = await reachable(S.server).catch(() => false);
    const wait = 700 - (Date.now() - started);          // let "Connecting…" show briefly
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    if (!ok && hostedServer()) {
      if (!opts.background) toast(t('Waking up the game server. After a quiet spell this takes up to a minute.'));
      ok = await wakeServer();
    }
    if (opts.background && S.screen !== 'home') {
      setNet('offline');
      if (ok) toast(t('The game server is ready. Tap Go online to play with others.'));
      return false;
    }
    if (!ok) {
      setNet('offline');
      toast(t("Can't reach the game server right now. You're still offline."));
      return false;
    }
    S.mode = 'live'; saved('vistr.mode', 'live');
    Ads.refresh(true);
    if (!S.token && !(await signInWithKnownId())) { showSignIn(); return true; }
    try {
      const r = await api('GET', '/api/me');
      S.player = r.player;
    } catch (e) {
      if (!S.token) return true; // session ended → sign-in screen is showing
      S.mode = 'standalone'; saved('vistr.mode', 'standalone');
      setNet('offline');
      toast(e.message); return false;
    }
    await becomeAvailable();
    connectEvents();
    goMain(t("You're online as Player {p}.", { p: S.player.code }));
    return true;
  }
  // The app remembers this device's Player ID. Use it to go online without asking
  // for anything; the email page appears only when the ID isn't known (any more).
  async function signInWithKnownId() {
    const id = saved('vistr.lastId'), em = saved('vistr.lastEmail');
    if (!id || !em || saved('vistr.signedOut')) return false;   // after Sign out, wait for the player to sign in; an ID alone is not enough
    try {
      const r = await api('POST', '/api/auth/id', { code: id, email: em });
      signedIn(r);
      return true;
    } catch (e) {
      // Only a server that says "no such player" makes the app forget the ID. A network
      // hiccup or "too many tries" never does: the ID is the player's for good.
      if (e.status === 404) saved('vistr.lastId', null);
      return false;
    }
  }

  async function becomeAvailable() {
    if (S.player && S.player.available === false) {
      const r = await api('POST', '/api/availability', { available: true }).catch(() => null);
      if (r) S.player.available = r.available;
    }
  }
  function goStandalone() {
    S.mode = 'standalone'; saved('vistr.mode', 'standalone');
    S.events?.close(); S.events = null;
    clearInterval(watchTimer);
    S.players = []; S.outgoing = null;
    showHome();
  }

  // Safety net for requests: the live connection can pause while the phone sleeps or
  // the app is in the background, so check with the server every few seconds too.
  let watchTimer = null;
  async function checkIn() {
    if (S.mode !== 'live' || !S.token) return;
    try {
      const r = await api('GET', `/api/players?lang=${glang()}`);
      S.players = r.players; S.lobby = r.lobby; S.playersSkew = r.serverNow - Date.now();
      if (r.incoming && !$('#request-dialog').open) showRequest(r.incoming);
      if (S.outgoing && !r.outgoing) S.outgoing = null;
      if (S.screen === 'home') renderPlayers();
      if (S.screen === 'game' && S.game?.duo) {
        const { match } = await api('GET', '/api/match');
        if (match && match.status === 'playing' && (match.myTurn !== S.game.myTurn || match.current !== S.game.current)) onBoard(match);
      }
    } catch (_) {}
  }
  function watch() {
    clearInterval(watchTimer);
    watchTimer = setInterval(checkIn, 5000);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || S.mode !== 'live' || !S.token) return;
    if (!S.events || S.events.readyState === 2) connectEvents();   // 2 = closed
    checkIn();
  });

  function connectEvents() {
    S.events?.close();
    watch();
    const es = new EventSource(`${S.server.replace(/\/$/, '')}/api/events?token=${encodeURIComponent(S.token)}&lang=${glang()}${isNative ? '&app=android' : ''}`);
    S.events = es;
    const on = (type, fn) => es.addEventListener(type, e => fn(JSON.parse(e.data)));
    on('players', d => {
      S.players = d.players; S.lobby = d.lobby; S.playersSkew = d.serverNow - Date.now();
      if (S.screen === 'home') renderPlayers();
    });
    window.VistrChat?.attach(es, { api, toast, t });   // player chat (client/chat.js)
    on('champion', d => toast(t('Weekly Champions: you finished #{r} last week! +{c} credits', { r: d.rank, c: d.credits })));
    on('signed-out-elsewhere', () => sessionEnded('other-device'));
    on('request', showRequest);
    on('request-ended', onRequestEnded);
    on('match', m => { S.match = m; if (m.status === 'pending') showReady(); else if (S.screen === 'game') { renderOpponent(); onBoard(m); setAssignmentPausedUI(!!m.assignmentPaused); } });
    on('board', onBoard);
    on('match-start', m => { S.match = m; startGame(m); });
    on('opponent', d => {
      if (!S.match) return;
      const opp = S.match.players.find(p => !p.me);
      if (opp) Object.assign(opp, { score: d.score, current: d.current, moves: d.moves });
      renderOpponent();
    });
    // The teacher paused/resumed the Blackboard assignment this round belongs to - freeze (or
    // unfreeze) the game screen right now, not just on the next move attempt.
    const onAssignmentPause = on_ => d => {
      if (S.match?.assignment?.classId === d.classId && S.match?.assignment?.groupId === d.groupId) {
        S.match.assignmentPaused = on_;
        if (S.screen === 'game') setAssignmentPausedUI(on_);
      }
    };
    on('assignment-paused', onAssignmentPause(true));
    on('assignment-resumed', onAssignmentPause(false));
    on('match-over', d => {
      if (d.reason === 'switched') { // solo game closed to start a two-player game
        const me = d.match.players.find(p => p.me);
        S.match = null; S.game = null;
        toast(t('Solo game saved with {n} points.', { n: me ? me.score : 0 }));
        return; // the two-player game's Start screen follows right away
      }
      showResults(d); Ads.afterRound();
    });
  }


  // ───────────────────────── ads ─────────────────────────
  // Permanent banner at the bottom of every screen, plus a short card between rounds.
  // What runs is set on the server in server/data/ads.json.
  // Shown when the app has never reached the server (for example, standalone and offline).
  const BUILT_IN_ADS = {
    rules: { bannerRotateSeconds: 30, interstitialEveryRounds: 2, interstitialMinSeconds: 180, skipAfterSeconds: 5 },
    banners: [
      { id: 'house-live', title: 'Play a friend head to head', text: 'Tap Go online on the home screen', cta: '', url: '', bg: '#45c8f5', fg: '#2a1450', weight: 1 },
      { id: 'house-jackpot', title: '5 jackpot words hide in every round', text: 'Each one is worth +10. Can you find them all?', cta: '', url: '', bg: '#ffd23f', fg: '#2a1450', weight: 1 },
    ],
    interstitials: [
      { id: 'house-tip', title: 'Pro tip', text: 'Stuck? Try rolling a vowel. Swapping A, E, I, O or U opens up the most new words.', cta: '', url: '', bg: '#a8e44a', fg: '#2a1450', weight: 1 },
    ],
  };

  // Google AdMob in the Android app: a real banner and a full-screen ad between rounds.
  // Falls back to the house ads above if the plugin isn't there or an ad fails.
  const NativeAds = {
    on: false, bannerOn: false, interstitialReady: false, loadedAt: 0,
    plugin() {
      const C = window.Capacitor;
      if (!C || !isNative) return null;
      return C.Plugins?.AdMob || (C.registerPlugin ? C.registerPlugin('AdMob') : null);
    },
    async init() {
      const cfg = window.VISTR_ADMOB, A = this.plugin();
      if (!cfg?.enabled || !A) return false;
      try {
        await A.initialize({
          initializeForTesting: !!cfg.testing,
          tagForChildDirectedTreatment: !!cfg.childDirected,
          tagForUnderAgeOfConsent: !!cfg.underAgeOfConsent,
          maxAdContentRating: cfg.maxAdContentRating || 'Teen',
        });
        try { // privacy consent form where the law needs one (EU/UK)
          const info = await A.requestConsentInfo({ tagForUnderAgeOfConsent: !!cfg.underAgeOfConsent });
          if (info?.isConsentFormAvailable && info.status === 'REQUIRED') await A.showConsentForm();
          // Where consent is needed, Google requires a way to change it later: the menu shows one.
          this.privacyChoices = info?.privacyOptionsRequirementStatus === 'REQUIRED';
        } catch (_) {}
        if (cfg.banner) {   // no banner unit yet: the house banner keeps the bottom strip
          await A.showBanner({ adId: cfg.banner, adSize: 'ADAPTIVE_BANNER', position: 'BOTTOM_CENTER', margin: 0, isTesting: !!cfg.testing })
            .then(() => { this.bannerOn = true; document.body.classList.add('native-ads'); })
            .catch(() => {});
        }
        this.on = !!cfg.interstitial;
        if (this.on) {
          this.prepare();
          // A loaded interstitial expires after an hour, so load a fresh one hourly.
          setInterval(() => { if (Date.now() - this.loadedAt > 55 * 60_000) this.prepare(); }, 10 * 60_000);
        }
        return this.on || this.bannerOn;
      } catch (e) {
        console.warn('AdMob unavailable, using house ads:', e?.message || e);
        return false;
      }
    },
    prepare() {
      const cfg = window.VISTR_ADMOB, A = this.plugin();
      this.interstitialReady = false;
      A.prepareInterstitial({ adId: cfg.interstitial, isTesting: !!cfg.testing })
        .then(() => { this.interstitialReady = true; this.loadedAt = Date.now(); }).catch(() => {});
    },
    async showInterstitial() {
      if (!this.on || !this.interstitialReady) return false;
      if (Date.now() - this.loadedAt > 55 * 60_000) { this.prepare(); return false; }   // expired
      try { await this.plugin().showInterstitial(); } catch (_) { return false; }
      this.prepare();
      return true;
    },
  };

  const Ads = {
    data: null, current: null, timer: null,
    async load() {
      try {
        const r = await fetch(S.server.replace(/\/$/, '') + '/api/ads', { signal: timeoutSignal(5000) });
        if (r.ok) { this.data = await r.json(); saved('vistr.ads', JSON.stringify(this.data)); }
      } catch (_) { /* offline: use the last ads seen, or the built-in ones */ }
      if (!this.data) { try { this.data = JSON.parse(saved('vistr.ads')); } catch (_) {} }
      if (!this.data) this.data = BUILT_IN_ADS;
      this.showBanner();
      clearInterval(this.timer);
      const every = Math.max(10, Number(this.data?.rules?.bannerRotateSeconds) || 30);
      this.timer = setInterval(() => { this.showBanner(); }, every * 1000);
      if (!this.refreshing) { this.refreshing = true; setTimeout(() => this.refresh(), 60_000); }
    },
    async refresh(once) { // pick up edits to ads.json without restarting the app
      try {
        const r = await fetch(S.server.replace(/\/$/, '') + '/api/ads');
        if (r.ok) { this.data = await r.json(); saved('vistr.ads', JSON.stringify(this.data)); if (once) this.showBanner(); }
      } catch (_) {}
      if (!once) setTimeout(() => this.refresh(), 60_000);
    },
    pick(list, avoid) {
      const pool = (list || []).filter(a => a.weight > 0 && (list.length < 2 || a.id !== avoid));
      const total = pool.reduce((t, a) => t + a.weight, 0);
      let r = Math.random() * total;
      for (const a of pool) { r -= a.weight; if (r <= 0) return a; }
      return pool[0] || null;
    },
    imageUrl(a) {
      if (!a.image) return '';
      return /^https?:/i.test(a.image) ? a.image : `${S.server.replace(/\/$/, '')}/ad-images/${encodeURIComponent(a.image)}`;
    },
    colours(el, a) {
      el.style.setProperty('--ad-bg', a.bg || 'transparent');
      el.style.setProperty('--ad-bg-solid', a.bg || 'var(--ink)');
      el.style.setProperty('--ad-fg', a.fg || 'var(--cream)');
    },
    event(id, type) {
      fetch(S.server.replace(/\/$/, '') + '/api/ads/event', {
        method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, type }),
      }).catch(() => {});
    },
    open(a) {
      if (!a.url) return;
      this.event(a.id, 'click');
      // In the Android app, leaving the page hands the link to the phone's browser or mail app.
      if (isNative) location.href = a.url; else window.open(a.url, '_blank', 'noopener');
    },
    showBanner() {
      const slot = $('#ad-banner');
      if (NativeAds.bannerOn) { slot.innerHTML = ''; return; }   // AdMob draws its own banner here
      const a = this.pick(this.data?.banners, this.current?.id);
      if (!a) { slot.innerHTML = ''; slot.style.removeProperty('--ad-bg'); return; }
      this.current = a;
      const img = this.imageUrl(a);
      const inner = `${img ? `<img src="${esc(img)}" alt="">` : ''}
        <span class="ad-text"><b>${esc(t(a.title))}</b>${a.text ? `<small>${esc(t(a.text))}</small>` : ''}</span>
        ${a.cta && a.url ? `<span class="ad-cta">${esc(t(a.cta))}</span>` : ''}<span class="ad-tag">${t('Ad')}</span>`;
      slot.innerHTML = a.url ? `<a href="${esc(a.url)}" rel="noopener sponsored">${inner}</a>` : `<div class="ad-body">${inner}</div>`;
      this.colours(slot, a);
      const link = $('a', slot);
      if (link) link.onclick = e => { e.preventDefault(); this.open(a); };
      this.event(a.id, 'view');
    },
    // Called after each finished round; shows a card every few rounds, never during play.
    afterRound() {
      const rules = this.data?.rules || {};
      const rounds = Number(saved('vistr.rounds') || 0) + 1;
      saved('vistr.rounds', rounds);
      const every = Math.max(1, Number(rules.interstitialEveryRounds) || 2);
      const gap = (Number(rules.interstitialMinSeconds) || 180) * 1000;
      const last = Number(saved('vistr.lastInterstitial') || 0);
      if (rounds % every !== 0 || Date.now() - last < gap) return;
      saved('vistr.lastInterstitial', Date.now());
      NativeAds.showInterstitial().then(shown => {
        if (shown) return;
        const a = this.pick(this.data?.interstitials);
        if (a) this.showInterstitial(a, Math.max(0, Number(rules.skipAfterSeconds) || 5));
      });
    },
    showInterstitial(a, wait) {
      const dlg = $('#ad-interstitial');
      const card = $('.ad-card', dlg);
      this.colours(card, a);
      translateDom(dlg);
      $('[data-title]', dlg).textContent = t(a.title);
      $('[data-text]', dlg).textContent = t(a.text);
      const img = $('[data-img]', dlg); const src = this.imageUrl(a);
      img.hidden = !src; if (src) img.src = src;
      const cta = $('[data-cta]', dlg);
      cta.hidden = !(a.url && a.cta); cta.textContent = a.cta; cta.href = a.url || '#';
      cta.onclick = e => { e.preventDefault(); this.open(a); };
      const skip = $('[data-skip]', dlg);
      let left = wait;
      const tick = () => {
        skip.disabled = left > 0;
        skip.textContent = left > 0 ? t('Close in {n}', { n: left }) : t('Close');
        if (left-- > 0) dlg._t = setTimeout(tick, 1000);
      };
      clearTimeout(dlg._t); tick();
      skip.onclick = () => { if (!skip.disabled) dlg.close(); };
      $('[data-x]', dlg).onclick = () => dlg.close();   // × closes right away, no waiting
      dlg.onclose = () => clearTimeout(dlg._t);
      dlg.oncancel = null;
      dlg.showModal();
      this.event(a.id, 'view');
    },
  };

  // ───────────────────────── screens ─────────────────────────
  function mount(id, name) {
    S.screen = name;
    $('#reader')?.close();
    clearInterval(S.clockTimer);
    app.replaceChildren($(`#t-${id}`).content.cloneNode(true));
    translateDom(app);
    $$('[data-native-only]').forEach(el => { el.hidden = !isNative; });
    $$('[data-web-only]').forEach(el => { el.hidden = isNative; });
    $$('[data-live-only]').forEach(el => { el.hidden = S.mode !== 'live'; });
    $$('[data-standalone-only]').forEach(el => { el.hidden = S.mode === 'live'; });
    setNet(S.mode === 'live' ? 'online' : 'offline');
    $$('[data-code]').forEach(el => { el.textContent = S.player?.code || ''; });
    $$('[data-level]', app).forEach(el => { if (!el.classList.contains('level')) el.textContent = S.level; });
    const first = $('input, .btn.primary', app);
    if (first && matchMedia('(hover: hover)').matches) first.focus();
  }
  function setError(msg) { const el = $('[data-error]', app); if (el) el.textContent = msg || ''; }
  async function guard(fn) { try { setError(''); await fn(); } catch (e) { setError(e.message); } }

  // Shown only when the server can't be reached. Normally the address is built into the app.
  function showServer(message) {
    mount('server', 'server');
    $('[data-message]').textContent = message || t("Can't reach the game server at {s}. Check that it is running and that this device is on the same network.", { s: S.server });
    const f = $('[data-form=server]');
    f.url.value = S.server || '';
    f.onsubmit = e => {
      e.preventDefault();
      guard(async () => {
        const url = f.url.value.trim().replace(/\/$/, '');
        if (!(await reachable(url))) throw new Error(t('No Vistr server answered at {s}.', { s: url }));
        S.server = url; saved('vistr.serverOverride', url);
        boot();
      });
    };
    app.onclick = e => {
      const a = e.target.closest('[data-action]')?.dataset.action;
      if (a === 'retry') boot();
      if (a === 'standalone') goStandalone();
    };
  }

  async function reachable(url, ms = 5000) {
    const r = await fetch(url.replace(/\/$/, '') + '/api/me', { signal: timeoutSignal(ms) }).catch(() => null);
    if (!r) return false;
    const body = await r.json().catch(() => null);
    return body !== null && (r.status === 401 || r.ok); // a Vistr server answers JSON
  }

  // remember = false: signed in only until the browser closes, and this device does not keep the Player ID.
  function signedIn(r, remember = true) {
    S.token = r.token;
    try { sessionStorage.removeItem('vistr.token'); if (!remember) sessionStorage.setItem('vistr.token', r.token); } catch (_) {}
    saved('vistr.token', remember ? r.token : null);
    S.player = r.player; saved('vistr.lastId', remember ? r.player.code : null); saved('vistr.signedOut', null);
    if (remember && r.player.email && !/@(users|bots)\.memoryq\.com$/i.test(r.player.email)) saved('vistr.lastEmail', r.player.email);   // this device may sign in with ID + email again
    S.mode = 'live'; saved('vistr.mode', 'live');
    S.record = null;
    becomeAvailable();
    connectEvents();
  }

  function showSignIn() {
    mount('signin', 'signin');
    const fi = $('[data-form=id]'), fe = $('[data-form=email]');
    const last = saved('vistr.lastId');
    if (last) {   // the ID stays on this device after Sign out: offer it first
      fi.code.value = last; $('[data-has-id]').open = true; fi.email.value = saved('vistr.lastEmail') || '';
      $('.signin-title').textContent = t('Welcome back, Player {p}', { p: last });
      const lead = $('.signin-title + .lead'); if (lead) lead.textContent = t('Type the email for this ID to go online. Your points and rating are waiting.');
      $('[data-has-email]').before($('[data-has-id]'));
    }
    const rem = () => $('[data-remember]')?.checked !== false;
    if (isNative) $('[data-memoryq-box]').hidden = true;   // Google needs memoryq.com in a browser; username + password work here
    // ---- one Memoryq account: sign in or make one right here (username + password; email optional) ----
    const af = $('[data-form=mq]');
    let mode = 'in', pending = null;
    const setMode = m => {
      mode = m; pending = null;
      $$('[data-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === m)));
      $$('[data-new-only]').forEach(x => { x.hidden = m !== 'new'; });
      $('[data-code-row]').hidden = true;
      af.username.disabled = false; af.password.disabled = false;
      af.password.autocomplete = m === 'new' ? 'new-password' : 'current-password';
      af.password.placeholder = m === 'new' ? t('8 characters or more') : t('Your password');
      $('[data-submit]').textContent = m === 'new' ? t('Create my account and play') : t('Sign in');
      $('[data-auth-note]').textContent = m === 'new' ? t('Username: 3 to 24 letters, numbers or _. Free, and the same account works on memoryq.com.')
        : t('One Memoryq account for all Vistr games, memoryq.com and the Memoryq app.');
      setError('');
    };
    $$('[data-tab]').forEach(b => { b.onclick = () => { setMode(b.dataset.tab); af.username.focus(); }; });
    const mqPost = async (path, body, token) => {
      const r = await fetch(MEMORYQ + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: new URLSearchParams(body).toString() }).catch(() => null);
      if (!r) throw new Error(t('Memoryq could not be reached. Check the internet and try again.'));
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ? cap(d.error) + '.' : t('Memoryq said no ({s}). Try again.', { s: r.status }));
      return d;
    };
    const cap = x => String(x).charAt(0).toUpperCase() + String(x).slice(1);
    // a Memoryq sign-in becomes this game's sign-in (the same player everywhere); the Memoryq one is not kept here
    const intoGame = async token => {
      const h = await mqPost('/api/auth/handoff', { app: 'vistr', return: location.origin + location.pathname, remember: rem() ? '1' : '0' }, token);
      fetch(MEMORYQ + '/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } }).catch(() => {});
      const r = await api('POST', '/api/auth/memoryq', { code: h.code });
      signedIn(r, r.remember !== false);
      if (r.isNew) showWelcome(true);
      else goMain(t("You're online as Player {p}.", { p: r.player.code }));
    };
    af.onsubmit = e => {
      e.preventDefault();
      guard(async () => {
        const u = af.username.value.trim(), pw = af.password.value;
        if (pending) {
          const code = af.code.value.trim();
          if (!code) throw new Error(t('Type the code from the email.'));
          const d = await mqPost('/api/register/verify', { username: pending, code, remember: rem() ? '1' : '0' });
          return intoGame(d.token);
        }
        if (!/^[A-Za-z0-9_]{3,24}$/.test(u)) throw new Error(t('Username: 3 to 24 letters, numbers or _ (no spaces).'));
        if (mode === 'new' && pw.length < 8) throw new Error(t('The password needs 8 characters or more.'));
        if (!pw) throw new Error(t('Type your password.'));
        if (mode === 'new') {
          const d = await mqPost('/api/register', { username: u, password: pw, email: af.email.value.trim(), app: 'vistr' });
          if (d.verify) {   // an email was given: Memoryq sends a code to confirm it
            pending = d.username;
            af.username.disabled = true; af.password.disabled = true;
            $('[data-code-row]').hidden = false; af.code.focus();
            $('[data-submit]').textContent = t('Confirm and play');
            $('[data-auth-note]').textContent = t('We sent a code to {e}. Type it above.', { e: d.email });
            return;
          }
          return intoGame(d.token);
        }
        const d = await mqPost('/api/login', { username: u, password: pw, remember: rem() ? '1' : '0' });
        return intoGame(d.token);
      });
    };
    fi.onsubmit = e => {
      e.preventDefault();
      guard(async () => { signedIn(await api('POST', '/api/auth/id', { code: fi.code.value.trim(), email: fi.email.value.trim(), remember: rem() ? 1 : 0 }), rem()); goMain(t("You're online as Player {p}.", { p: S.player.code })); });
    };
    fe.onsubmit = e => {
      e.preventDefault();
      guard(async () => {
        const r = await api('POST', '/api/auth/register', { email: fe.email.value.trim(), name: fe.name.value.trim(), remember: rem() ? 1 : 0, native: isNative ? 1 : 0 });
        signedIn(r, rem());
        if (r.isNew) showWelcome(true);            // new player: show their new ID
        else goMain(t("Welcome back, Player {p}. You're online.", { p: r.player.code }));
      });
    };
    app.onclick = e => {
      const a = e.target.closest('[data-action]')?.dataset.action;
      if (a === 'standalone') goStandalone();
      if (a === 'memoryq') location.href = memoryqLogin();
      if (a === 'pw-eye') {
        const eye = e.target.closest('[data-action=pw-eye]'), shown = af.password.type === 'text';
        af.password.type = shown ? 'password' : 'text'; eye.setAttribute('aria-pressed', String(!shown));
        eye.setAttribute('aria-label', shown ? t('Show the password') : t('Hide the password'));
      }
    };
  }
  // memoryq.com signs you in (Google or password) and sends you back here with a one-time code.
  const MEMORYQ = (window.VISTR_MEMORYQ || 'https://memoryq.com').replace(/\/$/, '');
  function memoryqLogin(link) {
    const back = location.origin + location.pathname + (link ? '?link=1' : '');
    return `${window.VISTR_MEMORYQ || 'https://memoryq.com'}/login?app=vistr&return=${encodeURIComponent(back)}`;
  }

  function showWelcome(isNew) {
    mount('welcome', 'welcome');
    $('[data-welcome]').textContent = t(isNew ? 'Welcome. Your Player ID is' : 'Welcome back. Your Player ID is');
    if (isNew) setTimeout(() => { const el = $('.big-id'); if (el) confetti(el); }, 150);
    app.onclick = e => { if (e.target.closest('[data-action]')?.dataset.action === 'continue') goMain(); };
  }

  // Home always means "where this player belongs": teachers land on Blackboard, everyone
  // else on the normal home screen. Used by every "go home" action (the top-bar Home button,
  // leaving or finishing a game, pausing, going online, signing in). The one deliberate
  // exception is Blackboard's own "Play Vistr" link, which sends a teacher to the normal
  // screen on purpose so they can play too - that still calls showHome() directly.
  async function goMain(toastMsg) {
    if (S.mode === 'live' && S.token) {
      try { const r = await api('GET', '/api/classes/mine'); S.classroom = r; if (r.teacher) { await Blackboard.show(); if (toastMsg) toast(toastMsg); return; } } catch (_) {}
    }
    showHome();
    if (toastMsg) toast(toastMsg);
  }
  function showHome() {
    mount('home', 'home');
    let wLen = null, wInt = null;   // the two scroll pickers (they drive the hidden buttons below)
    const pickIntensity = name => {
      S.intensity = name; saved('vistr.intensity', name); if (wInt) wInt.set(name);
      $$('[data-intensity]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.intensity === name)));
      $('[data-intensity-about]').textContent = t(E.INTENSITY[name].about);
      loadBoards($('[data-boards]'), S.level);
      renderPlayers();
    };
    $$('[data-intensity]').forEach(b => { b.onclick = () => pickIntensity(b.dataset.intensity); });
    const pick = L => {
      S.level = L; saved('vistr.level', L); if (wLen) wLen.set(L);
      $$('.level').forEach(b => b.setAttribute('aria-checked', String(Number(b.dataset.level) === L)));
      loadBoards($('[data-boards]'), L);
    };
    $$('.level').forEach(b => { b.onclick = () => { pick(Number(b.dataset.level)); renderPlayers(); }; });
    pick(S.level);
    pickIntensity(S.intensity);
    // Word length and Intensity as two small scroll wheels (swipe, or tap the arrows)
    const wheel = (box, items, choose) => {
      box.innerHTML = '<div class="wh-list" tabindex="0" role="listbox"></div><div class="wh-btns"><button type="button" class="wh-up" aria-label="Previous">\u25B2</button><button type="button" class="wh-dn" aria-label="Next">\u25BC</button></div>';
      const list = $('.wh-list', box); let idx = 0, lock = false, tm = 0;
      items.forEach(it => { const d = document.createElement('div'); d.className = 'wh-item'; d.dataset.c = it.c || ''; d.innerHTML = it.html; list.appendChild(d); });
      const go = (i, smooth) => { idx = Math.max(0, Math.min(items.length - 1, i)); lock = true; list.scrollTo({ top: idx * (list.clientHeight || 56), behavior: smooth ? 'smooth' : 'auto' }); clearTimeout(tm); tm = setTimeout(() => { lock = false; }, 400); };
      list.addEventListener('scroll', () => { if (lock) return; clearTimeout(tm); tm = setTimeout(() => { const i = Math.round(list.scrollTop / (list.clientHeight || 56)); if (i !== idx && items[i]) { idx = i; choose(items[i].value); } }, 120); });
      const step = d => { go(idx + d, true); choose(items[idx].value); };
      $('.wh-up', box).onclick = () => step(-1); $('.wh-dn', box).onclick = () => step(1);
      list.addEventListener('keydown', e => { if (e.key === 'ArrowUp') { e.preventDefault(); step(-1); } if (e.key === 'ArrowDown') { e.preventDefault(); step(1); } });
      return { set(v) { const i = items.findIndex(x => x.value === v); if (i >= 0) go(i, false); } };
    };
    wLen = wheel($('[data-wheel=len]'), [4, 5, 6, 7].map(n => ({ value: n, c: n, html: `<b>${n}</b> <span>${t('letters')}</span>` })), v => $(`.level[data-level="${v}"]`).click());
    wInt = wheel($('[data-wheel=int]'), [['learner', '\u2605', 'Learner'], ['intermediate', '\u2605\u2605', 'Intermediate'], ['advanced', '\u2605\u2605\u2605', 'Advanced']].map(([v, s, n]) => ({ value: v, c: 'i', html: `<i>${s}</i> <b>${t(n)}</b>` })), v => $(`[data-intensity="${v}"]`).click());
    wLen.set(S.level); wInt.set(S.intensity);
    Plays.show();
    Weekly.show();
    Daily.show();
    Paused.show();

    const live = S.mode === 'live';
    const goOffline = () => { goStandalone(); toast(t("You're offline. Solo games only.")); };
    const f = $('[data-form=request]');
    f.onsubmit = e => { e.preventDefault(); sendRequest(f.code.value); };

    app.onclick = e => {
      const btn = e.target.closest('[data-action]'); if (!btn) return;
      const a = btn.dataset.action;
      if (a === 'menu') Menu.open();
      if (a === 'page') Menu.page(btn.dataset.page);
      if (a === 'solo') guard(() => startSolo(S.level));
      if (a === 'resume') guard(() => Paused.resume());
      if (a === 'discard-paused') Paused.discard();
      if (a === 'go-online' && S.mode !== 'live') goLive();
      if (a === 'toggle-net') { if (S.mode === 'live') goOffline(); else goLive(); }
      if (a === 'request') sendRequest(btn.dataset.code);
      if (a === 'cancel-request') guard(async () => { await api('POST', '/api/request/cancel'); S.outgoing = null; renderPlayers(); });
      if (a === 'signout') guard(async () => { await api('POST', '/api/auth/signout').catch(() => {}); signedOut(); toast(t('Signed out. Your Player ID {p} is kept for next time.', { p: saved('vistr.lastId') })); });
      if (a === 'edit-name') { const nf = $('[data-form=name]'); nf.hidden = false; nf.name.value = S.record?.record?.name || ''; nf.name.focus(); }
      if (a === 'delete-id') { const df = $('[data-form=delete]'); df.hidden = false; btn.hidden = true; df.code.focus(); }
      if (a === 'keep-id') { const df = $('[data-form=delete]'); df.hidden = true; df.reset(); $('[data-action=delete-id]').hidden = false; }
      if (a === 'link-mq') location.href = memoryqLogin(true);
      if (a === 'play-assignment') guard(async () => {
        S.level = Number(btn.dataset.level); saved('vistr.level', S.level);
        S.intensity = btn.dataset.intensity; saved('vistr.intensity', S.intensity);
        if (btn.dataset.lang && E.LANGS[btn.dataset.lang]) {
          S.lang = btn.dataset.lang; saved('vistr.lang', S.lang);
          document.documentElement.lang = S.lang; document.documentElement.dir = E.LANGS[S.lang]?.rtl ? 'rtl' : 'ltr';
        }
        await startSolo(S.level, { classId: btn.dataset.class, groupId: btn.dataset.group });
      });
      if (a === 'my-results') guard(() => Classroom.showResults(btn.dataset.class, btn.dataset.group));
    };
    const jf = $('[data-form=join-class]'), rosterPick = $('[data-roster-pick]');
    const doJoin = (code, slotId) => guard(async () => {
      const r = await api('POST', '/api/class/join', { code, slotId });
      jf.reset(); if (rosterPick) rosterPick.hidden = true;
      toast(t('Joined {n}.', { n: r.name })); await Classroom.show();
    });
    if (jf) jf.onsubmit = e => {
      e.preventDefault();
      guard(async () => {
        const code = jf.code.value.trim();
        const ro = await api('GET', `/api/class/roster?code=${encodeURIComponent(code)}`).catch(() => ({ open: [] }));
        if (rosterPick && ro.open && ro.open.length) {
          rosterPick.hidden = false;
          rosterPick.innerHTML = `<p class="hint">${t('Pick your name:')}</p>`
            + ro.open.map(s => `<button class="btn" type="button" data-slot="${esc(s.id)}">${esc(s.name)}</button>`).join('')
            + `<button class="btn quiet" type="button" data-notme>${t("That's not me - join without a name")}</button>`;
          rosterPick.onclick = e2 => {
            const b = e2.target.closest('button'); if (!b) return;
            if (b.dataset.slot) doJoin(code, b.dataset.slot); else if ('notme' in b.dataset) doJoin(code);
          };
          return;
        }
        doJoin(code);
      });
    };
    const lc = $('[data-link-card]');   // a Player ID not yet linked to a Memoryq account: invite to link it
    if (lc) lc.hidden = !(live && S.player && S.player.mq === '' && !isNative);
    const nf = $('[data-form=name]');
    nf.onsubmit = e => {
      e.preventDefault();
      guard(async () => {
        const r = await api('POST', '/api/me/name', { name: nf.name.value });
        if (S.record?.record) S.record.record.name = r.name;
        nf.hidden = true; Record.render(S.record);
        toast(r.name ? t('Saved. Only you and Vistr see your name.') : t('Name removed.'));
      });
    };
    const df = $('[data-form=delete]');
    df.onsubmit = e => {
      e.preventDefault();
      guard(async () => {
        const r = await api('POST', '/api/account/delete', { code: df.code.value.trim() });
        forgetPlayer();
        toast(t('Player ID {p} is set aside to be removed. An admin deletes it for good; sign in again before then to keep it.', { p: r.deleted }));
      });
    };

    renderPlayers();
    if (!live) return;
    Record.show();
    Classroom.show();
    S.clockTimer = setInterval(renderClocks, 1000);
    api('GET', `/api/players?lang=${glang()}`).then(r => {
      S.players = r.players; S.lobby = r.lobby; S.playersSkew = r.serverNow - Date.now();
      S.outgoing = r.outgoing;
      if (r.incoming && !$('#request-dialog').open) showRequest(r.incoming);
      if (S.screen === 'home') renderPlayers();
    }).catch(() => {});
  }

  // ── Play with someone: live list of available players ──
  function renderPlayers() {
    const ul = $('[data-players]'); if (!ul || S.screen !== 'home') return;
    if (S.mode !== 'live') {
      return;
    }
    $('[data-avail-hint]').textContent = t('Others can see you and send you a request, even while you play solo. To hide, tap ONLINE at the top.');
    renderLobby();
    const out = $('[data-outgoing]');
    out.hidden = !S.outgoing;
    if (S.outgoing) $('[data-outgoing-text]').textContent = t('Request sent to {p} for {n} letters, {i}. Waiting for them…', { p: whoCode(S.outgoing.to), n: S.outgoing.level, i: ilabel(S.outgoing.intensity) }) + langNote(S.outgoing.lang);
    const others = (S.players || []).filter(p => p.playerCode !== S.player?.code);
    ul.innerHTML = others.length ? others.map(p => `
      <li data-player="${esc(p.playerCode)}">
        <span class="who"><span class="pid">${esc(who(p.playerCode, p.name))}${p.name ? ` <small class="lang-tag">#${esc(p.playerCode)}</small>` : ''}${p.lang && p.lang !== glang() ? ` <small class="lang-tag">${esc(E.LANGS[p.lang]?.name || p.lang)}</small>` : ''}</span>
          <span class="status ${p.status === 'free' && !p.requested ? 'on' : ''}" ${p.status === 'solo' ? `data-ends="${p.endsAt}" data-lvl="${p.level}" data-int="${esc(ilabel(p.intensity))}"` : ''}>${statusText(p)}</span></span>
        ${p.requested || (S.outgoing && S.outgoing.to === p.playerCode) ? '' :
          `<button class="btn" type="button" data-action="request" data-code="${esc(p.playerCode)}">${t('Request')}</button>`}
      </li>`).join('')
      : `<li class="empty">${t('Nobody else is available right now. Play solo meanwhile; a request can reach you mid-game.')}</li>`;
    $$('[data-action=request]', ul).forEach(b => { b.textContent = t('Play {n} letters', { n: S.level }); b.title = t('{n} letters, {i}', { n: S.level, i: ilabel(S.intensity) }); });
  }
  // Online: everyone connected right now. Available: free to start a game this minute
  // (not in a game and not answering a request). Tap an available ID to send a request.
  function renderLobby() {
    const box = $('[data-lobby]'); if (!box) return;
    const L = S.lobby || { online: [], available: [] }, me = S.player?.code;
    const chip = (code, tap) => code === me
      ? `<span class="id-chip me">${esc(code)} <small>${t('you')}</small></span>`
      : tap ? `<button type="button" class="id-chip tap" data-action="request" data-code="${esc(code)}" title="${esc(t('Send Player {p} a request', { p: code }))}">${esc(code)}</button>`
        : `<span class="id-chip">${esc(code)}</span>`;
    $('[data-online-count]', box).textContent = L.online.length;
    $('[data-available-count]', box).textContent = L.available.length;
    $('[data-online-ids]', box).innerHTML = L.online.map(c => chip(c, false)).join('') || `<span class="none">${t('nobody yet')}</span>`;
    $('[data-available-ids]', box).innerHTML = L.available.map(c => chip(c, true)).join('') || `<span class="none">${t('nobody right now')}</span>`;
  }

  // ── The player's record: points, total, rating. Kept as long as the ID exists. ──
  const num = n => Number(n || 0).toLocaleString(S.lang);
  // ───────────────────────── Weekly Champions ─────────────────────────
  // Monday to Sunday midnight. A day counts after 6 games; the week's total is the points of the counted days.
  // The top three get 1000, 700 and 500 credits when the week closes.
  const Weekly = {
    async show() {
      const box = $('[data-weekly]');
      if (!box || S.mode !== 'live' || !S.token) return;
      try { this.render(box, await api('GET', '/api/champions')); } catch (_) { /* the card stays hidden */ }
    },
    render(box, d) {
      const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
      box.replaceChildren();
      const head = el('div', 'weekly-head');
      head.append(el('b', '', t('Weekly Champions')), el('span', '', t('Ends Sunday midnight')));
      box.append(head);
      const prizes = el('p', 'weekly-prizes', t('Top 3 win {a}, {b} and {c} credits. A day counts after {n} games.', { a: d.awards[0], b: d.awards[1], c: d.awards[2], n: d.minGames }));
      box.append(prizes);
      const list = el('ol', 'weekly-top');
      d.top.slice(0, 3).forEach(x => {
        const li = el('li', x.me ? 'me' : '');
        li.append(el('span', 'rk', String(x.rank)), el('span', 'who', t('Player {p}', { p: x.code }) + (x.name ? ' - ' + x.name : '')), el('span', 'pts', t('{n} pts', { n: x.total })));
        list.append(li);
      });
      if (!d.top.length) list.append(el('li', 'empty', t('Nobody has reached {n} games in a day yet. Be the first!', { n: d.minGames })));
      box.append(list);
      const mine = el('div', 'weekly-me');
      const dots = el('div', 'weekly-days');
      const names = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
      d.me.days.forEach((x, i) => { const dot = el('span', 'day' + (x.counted ? ' on' : '') + (x.day === d.week.today ? ' today' : ''), names[i]); dot.title = x.day + ': ' + x.games + ' ' + t('games'); dots.append(dot); });
      mine.append(dots);
      const line = d.me.rank ? t('You are #{r} with {n} pts.', { r: d.me.rank, n: d.me.total }) : t('You are not ranked yet.');
      const today = d.me.toGoToday ? t('{n} more games today to count this day.', { n: d.me.toGoToday }) : t("Today counts! Keep going - points on counted days add up.");
      mine.append(el('p', '', line + ' ' + today));
      box.append(mine);
      if (d.last && d.last.winners.length) box.append(el('p', 'weekly-last', t('Last week: ') + d.last.winners.map(w => '#' + w.rank + ' ' + t('Player {p}', { p: w.code }) + (w.name ? ' (' + w.name + ')' : '')).join(', ')));
      if (d.me.credits) box.append(el('p', 'weekly-credits', t('Your credits: {n}', { n: d.me.credits })));
      box.hidden = false;
    },
  };

  // ───────────────────────── Daily Challenge ─────────────────────────
  // Turn the start word into the target word, one letter at a time, every step a real word. Four lengths a day.
  // Opens after 6 games that day. The clock is 4:00 (4 letters) to 5:30 (7 letters), 1 minute less per re-attempt.
  const Daily = {
    data: null, run: null, timer: null,
    mmss(s) { s = Math.max(0, Math.ceil(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); },
    async show() {
      const box = $('[data-daily]');
      if (!box || S.mode !== 'live' || !S.token) return;
      try { this.data = await api('GET', '/api/daily'); this.card(box, this.data); } catch (_) { /* the card stays hidden */ }
    },
    card(box, d) {
      const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
      box.replaceChildren();
      const head = el('div', 'daily-head'); head.append(el('b', '', t('Daily Challenge')), el('span', '', t('Top 3 win {a}, {b}, {c} credits', { a: d.awards[0], b: d.awards[1], c: d.awards[2] })));
      box.append(head);
      if (!d.unlocked) {
        box.append(el('p', 'daily-lock', t('Play {n} more games today to unlock the Daily Challenge.', { n: d.toUnlock })));
      }
      d.ties.forEach(x => {
        if (x.played) return;
        const b = el('button', 'btn primary', t('Tie-break waiting: {a} to {b} ({h}h left)', { a: x.start.toUpperCase(), b: x.target.toUpperCase(), h: x.hoursLeft })); b.type = 'button';
        b.onclick = () => guard(() => this.start({ tie: x.day })); box.append(b);
      });
      const grid = el('div', 'daily-lens');
      d.lens.forEach(x => {
        const b = el('button', 'daily-len' + (x.solved ? ' done' : ''));
        b.type = 'button'; b.disabled = !d.unlocked;
        b.append(el('b', '', x.start.toUpperCase() + ' \u2192 ' + x.target.toUpperCase()),
          el('span', '', t('{n} letters', { n: x.len }) + ' - ' + this.mmss(x.seconds) + (x.best ? ' - ' + t('best: {s} steps', { s: x.best.steps }) : '')));
        b.onclick = () => guard(() => this.start({ len: x.len })); grid.append(b);
      });
      box.append(grid);
      if (d.board.length) {
        const ol = el('ol', 'weekly-top');
        d.board.slice(0, 3).forEach(r => { const li = el('li', r.me ? 'me' : ''); li.append(el('span', 'rk', String(r.rank)), el('span', 'who', t('Player {p}', { p: r.code }) + (r.name ? ' - ' + r.name : '')), el('span', 'pts', t('{n}/4 solved', { n: r.lens }))); ol.append(li); });
        box.append(ol);
      }
      box.hidden = false;
    },
    async start(body) {
      const r = await api('POST', '/api/daily/start', body);
      this.run = { kind: r.kind, len: r.len, attempt: r.attempt, seconds: r.seconds, target: r.target, steps: r.steps.slice(), current: r.start, startedAt: Date.now(), over: false, sel: -1 };
      mount('daily', 'daily'); this.bind(); this.draw(); this.tick();
      clearInterval(this.timer); this.timer = setInterval(() => this.tick(), 500);
    },
    bind() {
      app.onclick = e => {
        const a = e.target.closest('[data-action]')?.dataset.action;
        if (a === 'daily-back' || a === 'daily-quit') guard(async () => { if (this.run && !this.run.over) await api('POST', '/api/daily/quit').catch(() => {}); this.leave(); });
      };
    },
    leave() { clearInterval(this.timer); this.run = null; goMain(); },
    left() { const r = this.run; return Math.max(0, r.seconds - (Date.now() - r.startedAt) / 1000); },
    tick() {
      const r = this.run; if (!r || S.screen !== 'daily') { clearInterval(this.timer); return; }
      if (r.over) return;
      const left = this.left(); $('[data-d-clock]').textContent = this.mmss(left);
      $('[data-d-clock]').classList.toggle('low', left <= 30);
      if (left <= 0 && !r.over) { r.over = true; api('POST', '/api/daily/quit').catch(() => {}); this.end(false, t("Time's up!")); }
    },
    draw() {
      const r = this.run; if (!r) return;
      $('[data-d-title]').textContent = t('Turn {a} into {b}', { a: r.steps[0].toUpperCase(), b: r.target.toUpperCase() });
      $('[data-d-steps]').textContent = t('{n} steps', { n: r.steps.length - 1 });
      const tiles = $('[data-d-tiles]'); tiles.replaceChildren();
      [...r.current].forEach((c, i) => {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'tile' + (r.sel === i ? ' sel' : ''); b.textContent = c.toUpperCase(); b.disabled = r.over;
        b.onclick = () => { r.sel = r.sel === i ? -1 : i; this.draw(); }; tiles.append(b);
      });
      const pick = $('[data-d-pick]'); pick.replaceChildren(); pick.hidden = r.sel < 0 || r.over;
      if (r.sel >= 0) 'abcdefghijklmnopqrstuvwxyz'.split('').forEach(c => {
        if (c === r.current[r.sel]) return;
        const b = document.createElement('button'); b.type = 'button'; b.textContent = c.toUpperCase();
        b.onclick = () => this.move(r.current.slice(0, r.sel) + c + r.current.slice(r.sel + 1)); pick.append(b);
      });
      $('[data-d-way]').textContent = r.steps.map(w => w.toUpperCase()).join(' \u2192 ');
    },
    async move(word) {
      const r = this.run; if (!r || r.over || this.busy) return; this.busy = true;
      try {
        const d = await api('POST', '/api/daily/move', { word });
        if (d.over) { r.over = true; r.steps = d.steps; r.current = d.steps[d.steps.length - 1]; this.draw(); this.end(d.solved, d.solved ? t('Solved in {n} steps!', { n: d.count }) : t("Time's up!"), d); }
        else if (d.ok) { r.steps = d.steps; r.current = word; r.sel = -1; this.draw(); }
        else { toast(d.reason === 'notword' ? t('That is not a word.') : d.reason === 'repeat' ? t('You already used that word.') : t('Change one letter at a time.')); r.sel = -1; this.draw(); }
      } catch (e) { toast(e.message); } finally { this.busy = false; }
    },
    end(solved, text, d) {
      const r = this.run, box = $('[data-d-end]'); box.replaceChildren(); box.hidden = false; $('[data-d-pick]').hidden = true;
      const q = $('[data-action=daily-quit]'); if (q) q.hidden = true;
      const h = document.createElement('h2'); h.textContent = text; box.append(h);
      if (solved && d) { const p = document.createElement('p'); p.textContent = t('{n} steps in {s} seconds. The shortest way is {b} steps.', { n: d.count, s: d.secs, b: d.best }); box.append(p); }
      if (r.kind === 'daily') {
        const again = document.createElement('button'); again.type = 'button'; again.className = 'btn';
        again.textContent = t('Try again');
        api('GET', '/api/daily').then(d => { this.data = d; const x = d.lens.find(y => y.len === r.len); if (x) again.textContent = t('Try again ({m} on the clock)', { m: this.mmss(x.seconds) }); }).catch(() => {});
        again.onclick = () => guard(() => this.start({ len: r.len })); box.append(again);
      }
      const back = document.createElement('button'); back.type = 'button'; back.className = 'btn primary'; back.textContent = t('Back to home'); back.onclick = () => this.leave(); box.append(back);
    },
  };

  const Record = {
    async show() {
      if (S.record) this.render(S.record);
      try { const r = await api('GET', '/api/record'); S.record = r; if (S.screen === 'home') this.render(r); } catch (_) {}
    },
    render(r) {
      const box = $('[data-record]'); if (!box || !r?.record) return;
      const c = r.record;
      box.hidden = false;
      $('[data-record-id]', box).textContent = t('Player {p}', { p: c.playerCode });
      $('[data-record-rank]', box).textContent = t(c.rank);
      $('[data-record-name]', box).textContent = c.name || '';
      $('[data-action=edit-name]', box).textContent = t(c.name ? 'Change' : 'Add your name');
      $('[data-r-rating]', box).textContent = num(c.rating);
      $('[data-r-points]', box).textContent = num(c.points);
      $('[data-r-games]', box).textContent = num(c.games);
      $('[data-r-best]', box).textContent = num(c.best);
      const duo = c.wins + c.losses + c.draws;
      $('[data-r-line]', box).textContent = [
        c.games ? t('{n} points a game on average', { n: c.average.toLocaleString(S.lang) }) : t('Play an online game to start your record.'),
        duo ? t('Two-player: {w} won, {l} lost, {d} drawn', { w: c.wins, l: c.losses, d: c.draws }) : '',
        c.nextRank ? t('{n} more points to {r}', { n: num(c.nextRank.at - c.points), r: t(c.nextRank.name) }) : '',
      ].filter(Boolean).join(' · ');
      $('[data-top-rated]', box).innerHTML = (r.top || []).length
        ? r.top.map(p => `<li class="${p.playerCode === c.playerCode ? 'mine' : ''}"><span>${esc(who(p.playerCode, p.name))} <small>${esc(t(p.rank))}</small></span><b>${num(p.rating)}</b></li>`).join('')
        : `<li class="empty">${t('Players appear here after 3 online games.')}</li>`;
    },
  };

  const ilabel = name => t(E.INTENSITY[name]?.label || 'Intermediate');
  const langNote = l => (l && l !== S.lang ? ` (${E.LANGS[l]?.name || l})` : '');
  function statusText(p) {
    if (p.requested) return t('Answering a request');
    if (p.status === 'solo') return t('Playing solo, {n} letters, {i}, {t} left', { n: p.level, i: ilabel(p.intensity), t: timeLeft(p.endsAt) });
    return t('Ready to play');
  }
  function timeLeft(endsAt) {
    const s = Math.max(0, Math.ceil((endsAt - (Date.now() + (S.playersSkew || 0))) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }
  function renderClocks() {
    $$('[data-ends]').forEach(el => { el.textContent = t('Playing solo, {n} letters, {i}, {t} left', { n: el.dataset.lvl, i: el.dataset.int, t: timeLeft(Number(el.dataset.ends)) }); });
  }
  function sendRequest(code) {
    guard(async () => {
      const r = await api('POST', '/api/request', { playerCode: code, level: S.level, intensity: S.intensity, lang: glang() });
      S.outgoing = { to: r.to, level: r.level, intensity: r.intensity, lang: r.lang };
      const f = $('[data-form=request]'); if (f) f.reset();
      renderPlayers();
    });
  }

  function showRequest(d) {
    const dlg = $('#request-dialog');
    translateDom(dlg);
    $('[data-from]', dlg).textContent = who(d.from, d.fromName);
    $('[data-level]', dlg).textContent = d.level;
    $('[data-req-intensity]', dlg).textContent = ilabel(d.intensity) + langNote(d.lang);
    const note = $('[data-solo-note]', dlg);
    const inSolo = d.inSolo || (S.screen === 'game' && S.match?.mode === 'single');
    note.hidden = !inSolo;
    if (inSolo) note.textContent = d.soloScore != null ? t('Playing them ends your solo game. Your {n} points are saved.', { n: d.soloScore }) : t('Playing them ends your solo game. Your points so far are saved.');
    let left = d.expiresIn || 120;
    $('[data-left]', dlg).textContent = left;
    clearInterval(S.inviteTimer);
    S.inviteTimer = setInterval(() => {
      left -= 1; $('[data-left]', dlg).textContent = Math.max(0, left);
      if (left <= 0) { clearInterval(S.inviteTimer); if (dlg.open) dlg.close('expired'); }
    }, 1000);
    dlg.onclose = () => {
      clearInterval(S.inviteTimer);
      if (dlg.returnValue === 'accept') {
        api('POST', '/api/request/respond', { accept: true })
          .then(r => { S.match = r.match; showReady(); })
          .catch(e => toast(e.message));
      } else if (dlg.returnValue === 'decline') {
        api('POST', '/api/request/respond', { accept: false }).catch(() => {});
      }
    };
    dlg.returnValue = '';
    if (!dlg.open) dlg.showModal();
    if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
  }

  function onRequestEnded(d) {
    const iAsked = d.from === S.player?.code;
    if (iAsked) {
      S.outgoing = null;
      const msg = { declined: t('{p} said no this time.', { p: whoCode(d.to) }), expired: t("{p} didn't answer in time.", { p: whoCode(d.to) }),
        left: t('{p} went offline.', { p: whoCode(d.to) }), cancelled: '' }[d.reason];
      if (msg) toast(msg);
      if (S.screen === 'home') renderPlayers();
    } else {
      const dlg = $('#request-dialog');
      if (dlg.open && d.reason !== 'accepted') {
        dlg.returnValue = 'gone'; dlg.close();
        toast(d.reason === 'cancelled' ? t('{p} cancelled the request.', { p: whoCode(d.from) }) : t('That request closed.'));
      }
    }
  }

  function toast(text) {
    const t = $('#toast');
    t.textContent = text; t.hidden = false;
    replay(t, 'show');
    clearTimeout(t._t); t._t = setTimeout(() => { t.hidden = true; }, 3500);
  }

  async function loadBoards(el, level, mineHighlight) {
    el.innerHTML = '';
    if (S.mode !== 'live') {
      el.innerHTML = boardHtml(t('Your top 10, {n} letters, {i}', { n: level, i: ilabel(S.intensity) }), Local.topTen(level, S.intensity, glang()).map(x => ({ name: fmtDate(x.finishedAt), score: x.score })),
        t('Your best games on this device will show here.'));
      return;
    }
    try {
      const r = await api('GET', `/api/scores?level=${level}&intensity=${S.intensity}&lang=${glang()}`);
      el.innerHTML = boardHtml(t('Your top 10, {n} letters, {i}', { n: level, i: ilabel(S.intensity) }), r.topTen.map(x => ({ name: fmtDate(x.finishedAt), score: x.score, mine: x.finishedAt === mineHighlight })), t('Your best games will show here.'))
        + boardHtml(t('All-time, {n} letters, {i}', { n: level, i: ilabel(S.intensity) }), r.board.map(b => ({ name: who(b.playerCode, b.name), score: b.score, mine: b.playerCode === S.player?.code })), t('No games yet at this level.'));
    } catch (e) { el.innerHTML = `<p class="error">${esc(e.message)}</p>`; }
  }
  function boardHtml(title, rows, empty) {
    return `<section class="board"><h3>${esc(title)}</h3>${rows.length
      ? `<ol>${rows.map(r => `<li class="${r.mine ? 'mine' : ''}"><span>${esc(r.name)}</span><b>${r.score}</b></li>`).join('')}</ol>`
      : `<p class="empty">${esc(empty)}</p>`}</section>`;
  }
  const fmtDate = d => new Date(d).toLocaleDateString(S.lang, { month: 'short', day: 'numeric' }) + ', ' + new Date(d).toLocaleTimeString(S.lang, { hour: 'numeric', minute: '2-digit' });

  function showReady() {
    const m = S.match;
    S.level = m.level;
    if (S.screen !== 'ready') {
      mount('ready', 'ready');
      app.onclick = e => {
        const a = e.target.closest('[data-action]')?.dataset.action;
        if (a === 'ready') guard(async () => {
          if (S.match.local) { Local.start(S.match); startGame(S.match); return; }
          const r = await api('POST', '/api/match/ready'); if (r.match.status === 'pending') { S.match = r.match; showReady(); }
        });
        if (a === 'leave-match') guard(async () => { if (!S.match?.local) await api('POST', '/api/match/quit'); S.match = null; goMain(); });
      };
    }
    $('[data-level]', app).textContent = m.level;
    $('[data-title]').textContent = m.mode === 'duo' ? t('Both players tap Start') : t('Solo, {n} letters, {i}', { n: m.level, i: ilabel(m.intensity) });
    const me = m.players.find(p => p.me);
    $('[data-players]').innerHTML = m.players.map(p => `
      <li><span class="pid">${p.me ? t('You') : esc(who(p.playerCode, p.name))}</span>
      <span class="status ${p.ready ? 'on' : ''}">${t(!p.online && !p.me ? 'Offline' : p.ready ? 'Ready' : 'Not ready')}</span></li>`).join('');
    const btn = $('[data-action=ready]');
    btn.disabled = me.ready;
    btn.textContent = t(me.ready ? 'Waiting for the other player' : 'Start');
    const R = m.rules || {};
    const mins = Math.round((R.round || 300) / 60);
    $('[data-hint]').textContent = m.mode === 'duo'
      ? t("You take turns on one shared word for {m} minutes: change one letter, then it's the other player's go. {s} seconds per turn.", { m: mins, s: m.turnSeconds || 30 })
      : t("You have {m} minutes. Here's how to score:", { m: mins });
    const hot = Object.entries(R.hotLetters || {}).reduce((g, [l, pts]) => ((g[pts] = g[pts] || []).push(l.toUpperCase()), g), {});
    $('[data-rules]').innerHTML = [
      `<li>${t('Every real word')} <b>${pts(R.word ?? 1)}</b></li>`,
      `<li>${t('Not a word')} <b>${R.miss === 0 ? t('no penalty') : pts(R.miss ?? -1)}</b></li>`,
      ...Object.entries(hot).sort((a, b) => b[0] - a[0]).map(([n, ls]) => `<li>${t('Roll in {l}', { l: ls.join(' ') })} <b>${t('+{n} extra', { n })}</b></li>`),
      `<li>${t('{n}+ in a row', { n: R.streakFrom ?? 3 })} <b>${t('+1 extra each')}</b></li>`,
      `<li class="jp">${t('Hidden jackpot words')} <b>+${R.jackpot ?? 10}</b></li>`,
      `<li>${t('Hint (which letter to roll)')} <b>${R.hints < 0 ? t('unlimited') : R.hints === 0 ? t('none') : t('{n} per round', { n: R.hints })}</b></li>`,
      `<li>${t('Next word, when stuck')} <b>${t('{n} free, the next ends the round', { n: (R.maxSkips ?? 5) - 1 })}</b></li>`,
    ].join('');
  }

  // ───────────────────────── game ─────────────────────────
  // Teacher paused the Blackboard assignment this round belongs to: freeze the screen in place
  // (not just block the next move) until the teacher resumes it.
  function setAssignmentPausedUI(on) {
    const banner = $('[data-assignment-paused]'); if (banner) banner.hidden = !on;
    $('.screen.game')?.classList.toggle('teacher-paused', !!on);
  }
  function startGame(m) {
    mount('game', 'game');
    S.clockSkew = m.serverNow - Date.now();
    setAssignmentPausedUI(!!m.assignmentPaused);
    const meP = m.players.find(p => p.me) || {};
    S.game = { current: m.startWord, draft: [...m.startWord], changed: null, focus: 0, locked: false, seq: 0, streak: meP.streak || 0,
      jackpots: { found: meP.jackpotsFound || 0, total: meP.jackpotsTotal || 0 }, chain: [{ word: m.startWord, valid: true }],
      skipsLeft: meP.skipsLeft ?? (m.rules?.maxSkips || 5),
      hintsLeft: meP.hintsLeft ?? m.rules?.hints ?? 3, hintSlot: null,
      duo: m.mode === 'duo', myTurn: m.mode !== 'duo' || !!m.myTurn, turnCode: m.turnCode, turnEndsAt: m.turnEndsAt || 0, turnSeconds: m.turnSeconds || 30 };
    if (S.game.duo && m.current && m.current !== m.startWord) { S.game.current = m.current; S.game.draft = [...m.current]; S.game.chain.push({ word: m.current, valid: true }); }
    $('[data-drums]').style.setProperty('--n', m.startWord.length);
    renderDrums(); renderChain(); renderOpponent(); renderJackpots(); renderStreak(); renderSkips(); renderHints(); renderTurn(); tickClock();
    S.clockTimer = setInterval(tickClock, 250);
    say(m.mode !== 'duo' ? t('Roll one letter to make a new word.')
      : S.game.myTurn ? t('You go first. Roll one letter to make a new word.')
      : t('{p} goes first. Your drums unlock on your turn.', { p: whoCode(m.turnCode) }), 'info');
    app.onclick = e => {
      const btn = e.target.closest('[data-action]'); if (!btn) return;
      const a = btn.dataset.action;
      if (a === 'process') processWord();
      if (a === 'skip') skipWord();
      if (a === 'hint') useHint();
      if (a === 'reset') resetDraft();
      if (a === 'roll') roll(Number(btn.dataset.slot), Number(btn.dataset.dir));
      if (a === 'pause') Paused.pause();
      if (a === 'quit' && confirm(t('End this round now? Your score so far is saved.'))) {
        if (S.match.local) Local.finish(S.match, 'ended'); else api('POST', '/api/match/quit').catch(() => {});
      }
    };
    bindDrumGestures();
  }

  function tickClock() {
    const el = $('[data-clock]'); if (!el || !S.match) return;
    const left = Math.max(0, Math.ceil((S.match.endsAt - (Date.now() + S.clockSkew)) / 1000));
    el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    el.classList.toggle('low', left <= 15);
    const g = S.game;
    if (g?.duo && g.turnEndsAt) {
      const ms = Math.max(0, g.turnEndsAt - (Date.now() + S.clockSkew));
      const t = $('[data-turn-time]'); if (t) t.textContent = `${Math.ceil(ms / 1000)}s`;
      const bar = $('[data-turn-bar]'); if (bar) bar.style.width = `${Math.min(100, ms / (g.turnSeconds * 10))}%`;
      $('[data-turn]')?.classList.toggle('low', g.myTurn && ms <= 5000);
    }
  }

  // Two-player games take turns: the drums only move on your turn.
  const blocked = g => !g || g.locked || (g.duo && !g.myTurn);
  function renderTurn() {
    const g = S.game, box = $('[data-turn]'); if (!box || !g) return;
    box.hidden = !g.duo;
    if (!g.duo) return;
    box.classList.toggle('mine', g.myTurn);
    $('[data-turn-who]').textContent = g.myTurn ? t('Your turn') : t("{p}'s turn", { p: whoCode(g.turnCode) });
  }
  // The server says whose turn it is now, and what the last move was.
  function onBoard(d) {
    const g = S.game; if (!g || !g.duo) return;
    if (typeof d.serverNow === 'number') S.clockSkew = d.serverNow - Date.now();
    const was = g.myTurn;
    g.myTurn = !!d.myTurn; g.turnCode = d.turnCode; g.turnEndsAt = d.turnEndsAt;
    const last = d.last || {};
    const theirs = last.by && String(last.by) !== String(S.player?.code);
    if (theirs && (last.outcome === 'valid' || last.outcome === 'invalid')) g.chain.push({ word: last.word, valid: last.outcome === 'valid', theirs: true });
    if (theirs && last.fresh) g.chain.push({ word: last.fresh, valid: true, fresh: true });
    if (d.current && d.current !== g.current) { g.current = d.current; g.draft = [...d.current]; g.changed = null; g.hintSlot = null; }
    if (!g.myTurn && g.changed !== null) { g.draft = [...g.current]; g.changed = null; } // an unfinished move is put back
    if (d.jackpotsTotal !== undefined) { const bump = d.jackpotsFound !== g.jackpots.found; g.jackpots = { found: d.jackpotsFound, total: d.jackpotsTotal }; renderJackpots(bump); }
    if (theirs) {
      const W = (last.word || '').toUpperCase();
      const msg = last.outcome === 'valid' ? t('{p} made {w} (+{n}).', { p: whoCode(last.by), w: W, n: last.points || 0 })
        : last.outcome === 'invalid' ? t('{p} tried {w}: not a word.', { p: whoCode(last.by), w: W })
        : last.outcome === 'skip' ? t('{p} took a new word.', { p: whoCode(last.by) })
        : last.outcome === 'timeout' ? t('{p} ran out of time.', { p: whoCode(last.by) }) : '';
      say(`${msg} ${t('Your turn!')}`.trim(), 'good');
      renderParts([]); $('[data-drums]')?.classList.remove('good', 'bad');
      if (navigator.vibrate) navigator.vibrate(60);
    } else if (last.outcome === 'timeout' && was) {
      say(t("Time's up for that turn. {p}'s go.", { p: whoCode(g.turnCode) }), 'bad');
    }
    if (S.screen === 'game') { renderDrums(); renderChain(); renderHints(); renderSkips(); renderTurn(); }
  }

  function renderDrums(animSlot = null, dir = 0) {
    const g = S.game, wrap = $('[data-drums]');
    wrap.innerHTML = g.draft.map((ch, i) => {
      const AB = abc(), n = AB.length, k = AB.indexOf(ch);
      const at = d => AB[(k + d + n * 2) % n];
      const held = g.changed !== null && g.changed !== i;  // one letter per move: the others are locked
      const cls = ['drum', g.changed === i ? 'changed' : '', held ? 'held' : '', g.focus === i ? 'focus' : '', g.hintSlot === i ? 'hinted' : ''].join(' ');
      return `<div class="${cls}" data-slot="${i}">
        <button class="nudge" data-action="roll" data-slot="${i}" data-dir="-1" tabindex="-1" aria-label="Letter ${i + 1}: previous letter">▲</button>
        <div class="face" role="spinbutton" tabindex="${g.focus === i ? 0 : -1}" aria-label="Letter ${i + 1}" aria-valuetext="${ch.toUpperCase()}">
          <div class="reel"><span class="dim">${at(-2)}</span><span class="dim">${at(-1)}</span><span>${ch}</span><span class="dim">${at(1)}</span><span class="dim">${at(2)}</span></div>
        </div>
        <button class="nudge" data-action="roll" data-slot="${i}" data-dir="1" tabindex="-1" aria-label="Letter ${i + 1}: next letter">▼</button>
      </div>`;
    }).join('');
    const reel = animSlot !== null && dir ? $$('.reel', wrap)[animSlot] : null;
    if (reel && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      // Start the reel one letter back, then let CSS slide it into place.
      reel.style.transition = 'none';
      reel.style.transform = `translateY(calc(-50% + ${dir * 20}%))`;
      reel.getBoundingClientRect();
      reel.style.transition = '';
      reel.style.transform = '';
    }
    const waiting = g.duo && !g.myTurn;
    wrap.classList.toggle('locked', g.locked);
    wrap.classList.toggle('waiting', waiting);
    wrap.setAttribute('aria-disabled', String(blocked(g)));
    $('[data-action=process]').disabled = blocked(g) || g.changed === null;
    const undo = $('[data-action=reset]'); if (undo) undo.disabled = blocked(g) || g.changed === null;
  }

  function roll(slot, dir) {
    const g = S.game; if (!g) return;
    if (g.duo && !g.myTurn) { say(t("Wait for your turn. It's {p}'s go.", { p: whoCode(g.turnCode) }), 'info'); return; }
    if (g.locked) return;
    if (!oneLetter(slot)) return;
    const AB = abc(), k = AB.indexOf(g.draft[slot]);
    g.draft[slot] = AB[(k + dir + AB.length * 2) % AB.length];
    g.changed = g.draft[slot] === g.current[slot] ? null : slot;
    g.focus = slot;
    g.hintSlot = null;
    $('[data-drums]').classList.remove('good', 'bad');
    renderDrums(slot, dir);
    const f = $(`.drum[data-slot="${slot}"] .face`); if (f && document.activeElement?.closest?.('.drums')) f.focus();
  }

  // One letter per move: once a letter is changed, the other drums stay locked
  // until it is rolled back or Undo is tapped.
  function oneLetter(slot) {
    const g = S.game;
    if (g.changed === null || g.changed === slot) return true;
    say(t('One letter per move. Roll letter {n} back, or tap Undo.', { n: g.changed + 1 }), 'bad');
    const d = $(`.drum[data-slot="${g.changed}"]`); if (d) replay(d, 'nag');
    if (navigator.vibrate) navigator.vibrate(30);
    return false;
  }

  function resetDraft() {
    const g = S.game; if (blocked(g)) return;
    g.draft = [...g.current]; g.changed = null; renderDrums();
  }

  async function processWord() {
    const g = S.game; if (blocked(g) || g.changed === null) return;
    g.locked = true; g.hintSlot = null; renderDrums();
    say(t('Checking…'), 'info');
    const word = g.draft.join('');
    try {
      const r = S.match.local ? Local.submit(S.match, word) : await api('POST', '/api/match/submit', { word, seq: ++g.seq });
      if (r.error) {
        if (r.paused) { setAssignmentPausedUI(true); g.draft = [...g.current]; g.changed = null; return; }
        if (r.notYourTurn) { g.myTurn = false; g.draft = [...g.current]; g.changed = null; renderTurn(); }
        throw new Error(r.error);
      }
      g.current = r.current; g.draft = [...r.current]; g.changed = null;
      if (r.outcome === 'valid' || r.outcome === 'invalid') g.chain.push({ word: r.word, valid: r.outcome === 'valid' });
      if (r.fresh) g.chain.push({ word: r.fresh, valid: true, fresh: true });
      const scoreEl = $('[data-myscore]');
      if (String(r.score) !== scoreEl.textContent) { replay(scoreEl, 'pop'); if (r.points) floatPoints(r.points, scoreEl); }
      scoreEl.textContent = r.score;
      const mine = S.match.players.find(p => p.me); if (mine) mine.score = r.score;
      const passes = g.duo && (r.outcome === 'valid' || r.outcome === 'invalid');
      say(r.message + (passes ? '. ' + t("{p}'s turn.", { p: (o => who(o?.playerCode, o?.name))(S.match.players.find(p => !p.me)) }) : ''), r.outcome === 'valid' ? 'good' : r.outcome === 'invalid' ? 'bad' : 'info');
      renderParts(r.parts);
      const drums = $('[data-drums]');
      drums.classList.remove('good', 'bad');
      if (typeof r.streak === 'number') g.streak = r.streak;
      if (r.jackpotsTotal !== undefined) {
        const before = g.jackpots.found;
        g.jackpots = { found: r.jackpotsFound, total: r.jackpotsTotal };
        renderJackpots(r.jackpot && r.jackpotsFound !== before);
      }
      if (r.outcome === 'valid') {
        drums.classList.add('good');
        const bonus = (r.parts || []).some(p => p.kind === 'hot' || p.kind === 'streak');
        if (r.jackpot) bigScore('JACKPOT!', `+${r.points}`);
        else if (r.points >= 4) bigScore('BIG SCORE!', `+${r.points}`);
        else { confetti(drums); if (bonus) starRun(3); }
      }
      if (r.outcome === 'invalid') replay(drums, 'bad');
      renderStreak();
      if (r.outcome === 'valid' && navigator.vibrate) navigator.vibrate(30);
      if (r.outcome === 'invalid' && navigator.vibrate) navigator.vibrate([40, 60, 40]);
    } catch (e) {
      say(e.message, 'bad');
    } finally {
      g.locked = false;
      if (S.screen === 'game') { renderDrums(); renderChain(); renderHints(); }
    }
  }


  // Hint: lights up the letter worth rolling (Learner: unlimited, Intermediate: 3, Advanced: none).
  function renderHints() {
    const btn = $('[data-action=hint]'); if (!btn || !S.game) return;
    const left = S.game.hintsLeft;
    btn.hidden = left === 0 && (S.match?.rules?.hints === 0);
    $('[data-hints-left]').textContent = left < 0 ? '' : t('{n} left', { n: left });
    btn.disabled = left === 0 || blocked(S.game);
  }
  async function useHint() {
    const g = S.game; if (blocked(g) || g.hintsLeft === 0) return;
    try {
      const r = S.match.local ? Local.hint(S.match) : await api('POST', '/api/match/hint');
      if (r.error) { if (r.paused) { setAssignmentPausedUI(true); return; } throw new Error(r.error); }
      if (typeof r.hintsLeft === 'number') g.hintsLeft = r.hintsLeft;
      g.hintSlot = r.slot; g.focus = r.slot;
      say(r.message, 'info');
      renderDrums(); renderHints();
    } catch (e) { say(e.message, 'bad'); }
  }

  // "Next word": a fresh word when this one is too hard. The last skip ends the round.
  function renderSkips() {
    const btn = $('[data-action=skip]'); if (!btn || !S.game) return;
    const left = S.game.skipsLeft;
    const free = Math.max(0, left - 1);
    $('[data-skips-left]').textContent = left <= 1 ? t('ends the round') : t('{n} free', { n: free });
    btn.classList.toggle('last', left <= 1);
    btn.disabled = left <= 0 || blocked(S.game);
  }
  async function skipWord() {
    const g = S.game; if (blocked(g) || g.skipsLeft <= 0) return;
    if (g.skipsLeft <= 1 && !confirm(t('This is your last skip. Using it ends the round now. Go ahead?'))) return;
    g.locked = true; renderDrums(); renderSkips();
    try {
      const r = S.match.local ? Local.skip(S.match) : await api('POST', '/api/match/skip');
      if (r.error) { if (r.paused) { setAssignmentPausedUI(true); return; } throw new Error(r.error); }
      g.skipsLeft = r.skipsLeft; g.streak = r.streak;
      renderParts([]); renderStreak();
      if (r.ended) {
        say(r.message, 'info');
        if (S.match.local) Local.finish(S.match, 'skips'); // live: the server ends the round
        return;
      }
      g.current = r.current; g.draft = [...r.current]; g.changed = null; g.hintSlot = null;
      g.chain.push({ word: r.fresh, valid: true, fresh: true });
      g.jackpots = { found: r.jackpotsFound, total: r.jackpotsTotal };
      renderJackpots(true);
      say(r.message, 'info');
      starRun(2);
    } catch (e) {
      say(e.message, 'bad');
    } finally {
      g.locked = false;
      if (S.screen === 'game') { renderDrums(); renderChain(); renderSkips(); }
    }
  }

  function replay(el, cls) { el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); }
  const pts = n => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0');
  function renderParts(parts) {
    const ul = $('[data-parts]'); if (!ul) return;
    ul.innerHTML = (parts || []).map(p => `<li class="${p.kind ? 'k-' + p.kind : p.points < 0 ? 'k-miss' : ''}">${esc(p.label)} ${pts(p.points)}</li>`).join('');
  }
  function renderJackpots(bump) {
    const el = $('[data-jackpots]'); if (!el || !S.game) return;
    const { found, total } = S.game.jackpots;
    el.hidden = !total;
    el.textContent = found >= total && total ? t('★ All {n} jackpots!', { n: total }) : t('★ Jackpots {f}/{n}', { f: found, n: total });
    el.title = t('Hidden jackpot words found: {f} of {n}', { f: found, n: total });
    if (bump) replay(el, 'bump');
  }

  // ── Celebrations (a separate layer that never blocks taps) ──
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  function fxAdd(el, ms) { $('#fx').appendChild(el); setTimeout(() => el.remove(), ms); }
  function starRun(n = 4) {
    if (reducedMotion()) return;
    for (let i = 0; i < n; i++) {
      const s = document.createElement('div');
      s.className = 'star' + (i % 2 ? ' rtl' : '');
      s.style.top = `${8 + Math.random() * 62}%`;
      s.style.setProperty('--c', CANDY[(i + 2) % 5]);
      s.style.setProperty('--size', `${20 + Math.random() * 22}px`);
      s.style.setProperty('--dur', `${1.1 + Math.random() * 0.9}s`);
      s.style.animationDelay = `${i * 140}ms`;
      s.innerHTML = '<i></i>';
      fxAdd(s, 3200);
    }
  }
  function balloons(n = 14) {
    if (reducedMotion()) return;
    for (let i = 0; i < n; i++) {
      const b = document.createElement('div');
      b.className = 'balloon';
      b.style.setProperty('--x', `${Math.round((i / n) * 92 + Math.random() * 6)}%`);
      b.style.setProperty('--c', CANDY[i % 5]);
      b.style.setProperty('--bw', `${46 + Math.random() * 26}px`);
      b.style.setProperty('--dur', `${3.2 + Math.random() * 1.8}s`);
      b.style.animationDelay = `${Math.random() * 500}ms`;
      b.innerHTML = '<i></i>';
      fxAdd(b, 6000);
    }
  }
  function bigScore(title, sub) {
    const b = document.createElement('div');
    b.className = 'bigscore';
    b.innerHTML = `<b>${esc(title)}</b><span>${esc(sub)}</span>`;
    fxAdd(b, 2700);
    balloons(); starRun(8);
    const drums = $('[data-drums]'); if (drums) confetti(drums);
    if (navigator.vibrate) navigator.vibrate([60, 40, 60, 40, 120]);
  }
  function floatPoints(points, near) {
    const r = near.getBoundingClientRect();
    const f = document.createElement('div');
    f.className = 'float-pts' + (points < 0 ? ' minus' : '');
    f.textContent = pts(points);
    f.style.left = `${r.left + r.width + 6}px`;
    f.style.top = `${r.top}px`;
    fxAdd(f, 1200);
  }

  function renderStreak() {
    const el = $('[data-streak]'); if (!el || !S.game) return;
    const n = S.game.streak;
    el.hidden = n < 2;
    if (n >= 2) { el.textContent = t('🔥 {n} in a row', { n }); el.title = n >= 5 ? t('Unstoppable!') : ''; replay(el, 'bump'); }
  }
  const CANDY = ['#ff8b3d', '#ff5fa8', '#45c8f5', '#a8e44a', '#ffd23f', '#fff7ec'];
  function confetti(host) {
    if (!host || !host.parentElement) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const box = document.createElement('div'); box.className = 'confetti';
    for (let i = 0; i < 22; i++) {
      const p = document.createElement('i');
      const ang = (Math.PI * 2 * i) / 22 + Math.random() * 0.4;
      const dist = 70 + Math.random() * 90;
      p.style.background = CANDY[i % CANDY.length];
      p.style.setProperty('--dx', `${Math.cos(ang) * dist * 1.6}px`);
      p.style.setProperty('--dy', `${Math.sin(ang) * dist - 40}px`);
      p.style.setProperty('--rot', `${Math.round(Math.random() * 720 - 360)}deg`);
      p.style.animationDelay = `${Math.random() * 60}ms`;
      box.appendChild(p);
    }
    // Attach beside the drums (they are redrawn after every move) at their centre.
    box.style.top = `${host.offsetTop + host.offsetHeight / 2}px`;
    host.parentElement.appendChild(box);
    setTimeout(() => box.remove(), 1100);
  }

  function say(text, kind) { const v = $('[data-verdict]'); if (v) { v.textContent = text; v.className = `verdict ${kind}`; } }
  function renderChain() {
    const ol = $('[data-chain]'); if (!ol) return;
    const n = S.game.chain.filter(c => !c.fresh).length - 1;   // words played, not counting the start word
    const count = $('[data-chain-count]'); if (count) count.textContent = n > 0 ? `(${n})` : '';
    ol.innerHTML = S.game.chain.map(c => `<li class="${c.valid ? '' : 'bad'}${c.fresh ? ' fresh' : ''}${c.theirs ? ' theirs' : ''}">${esc(c.word)}</li>`).join('');
  }
  function renderOpponent() {
    const opp = S.match?.players.find(p => !p.me);
    const box = $('[data-opp]'); if (!box) return;
    box.hidden = !opp;
    if (opp) {
      $('[data-oppcode]').textContent = who(opp.playerCode, opp.name) + (opp.online === false ? ` (${t('offline')})` : '');
      const os = $('[data-oppscore]');
      if (os.textContent !== String(opp.score)) { if (os.textContent !== '') replay(os, 'pop'); os.textContent = opp.score; }
    }
  }

  function bindDrumGestures() {
    const wrap = $('[data-drums]');
    let drag = null;
    wrap.addEventListener('pointerdown', e => {
      const drum = e.target.closest('.face')?.parentElement; if (!drum) return;
      drag = { slot: Number(drum.dataset.slot), y: e.clientY, step: drum.querySelector('.face').offsetWidth * 0.8 };
      if (S.game && S.game.focus !== drag.slot) { // tapping a drum selects it for keyboard typing
        S.game.focus = drag.slot;
        $$('.drum', wrap).forEach((d, i) => d.classList.toggle('focus', i === drag.slot));
      }
      wrap.setPointerCapture(e.pointerId);
    });
    wrap.addEventListener('pointermove', e => {
      if (!drag) return;
      const d = e.clientY - drag.y;
      if (Math.abs(d) >= drag.step * 0.6) { roll(drag.slot, d < 0 ? 1 : -1); drag.y = e.clientY; }
    });
    const end = () => { drag = null; };
    wrap.addEventListener('pointerup', end); wrap.addEventListener('pointercancel', end);
    wrap.addEventListener('wheel', e => {
      const drum = e.target.closest('.drum'); if (!drum) return;
      e.preventDefault();
      roll(Number(drum.dataset.slot), e.deltaY > 0 ? 1 : -1);
    }, { passive: false });
  }

  document.addEventListener('keydown', e => {
    if (S.screen !== 'game' || !S.game || e.target.closest?.('input, dialog')) return;
    const g = S.game, n = g.draft.length;
    const keys = {
      ArrowLeft: () => { g.focus = (g.focus + n - 1) % n; renderDrums(); },
      ArrowRight: () => { g.focus = (g.focus + 1) % n; renderDrums(); },
      ArrowUp: () => roll(g.focus, -1),
      ArrowDown: () => roll(g.focus, 1),
      Enter: () => processWord(),
      Escape: () => resetDraft(),
    };
    if (/^\p{L}$/u.test(e.key) && !e.ctrlKey && !e.metaKey) {
      // Typing a letter sets the focused drum directly.
      e.preventDefault();
      if (blocked(g)) { if (g.duo && !g.myTurn) say(t("Wait for your turn. It's {p}'s go.", { p: whoCode(g.turnCode) }), 'info'); return; }
      const want = e.key.toLowerCase();
      const cur = g.draft[g.focus];
      if (!abc().includes(want)) return;
      const dir = (abc().indexOf(want) - abc().indexOf(cur) + abc().length) % abc().length;
      if (dir && oneLetter(g.focus)) { g.draft[g.focus] = want; g.changed = want === g.current[g.focus] ? null : g.focus; renderDrums(g.focus, 1); }
      return;
    }
    if (keys[e.key]) { e.preventDefault(); keys[e.key](); }
  });

  // ───────────────────────── results ─────────────────────────
  function recordLine(c) {
    const d = c.delta;
    const move = d > 0 ? `<b class="up">+${d}</b>` : d < 0 ? `<b class="down">−${Math.abs(d)}</b>` : '';
    return `<div class="record-after">
      <span>${t('Rating')} <b>${num(c.rating)}</b> ${move}</span>
      <span>${t('Total points')} <b>${num(c.points)}</b></span>
      <span>${esc(t(c.rank))}</span>
      ${c.par != null ? `<small>${t('Par for this game: {n} points', { n: c.par })}</small>` : ''}
    </div>`;
  }
  function showResults(d) {
    const m = d.match;
    S.match = null; S.game = null;
    mount('results', 'results');
    const me = m.players.find(p => p.me), opp = m.players.find(p => !p.me);
    const title = !opp ? t('You scored {n}', { n: me.score })
      : me.score > opp.score ? t('You won, {a} to {b}', { a: me.score, b: opp.score })
      : me.score < opp.score ? t('{p} won, {a} to {b}', { p: who(opp.playerCode, opp.name), a: opp.score, b: me.score })
      : t('A draw at {n}', { n: me.score });
    const why = d.reason === 'opponent-left' ? t('The other player disconnected.')
      : d.reason === 'skips' ? (opp && d.endedBy !== S.player?.code ? t('{p} used the last skip.', { p: who(d.endedBy, d.endedByName) }) : t('You used your last skip.'))
      : d.reason === 'ended' && opp ? (d.endedBy === S.player?.code ? t('You ended the round.') : t('{p} ended the round.', { p: who(d.endedBy, d.endedByName) })) : '';
    $('[data-title]').textContent = title + (why ? '. ' + why : '');
    const mine = d.topTen.find(t => t.finishedAt && Math.abs(t.finishedAt - Date.now()) < 10_000);
    $('[data-final]').innerHTML = `
      <div class="row ${opp && me.score > opp.score ? 'win' : ''}"><span>${t('You')}</span><b>${me.score}</b></div>
      ${opp ? `<div class="row ${opp.score > me.score ? 'win' : ''}"><span>${esc(who(opp.playerCode, opp.name))}</span><b>${opp.score}</b></div>` : ''}
      ${mine?.chain?.length > 1 ? `<p class="words">${mine.chain.map(esc).join(' › ')}</p>` : ''}
      ${d.record ? recordLine(d.record) : ''}`;
    if (d.record) S.record = null;   // home fetches the fresh one
    $('[data-boards]').innerHTML = boardHtml(t('Your top 10, {n} letters, {i}', { n: m.level, i: ilabel(m.intensity) }), d.topTen.map(x => ({ name: fmtDate(x.finishedAt), score: x.score, mine: x === mine })), t('No games saved yet.'))
      + (d.local ? '' : boardHtml(t('All-time, {n} letters, {i}', { n: m.level, i: ilabel(m.intensity) }), d.board.map(b => ({ name: who(b.playerCode, b.name), score: b.score, mine: b.playerCode === S.player?.code })), t('No games yet.')));
    app.onclick = e => {
      const a = e.target.closest('[data-action]')?.dataset.action;
      if (a === 'home') goMain();
      if (a === 'again') { if (m.mode === 'duo') showHome(); else guard(() => startSolo(m.level)); }
    };
  }

  // ───────────────────────── boot ─────────────────────────
  function signedOut() { // Sign out button: end the session but keep the Player ID for next time
    S.token = null; S.player = null; S.record = null; saved('vistr.token', null); saved('vistr.signedOut', '1'); window.VistrChat?.reset();
    try { sessionStorage.removeItem('vistr.token'); } catch (_) {}
    goStandalone();
  }
  function forgetPlayer() { // the player deleted their ID: nothing about it stays on this device
    S.token = null; S.player = null; S.record = null; window.VistrChat?.reset();
    ['vistr.token', 'vistr.lastId', 'vistr.lastEmail', 'vistr.signedOut'].forEach(k => saved(k, null));
    try { sessionStorage.removeItem('vistr.token'); } catch (_) {}
    goStandalone();
  }
  async function sessionEnded(why) { // the server no longer knows this sign-in: try the ID, else ask
    S.token = null; S.player = null; saved('vistr.token', null);
    try { sessionStorage.removeItem('vistr.token'); } catch (_) {}
    S.events?.close(); S.events = null;
    if (why === 'other-device') {   // the player signed in on another phone: do not sign back in on this one by itself
      S.mode = 'standalone'; saved('vistr.mode', 'standalone');
      showSignIn(); toast(t('You signed in on another device, so this one was signed out.')); return;
    }
    if (await signInWithKnownId()) goMain(t("You're online as Player {p}.", { p: S.player.code }));
    else showSignIn();
  }

  // Live but the server can't be reached (offline, PC switched off): play standalone
  // instead of getting stuck. Live stays the saved choice, so it reconnects next time.
  function offlineFallback(why) {
    S.mode = 'standalone';
    S.events?.close(); S.events = null;
    showHome();
    toast(why || t("Can't reach the game server, so you're offline. Tap Go online when you're connected."));
  }

  // ───────────────────────── games played ─────────────────────────
  // The server counts online games itself. Offline games are counted on the phone and
  // reported the next time the server can be reached.

  // ───────────────────────── pause / resume (solo) ─────────────────────────
  // Signed in: the paused game is kept on the server. Offline: on this device. Neither expires.
  const Paused = {
    key: 'vistr.paused',
    local() { try { return JSON.parse(saved(this.key) || 'null'); } catch (_) { return null; } },
    async pause() {
      const m = S.match; if (!m || m.status !== 'playing') return;
      if (m.mode === 'duo') return toast(t('Pause works in solo games.'));
      try {
        if (m.local) {
          clearTimeout(Local.timer);
          saved(this.key, JSON.stringify({ level: m.level, intensity: m.intensity, lang: m.lang, startWord: m.startWord, remaining: Math.max(5000, m.endsAt - Date.now()), state: m.state, at: Date.now() }));
        } else await api('POST', '/api/match/pause');
      } catch (e) { return toast(e.message); }
      clearInterval(S.clockTimer); S.match = null; S.game = null;
      goMain(t('Game paused. Resume it any time from the home screen.'));
    },
    async show() {
      const box = $('[data-paused]'); if (!box) return;
      let z = null;
      if (S.mode === 'live' && S.token) { try { z = (await api('GET', '/api/match/paused')).paused; } catch (_) {} }
      else { const l = this.local(); if (l) z = { level: l.level, score: l.state.score, words: l.state.chain.filter(c => c.valid).length, remaining: l.remaining }; }
      if (!z || $('[data-paused]') !== box) return;
      const mins = Math.floor(z.remaining / 60000), secs = Math.round(z.remaining / 1000) % 60;
      $('[data-paused-text]', box).textContent = t('Paused game: {n} letters, {s} points, {w} words, {m}:{c} left.', { n: z.level, s: z.score, w: z.words, m: mins, c: String(secs).padStart(2, '0') });
      box.hidden = false;
    },
    async resume() {
      try {
        if (S.mode === 'live' && S.token) {
          const r = await api('POST', '/api/match/resume');
          S.match = r.match; startGame(r.match);
          Object.assign(S.game, { current: r.me.current, draft: [...r.me.current], seq: r.me.lastSeq, streak: r.me.streak || 0, chain: [{ word: r.match.startWord, valid: true }, ...r.me.chain] });
          $('[data-myscore]').textContent = r.match.players.find(p => p.me).score;
        } else {
          const z = this.local(); if (!z) return;
          await Local.load(z.level, z.lang);
          const m = Local.newMatch(z.level, z.intensity, z.lang), st = z.state;
          m.state = st; m.startWord = z.startWord; m.status = 'playing'; m.serverNow = Date.now(); m.endsAt = Date.now() + z.remaining;
          m.players[0] = { ...m.players[0], ready: true, score: st.score, jackpotsFound: st.found.length, jackpotsTotal: st.jackpots.length, streak: st.streak, skipsLeft: E.RULES.maxSkips - st.skips, hintsLeft: E.status(st).hintsLeft };
          clearTimeout(Local.timer); Local.timer = setTimeout(() => Local.finish(m, 'time'), z.remaining);
          S.match = m; startGame(m);
          Object.assign(S.game, { current: st.current, draft: [...st.current], streak: st.streak || 0, chain: [{ word: z.startWord, valid: true }, ...st.chain] });
          $('[data-myscore]').textContent = st.score;
          saved(this.key, null);
        }
        renderStreak(); renderDrums(); renderChain(); renderHints(); renderSkips(); renderJackpots();
      } catch (e) { toast(e.message); }
    },
    async discard() {
      if (!confirm(t('Discard your paused game? Its points are not saved.'))) return;
      try { if (S.mode === 'live' && S.token) await api('POST', '/api/match/paused/discard'); else saved(this.key, null); } catch (_) {}
      const box = $('[data-paused]'); if (box) box.hidden = true;
    },
  };

  const Plays = {
    pending() { return Number(saved('vistr.unsentPlays')) || 0; },
    add() { saved('vistr.unsentPlays', String(this.pending() + 1)); this.flush(); },
    sending: false,
    async flush() {
      const n = this.pending();
      if (!n || this.sending || !S.server && location.protocol === 'file:') return;
      this.sending = true;
      try {
        const r = await fetch(S.server.replace(/\/$/, '') + '/api/played', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count: Math.min(n, 200) }), signal: timeoutSignal(8000),
        });
        if (r.ok) {
          saved('vistr.unsentPlays', String(Math.max(0, this.pending() - Math.min(n, 200))));
          const d = await r.json().catch(() => null);
          if (d?.total) saved('vistr.playsTotal', String(d.total));
        }
      } catch (_) {} finally { this.sending = false; }
    },
    async show() {
      const el = $('[data-plays]'); if (!el) return;
      const draw = (total, today) => {
        if (!total) return;
        el.hidden = false;
        const b = n => `<b>${Number(n).toLocaleString(S.lang)}</b>`;
        el.innerHTML = t(Number(total) === 1 ? '{n} game played' : '{n} games played', { n: b(total) }) + (today ? ' · ' + t('{n} today', { n: b(today) }) : '');
      };
      draw(Number(saved('vistr.playsTotal')) + this.pending());          // last known, straight away
      await this.flush();
      try {
        const r = await fetch(S.server.replace(/\/$/, '') + '/api/stats', { signal: timeoutSignal(6000) });
        const d = await r.json();
        if (r.ok && $('[data-plays]') === el) { saved('vistr.playsTotal', String(d.total)); draw(d.total + this.pending(), d.today); }
      } catch (_) {}
    },
  };

  // ───────────────────────── contact form ─────────────────────────
  // The form comes from contact.html; your email address is never in the app.
  const Contact = {
    bind(root) {
      const f = $('form[data-contact]', root); if (!f) return;
      if (S.player?.email) f.email.value = S.player.email;
      f.addEventListener('submit', async e => {
        e.preventDefault();
        const status = $('[data-status]', f), btn = $('.send', f);
        const data = Object.fromEntries(new FormData(f));
        data.app = `${isNative ? 'Android app' : 'web app'}${S.player ? `, player ${S.player.code}` : ''}`;
        status.textContent = t('Sending…'); status.className = 'form-status'; btn.disabled = true;
        try {
          const r = await fetch(S.server.replace(/\/$/, '') + '/api/contact', {
            method: 'POST', signal: timeoutSignal(15000),
            headers: { 'Content-Type': 'application/json', ...(S.token ? { Authorization: `Bearer ${S.token}` } : {}) },
            body: JSON.stringify(data),
          }).catch(() => { throw new Error(t("Can't reach the game server. Check your internet connection and try again.")); });
          const out = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(out.error ? tr(out.error) : t('Could not send. Try again.'));
          f.message.value = '';
          status.textContent = t("Thanks! Your message is on its way. We'll reply by email."); status.className = 'form-status ok';
        } catch (err) { status.textContent = err.message; status.className = 'form-status bad'; }
        btn.disabled = false;
      });
    },
  };

  // ───────────────────────── reviews ─────────────────────────
  const Reviews = {
    picked: 0,
    stars: n => '★'.repeat(n) + '☆'.repeat(5 - n),
    async render(body) {
      let d;
      try {
        const r = await fetch(S.server.replace(/\/$/, '') + '/api/reviews', {
          signal: timeoutSignal(15000), headers: S.token ? { Authorization: `Bearer ${S.token}` } : {},
        });
        d = await r.json(); if (!r.ok) throw new Error();
      } catch (_) {
        body.innerHTML = `<p>${t("Reviews need the game server, and it can't be reached right now. Check your internet connection and try again.")}</p>`;
        return;
      }
      const max = Math.max(1, ...d.counts);
      const mine = d.mine;
      this.picked = mine?.stars || 0;
      const canWrite = S.mode === 'live' && S.token;
      body.innerHTML = `
        <div class="rv-summary">
          <div><b>${d.count ? d.average.toFixed(1) : '–'}</b><span class="rv-stars">${this.stars(Math.round(d.average))}</span>
          <span class="meta">${t(d.count === 1 ? '1 review' : '{n} reviews', { n: d.count })}</span></div>
          <ol class="rv-bars" aria-label="${t('Ratings')}">${[5, 4, 3, 2, 1].map(n => `<li><span>${n}★</span><i><i style="width:${Math.round(d.counts[n - 1] / max * 100)}%"></i></i><small>${d.counts[n - 1]}</small></li>`).join('')}</ol>
        </div>
        <section class="rv-write">
          ${canWrite ? `
            <h2>${t(mine ? 'Your review' : 'Rate Vistr')}</h2>
            ${mine?.status === 'held' ? `<p class="meta">${t('Your review is waiting for approval.')}</p>` : ''}
            <form data-review>
              <div class="rv-pick" role="radiogroup" aria-label="${t('Stars')}">${[1, 2, 3, 4, 5].map(n => `<button type="button" role="radio" data-star="${n}" aria-label="${t(n > 1 ? '{n} stars' : '1 star', { n })}">★</button>`).join('')}</div>
              <textarea name="text" rows="3" maxlength="500" placeholder="${esc(t('What do you like? What could be better? (optional)'))}">${esc(mine?.text || '')}</textarea>
              <p class="form-status" data-status role="status"></p>
              <button type="submit" class="btn primary">${t(mine ? 'Update my review' : 'Post review')}</button>
            </form>` : `
            <p>${t('Played Vistr? Go online to rate it and write a review.')}</p>
            <button type="button" class="btn" data-go-review>${t('Go online')}</button>`}
        </section>
        <h2>${t('What players say')}</h2>
        <ul class="rv-list">${d.reviews.map(r => `<li><span class="rv-stars">${this.stars(r.stars)}</span> <b>${t('Player {p}', { p: esc(r.playerCode) })}</b>
          <small>${new Date(r.updatedAt).toLocaleDateString(S.lang)}</small>${r.text ? `<p>${esc(r.text)}</p>` : ''}</li>`).join('') || `<li class="meta">${t('No reviews yet. Be the first!')}</li>`}</ul>`;
      const pick = n => { this.picked = n; $$('[data-star]', body).forEach(b => { const on = Number(b.dataset.star) <= n; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(Number(b.dataset.star) === n)); }); };
      pick(this.picked);
      $('.rv-pick', body)?.addEventListener('click', e => { const b = e.target.closest('[data-star]'); if (b) pick(Number(b.dataset.star)); });
      $('[data-go-review]', body)?.addEventListener('click', () => { $('#reader').close(); goLive(); });
      $('form[data-review]', body)?.addEventListener('submit', async e => {
        e.preventDefault();
        const f = e.target, status = $('[data-status]', f);
        if (!this.picked) { status.textContent = t('Tap the stars to rate first.'); status.className = 'form-status bad'; return; }
        try {
          const r = await api('POST', '/api/reviews', { stars: this.picked, text: f.text.value });
          toast(t(r.held ? 'Thanks! Your review will appear once it is approved.' : 'Thanks for your review!'));
          this.render(body);
        } catch (err) { status.textContent = err.message; status.className = 'form-status bad'; }
      });
    },
  };

  // ───────────────────────── menu ─────────────────────────
  // About, How to play, Privacy and Terms are plain pages (also published on the
  // server for Google Play); the menu shows them inside the app, so they work offline.
  const Menu = {
    titles: { about: 'About Vistr', 'how-to': 'How to play', privacy: 'Privacy & policies', terms: 'Terms & conditions', contact: 'Contact us', reviews: 'Reviews' },
    open() {
      const m = $('#menu');
      renderLangPicker();
      $('[data-ad-privacy]', m).hidden = !NativeAds.privacyChoices;
      if (!m.open) m.showModal();
    },
    async page(name) {
      const r = $('#reader'), body = $('[data-reader-body]', r);
      $('[data-reader-title]', r).textContent = t(this.titles[name] || '');
      body.innerHTML = `<p class="hint">${t('Loading…')}</p>`;
      if (!r.open) r.show();            // not modal: the top bar stays usable above it
      r.dataset.page = name;
      if (name === 'reviews') return Reviews.render(body);
      try {
        // About and How to play exist in every language; the others are shared pages.
        const own = (name === 'about' || name === 'how-to') && S.lang !== 'en' ? `${name}.${S.lang}.html` : null;
        const get = f => fetch(f).then(x => { if (!x.ok) throw new Error(); return x.text(); });
        const html = own ? await get(own).catch(() => get(`${name}.html`)) : await get(`${name}.html`);
        const main = new DOMParser().parseFromString(html, 'text/html').querySelector('main');
        main.querySelector('.page-nav')?.remove();
        main.querySelector('h1')?.remove();          // the reader shows the title in its header
        body.innerHTML = main.innerHTML;
        translateDom(body);
        if ((name === 'privacy' || name === 'terms') && S.lang !== 'en') body.insertAdjacentHTML('afterbegin', `<p class="note">${t('This page is in English, and the English version applies.')}</p>`);
        if (name === 'contact') Contact.bind(body);
      } catch (_) {
        body.innerHTML = `<p>${t('This page could not be opened. Check your connection and try again.')}</p>`;
      }
      body.scrollTop = 0;
    },
    async adPrivacy() {
      try { await NativeAds.plugin()?.showPrivacyOptionsForm(); }
      catch (_) { toast(t('Ad privacy choices are not available right now.')); }
    },
  };
  (() => {
    const menu = $('#menu'), reader = $('#reader');
    menu.addEventListener('click', e => { if (e.target === menu) menu.close(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && reader.open && !menu.open) reader.close(); });
    // The top bar, on every screen
    $('#appbar').addEventListener('click', e => {
      const a = e.target.closest('[data-bar]')?.dataset.bar; if (!a) return;
      if (a === 'menu') return Menu.open();
      const busy = S.screen === 'game' || S.screen === 'ready';
      // "Home" always re-resolves where this player belongs (plain home screen, or Blackboard for
      // a teacher) rather than just checking if a screen named "home" is already showing - "home"
      // only means home for a non-teacher; a teacher can be on the plain screen on purpose (the
      // "Play Vistr" escape hatch) and tapping Home from there must still send them back to Blackboard.
      if (a === 'home') { reader.close(); if (!busy && S.screen !== 'signin') goMain(); return; }
      if (a === 'blackboard') { if (busy) return toast(t('Finish or end this round first.')); reader.close(); Blackboard.show(); return; }
      if (a === 'toggle-net') {
        if (busy) return toast(t('Finish or end this round first.'));
        reader.close();
        if (S.mode === 'live') { goStandalone(); toast(t("You're offline. Solo games only.")); } else goLive();
      }
    });
    menu.addEventListener('click', e => {
      if (e.target.closest('[data-close]')) return menu.close();
      const page = e.target.closest('[data-page]')?.dataset.page;
      if (page) { menu.close(); Menu.page(page); }
      if (e.target.closest('[data-ad-privacy]')) { menu.close(); Menu.adPrivacy(); }
    });
    reader.addEventListener('click', e => {
      if (e.target.closest('[data-close]')) return reader.close();
      if (e.target.closest('[data-back]')) { reader.close(); return Menu.open(); }
      const a = e.target.closest('a[href]'); if (!a) return;
      const href = a.getAttribute('href');
      const own = href.match(/^([\w-]+)\.html$/);
      if (own) { e.preventDefault(); return Menu.page(own[1]); }   // links between the pages stay in the reader
      if (isNative && /^https?:/.test(href)) { e.preventDefault(); location.href = href; } // opens the phone's browser
    });
  })();

  // ───────────────────────── language ─────────────────────────
  // A round in progress keeps its language; a solo round that hasn't started is simply dropped.
  const langLocked = () => S.screen === 'game' || (S.screen === 'ready' && S.match?.mode === 'duo');
  function renderLangPicker() {
    $$('[data-lang]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.lang === S.lang)));
    const note = $('[data-lang-note]');
    if (note) { note.textContent = t('Finish or end this round first.'); note.hidden = !langLocked(); }
    $('.lang-chips')?.classList.toggle('locked', langLocked());
  }
  // Display names for menu-only languages (no E.LANGS entry, since there's no word list to match).
  const UI_ONLY_LANG_NAMES = { zh: '中文', hi: 'हिन्दी' };
  const langDisplayName = l => E.LANGS[l]?.name || UI_ONLY_LANG_NAMES[l] || l;
  async function setLang(l) {
    if (!(E.LANGS[l] || I18N[l]) || l === S.lang) return;
    if (langLocked()) { renderLangPicker(); replay($('[data-lang-note]'), 'show'); return; }   // shown in the menu itself
    if (S.screen === 'ready') {                       // solo, not started yet: cancel it, then switch
      try { if (!S.match?.local) await api('POST', '/api/match/quit'); } catch (_) {}
      S.match = null; S.screen = 'home';
    }
    S.lang = l; saved('vistr.lang', l);
    document.documentElement.lang = l;
    document.documentElement.dir = E.LANGS[l]?.rtl ? 'rtl' : 'ltr';
    translateDom(document.body);                     // top bar, menu, dialogs
    renderLangPicker();
    setNet(S.mode === 'live' ? 'online' : 'offline');
    if ($('#reader').open) Menu.page($('#reader').dataset.page);
    if (S.screen === 'home' || S.screen === 'results') showHome();
    else if (S.screen) translateDom(app);
    if (S.mode === 'live' && S.token) { connectEvents(); checkIn(); }   // others see your new language
    toast(E.LANGS[l]
      ? t('Language: {l}. Words are now in {l} too.', { l: langDisplayName(l) })
      : t('Language: {l}. The words to guess stay in English for now.', { l: langDisplayName(l) }));
  }
  $('#menu').addEventListener('click', e => { const b = e.target.closest('[data-lang]'); if (b) setLang(b.dataset.lang); });

  // Back from memoryq.com with a one-time code (#mq=...): swap it for a Vistr sign-in.
  const mqCode = (location.hash.match(/[#&]mq=([A-Za-z0-9_-]{20,})/) || [])[1];
  if (mqCode) { try { history.replaceState(null, '', location.pathname + location.search); } catch (_) {} }

  // The phone app checks memoryq.com/download for a newer version and offers it (Android asks before installing).
  const newer = (a, b) => {   // is version a newer than b? (1.10.0 > 1.9.2)
    const x = String(a).split(/[.-]/).map(n => parseInt(n, 10) || 0), y = String(b).split(/[.-]/).map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
    return false;
  };
  async function checkForUpdate() {
    const mine = window.VISTR_APP_VERSION;
    // The Google Play version is updated by Google Play only (Play does not allow apps to update themselves).
    if (!isNative || !mine || window.VISTR_STORE === 'play') return;
    try {
      const d = await fetch(`${window.VISTR_MEMORYQ || 'https://memoryq.com'}/download/versions.json`, { cache: 'no-store' }).then(r => r.json());
      const it = (d.apps || []).find(a => a.id === 'vistr' || String(a.name).toLowerCase() === 'vistr');
      if (!it || !it.version || !newer(it.version, mine)) return;
      if (saved('vistr.skipUpdate') === it.version) return;
      const bar = document.createElement('div');
      bar.className = 'update-bar'; bar.setAttribute('role', 'status');
      bar.innerHTML = `<p><b>${t('A new Vistr is ready')}</b><br><small>${t('Version {v} (you have {m})', { v: it.version, m: mine })}</small></p>`
        + `<button class="btn primary" type="button" data-update>${t('Update')}</button><button class="x" type="button" data-later aria-label="${t('Later')}">\u00d7</button>`;
      document.body.appendChild(bar);
      bar.querySelector('[data-update]').onclick = () => { toast(t('Downloading - then tap the file and Install.')); location.href = it.url; };
      bar.querySelector('[data-later]').onclick = () => { saved('vistr.skipUpdate', it.version); bar.remove(); };
    } catch (_) { /* offline: try next time */ }
  }

  // Games the Memoryq super-admin has not opened to everyone yet: their card on the home screen is hidden.
  async function checkGames() {
    try {
      const d = await fetch(`${window.VISTR_MEMORYQ || 'https://memoryq.com'}/api/games`, { cache: 'no-store' }).then(r => r.json());
      (d.games || []).forEach(g => { document.body.classList.toggle('no-' + g.key, g.public === false); document.body.classList.toggle('yes-' + g.key, g.public === true); });
    } catch (_) { /* offline: as it was */ }
  }

  // ───────────────────────── Blackboard: classes, groups, assignments ─────────────────────────
  // A teacher is any signed-in player who has created at least one class. The student side (joined
  // classes + a "join a class" form) lives on the home screen; the teacher side is its own screen.
  const Classroom = {
    async show() {
      if (S.mode !== 'live' || !S.token) return;
      try {
        const r = await api('GET', '/api/classes/mine');
        S.classroom = r;
        this.renderJoined(r.joined || []);
        const pill = $('[data-bar=blackboard]'); if (pill) pill.hidden = !r.teacher;
      } catch (_) { /* no classroom yet, or offline: card stays hidden */ }
    },
    renderJoined(joined) {
      const card = $('[data-classes-card]'); if (!card) return;
      card.hidden = !joined.length;
      $('[data-my-classes]', card).innerHTML = joined.map(c => `
        <div class="my-class">
          <b>${esc(c.name)}</b>
          <span class="hint">${c.group ? t('Group {l}', { l: c.group.letter }) : t('Not yet in a group')}</span>
          ${c.assignment
            ? (!c.assignment.live
              ? `<span class="hint">${t('Assignment closed - ask your teacher to open it')}</span>`
              : c.assignment.paused
                ? `<span class="hint">${t('Paused by your teacher - hang tight')}</span>`
                : `<button class="btn primary" type="button" data-action="play-assignment" data-class="${esc(c.assignment.classId)}" data-group="${esc(c.assignment.groupId)}" data-level="${esc(c.assignment.level)}" data-intensity="${esc(c.assignment.intensity)}" data-lang="${esc(c.assignment.lang)}">${t('Play: {n} letters, {i}', { n: c.assignment.level, i: ilabel(c.assignment.intensity) })}</button>`)
            : ''}
          ${c.assignment?.resultsReleased ? `
          <button class="link" type="button" data-action="my-results" data-class="${esc(c.assignment.classId)}" data-group="${esc(c.assignment.groupId)}">${t('See results')}</button>
          <div class="bb-table-wrap" data-my-results="${esc(c.assignment.groupId)}" hidden></div>` : ''}
        </div>`).join('');
    },
    async showResults(classId, groupId) {
      const box = $(`[data-my-results="${groupId}"]`); if (!box) return;
      if (!box.hidden) { box.hidden = true; return; }
      try {
        const r = await api('GET', `/api/class/results/mine?classId=${encodeURIComponent(classId)}&groupId=${encodeURIComponent(groupId)}`);
        box.hidden = false;
        box.innerHTML = r.rows.length
          ? `<table class="bb-table"><tr><th>${t('Student')}</th><th>${t('Games')}</th><th>${t('Points')}</th><th>${t('Best')}</th></tr>${r.rows.map(row => `<tr><td>${esc(row.name || t('Player {p}', { p: row.code }))}</td><td>${row.games}</td><td>${row.points}</td><td>${row.best}</td></tr>`).join('')}</table>`
          : `<p class="hint">${t('No results yet.')}</p>`;
      } catch (e) { toast(e.message); }
    },
  };
  const Blackboard = {
    classes: [], openId: null, bound: false,
    async show() {
      mount('blackboard', 'blackboard');
      this.bind();
      await guard(() => this.refresh());
      this.renderList();
    },
    async refresh() {
      const r = await api('GET', '/api/classes/mine');
      S.classroom = r;
      this.classes = r.taught || [];
    },
    setClass(c) {
      const i = this.classes.findIndex(x => x.id === c.id);
      if (i >= 0) this.classes[i] = c; else this.classes.push(c);
    },
    renderList() {
      const box = $('[data-bb-classes]'); if (!box) return;
      box.innerHTML = this.classes.length ? this.classes.map(c => `
        <div class="bb-class">
          <button type="button" class="bb-class-head" data-action="bb-open" data-id="${esc(c.id)}">
            <b>${esc(c.name)}</b><span class="bb-code">${t('Code: {c}', { c: c.code })}</span><span class="bb-count">${t('{n} students', { n: c.members.length })}</span>
          </button>
          ${this.openId === c.id ? this.detailHtml(c) : ''}
        </div>`).join('')
        : `<p class="hint">${t('No classes yet. Create one below and share its code with your students.')}</p>`;
    },
    detailHtml(c) {
      const ungrouped = c.members.filter(m => !m.groupId);
      return `
        <div class="bb-class-body">
          <div class="bb-row">
            <form class="inline" data-rename="${esc(c.id)}"><input name="name" value="${esc(c.name)}" maxlength="80" required><button class="btn" type="submit">${t('Rename')}</button></form>
            <button class="btn danger" type="button" data-action="bb-delete" data-id="${esc(c.id)}">${t('Delete class')}</button>
          </div>
          <div class="bb-groups">
            ${c.groups.map(g => this.groupHtml(c, g)).join('') || `<p class="hint">${t('No groups yet.')}</p>`}
          </div>
          <form class="inline" data-addgroup="${esc(c.id)}">
            <input name="letter" maxlength="1" placeholder="${esc(t('Letter'))}" title="${esc(t('Letter (optional) - leave blank to pick the next free one'))}" style="max-width:70px">
            <button class="btn" type="submit">${t('Add group')}</button>
          </form>
          ${ungrouped.length ? `
          <div class="bb-ungrouped">
            <p class="hint">${t('Not yet in a group:')}</p>
            ${ungrouped.map(m => this.memberRow(c, m)).join('')}
          </div>` : ''}
        </div>`;
    },
    memberRow(c, m, exceptGroupId) {
      if (m.slot) {   // a pre-built roster seat: no real student yet
        return `
          <div class="bb-member bb-member-slot">
            <span>${esc(m.name)} <i class="hint">${t('not signed in yet - code {c}', { c: m.slotCode })}</i></span>
            <button class="btn quiet" type="button" data-action="bb-remove-slot" data-class="${esc(c.id)}" data-slot="${esc(m.id)}">${t('Remove')}</button>
          </div>`;
      }
      return `
        <div class="bb-member">
          <span>${esc(m.name || t('Player {p}', { p: m.code }))}</span>
          <select data-move="${esc(c.id)}" data-player="${esc(m.id)}">
            <option value="">${exceptGroupId ? t('Move out') : t('Move to…')}</option>
            ${c.groups.filter(g => g.id !== exceptGroupId).map(g => `<option value="${esc(g.id)}">${esc(t('Group {l}', { l: g.letter }))}</option>`).join('')}
          </select>
        </div>`;
    },
    groupHtml(c, g) {
      const a = c.assignments.find(x => x.groupId === g.id);
      const members = c.members.filter(m => m.groupId === g.id);
      return `
        <div class="bb-group">
          <div class="bb-group-head">
            <b>${esc(t('Group {l}', { l: g.letter }))}</b><span>${t('{n} students', { n: members.length })}</span>
            <button class="btn quiet" type="button" data-action="bb-remove-group" data-class="${esc(c.id)}" data-group="${esc(g.id)}">${t('Remove')}</button>
          </div>
          <div class="bb-members">
            ${members.map(m => this.memberRow(c, m, g.id)).join('') || `<p class="hint">${t('No students in this group yet.')}</p>`}
          </div>
          <div class="bb-row">
            <form class="inline" data-addmember="${esc(c.id)}" data-group="${esc(g.id)}">
              <input name="code" inputmode="numeric" maxlength="8" placeholder="${esc(t('Player ID'))}">
              <button class="btn" type="submit">${t('Add player')}</button>
            </form>
            <form class="inline" data-addroster="${esc(c.id)}" data-group="${esc(g.id)}">
              <input name="name" maxlength="60" placeholder="${esc(t('Name'))}">
              <button class="btn" type="submit">${t('Add seat')}</button>
            </form>
          </div>
          <form class="bb-assignment" data-assign="${esc(c.id)}" data-group="${esc(g.id)}">
            <select name="level">${[4, 5, 6, 7].map(n => `<option value="${n}" ${a?.level === n ? 'selected' : ''}>${t('{n} letters', { n })}</option>`).join('')}</select>
            <select name="intensity">${['learner', 'intermediate', 'advanced'].map(v => `<option value="${v}" ${a?.intensity === v ? 'selected' : ''}>${esc(ilabel(v))}</option>`).join('')}</select>
            <select name="lang">${Object.keys(E.LANGS).map(l => `<option value="${l}" ${a?.lang === l ? 'selected' : ''}>${esc(E.LANGS[l].name)}</option>`).join('')}</select>
            <button class="btn" type="submit">${a ? t('Save') : t('Create assignment')}</button>
            ${a ? `<button class="btn ${a.live ? 'primary' : ''}" type="button" data-action="bb-live" data-class="${esc(c.id)}" data-group="${esc(g.id)}" data-live="${a.live ? '0' : '1'}">${a.live ? t('Live - tap to close') : t('Closed - tap to go live')}</button>` : ''}
            ${a?.live ? `<button class="btn ${a.paused ? 'primary' : ''}" type="button" data-action="bb-pause" data-class="${esc(c.id)}" data-group="${esc(g.id)}" data-paused="${a.paused ? '0' : '1'}">${a.paused ? t('Paused - tap to resume') : t('Pause')}</button>` : ''}
          </form>
          ${a ? `<button class="link" type="button" data-action="bb-results" data-class="${esc(c.id)}" data-group="${esc(g.id)}">${t('View results')}</button>
          <button class="link" type="button" data-action="bb-reset" data-class="${esc(c.id)}" data-group="${esc(g.id)}">${t('Reset group results')}</button>
          <button class="link" type="button" data-action="bb-release" data-class="${esc(c.id)}" data-group="${esc(g.id)}" data-released="${a.resultsReleased ? '0' : '1'}">${a.resultsReleased ? t('Showing results to students - tap to hide') : t('Release results to students')}</button>` : ''}
          <div class="bb-results" data-results="${esc(g.id)}" hidden></div>
        </div>`;
    },
    async showResults(classId, groupId) {
      const box = $(`[data-results="${groupId}"]`); if (!box) return;
      if (!box.hidden) { box.hidden = true; return; }
      const r = await api('GET', `/api/class/results?classId=${classId}&groupId=${groupId}`);
      box.hidden = false;
      box.innerHTML = r.rows.length
        ? `<table class="bb-table"><tr><th>${t('Student')}</th><th>${t('Games')}</th><th>${t('Points')}</th><th>${t('Best')}</th></tr>${r.rows.map(row => `<tr><td>${esc(row.name || t('Player {p}', { p: row.code }))}</td><td>${row.games}</td><td>${row.points}</td><td>${row.best}</td></tr>`).join('')}</table>`
        : `<p class="hint">${t('No students in this group yet.')}</p>`;
    },
    bind() {
      if (this.bound) return; this.bound = true;
      app.addEventListener('click', e => {
        if (S.screen !== 'blackboard') return;
        const btn = e.target.closest('[data-action]'); if (!btn) return;
        const a = btn.dataset.action;
        if (a === 'bb-play') return showHome();
        if (a === 'bb-open') { this.openId = this.openId === btn.dataset.id ? null : btn.dataset.id; this.renderList(); return; }
        if (a === 'bb-delete') return guard(async () => {
          if (!confirm(t('Delete this class? This cannot be undone.'))) return;
          await api('POST', '/api/class/delete', { classId: btn.dataset.id });
          this.classes = this.classes.filter(c => c.id !== btn.dataset.id);
          if (this.openId === btn.dataset.id) this.openId = null;
          this.renderList();
        });
        if (a === 'bb-remove-group') return guard(async () => { const r = await api('POST', '/api/class/group/remove', { classId: btn.dataset.class, groupId: btn.dataset.group }); this.setClass(r.class); this.renderList(); });
        if (a === 'bb-live') return guard(async () => { const r = await api('POST', '/api/class/assignment/live', { classId: btn.dataset.class, groupId: btn.dataset.group, live: btn.dataset.live === '1' }); this.setClass(r.class); this.renderList(); });
        if (a === 'bb-pause') return guard(async () => {
          const paused = btn.dataset.paused === '1';
          const r = await api('POST', '/api/class/assignment/pause', { classId: btn.dataset.class, groupId: btn.dataset.group, paused });
          this.setClass(r.class); this.renderList(); toast(paused ? t('Paused. Anyone already playing is stopped right where they are.') : t('Resumed.'));
        });
        if (a === 'bb-release') return guard(async () => {
          const released = btn.dataset.released === '1';
          const r = await api('POST', '/api/class/assignment/release', { classId: btn.dataset.class, groupId: btn.dataset.group, released });
          this.setClass(r.class); this.renderList(); toast(released ? t('Students can now see this group’s results.') : t('Results hidden from students again.'));
        });
        if (a === 'bb-remove-slot') return guard(async () => {
          const r = await api('POST', '/api/class/roster/remove', { classId: btn.dataset.class, slotId: btn.dataset.slot });
          this.setClass(r.class); this.renderList();
        });
        if (a === 'bb-results') return guard(() => this.showResults(btn.dataset.class, btn.dataset.group));
        if (a === 'bb-reset') return guard(async () => {
          if (!confirm(t("Reset this group's results? Students keep their own stats; only the group view resets."))) return;
          await api('POST', '/api/class/group/reset', { classId: btn.dataset.class, groupId: btn.dataset.group });
          toast(t('Group results reset.'));
        });
      });
      app.addEventListener('submit', e => {
        if (S.screen !== 'blackboard') return;
        const f = e.target;
        if (f.matches('[data-form=bb-new-class]')) {
          e.preventDefault();
          guard(async () => { const r = await api('POST', '/api/class', { name: f.name.value }); this.classes.push(r.class); this.openId = r.class.id; f.reset(); this.renderList(); });
        } else if (f.dataset.rename) {
          e.preventDefault();
          guard(async () => { const r = await api('POST', '/api/class/rename', { classId: f.dataset.rename, name: f.name.value }); this.setClass(r.class); this.renderList(); toast(t('Renamed.')); });
        } else if (f.dataset.addgroup) {
          e.preventDefault();
          guard(async () => { const r = await api('POST', '/api/class/group/add', { classId: f.dataset.addgroup, letter: f.letter.value }); this.setClass(r.class); this.renderList(); });
        } else if (f.dataset.assign) {
          e.preventDefault();
          guard(async () => {
            const r = await api('POST', '/api/class/assignment', { classId: f.dataset.assign, groupId: f.dataset.group, level: Number(f.level.value), intensity: f.intensity.value, lang: f.lang.value });
            this.setClass(r.class); this.renderList(); toast(t('Assignment saved.'));
          });
        } else if (f.dataset.addmember) {
          e.preventDefault();
          guard(async () => {
            const r = await api('POST', '/api/class/member/add', { classId: f.dataset.addmember, groupId: f.dataset.group, code: f.code.value.trim() });
            this.setClass(r.class); f.reset(); this.renderList(); toast(t('Added.'));
          });
        } else if (f.dataset.addroster) {
          e.preventDefault();
          guard(async () => {
            const r = await api('POST', '/api/class/roster/add', { classId: f.dataset.addroster, groupId: f.dataset.group, name: f.name.value });
            this.setClass(r.class); f.reset(); this.renderList(); toast(t('Seat added - code {c}.', { c: r.slot.slotCode }));
          });
        }
      });
      app.addEventListener('change', e => {
        if (S.screen !== 'blackboard') return;
        const sel = e.target.closest('select[data-move]'); if (!sel || !sel.value) return;
        guard(async () => { const r = await api('POST', '/api/class/group/move', { classId: sel.dataset.move, playerId: sel.dataset.player, groupId: sel.value }); this.setClass(r.class); this.renderList(); });
      });
    },
  };

  async function boot() {
    checkForUpdate();
    checkGames();
    if (window.VISTR_STORE === 'play') {   // the Google Play version (13+) has the word game only; Spot What's Missing is on the website
      for (const tpl of document.querySelectorAll('template')) tpl.content.querySelectorAll('a[href="missing/"]').forEach(a => a.remove());
      document.querySelectorAll('a[href="missing/"]').forEach(a => a.remove());
    }
    document.documentElement.lang = S.lang;
    document.documentElement.dir = E.LANGS[S.lang]?.rtl ? 'rtl' : 'ltr';
    translateDom(document.body);
    renderLangPicker();
    NativeAds.init().then(on => { if (on) Ads.showBanner(); });
    try { if (!Ads.data) Ads.load(); } catch (_) {}
    if (mqCode && /[?&]link=1/.test(location.search) && S.token) {   // back from memoryq.com to link this Player ID
      try { history.replaceState(null, '', location.pathname); } catch (_) {}
      try {
        const r = await api('POST', '/api/auth/memoryq', { code: mqCode, link: true });
        if (S.player) S.player.mq = r.linked;
        toast(t('Linked to your Memoryq account {u}. One account for all Vistr games.', { u: r.linked }));
      } catch (e) { toast(e.message); }
    } else if (mqCode) {
      S.mode = 'live'; saved('vistr.mode', 'live');
      try {
        const r = await api('POST', '/api/auth/memoryq', { code: mqCode });
        signedIn(r, r.remember !== false);
        if (r.isNew) showWelcome(true);
        else await goMain(t("You're online as Player {p}.", { p: r.player.code }));
        return;
      } catch (e) { toast(e.message); }
    }
    if (S.mode !== 'live') return showHome();
    app.innerHTML = `<section class="screen narrow"><p class="lead">${t('Connecting…')}</p></section>`;
    if (!(await reachable(S.server).catch(() => false))) {
      if (!hostedServer()) return offlineFallback();
      // Probably asleep: let them play solo now and go online by itself once it's awake.
      offlineFallback(t("Waking up the game server. Play solo meanwhile; you'll go online by yourself."));
      goLive({ background: true });
      return;
    }
    if (!S.token && !(await signInWithKnownId())) return showSignIn();
    try {
      const r = await api('GET', '/api/me');
      S.player = r.player; saved('vistr.lastId', r.player.code);
      await becomeAvailable();
      connectEvents();
      if (r.match?.status === 'playing') {
        S.match = r.match;
        startGame({ ...r.match, startWord: r.match.startWord });
        Object.assign(S.game, { current: r.me.current, draft: [...r.me.current], seq: r.me.lastSeq, streak: r.me.streak || 0, chain: [{ word: r.match.startWord, valid: true }, ...r.me.chain] });
        renderStreak();
        $('[data-myscore]').textContent = r.match.players.find(p => p.me).score;
        renderDrums(); renderChain();
      } else if (r.match?.status === 'pending') { S.match = r.match; showReady(); }
      else await goMain();
    } catch (e) {
      if (!S.token) return; // signed out by 401
      offlineFallback();
    }
  }

  if ('serviceWorker' in navigator && !isNative && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  // Whatever happens at start-up, never leave a blank screen: fall back to standalone.
  boot().catch(() => { S.mode = 'standalone'; showHome(); });
})();

document.addEventListener('click', e => { const a = e.target.closest && e.target.closest('[data-kids-card]'); if (a && !confirm('Switch to Kids mode? It uses 3-letter words. To come back, a grown-up closes Kids mode.')) e.preventDefault(); });
