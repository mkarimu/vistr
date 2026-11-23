// Tiny JSON store. Always keeps a local file (db.json). On a host whose disk is
// wiped on restart (free Render, Koyeb ...), set UPSTASH_REDIS_REST_URL and
// UPSTASH_REDIS_REST_TOKEN and the data is also kept in a free Upstash Redis
// database: loaded at start-up, saved every few seconds, and flushed on shutdown.
// Swap for Postgres or SQLite when you outgrow it (the functions below are the only API used).
const fs = require('fs');
const path = require('path');

const FILE = process.env.VISTR_DB || path.join(__dirname, 'data', 'db.json');
// The play-by-play log can grow to tens of thousands of rows, so it lives in its own file
// and is saved on its own slower, non-blocking schedule - not re-written with every other change,
// which would otherwise make every save pause the whole server for longer as the log grows.
const PLAYS_FILE = process.env.VISTR_PLAYS_DB || path.join(path.dirname(FILE), 'plays.json');

let db = { players: {}, sessions: {}, results: [], adStats: {}, messages: [], reviews: {}, stats: {}, activity: [], guests: {}, plays: [], classes: {} };
try {
  db = { ...db, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
} catch (_) { /* first run */ }
try {
  db.plays = JSON.parse(fs.readFileSync(PLAYS_FILE, 'utf8'));
} catch (_) { /* first run, or an older save that still has plays in db.json: keep what load above found */ }

const PARTS = ['players', 'sessions', 'results', 'adStats', 'messages', 'reviews', 'stats', 'activity', 'guests', 'plays', 'classes'];
let timer = null, playsTimer = null, playsWriting = false, playsAgain = false;
function save(part) {
  if (REMOTE) { if (part) dirty.add(part); else PARTS.forEach(x => dirty.add(x)); scheduleRemote(); }
  if (part === 'plays') { schedulePlaysSave(); return; }
  clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      const tmp = FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ ...db, plays: undefined }));
      fs.renameSync(tmp, FILE);
    } catch (e) { if (!REMOTE) console.error('Could not save', FILE, e.message); }
  }, 200);
}
function schedulePlaysSave() {
  clearTimeout(playsTimer);
  playsTimer = setTimeout(writePlays, 2000);
}
function writePlays() {
  if (playsWriting) { playsAgain = true; return; }
  playsWriting = true;
  const text = JSON.stringify(db.plays);
  fs.mkdir(path.dirname(PLAYS_FILE), { recursive: true }, () => {
    const tmp = PLAYS_FILE + '.tmp';
    fs.writeFile(tmp, text, (e) => {
      if (e) { playsWriting = false; console.error('Could not save', PLAYS_FILE, e.message); return; }
      fs.rename(tmp, PLAYS_FILE, (e2) => {
        playsWriting = false;
        if (e2) { console.error('Could not save', PLAYS_FILE, e2.message); }
        if (playsAgain) { playsAgain = false; schedulePlaysSave(); }
      });
    });
  });
}

// ── Optional Upstash Redis copy (plain HTTPS, no extra packages) ──
const REMOTE = process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
  ? { url: process.env.UPSTASH_REDIS_REST_URL.replace(/\/$/, ''), token: process.env.UPSTASH_REDIS_REST_TOKEN } : null;
