// Blackboard: a teacher's class, groups, assignments, and group results. Own server on a spare port.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vistr-classroom-'));
const PORT = 4200 + Math.floor(Math.random() * 400), B = `http://localhost:${PORT}`;
let n = 0, bad = 0;
const ok = (c, m) => { n++; if (!c) { bad++; console.log('FAIL: ' + m); } };
const j = async (m, p, b, t) => { const r = await fetch(B + p, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: b ? JSON.stringify(b) : undefined }); return [r.status, await r.json().catch(() => ({}))]; };
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], { env: { ...process.env, PORT, VISTR_DB: path.join(dir, 'db.json'), VISTR_OPEN_SIGNUP: '1' }, stdio: 'ignore' });
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  for (let i = 0; i < 40; i++) { try { await fetch(B + '/api/health'); break; } catch (_) { await wait(250); } }

  const [, teacher] = await j('POST', '/api/auth/register', { email: 'teacher@classroom.test' });
  const [, student] = await j('POST', '/api/auth/register', { email: 'student@classroom.test' });
  const [, other] = await j('POST', '/api/auth/register', { email: 'other@classroom.test' });
  const tt = teacher.token, st = student.token, ot = other.token;

  // Before creating any class, the teacher looks like a normal student.
  const [s0, mine0] = await j('GET', '/api/classes/mine', null, tt);
  ok(s0 === 200 && mine0.teacher === false, 'no classes yet means no teacher view');

  // Create a class.
  const [s1, created] = await j('POST', '/api/class', { name: 'Period 3 Spelling' }, tt);
  ok(s1 === 200 && created.class && created.class.code && created.class.code.length === 6, 'class is created with a 6-char join code');
  const classId = created.class.id, code = created.class.code;

  // Creating a class makes the creator a teacher.
  const [, mine1] = await j('GET', '/api/classes/mine', null, tt);
  ok(mine1.teacher === true && mine1.taught.length === 1 && mine1.taught[0].id === classId, 'creator now has a teacher view with the new class');

  // A non-teacher can't manage someone else's class.
  const [s2] = await j('POST', '/api/class/rename', { classId, name: 'Nope' }, st);
  ok(s2 === 403, 'only the class teacher can rename it');

  // Renaming works for the teacher.
  const [s3, renamed] = await j('POST', '/api/class/rename', { classId, name: 'Period 3 Spelling Bee' }, tt);
  ok(s3 === 200 && renamed.class.name === 'Period 3 Spelling Bee', 'teacher can rename their class');

  // Joining with a bad code fails.
  const [s4] = await j('POST', '/api/class/join', { code: 'ZZZZZZ' }, st);
  ok(s4 === 404, 'an unknown join code is refused');

  // The student joins with the real code.
  const [s5, joined] = await j('POST', '/api/class/join', { code }, st);
  ok(s5 === 200 && joined.ok === true, 'student joins the class with its code');

  // The student now sees it among their joined classes, ungrouped and with no assignment yet.
  const [, mine2] = await j('GET', '/api/classes/mine', null, st);
  ok(mine2.teacher === false && mine2.joined.length === 1 && mine2.joined[0].group === null, 'student sees the joined class, not yet in a group');

  // Add a group; it gets a letter.
  const [s6, grpRes] = await j('POST', '/api/class/group/add', { classId, letter: 'A' }, tt);
  ok(s6 === 200 && grpRes.group.letter === 'A', 'teacher adds group A');
  const groupId = grpRes.group.id;

  // The joined student shows up in classView members, so the teacher can find their id.
  const member = grpRes.class.members.find(m => m.code);
  ok(!!member, 'classView lists the joined member so the teacher can look up their id');
  const studentId = member.id;

  // Move the student into group A.
  const [s7, moved] = await j('POST', '/api/class/group/move', { classId, playerId: studentId, groupId }, tt);
  ok(s7 === 200 && moved.class.groups.find(g => g.id === groupId).memberIds.includes(studentId), 'student moved into group A');

  // A non-teacher can't move students either.
  const [s8] = await j('POST', '/api/class/group/move', { classId, playerId: studentId, groupId: null }, ot);
  ok(s8 === 403, 'a non-teacher cannot move students between groups');

  // Set an assignment on the group.
  const [s9, assigned] = await j('POST', '/api/class/assignment', { classId, groupId, level: 5, intensity: 'learner', lang: 'en' }, tt);
  ok(s9 === 200, 'teacher sets an assignment on the group');
  const assignment = assigned.class.assignments.find(a => a.groupId === groupId);
  ok(assignment && assignment.level === 5 && assignment.live === false, 'assignment is saved but starts not live');

  // Bad word length is rejected.
  const [s10] = await j('POST', '/api/class/assignment', { classId, groupId, level: 9 }, tt);
  ok(s10 === 400, 'a word length outside 4-7 is rejected');

  // Turn it live; the student should now see it live in their joined view.
  const [s11, live] = await j('POST', '/api/class/assignment/live', { classId, groupId, live: true }, tt);
  ok(s11 === 200 && live.class.assignments.find(a => a.groupId === groupId).live === true, 'teacher turns the assignment live');
  const [, mine3] = await j('GET', '/api/classes/mine', null, st);
  ok(mine3.joined[0].assignment && mine3.joined[0].assignment.live === true, 'student sees the assignment as live');

  // Turn it off again.
  const [, live2] = await j('POST', '/api/class/assignment/live', { classId, groupId, live: false }, tt);
  ok(live2.class.assignments.find(a => a.groupId === groupId).live === false, 'teacher can turn the assignment off again');

  // ── Add a known player directly, by Player ID (no class code needed) ──
  const [, g2res] = await j('POST', '/api/class/group/add', { classId, letter: 'B' }, tt);
  const group2 = g2res.group.id;
  const [s19, added] = await j('POST', '/api/class/member/add', { classId, groupId: group2, code: other.player.code }, tt);
  ok(s19 === 200 && added.class.members.some(m => m.code === other.player.code && m.groupId === group2), 'teacher adds a known player directly into a group');
  const [s20] = await j('POST', '/api/class/member/add', { classId, groupId: group2, code: other.player.code }, st);
  ok(s20 === 403, 'a non-teacher cannot add players directly');
  const [s21] = await j('POST', '/api/class/member/add', { classId, groupId: group2, code: '999999' }, tt);
  ok(s21 === 404, 'adding an unknown Player ID is refused');

  // ── Pre-built roster: a named seat with its own one-student join code ──
  const [s22, rosterRes] = await j('POST', '/api/class/roster/add', { classId, groupId: group2, name: 'Jamie' }, tt);
  ok(s22 === 200 && rosterRes.slot && rosterRes.slot.slotCode && rosterRes.slot.name === 'Jamie', 'teacher adds a named roster seat with its own code');
  const slotId = rosterRes.slot.id;
  ok(rosterRes.class.members.some(m => m.id === slotId && m.slot === true && m.code === null), 'the seat shows up as an unclaimed slot, not a real player');
  const [, rosterOpen] = await j('GET', `/api/class/roster?code=${code}`, null, tt);
  ok(rosterOpen.open.length === 1 && rosterOpen.open[0].name === 'Jamie', 'the open roster seat is visible by the class code, before joining');

  // A brand new student picks their name at join time.
  const [, newKid] = await j('POST', '/api/auth/register', { email: 'newkid@classroom.test' });
  const [s23, joinedByName] = await j('POST', '/api/class/join', { code, slotId }, newKid.token);
  ok(s23 === 200 && joinedByName.ok === true, 'a new student claims the named seat by picking it at join time');
  const [, mineKid] = await j('GET', '/api/classes/mine', null, newKid.token);
  ok(mineKid.joined[0].group && mineKid.joined[0].group.id === group2, 'the claimed seat already has them in the right group');
  const [, afterClaim] = await j('GET', '/api/classes/mine', null, tt);
  const classAfterClaim = afterClaim.taught.find(c => c.id === classId);
  ok(!classAfterClaim.members.some(m => m.id === slotId), 'the roster slot is gone once claimed');
  ok(classAfterClaim.members.some(m => m.name === 'Jamie' && !m.slot), "the claiming student now shows the roster's name");

  // A student claims a different seat directly with its own one-student code (no class code at all).
  const [, rosterRes2] = await j('POST', '/api/class/roster/add', { classId, groupId: group2, name: 'Lee' }, tt);
  const [, lee] = await j('POST', '/api/auth/register', { email: 'lee@classroom.test' });
  const [s24, joinedByCode] = await j('POST', '/api/class/join', { code: rosterRes2.slot.slotCode }, lee.token);
  ok(s24 === 200 && joinedByCode.ok === true, 'a student claims a seat directly with its own one-student code');

  // Teacher can remove a seat nobody has claimed yet.
  const [, rosterRes3] = await j('POST', '/api/class/roster/add', { classId, groupId: group2, name: 'Temp' }, tt);
  const [s25, rmRes] = await j('POST', '/api/class/roster/remove', { classId, slotId: rosterRes3.slot.id }, tt);
  ok(s25 === 200 && rmRes.ok === true, 'teacher can remove an unclaimed roster seat');

  // ── Pause / resume a live assignment ──
  await j('POST', '/api/class/assignment', { classId, groupId: group2, level: 4, intensity: 'learner', lang: 'en' }, tt);
  await j('POST', '/api/class/assignment/live', { classId, groupId: group2, live: true }, tt);
  const [, g3res] = await j('POST', '/api/class/group/add', { classId, letter: 'C' }, tt);
  const [s26] = await j('POST', '/api/class/assignment/pause', { classId, groupId: g3res.group.id, paused: true }, tt);
  ok(s26 === 400, 'pausing a group with no live assignment is refused');

  const [s27, started] = await j('POST', '/api/match/single', { level: 4, intensity: 'learner', lang: 'en', classId, groupId: group2 }, newKid.token);
  ok(s27 === 200 && started.match && started.match.assignmentPaused === false, 'student starts the assignment round, not paused');
  const [s28, pauseRes] = await j('POST', '/api/class/assignment/pause', { classId, groupId: group2, paused: true }, tt);
  ok(s28 === 200 && pauseRes.class.assignments.find(a => a.groupId === group2).paused === true, 'teacher pauses the live assignment');
  const [s29, submitRes] = await j('POST', '/api/match/submit', { word: 'xxxx', seq: 1 }, newKid.token);
  ok(s29 === 409 && submitRes.paused === true, "a paused assignment rejects the student's move as paused, not just wrong");
  const [s30, hintRes] = await j('POST', '/api/match/hint', null, newKid.token);
  ok(s30 === 409 && hintRes.paused === true, 'a hint is rejected the same way while paused');

  const [s31, freeMatch] = await j('POST', '/api/match/single', { level: 4, intensity: 'learner', lang: 'en' }, ot);
  ok(s31 === 200 && freeMatch.match.assignmentPaused === undefined, 'plain free play (no assignment) is unaffected by the pause');

  const [, resumeRes] = await j('POST', '/api/class/assignment/pause', { classId, groupId: group2, paused: false }, tt);
  ok(resumeRes.class.assignments.find(a => a.groupId === group2).paused === false, 'teacher resumes the assignment');

  // ── Release results to students ──
  const [s32] = await j('GET', `/api/class/results/mine?classId=${classId}&groupId=${group2}`, null, newKid.token);
  ok(s32 === 404, "a student can't see group results before they're released");
  const [, relRes] = await j('POST', '/api/class/assignment/release', { classId, groupId: group2, released: true }, tt);
  ok(relRes.class.assignments.find(a => a.groupId === group2).resultsReleased === true, 'teacher releases results');
  const [s33, mineResults] = await j('GET', `/api/class/results/mine?classId=${classId}&groupId=${group2}`, null, newKid.token);
  ok(s33 === 200 && Array.isArray(mineResults.rows), 'the student now sees the group results once released');
  const [s34] = await j('GET', `/api/class/results/mine?classId=${classId}&groupId=${group2}`, null, st);
  ok(s34 === 404, "a student not in that group still can't see its results, even released");

  // Group results: a non-teacher can't see them.
  const [s12] = await j('GET', `/api/class/results?classId=${classId}&groupId=${groupId}`, null, st);
  ok(s12 === 403, 'only the teacher can view group results');

  // The teacher can, and the student appears with zeroed counters (no games played yet).
  const [s13, results] = await j('GET', `/api/class/results?classId=${classId}&groupId=${groupId}`, null, tt);
  ok(s13 === 200 && results.rows.length === 1 && results.rows[0].id === studentId && results.rows[0].games === 0, 'teacher sees group results with the student at zero games');

  // Reset the group (no games played, so just confirms it doesn't error).
  const [s14, resetRes] = await j('POST', '/api/class/group/reset', { classId, groupId }, tt);
  ok(s14 === 200 && resetRes.ok === true, 'teacher can reset the group');

  // Remove the group; the student falls out of it and the assignment goes with it.
  const [s15, removed] = await j('POST', '/api/class/group/remove', { classId, groupId }, tt);
  ok(s15 === 200 && removed.ok === true && !removed.class.groups.some(g => g.id === groupId) && !removed.class.assignments.some(a => a.groupId === groupId), 'removing the group also clears its assignment');

  // The student can leave the class.
  const [s16, left] = await j('POST', '/api/class/leave', { classId }, st);
  ok(s16 === 200 && left.ok === true, 'student can leave the class');
  const [, mine4] = await j('GET', '/api/classes/mine', null, st);
  ok(mine4.joined.length === 0, 'left class no longer shows as joined');

  // A non-teacher can't delete the class; the teacher can.
  const [s17] = await j('POST', '/api/class/delete', { classId }, st);
  ok(s17 === 403, 'a non-teacher cannot delete the class');
  const [s18, deleted] = await j('POST', '/api/class/delete', { classId }, tt);
  ok(s18 === 200 && deleted.ok === true, 'teacher can delete their class');
  const [, mine5] = await j('GET', '/api/classes/mine', null, tt);
  ok(mine5.teacher === false, 'after deleting its only class, teacher view goes back to student view');

  console.log(n + ' classroom checks, ' + bad + ' failed');
  srv.kill(); process.exit(bad ? 1 : 0);
})().catch(e => { console.log('ERR', e.message); srv.kill(); process.exit(1); });
