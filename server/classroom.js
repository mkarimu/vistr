'use strict';
// Blackboard: a teacher's classes, student groups and assignments.
//
// A "teacher" isn't a separate account type - any signed-in player becomes one the
// moment they create their first class, and stays one for as long as they teach a
// class. Students join with a short class code the teacher shares, and a teacher
// sorts joined students into lettered groups (meant to hold 3-7 students each, though
// that's a UI suggestion, not something enforced here). Each group can have one
// assignment (word length, intensity, language) that the teacher turns "live" on or
// off: off, the group's students see the assignment as closed; on, they can play it.
//
// The main page's choice of view - teacher (Blackboard) or student - comes from
// GET /api/classes/mine: a player who teaches at least one class gets the teacher
// view there; everyone else (including a student who is also, say, a guest teacher
// of nothing) gets the normal student view.
function create({ store, send, dict, intensityFrom, langFrom }) {
  function mustTeach(res, classId, me) {
    const c = store.getClass(classId);
    if (!c) { send(res, 404, { error: 'That class no longer exists.' }); return null; }
    if (c.teacherId !== me.id) { send(res, 403, { error: 'Only that class’s teacher can do this.' }); return null; }
    return c;
  }

  const routes = {
    // Create a class. Whoever creates it is its teacher.
    'POST /api/class': async (req, res, { me, body }) => {
      const name = String(body.name || '').trim();
      if (!name) return send(res, 400, { error: 'Give the class a name.' });
      const c = store.newClass(me.id, name);
      send(res, 200, { class: store.classView(c) });
    },
    'POST /api/class/rename': async (req, res, { me, body }) => {
      const c = mustTeach(res, body.classId, me); if (!c) return;
      const name = String(body.name || '').trim();
      if (!name) return send(res, 400, { error: 'Give the class a name.' });
      store.renameClass(c.id, name);
      send(res, 200, { class: store.classView(store.getClass(c.id)) });
    },
    'POST /api/class/delete': async (req, res, { me, body }) => {
      const c = mustTeach(res, body.classId, me); if (!c) return;
      send(res, 200, { ok: store.deleteClass(c.id) });
    },
    // The main page's choice of view: classes I teach (Blackboard) and classes I've joined (as a student).
    'GET /api/classes/mine': async (req, res, { me }) => {
      const taught = store.classesTaughtBy(me.id).map(store.classView);
      const joined = store.classesJoinedBy(me.id).map(c => {
        const mine = c.members[me.id];
        const group = mine.groupId ? c.groups[mine.groupId] : null;
        const assignment = group ? Object.values(c.assignments).find(a => a.groupId === group.id) : null;
        return {
          id: c.id, name: c.name, teacherCode: store.getPlayer(c.teacherId)?.code || '?',
          group: group ? { id: group.id, letter: group.letter } : null,
          assignment: assignment ? { level: assignment.level, intensity: assignment.intensity, lang: assignment.lang, live: assignment.live } : null,
        };
      });
      send(res, 200, { teacher: taught.length > 0, taught, joined });
    },
    // A student joins with the class code the teacher shared.
    'POST /api/class/join': async (req, res, { me, body }) => {
      const c = store.findClassByCode(body.code);
      if (!c) return send(res, 404, { error: 'No class has that code. Check it with your teacher.' });
      store.joinClass(c.id, me.id);
      send(res, 200, { ok: true, name: c.name });
    },
    'POST /api/class/leave': async (req, res, { me, body }) => {
      const c = store.getClass(body.classId);
      if (!c) return send(res, 404, { error: 'That class no longer exists.' });
      send(res, 200, { ok: store.leaveClass(c.id, me.id) });
    },

    // Groups: lettered, 3-7 students is the idea, but the teacher can add/remove/move freely.
    'POST /api/class/group/add': async (req, res, { me, body }) => {
      const c = mustTeach(res, body.classId, me); if (!c) return;
      const g = store.addGroup(c.id, body.letter);
      send(res, 200, { class: store.classView(store.getClass(c.id)), group: g });
    },
    'POST /api/class/group/remove': async (req, res, { me, body }) => {
      const c = mustTeach(res, body.classId, me); if (!c) return;
      send(res, 200, { ok: store.removeGroup(c.id, body.groupId), class: store.classView(store.getClass(c.id)) });
    },
    // Move a student into a group, or take them out of any group (send groupId: null/"").
    'POST /api/class/group/move': async (req, res, { me, body }) => {
      const c = mustTeach(res, body.classId, me); if (!c) return;
      const moved = store.moveStudent(c.id, body.playerId, body.groupId || null);
      if (!moved) return send(res, 400, { error: 'Could not move that student.' });
      send(res, 200, { class: store.classView(store.getClass(c.id)) });
    },

    // One assignment per group: word length, intensity and language, created or updated together.
    'POST /api/class/assignment': async (req, res, { me, body }) => {
      const c = mustTeach(res, body.classId, me); if (!c) return;
      const level = body.level != null ? Number(body.level) : null;
      if (level != null && !dict.LEVELS.includes(level)) return send(res, 400, { error: 'Pick a word length from 4 to 7.' });
      const a = store.setAssignment(c.id, body.groupId, {
        level, intensity: body.intensity != null ? intensityFrom(body.intensity) : null, lang: body.lang != null ? langFrom(body.lang) : null,
      });
      if (!a) return send(res, 400, { error: 'That group does not exist.' });
      send(res, 200, { class: store.classView(store.getClass(c.id)) });
    },
    // Once a teacher saves an assignment, this turns it on (students can play) or off (closed).
    'POST /api/class/assignment/live': async (req, res, { me, body }) => {
      const c = mustTeach(res, body.classId, me); if (!c) return;
      const a = store.setAssignmentLive(c.id, body.groupId, !!body.live);
      if (!a) return send(res, 400, { error: 'That group has no assignment yet.' });
      send(res, 200, { class: store.classView(store.getClass(c.id)) });
    },
    // Resets what the group's results show (not the students' own lifetime stats): from
    // now on, their games-and-points-for-this-group count starts back at zero.
    'POST /api/class/group/reset': async (req, res, { me, body }) => {
      const c = mustTeach(res, body.classId, me); if (!c) return;
      send(res, 200, { ok: store.resetGroup(c.id, body.groupId) });
    },
    'GET /api/class/results': async (req, res, { me, url }) => {
      const c = mustTeach(res, url.searchParams.get('classId'), me); if (!c) return;
      const results = store.groupResults(c.id, url.searchParams.get('groupId'));
      if (!results) return send(res, 404, { error: 'That group does not exist.' });
      send(res, 200, results);
    },
  };
  return { routes };
}
module.exports = { create };