const KEY = part => `vistr:${part}`;
const REMOTE_EVERY_MS = Number(process.env.REMOTE_SAVE_MS || 10_000);
const dirty = new Set();
let remoteTimer = null, flushing = null;
async function redis(commands) {
  const r = await fetch(`${REMOTE.url}/pipeline`, {
    method: 'POST', headers: { Authorization: `Bearer ${REMOTE.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands), signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`Upstash answered ${r.status}`);
  const out = await r.json();
  const bad = out.find(x => x.error); if (bad) throw new Error(`Upstash: ${bad.error}`);
  return out.map(x => x.result);
}
function scheduleRemote() {
  if (!remoteTimer) remoteTimer = setTimeout(() => { remoteTimer = null; flushRemote(); }, REMOTE_EVERY_MS);
}
async function flushRemote() {
  if (!REMOTE || !dirty.size) return flushing;
  if (flushing) { await flushing; return flushRemote(); }
  const parts = [...dirty]; dirty.clear();
  flushing = redis(parts.map(p => ['SET', KEY(p), JSON.stringify(db[p] ?? null)]))
    .catch(e => { parts.forEach(p => dirty.add(p)); console.error('Saving to Upstash failed, will retry:', e.message); scheduleRemote(); })
    .finally(() => { flushing = null; });
  return flushing;
}
// Resolves once the data is loaded. Without Upstash that is straight away.
const ready = !REMOTE ? Promise.resolve() : (async () => {
  const got = await redis(PARTS.map(p => ['GET', KEY(p)]));
  if (got.every(v => v === null)) {
    console.log('Upstash is empty: copying this server\'s data there.');
    PARTS.forEach(p => dirty.add(p));
    await flushRemote();
  } else {
    PARTS.forEach((p, i) => { if (got[i] !== null) db[p] = JSON.parse(got[i]); });
    db.activity = db.activity || [];
    console.log(`Loaded ${Object.keys(db.players).length} players and ${db.results.length} results from Upstash.`);
  }
})();
// Hosts stop the server with SIGTERM (when it sleeps, restarts or redeploys): save first.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, () => {
    const done = () => process.exit(0);
    if (!REMOTE) return done();
    Promise.race([flushRemote(), new Promise(r => setTimeout(r, 8000))]).then(done, done);
  });
}

// Player IDs are plain numbers handed out in order: 10–99 first, then 100–999,
// then 1000–9999. So the first 90 players get 2 digits and nobody gets more than 4.
const FIRST_ID = 10, LAST_ID = 9999;

function findPlayerByEmail(email) {
  return Object.values(db.players).find(p => p.email === email) || null;
}
function findPlayerByName(name) {
  const n = String(name || '').trim().toLowerCase();
  return n ? Object.values(db.players).find(p => (p.name || '').toLowerCase() === n || (p.mq || '').toLowerCase() === n) || null : null;
}
function findPlayerByCode(code) {
  return Object.values(db.players).find(p => p.code === code) || null;
}
function getPlayer(id) { return db.players[id] || null; }

function nextCode() {
  // The lowest free number: while a player's email/account exists their ID stays theirs; once an admin deletes
  // the account for good, the number goes back into the pool and a gap is filled first.
  const used = new Set(Object.values(db.players).map(p => p.code));
  for (let n = FIRST_ID; n <= LAST_ID; n++) if (!used.has(String(n))) return String(n);
  throw new Error('All player IDs (10–9999) are taken.');
}

function createPlayer(email) {
  const id = require('crypto').randomUUID();
  db.players[id] = { id, email, code: nextCode(), createdAt: Date.now() };
  save('players');
  return db.players[id];
}

// Players saved by the first starter had IDs like "VX-4821"; give them a number.
for (const p of Object.values(db.players)) {
  if (!/^\d{2,4}$/.test(p.code)) { p.code = nextCode(); save('players'); }
}

// ttlMs: how long the sign-in lasts ("remember me for 30 days" = 30 days, not ticked = 1 day);
// none (older apps) = until the player signs out.
function createSession(playerId, ttlMs) {
  const token = require('crypto').randomBytes(32).toString('hex');
  db.sessions[token] = { playerId, createdAt: Date.now(), ...(ttlMs ? { expires: Date.now() + ttlMs } : {}) };
  save('sessions');
  return token;
}
// One device at a time: a new sign-in ends every other sign-in of the same player. Returns the tokens it ended.
function revokeOtherSessions(playerId, keepToken) {
  const gone = [];
  for (const [tok, s] of Object.entries(db.sessions)) if (s.playerId === playerId && tok !== keepToken) { delete db.sessions[tok]; gone.push(tok); }
  if (gone.length) save('sessions');
  return gone;
}
function playerForToken(token) {
  const s = token && db.sessions[token];
  if (s && s.expires && s.expires < Date.now()) { delete db.sessions[token]; save('sessions'); return null; }
  return s && s.playerId ? getPlayer(s.playerId) : null;
}
// One Memoryq account everywhere: a player can be linked to a Memoryq account (signed in through memoryq.com).
function findPlayerByMq(username) {
  const u = String(username || '').toLowerCase();
  return u ? Object.values(db.players).find(p => (p.mq || '').toLowerCase() === u) || null : null;
}
// The Memoryq super-admin changes a Player ID: 2-4 digits, not used by anyone, and free numbers are used lowest first.
function setCode(id, code) {
  const p = db.players[id]; if (!p) return { error: 'No such player.' };
  code = String(code || '').replace(/\D/g, '');
  if (!/^\d{2,4}$/.test(code)) return { error: 'A Player ID is 2 to 4 digits.' };
  if (Object.values(db.players).some(x => x.id !== id && x.code === code)) return { error: `Player ID ${code} belongs to another player.` };
  p.code = code; save('players');
  return {};
}
function linkMq(id, username) { const p = db.players[id]; if (p) { p.mq = username; save('players'); } return p; }
// Paused from memoryq.com (the super-admin or the moderator who added the player): the player cannot sign in or play.
function setPaused(id, on) {
  const p = db.players[id]; if (!p) return null;
  if (on) p.paused = true; else delete p.paused;
  if (on) for (const [tok, s] of Object.entries(db.sessions)) if (s.playerId === id) delete db.sessions[tok];
  save('players'); save('sessions');
  return p;
}
// The Memoryq super-admin opens admin.html without the ADMIN_KEY: an admin sign-in of its own.
function createAdminSession(mqUser, ttlMs) {
  const token = 'adm_' + require('crypto').randomBytes(32).toString('hex');
  db.sessions[token] = { admin: true, mq: mqUser, createdAt: Date.now(), expires: Date.now() + (ttlMs || 86400000) };
  save('sessions');
  return token;
}
function adminSessionOk(token) {
  const s = token && db.sessions[token];
  if (!s || !s.admin) return false;
  if (s.expires < Date.now()) { delete db.sessions[token]; save('sessions'); return false; }
  return true;
}
function deleteSession(token) { delete db.sessions[token]; save('sessions'); }

// Results: keep every player's 10 best per level (the spec's "top 10 saved").
function addResult(r) {
  db.results.push(r);
  const same = x => x.playerId === r.playerId && x.level === r.level && intensityOf(x) === intensityOf(r) && langOf(x) === langOf(r);
  const keep = new Set(db.results.filter(same).sort(byScore).slice(0, 10));
  db.results = db.results.filter(x => !same(x) || keep.has(x));
  save('results');
}
function byScore(a, b) { return b.score - a.score || a.finishedAt - b.finishedAt; }

// Results from before intensities existed count as Intermediate.
const intensityOf = r => r.intensity || 'intermediate';
const langOf = r => r.lang || 'en';   // results from before languages existed are English

function topTen(playerId, level, intensity = 'intermediate', lang = 'en') {
  return db.results.filter(x => x.playerId === playerId && x.level === level && intensityOf(x) === intensity && langOf(x) === lang).sort(byScore).slice(0, 10);
}

// All-time board: each player's single best game at the level.
function levelBoard(level, intensity = 'intermediate', lang = 'en', limit = 20) {
  const best = new Map();
  for (const r of db.results) {
    if (r.level !== level || intensityOf(r) !== intensity || langOf(r) !== lang) continue;
    const cur = best.get(r.playerId);
    if (!cur || byScore(r, cur) < 0) best.set(r.playerId, r);
  }
  return [...best.values()].sort(byScore).slice(0, limit)
    .map(r => ({ playerCode: getPlayer(r.playerId)?.code || '?', name: getPlayer(r.playerId)?.name || '', score: r.score, finishedAt: r.finishedAt }));
}

// ── Blackboard: a teacher's classes, groups and assignments ──
// A class belongs to the player who created it (its "teacher"); nothing else makes
// someone a teacher. Groups are lettered (A, B, C...) and meant to hold 3-7 students,
// but that's enforced by the UI, not here, so a teacher can rearrange freely mid-move.
const JOIN_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O/1/I: easy to read aloud
function uid(prefix) { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
// Class codes and per-student roster codes share one namespace (both are typed into the same
// "Join a class" box), so every new one is checked against both kinds everywhere, not just its own.
function allJoinCodes() {
  const out = new Set();
  for (const c of Object.values(db.classes)) {
    out.add(c.code);
    for (const m of Object.values(c.members)) if (m.slot && m.slotCode) out.add(m.slotCode);
  }
  return out;
}
function joinCode() {
  const used = allJoinCodes();
  let code;
  do { code = Array.from({ length: 6 }, () => JOIN_CODE_CHARS[Math.floor(Math.random() * JOIN_CODE_CHARS.length)]).join(''); }
  while (used.has(code));
  return code;
}
function classView(c) {
  return {
    id: c.id, name: c.name, code: c.code, createdAt: c.createdAt,
    groups: Object.values(c.groups).sort((a, b) => a.letter.localeCompare(b.letter)),
    assignments: Object.values(c.assignments),
    members: Object.entries(c.members).map(([id, m]) => m.slot
      ? { id, code: null, name: m.name, groupId: m.groupId, slot: true, slotCode: m.slotCode }
      : { id, code: getPlayer(id)?.code || '?', name: getPlayer(id)?.name || m.name || '', groupId: m.groupId }),
  };
}
function newClass(teacherId, name) {
  const c = { id: uid('c'), teacherId, name: String(name || '').trim().slice(0, 80) || 'Class', code: joinCode(),
    createdAt: Date.now(), groups: {}, assignments: {}, members: {} };
  db.classes[c.id] = c; save('classes');
  return c;
}
function getClass(id) { return db.classes[id] || null; }
function classesTaughtBy(teacherId) { return Object.values(db.classes).filter(c => c.teacherId === teacherId); }
function classesJoinedBy(playerId) { return Object.values(db.classes).filter(c => c.members[playerId]); }
function findClassByCode(code) { return Object.values(db.classes).find(c => c.code === String(code || '').trim().toUpperCase()) || null; }
function renameClass(id, name) {
  const c = db.classes[id]; if (!c) return null;
  c.name = String(name || '').trim().slice(0, 80) || c.name; save('classes'); return c;
}
function deleteClass(id) { const had = !!db.classes[id]; delete db.classes[id]; if (had) save('classes'); return had; }

// slotId: claim a specific pre-built roster slot (the student picked their name at join time).
// Claiming moves the slot's groupId and name onto the real player and removes the placeholder.
function joinClass(classId, playerId, slotId) {
  const c = db.classes[classId]; if (!c) return null;
  if (c.members[playerId]) return c;   // already a member: nothing to do
  const slot = slotId && c.members[slotId] && c.members[slotId].slot ? c.members[slotId] : null;
  if (slot) {
    c.members[playerId] = { groupId: slot.groupId, joinedAt: Date.now(), baseline: careerSnapshot(playerId), name: slot.name };
    if (slot.groupId && c.groups[slot.groupId]) c.groups[slot.groupId].memberIds = c.groups[slot.groupId].memberIds.map(id => id === slotId ? playerId : id);
    delete c.members[slotId];
  } else {
    c.members[playerId] = { groupId: null, joinedAt: Date.now(), baseline: careerSnapshot(playerId) };
  }
  save('classes');
  return c;
}
// A roster slot by its own one-student code (handed out on paper): claiming it needs no name pick.
function findSlotByCode(code) {
  const C = String(code || '').trim().toUpperCase();
  for (const c of Object.values(db.classes)) for (const [id, m] of Object.entries(c.members)) if (m.slot && m.slotCode === C) return { classId: c.id, slotId: id };
  return null;
}
// Unclaimed roster slots for a class, by its join code - so a student can pick their name
// before actually joining. Returns null if the class itself isn't found by that code.
function openRosterByCode(code) {
  const c = findClassByCode(code); if (!c) return null;
  return Object.entries(c.members).filter(([, m]) => m.slot).map(([id, m]) => ({ id, name: m.name }));
}
// Teacher builds a roster ahead of time: a named slot with its own join code, placed in a
// group right away if given one. A real student later claims it by name or by that code.
function addRosterSlot(classId, groupId, name) {
  const c = db.classes[classId]; if (!c) return null;
  if (groupId && !c.groups[groupId]) return null;
  const n = String(name || '').trim().slice(0, 60); if (!n) return null;
  const id = uid('r'), slotCode = joinCode();
  c.members[id] = { groupId: groupId || null, joinedAt: Date.now(), name: n, slot: true, slotCode };
  if (groupId) c.groups[groupId].memberIds.push(id);
  save('classes');
  return { id, name: n, slotCode, groupId: groupId || null };
}
function removeRosterSlot(classId, slotId) {
  const c = db.classes[classId]; if (!c || !c.members[slotId] || !c.members[slotId].slot) return false;
  delete c.members[slotId];
  Object.values(c.groups).forEach(g => { g.memberIds = g.memberIds.filter(id => id !== slotId); });
  save('classes'); return true;
}
// Teacher adds a student they already know the Player ID of, straight into the class (and,
// optionally, straight into a group) - no class code needed.
function addMemberDirect(classId, playerId, groupId) {
  const c = db.classes[classId]; if (!c) return null;
  if (groupId && !c.groups[groupId]) return null;
  if (!c.members[playerId]) c.members[playerId] = { groupId: null, joinedAt: Date.now(), baseline: careerSnapshot(playerId) };
  if (groupId) {
    Object.values(c.groups).forEach(g => { g.memberIds = g.memberIds.filter(id => id !== playerId); });
    c.groups[groupId].memberIds.push(playerId);
    c.members[playerId].groupId = groupId;
  }
  save('classes');
  return c;
}
function leaveClass(classId, playerId) {
  const c = db.classes[classId]; if (!c || !c.members[playerId]) return false;
  delete c.members[playerId];
  Object.values(c.groups).forEach(g => { g.memberIds = g.memberIds.filter(id => id !== playerId); });
  save('classes'); return true;
}

function addGroup(classId, letter) {
  const c = db.classes[classId]; if (!c) return null;
  const used = new Set(Object.values(c.groups).map(g => g.letter));
  let L = String(letter || '').trim().toUpperCase().slice(0, 1);
  if (!/[A-Z]/.test(L) || used.has(L)) { L = ''; for (let i = 0; i < 26; i++) { const x = String.fromCharCode(65 + i); if (!used.has(x)) { L = x; break; } } }
  const g = { id: uid('g'), letter: L, memberIds: [] };
  c.groups[g.id] = g; save('classes'); return g;
}
function removeGroup(classId, groupId) {
  const c = db.classes[classId]; if (!c || !c.groups[groupId]) return false;
  delete c.groups[groupId];
  Object.values(c.members).forEach(m => { if (m.groupId === groupId) m.groupId = null; });
  Object.keys(c.assignments).forEach(aid => { if (c.assignments[aid].groupId === groupId) delete c.assignments[aid]; });
  save('classes'); return true;
}
// Moves a student to groupId (or out of any group, with groupId falsy).
function moveStudent(classId, playerId, groupId) {
  const c = db.classes[classId]; if (!c || !c.members[playerId]) return null;
  if (groupId && !c.groups[groupId]) return null;
  Object.values(c.groups).forEach(g => { g.memberIds = g.memberIds.filter(id => id !== playerId); });
  if (groupId) c.groups[groupId].memberIds.push(playerId);
  c.members[playerId].groupId = groupId || null;
  save('classes'); return c;
}

function findAssignment(c, groupId) { return Object.values(c.assignments).find(a => a.groupId === groupId) || null; }
function setAssignment(classId, groupId, { level, intensity, lang }) {
  const c = db.classes[classId]; if (!c || !c.groups[groupId]) return null;
  let a = findAssignment(c, groupId);
  if (!a) { a = { id: uid('a'), groupId, live: false, createdAt: Date.now() }; c.assignments[a.id] = a; }
  if (level != null) a.level = level;
  if (intensity != null) a.intensity = intensity;
  if (lang != null) a.lang = lang;
  save('classes'); return a;
}
function setAssignmentLive(classId, groupId, live) {
  const c = db.classes[classId]; if (!c) return null;
  const a = findAssignment(c, groupId); if (!a) return null;
  a.live = !!live; if (!a.live) a.paused = false; save('classes'); return a;
}
// Freezes a live assignment mid-session: students already playing it are stopped where they
// are (server rejects further moves and pushes it live to anyone connected); students who
// haven't started yet simply can't start while paused. Resuming clears it the same way.
function setAssignmentPaused(classId, groupId, paused) {
  const c = db.classes[classId]; if (!c) return null;
  const a = findAssignment(c, groupId); if (!a || !a.live) return null;
  a.paused = !!paused; save('classes'); return a;
}
function assignmentFor(classId, groupId) {
  const c = db.classes[classId]; if (!c) return null;
  return findAssignment(c, groupId);
}
// Held back from students until the teacher taps "Release": the group comparison, not a
// student's own running score (which they always see while playing).
function setAssignmentReleased(classId, groupId, released) {
  const c = db.classes[classId]; if (!c) return null;
  const a = findAssignment(c, groupId); if (!a) return null;
  a.resultsReleased = !!released; save('classes'); return a;
}
function memberGroupId(classId, playerId) {
  const c = db.classes[classId]; return (c && c.members[playerId] && c.members[playerId].groupId) || null;
}
// A snapshot of what already counts toward a student's lifetime stats, so a class/group
// only shows what happened for it: games and points are shown as the difference since.
function careerSnapshot(playerId) {
  const c = careerOf(playerId); return c ? { games: c.games, points: c.points } : { games: 0, points: 0 };
}
function resetGroup(classId, groupId) {
  const c = db.classes[classId]; if (!c || !c.groups[groupId]) return false;
  c.groups[groupId].memberIds.forEach(pid => { if (c.members[pid]) c.members[pid].baseline = careerSnapshot(pid); });
  save('classes'); return true;
}
function groupResults(classId, groupId) {
  const c = db.classes[classId]; if (!c || !c.groups[groupId]) return null;
  const g = c.groups[groupId];
  const rows = g.memberIds.map(pid => {
    const p = getPlayer(pid); if (!p) return null;
    const now = careerOf(pid) || { games: 0, points: 0, best: 0, rating: RATING_START };
    const base = (c.members[pid] && c.members[pid].baseline) || { games: 0, points: 0 };
    return { id: pid, code: p.code, name: p.name || '', games: Math.max(0, now.games - base.games), points: Math.max(0, now.points - base.points), best: now.best, rating: now.rating };
  }).filter(Boolean).sort((a, b) => b.points - a.points);
  return { groupId, letter: g.letter, assignment: findAssignment(c, groupId), rows };
}
// Same results, but only if this student is actually in that group and the teacher released them.
function groupResultsIfReleased(classId, groupId, playerId) {
  const c = db.classes[classId]; if (!c || !c.groups[groupId]) return null;
  if (!c.members[playerId] || c.members[playerId].groupId !== groupId) return null;
  const a = findAssignment(c, groupId);
  if (!a || !a.resultsReleased) return null;
  return groupResults(classId, groupId);
}

// "Show me as available" switch; on unless the player turned it off.
function isAvailable(id) { return db.players[id]?.available !== false; }
function setAvailable(id, on) { if (db.players[id]) { db.players[id].available = !!on; save('players'); } }

// Ad views and clicks per ad id, so you can show sponsors what they got.
function countAd(id, type) {
  db.adStats = db.adStats || {};
  const day = new Date().toISOString().slice(0, 10);
  const a = (db.adStats[id] = db.adStats[id] || { views: 0, clicks: 0, byDay: {} });
  const d = (a.byDay[day] = a.byDay[day] || { views: 0, clicks: 0 });
  if (type === 'click') { a.clicks++; d.clicks++; } else { a.views++; d.views++; }
  save('adStats');
}
function adStats() { return db.adStats || {}; }

// Games played: online solo, online two-player, and offline games the app reports later.
function countGames(kind, n = 1) {
  const st = (db.stats = db.stats || {});
  const day = new Date().toISOString().slice(0, 10);
  st.total = (st.total || 0) + n;
  st[kind] = (st[kind] || 0) + n;
  st.byDay = st.byDay || {};
  st.byDay[day] = (st.byDay[day] || 0) + n;
  const days = Object.keys(st.byDay).sort();
  for (const d of days.slice(0, Math.max(0, days.length - 400))) delete st.byDay[d];   // keep ~13 months
  save('stats');
}
function gameStats() {
  const st = db.stats || {};
  const day = new Date().toISOString().slice(0, 10);
  return { total: st.total || 0, today: st.byDay?.[day] || 0, solo: st.solo || 0, duo: st.duo || 0, offline: st.offline || 0,
    players: Object.keys(db.players).length, byDay: st.byDay || {} };
}

// Contact form messages (newest last). Kept until you delete them.
function addMessage(m) {
  db.messages = db.messages || [];
  const msg = { id: require('crypto').randomUUID(), at: Date.now(), ...m };
  db.messages.push(msg);
  if (db.messages.length > 2000) db.messages = db.messages.slice(-2000);
  save('messages');
  return msg;
}
function listMessages() { return [...(db.messages || [])].reverse(); }
function deleteMessage(id) {
  const before = (db.messages || []).length;
  db.messages = (db.messages || []).filter(m => m.id !== id);
  if (db.messages.length !== before) save('messages');
  return db.messages.length !== before;
}

// Reviews: one per player (writing again replaces it). status: 'shown' | 'held' | 'hidden'.
function setReview(playerId, r) {
  db.reviews = db.reviews || {};
  const old = db.reviews[playerId];
  db.reviews[playerId] = { playerId, createdAt: old?.createdAt || Date.now(), updatedAt: Date.now(), ...r };
  save('reviews');
  return db.reviews[playerId];
}
function getReview(playerId) { return db.reviews?.[playerId] || null; }
function allReviews() { return Object.values(db.reviews || {}); }
function setReviewStatus(playerCode, status) {
  const p = findPlayerByCode(String(playerCode)); const r = p && db.reviews?.[p.id];
  if (!r) return false;
  r.status = status; save('reviews'); return true;
}

// ── Player record (for grading): kept for as long as the Player ID exists ──
// Every online game adds to it: games, total points, best game, words, two-player
// wins/losses/draws, and a rating. Offline games can't be checked, so they don't count.
//
// Rating starts at 1000 and works like chess ratings:
// - two-player: beating someone rated higher gains more than beating someone lower;
// - solo: you play against "par", the average score of everyone at that word length,
//   intensity and language. Beating par raises your rating. Par for harder settings
//   counts as a stronger opponent, so the same win is worth more at Advanced or 7 letters.
const RATING_START = 1000;
const PAR_RATING = { learner: 900, intermediate: 1100, advanced: 1300 };
const DEFAULT_PAR = 15, PAR_WEIGHT = 10;   // until enough games are played, par leans on 15 points
const RANKS = [[0, 'Beginner'], [100, 'Apprentice'], [500, 'Wordsmith'], [1500, 'Expert'], [4000, 'Master'], [10000, 'Grandmaster']];
const rankFor = points => RANKS.filter(([min]) => points >= min).pop()[1];
const nextRank = points => RANKS.find(([min]) => points < min) || null;

function careerOf(id) {
  const p = db.players[id]; if (!p) return null;
  return (p.career = p.career || { games: 0, points: 0, best: 0, words: 0, wins: 0, losses: 0, draws: 0, rating: RATING_START, rated: 0, lastPlayed: null });
}
function parKey(level, intensity, lang) { return `${level}|${intensityOf({ intensity })}|${lang || 'en'}`; }
function parFor(level, intensity, lang) {
  const x = ((db.stats || {}).par || {})[parKey(level, intensity, lang)] || { n: 0, sum: 0 };
  return (x.sum + DEFAULT_PAR * PAR_WEIGHT) / (x.n + PAR_WEIGHT);
}
function addToPar(level, intensity, lang, score) {
  const st = (db.stats = db.stats || {}); st.par = st.par || {};
  const x = (st.par[parKey(level, intensity, lang)] = st.par[parKey(level, intensity, lang)] || { n: 0, sum: 0 });
  x.n++; x.sum += score;
  if (x.n > 500) { x.sum = x.sum * 500 / x.n; x.n = 500; }   // follows how people play lately
}
const expected = (a, b) => 1 / (1 + 10 ** ((b - a) / 400));

// One finished online game. players: [{ id, score, words }] (1 for solo, 2 for two-player).
// rated: false for games that ended before they really started (switched to a two-player game).
// Returns, per player id, what changed.
function recordGame({ level, intensity, lang, mode, players, rated = true, fullRound = false }) {
  const out = {};
  const before = Object.fromEntries(players.map(x => [x.id, careerOf(x.id)?.rating ?? RATING_START]));
  const par = parFor(level, intensity, lang);
  for (const x of players) {
    const c = careerOf(x.id); if (!c) continue;
    const opp = players.find(o => o.id !== x.id);
    c.games++; c.points += Math.max(0, x.score); c.best = Math.max(c.best, x.score); c.words += x.words || 0;
    c.lastPlayed = Date.now();
    // every finished game, one line each (who, when, word length, points, solo/2-player, app or web), for the performance report
    logPlay(x.id, level, x.score, mode, x.plat);
    // games per day (UTC), the first record the performance report had; kept ~13 months
    const dk = new Date().toISOString().slice(0, 10);
    c.days = c.days || {}; c.days[dk] = (c.days[dk] || 0) + 1;
    const dks = Object.keys(c.days).sort();
    for (const d of dks.slice(0, Math.max(0, dks.length - 400))) delete c.days[d];
    if (rated) {   // games and points per day in the Weekly Champions time zone (counted days need 6 games)
      const wk = require('./weekly').dayKey(Date.now());
      c.daily = c.daily || {}; const dd = (c.daily[wk] = c.daily[wk] || { g: 0, p: 0, t: 0 });
      dd.g++; dd.p += Math.max(0, x.score); dd.t = Date.now();
      const ks = Object.keys(c.daily).sort(); for (const k of ks.slice(0, Math.max(0, ks.length - 120))) delete c.daily[k];
    }
    let delta = 0;
    if (rated) {
      const k = (c.rated < 20 ? 40 : 24) * (mode === 'duo' ? 1 : 0.5);
      let result, oppRating;
      if (opp) {
        result = x.score > opp.score ? 1 : x.score < opp.score ? 0 : 0.5;
        c[result === 1 ? 'wins' : result === 0 ? 'losses' : 'draws']++;
        oppRating = before[opp.id];
      } else {
        result = x.score > par ? 1 : x.score < par ? 0 : 0.5;
        oppRating = PAR_RATING[intensityOf({ intensity })] + (level - 4) * 50;
      }
      delta = Math.round(k * (result - expected(before[x.id], oppRating)));
      c.rating = Math.max(100, c.rating + delta);
      c.rated++;
    }
    out[x.id] = { delta, par: opp ? null : Math.round(par), ...recordView(x.id) };
  }
  if (mode !== 'duo' && fullRound) for (const x of players) addToPar(level, intensity, lang, x.score);
  save('players'); save('stats');
  return out;
}
// The play log: one short line per finished game. Kept 400 days, at most 150000 lines.
const PLAY_MAX = 150000, PLAY_DAYS = 400;
function logPlay(id, level, score, mode, plat) {
  const p = db.players[id]; if (!p) return;
  const st = (db.stats = db.stats || {}); if (!st.playsSince) st.playsSince = Date.now();
  db.plays = db.plays || [];
  db.plays.push({ t: Date.now(), c: p.code, lv: level, sc: Math.max(0, score | 0), m: mode === 'duo' ? 'duo' : 'solo', p: plat === 'app' ? 'app' : 'web' });
  if (db.plays.length > PLAY_MAX || db.plays[0].t < Date.now() - PLAY_DAYS * 86400_000) {
    const cut = Date.now() - PLAY_DAYS * 86400_000;
    db.plays = db.plays.filter(x => x.t >= cut).slice(-PLAY_MAX);
  }
  save('plays');
}
const tzFormats = new Map();
function dayIn(tz, ms) {   // 'YYYY-MM-DD' of a moment in a time zone
  let f = tzFormats.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); tzFormats.set(tz, f); }
  return f.format(ms);
}
const REPORT_TZ = 'America/Los_Angeles';
function okTz(tz) { try { new Intl.DateTimeFormat('en-CA', { timeZone: tz }); return tz; } catch (_) { return REPORT_TZ; } }
function recordView(id) {
  const p = db.players[id]; if (!p) return null;
  const c = careerOf(id), nr = nextRank(c.points);
  return { playerCode: p.code, name: p.name || '', joined: p.createdAt, games: c.games, points: c.points, best: c.best, words: c.words,
    wins: c.wins, losses: c.losses, draws: c.draws, rating: c.rating, rank: rankFor(c.points),
    nextRank: nr ? { name: nr[1], at: nr[0] } : null, average: c.games ? Math.round(c.points / c.games * 10) / 10 : 0, lastPlayed: c.lastPlayed };
}
// Games per player per day between two dates (YYYY-MM-DD, inclusive), the days cut in time zone tz (default Los Angeles, like
// Weekly Champions): { code: { name, days: { date: games }, daily: { date: { g, p, t } }, plays: [{ t, lv, sc, m, p }] } }.
// From the day after the play log started, every day comes from the log (each game with its word length, points and app/web).
// Before that: the Weekly Champions day totals (Los Angeles days, rated games) when there are any, else the older UTC day counts.
function playReport(from, to, tz = REPORT_TZ) {
  tz = okTz(tz);
  const since = (db.stats || {}).playsSince || 0;
  const firstFull = since ? new Date(Date.parse(dayIn(tz, since) + 'T00:00:00Z') + 86400_000).toISOString().slice(0, 10) : '9999-12-31';
  const byCode = {};
  for (const p of Object.values(db.players)) byCode[p.code] = p;
  const out = {};
  const slot = code => (out[code] = out[code] || { name: (byCode[code] || {}).name || '', days: {}, daily: {}, plays: [] });
  for (const p of Object.values(db.players)) {
    const c = p.career || {};
    for (const [d, n] of Object.entries(c.days || {})) {   // the old UTC counts
      if (d >= from && d <= to && d < firstFull && !(c.daily && c.daily[d])) slot(p.code).days[d] = n;
    }
    for (const [d, x] of Object.entries(c.daily || {})) {   // Weekly Champions day totals (Los Angeles days)
      if (d >= from && d <= to && d < firstFull && tz === REPORT_TZ) { const s = slot(p.code); s.days[d] = x.g; s.daily[d] = { g: x.g, p: x.p, t: x.t || 0 }; }
    }
  }
  for (const x of db.plays || []) {
    const d = dayIn(tz, x.t);
    if (d < firstFull || d < from || d > to) continue;
    const s = slot(x.c);
    s.days[d] = (s.days[d] || 0) + 1;
    const dd = (s.daily[d] = s.daily[d] || { g: 0, p: 0, t: 0 }); dd.g++; dd.p += x.sc; dd.t = Math.max(dd.t, x.t);
    s.plays.push({ t: x.t, lv: x.lv, sc: x.sc, m: x.m, p: x.p, d });
  }
  for (const [code, s] of Object.entries(out)) if (!Object.keys(s.days).length) delete out[code]; else s.name = s.name || (byCode[code] || {}).name || '';
  return { tz, logFrom: since ? firstFull : '', players: out, today: dayIn(tz, Date.now()) };
}
// Best-rated players who have played at least 3 rated games.
function ratingBoard(limit = 10) {
  return Object.values(db.players).filter(p => (p.career?.rated || 0) >= 3)
    .sort((a, b) => b.career.rating - a.career.rating || b.career.points - a.career.points).slice(0, limit)
    .map(p => ({ playerCode: p.code, name: p.name || '', rating: p.career.rating, points: p.career.points, rank: rankFor(p.career.points) }));
}
// For the admin page: everyone, with their record and email.
function allPlayers() {
  return Object.values(db.players).map(p => ({ ...recordView(p.id), email: p.email, name: p.name || '', mq: p.mq || '', lastIp: p.lastIp || '',
    lastSeen: p.lastSeen || null, onlineMs: onlineTime(p.id), paused: !!p.paused, deleteRequested: p.deleteRequested || null })).sort((a, b) => b.rating - a.rating || b.points - a.points);
}
// Players from before records existed: start their record from the games still saved.
function seedCareers() {
  let n = 0;
  for (const p of Object.values(db.players)) {
    if (p.career) continue;
    const c = careerOf(p.id);
    for (const r of db.results.filter(x => x.playerId === p.id)) {
      c.games++; c.points += Math.max(0, r.score); c.best = Math.max(c.best, r.score);
      c.words += Math.max(0, (r.chain?.length || 1) - 1); c.lastPlayed = Math.max(c.lastPlayed || 0, r.finishedAt || 0) || null;
    }
    n++;
  }
  if (n) save('players');
}
ready.then(seedCareers, () => {});

// ── Activity log: one entry per online visit (for the admin page) ──
// A visit starts when the app connects and ends when it has been gone for 30 seconds.
// Kept 90 days (at most 5000 visits). Holds the IP address the visit came from.
const VISIT_DAYS = 90, VISIT_MAX = 5000;
function startVisit(playerId, ip, app) {
  const p = db.players[playerId]; if (!p) return null;
  db.activity = db.activity || [];
  const now = Date.now();
  const v = { id: require('crypto').randomUUID(), playerId, start: now, lastSeen: now, end: null, ip: ip || '', app: app || '', games: 0 };
  db.activity.push(v);
  const cut = now - VISIT_DAYS * 86400_000;
  if (db.activity.length > VISIT_MAX || db.activity[0].start < cut) db.activity = db.activity.filter(x => x.start >= cut).slice(-VISIT_MAX);
  p.lastIp = v.ip; p.lastSeen = now;
  save('activity'); save('players');
  return v;
}
function touchVisit(v, persist) { v.lastSeen = Date.now(); if (db.players[v.playerId]) db.players[v.playerId].lastSeen = v.lastSeen; if (persist) { save('activity'); save('players'); } }
function endVisit(v) { v.end = v.lastSeen = Date.now(); if (db.players[v.playerId]) db.players[v.playerId].lastSeen = v.end; save('activity'); save('players'); }
function visitGame(v) { v.games++; save('activity'); }
// Visits still open when the server stopped end at the last time they were seen.
ready.then(() => { let n = 0; for (const v of db.activity || []) if (!v.end) { v.end = v.lastSeen; n++; } if (n) save('activity'); }, () => {});
const visitView = v => ({ ...v, playerCode: db.players[v.playerId]?.code || '?', name: db.players[v.playerId]?.name || '',
  duration: (v.end || v.lastSeen) - v.start, online: !v.end });
function activityList({ code, limit = 500 } = {}) {
  const pid = code ? findPlayerByCode(String(code))?.id : null;
  if (code && !pid) return [];
  return (db.activity || []).filter(v => !pid || v.playerId === pid).slice(-limit).reverse().map(visitView);
}
function onlineTime(playerId) {
  return (db.activity || []).reduce((t, v) => t + (v.playerId === playerId ? (v.end || v.lastSeen) - v.start : 0), 0);
}
// Optional name: seen only by the player and on the admin page.
function setName(id, name) {
  const p = db.players[id]; if (!p) return null;
  p.name = String(name || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  save('players');
  return p.name;
}
function noteSignIn(id, ip) { const p = db.players[id]; if (p) { p.lastIp = ip || p.lastIp; p.lastSignIn = Date.now(); save('players'); } }

// The player asked to be removed (Delete my Player ID): nothing is deleted yet. The account is set aside,
// signed out everywhere, and waits for an admin to delete it for good. Signing in again cancels the request.
function requestDeletion(id) {
  const p = db.players[id]; if (!p) return null;
  p.deleteRequested = Date.now();
  for (const [tok, s] of Object.entries(db.sessions)) if (s.playerId === id) delete db.sessions[tok];
  save('players'); save('sessions');
  return p.code;
}
function cancelDeletion(id) { const p = db.players[id]; if (p && p.deleteRequested) { delete p.deleteRequested; save('players'); return true; } return false; }
// Permanent deletion (admin): everything about the player goes and the number goes back to the pool.
// Returns the code that was deleted.
function deletePlayer(id) {
  const p = db.players[id]; if (!p) return null;
  delete db.players[id];
  for (const [tok, s] of Object.entries(db.sessions)) if (s.playerId === id) delete db.sessions[tok];
  db.results = db.results.filter(r => r.playerId !== id);
  db.activity = (db.activity || []).filter(v => v.playerId !== id);
  if (db.reviews) delete db.reviews[id];
  ['players', 'sessions', 'results', 'reviews', 'stats', 'activity'].forEach(save);
  return p.code;
}

// ── Weekly Champions: players with their daily games and points, credits, saved stats ──
function weeklyRows() {
  const out = [];
  for (const p of Object.values(db.players)) {
    if (p.paused || /@bots\.memoryq\.com$/i.test(p.email || '')) continue;   // bots and paused players never win
    const c = careerOf(p.id); if (c && c.daily) out.push({ id: p.id, code: p.code, name: p.name || '', daily: c.daily });
  }
  return out;
}
function todayGames(id) { const c = careerOf(id); const dd = c && c.daily && c.daily[require('./weekly').dayKey(Date.now())]; return dd ? dd.g : 0; }
function getStats() { db.stats = db.stats || {}; return db.stats; }
function saveStats() { save('stats'); }

// ── Guests: "Play without an ID" in the app, and anonymous visitors of Vistr Lite ──
// An L-ID (L-4821) is made by the server and kept on the device with a secret token. No password, no email,
// no IP address kept. It is only a way to count who uses what; it never takes a Player ID number from the pool.
const GUEST_IDLE_MS = 90 * 24 * 3600_000;
function newGuest(src, claimedCode) {
  db.guests = db.guests || {};
  const taken = new Set(Object.values(db.guests).map(g => g.code));
  let code, digits = 4;
  for (let tries = 0; ; tries++) {
    if (tries > 30) digits++;
    code = 'L-' + String(Math.floor(Math.random() * 10 ** digits)).padStart(digits, '0');
    if (!taken.has(code)) break;
  }
  const token = 'g_' + require('crypto').randomBytes(18).toString('hex');
  const now = Date.now();
  db.guests[token] = { code, createdAt: now, lastSeen: now, opens: 0, games: 0, app: 0, lite: 0, src: src === 'lite' ? 'lite' : 'app', ...(claimedCode ? { claimedCode } : {}) };
  save('guests');
  return { code, token };
}
function guestByToken(token) { return token && db.guests ? db.guests[token] || null : null; }
// kind: 'open' (page or app opened) or 'play' (n finished games)
function guestPing(token, { kind, n, src }) {
  const g = guestByToken(token); if (!g) return null;
  g.lastSeen = Date.now();
  const where = src === 'lite' ? 'lite' : 'app';
  if (kind === 'play') { const k = Math.max(1, Math.min(50, Math.floor(Number(n)) || 1)); g.games += k; g[where] += k; } else g.opens += 1;
  save('guests'); return g;
}
// A signed-in player using Lite is counted on the player (no L-ID needed).
function playerLitePing(id, { kind, n }) {
  const p = db.players[id]; if (!p) return;
  const l = (p.lite = p.lite || { first: Date.now(), opens: 0, games: 0 });
  l.last = Date.now();
  if (kind === 'play') l.games += Math.max(1, Math.min(50, Math.floor(Number(n)) || 1)); else l.opens += 1;
  save('players');
}
// A guest who then signs in or makes a Vistr ID is linked to it (the L-ID stays in the list, marked as linked).
function claimGuest(playerId, token) {
  const g = guestByToken(token), p = db.players[playerId]; if (!g || !p) return false;
  g.linkedTo = p.code; g.linkedAt = Date.now(); save('guests'); return true;
}
function pruneGuests() {
  let n = 0;
  for (const [tok, g] of Object.entries(db.guests || {})) if (!g.linkedTo && Date.now() - (g.lastSeen || 0) > GUEST_IDLE_MS) { delete db.guests[tok]; n++; }
  if (n) save('guests'); return n;
}
function guestList() {
  const guests = Object.values(db.guests || {}).map(g => ({ code: g.code, from: g.src, firstSeen: g.createdAt, lastSeen: g.lastSeen, opens: g.opens, games: g.games, inApp: g.app, inLite: g.lite, linkedTo: g.linkedTo || '', claimedCode: g.claimedCode || '' }))
    .sort((a, b) => b.lastSeen - a.lastSeen);
  const liteUsers = Object.values(db.players).filter(p => p.lite).map(p => ({ code: p.code, name: p.name || '', firstSeen: p.lite.first, lastSeen: p.lite.last, opens: p.lite.opens, games: p.lite.games }))
    .sort((a, b) => b.lastSeen - a.lastSeen);
  return { guests, liteUsers };
}
function addCredits(id, n) { const p = db.players[id]; if (!p) return 0; p.credits = (p.credits || 0) + n; save('players'); return p.credits; }
function getCredits(id) { return (db.players[id] || {}).credits || 0; }
function creditList() { return Object.values(db.players).filter(p => p.credits).map(p => ({ code: p.code, name: p.name || '', email: p.email, credits: p.credits })).sort((a, b) => b.credits - a.credits); }

module.exports = {
  weeklyRows, todayGames, getStats, saveStats, addCredits, getCredits, creditList,
  recordGame, recordView, ratingBoard, allPlayers, deletePlayer, RANKS,
  startVisit, touchVisit, endVisit, visitGame, activityList, setName, noteSignIn,
  countGames, gameStats, playReport, _testPlaysSince: ms => { (db.stats = db.stats || {}).playsSince = ms; },
  addMessage, listMessages, deleteMessage, setReview, getReview, allReviews, setReviewStatus,
  ready, flushRemote, remote: !!REMOTE,
  countAd, adStats, isAvailable, setAvailable,
  findPlayerByEmail, findPlayerByCode, findPlayerByName, getPlayer, createPlayer,
  createSession, revokeOtherSessions, requestDeletion, cancelDeletion, newGuest, guestPing, playerLitePing, claimGuest, pruneGuests, guestList, playerForToken, deleteSession, addResult, topTen, levelBoard,
  findPlayerByMq, linkMq, createAdminSession, adminSessionOk, setCode, setPaused,
  newClass, getClass, classesTaughtBy, classesJoinedBy, findClassByCode, renameClass, deleteClass, classView,
  joinClass, leaveClass, addGroup, removeGroup, moveStudent, setAssignment, setAssignmentLive, resetGroup, groupResults,
  setAssignmentPaused, setAssignmentReleased, assignmentFor, memberGroupId, groupResultsIfReleased,
  findSlotByCode, openRosterByCode, addRosterSlot, removeRosterSlot, addMemberDirect,
};
