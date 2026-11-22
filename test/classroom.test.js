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
  ok(s15 === 200 && removed.ok === true && removed.class.groups.length === 0 && removed.class.assignments.length === 0, 'removing the group also clears its assignment');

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
