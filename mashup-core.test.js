// Run with:  node mashup-core.test.js
const assert = require('assert');
const C = require('./mashup-core.js');

// deterministic RNG so failures reproduce
let seed = 12345;
const rng = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;

const TAGS = ['dp', 'graphs', 'binary search', 'greedy', 'math', 'implementation', '*special'];
const rows = [];
for (let c = 1; c <= 900; c++) {
  for (const [i, ix] of ['A', 'B', 'C', 'D', 'E'].entries()) {
    const rating = 800 + 100 * Math.min(27, Math.floor(i * 3 + rng() * 6));
    const tags = TAGS.filter(() => rng() < 0.25);
    rows.push({ contestId: c, index: ix, name: `P${c}${ix}`, rating, tags, solvedCount: 100 });
  }
}
const bank = C.unpackBank(C.packBank({
  problems: rows.map(r => ({ contestId: r.contestId, index: r.index, name: r.name, rating: r.rating, tags: r.tags })),
  problemStatistics: rows.map(r => ({ contestId: r.contestId, index: r.index, solvedCount: r.solvedCount }))
}));

// 1. a typical request
const o = { tags: ['dp', 'graphs'], tagMode: 'any', count: 5, lo: 1000, hi: 1600, uniqueContest: true, exclude: new Set() };
for (let run = 0; run < 200; run++) {
  const r = C.generate(bank, o, rng);
  assert.strictEqual(r.problems.length, 5, 'five problems');
  assert.strictEqual(r.shortage, 0);
  const ratings = r.problems.map(p => p.rating);
  assert.deepStrictEqual(ratings, [...ratings].sort((a, b) => a - b), 'non-decreasing difficulty');
  assert.ok(ratings.every(x => x >= 1000 && x <= 1600), 'inside the range');
  assert.strictEqual(new Set(r.problems.map(p => p.contestId)).size, 5, 'one problem per contest');
  assert.ok(r.problems.every(p => p.tags.includes('dp') || p.tags.includes('graphs')), 'tag match');
  assert.ok(r.problems.every(p => !p.tags.includes('*special')), 'no April Fools');
}

// 2. "match all"
const all = C.generate(bank, { ...o, tags: ['dp', 'graphs'], tagMode: 'all' }, rng);
assert.ok(all.problems.every(p => p.tags.includes('dp') && p.tags.includes('graphs')));

// 3. exclusions are honoured
const banned = new Set(bank.filter(p => p.tags.includes('dp')).map(p => p.key));
const ex = C.generate(bank, { ...o, tags: ['dp'], exclude: banned }, rng);
assert.strictEqual(ex.problems.length, 0, 'everything with dp is excluded');
assert.strictEqual(ex.shortage, 5);

// 4. shortage is reported, not faked
const tiny = bank.filter(p => p.tags.includes('graphs') && p.rating === 1000).slice(0, 2);
const sh = C.generate(tiny, { ...o, tags: ['graphs'], lo: 1000, hi: 1000 }, rng);
assert.ok(sh.problems.length <= 2 && sh.shortage === 5 - sh.problems.length);

// 5. single problem sits mid-range; spread covers both tags when possible
assert.strictEqual(C.targets(1, 1000, 1600)[0], 1300);
let both = 0;
for (let i = 0; i < 100; i++) {
  const t = new Set(C.generate(bank, { ...o, count: 4 }, rng).problems.flatMap(p => p.tags));
  if (t.has('dp') && t.has('graphs')) both++;
}
assert.ok(both >= 95, 'tag spread works, got ' + both);

// 6. reroll keeps size, range, and changes the problem
const base = C.generate(bank, o, rng).problems;
const rr = C.reroll(bank, o, base, 2, rng);
assert.strictEqual(rr.length, 5);
assert.strictEqual(new Set(rr.map(p => p.key)).size, 5);
assert.ok(rr.map(p => p.key).join() !== base.map(p => p.key).join(), 'something changed');

// 7. duration suggestion
assert.strictEqual(C.estimateMinutes(800), 8);
assert.strictEqual(C.estimateMinutes(1600), 32);
assert.ok(C.suggestDuration(base) % 5 === 0 && C.suggestDuration(base) >= 15);

// 8. scoring
const t0 = Date.parse('2026-10-28T10:00:00Z');
const contest = C.makeContest({ problems: base, handle: 'x', durationMin: 120, now: t0 });
const [a, b, c] = contest.problems;
const sub = (p, minutes, verdict) => ({
  problem: { contestId: p.contestId, index: p.index }, verdict, creationTimeSeconds: (t0 + minutes * 60000) / 1000
});
const subs = [
  sub(a, -30, 'OK'),                // before the contest: ignored
  sub(a, 10, 'WRONG_ANSWER'),
  sub(a, 15, 'COMPILATION_ERROR'),  // no penalty
  sub(a, 20, 'OK'),                 // solved at 20, one wrong -> 20 + 10
  sub(a, 50, 'OK'),                 // already solved: ignored
  sub(b, 60, 'TIME_LIMIT_EXCEEDED'),
  sub(c, 130, 'OK')                 // after the end: ignored
];
C.applyRows(contest, C.evaluate(contest, subs));
let sm = C.summarize(contest);
assert.deepStrictEqual(sm, { solved: 1, penalty: 30 });
contest.problems[3].manualAt = t0 + 45 * 60000;           // manual mark counts, without wrong-attempt penalty
sm = C.summarize(contest);
assert.deepStrictEqual(sm, { solved: 2, penalty: 75 });
C.applyRows(contest, C.evaluate(contest, []));            // a poll that sees nothing must not un-solve
assert.strictEqual(C.summarize(contest).solved, 2);


// 9. share codes
const code = C.encodeShare(base, 95);
assert.ok(code.startsWith('CFX-') && code.length < 45, 'short code: ' + code);
const dec = C.decodeShare(code);
assert.strictEqual(dec.durationMin, 95);
assert.deepStrictEqual(dec.ids.map(i => i.contestId + i.index), base.map(p => p.key));
const back = C.resolveShare(bank, dec);
assert.deepStrictEqual(back.problems.map(p => p.key), base.map(p => p.key), 'same problems, same order');
assert.strictEqual(back.missing.length, 0);
// tolerant input: lower-case prefix, spaces, whole invite text
assert.strictEqual(C.decodeShare('  ' + code.replace('CFX-', 'cfx-') + '  \n').ids.length, 5);
assert.strictEqual(C.decodeShare(`Join my mashup! Code: ${code}\nHave fun`).ids.length, 5);
assert.strictEqual(C.decodeShare(code.slice(4)).ids.length, 5, 'bare body works');
// every single-character corruption is caught or yields a clean error, never a wrong contest
let caught = 0, total = 0;
for (let i = 4; i < code.length; i++) {
  const alt = code[i] === 'A' ? 'B' : 'A';
  const mangled = code.slice(0, i) + alt + code.slice(i + 1);
  total++;
  try { const d = C.decodeShare(mangled); assert.notDeepStrictEqual(d.ids, dec.ids); } catch (e) { caught++; }
}
assert.ok(caught >= total - 1, `typos rejected ${caught}/${total}`);
assert.throws(() => C.decodeShare(code.slice(0, -3)), /typo|damaged|short/);
assert.throws(() => C.decodeShare(''), /Paste/);
assert.throws(() => C.decodeShare('hello world!!'), /share code/);
// problems not in the receiver's problemset are reported
const stranger = C.decodeShare(C.encodeShare([{ contestId: 999999, index: 'Z9' }, base[0]], 30));
const r2 = C.resolveShare(bank, stranger);
assert.deepStrictEqual(r2.missing, ['999999Z9']);
assert.strictEqual(r2.problems.length, 1);
// multi-part indices and big contest ids survive
const odd = C.decodeShare(C.encodeShare([{ contestId: 1900000, index: 'B1' }, { contestId: 5, index: 'F2' }], 600));
assert.deepStrictEqual(odd.ids, [{ contestId: 1900000, index: 'B1' }, { contestId: 5, index: 'F2' }]);
assert.strictEqual(odd.durationMin, 600);

console.log('all mashup-core tests passed');

// ─── Room / Duel Tests ────────────────────────────────────────────────────

const t0r = Date.parse('2026-10-28T10:00:00Z');
const rProblems = base.slice(0, 4);
const rHandles = ['tourist', 'Um_nik', 'RIGZ', 'ecnerwala'];

// 10. Room encode / decode round-trip (friendly)
const rCode = C.encodeRoom(rProblems, 60, t0r + 10 * 60000, rHandles, false);
assert.ok(rCode.startsWith('CFXR-'), 'room code has CFXR- prefix');
const rDec = C.decodeRoom(rCode);
assert.strictEqual(rDec.durationMin, 60);
assert.strictEqual(rDec.startAtMs, t0r + 10 * 60000);
assert.strictEqual(rDec.lockout, false);
assert.deepStrictEqual(rDec.handles, rHandles);
assert.deepStrictEqual(rDec.ids.map(i => i.contestId + i.index), rProblems.map(p => p.key));

// 11. Room encode / decode round-trip (lockout)
const rCodeL = C.encodeRoom(rProblems, 45, t0r + 5 * 60000, ['tourist', 'RIGZ'], true);
const rDecL = C.decodeRoom(rCodeL);
assert.strictEqual(rDecL.lockout, true);
assert.strictEqual(rDecL.handles.length, 2);
assert.strictEqual(rDecL.durationMin, 45);

// 12. decodeRoom rejects plain share codes with helpful message
assert.throws(() => C.decodeRoom(C.encodeShare(rProblems, 60)), /solo contest code/i);
assert.throws(() => C.decodeRoom(''), /Paste/);
assert.throws(() => C.decodeRoom('hello'), /room code/i);

// 13. Friendly mode scoring — both players can score the same problem
const friendlyRoom = C.makeRoom({
  problems: rProblems, handles: ['A', 'B'], durationMin: 120,
  startAtMs: t0r, lockout: false, myHandle: 'A', now: t0r
});
friendlyRoom.status = 'running';
const subFn = (p, minOffset, verdict, h) => ({
  problem: { contestId: p.contestId, index: p.index },
  verdict, creationTimeSeconds: (t0r + minOffset * 60000) / 1000
});
const friendlySubs = {
  A: [ subFn(rProblems[0], 10, 'OK', 'A'), subFn(rProblems[1], 20, 'OK', 'A') ],
  B: [ subFn(rProblems[0], 15, 'OK', 'B'), subFn(rProblems[2], 25, 'OK', 'B') ]
};
C.applyRoomRows(friendlyRoom, C.evaluateRoom(friendlyRoom, friendlySubs));
const fStandings = C.summarizeRoom(friendlyRoom);
// Both solved problem[0], A also solved problem[1], B also solved problem[2]
const fA = fStandings.find(s => s.handle === 'A');
const fB = fStandings.find(s => s.handle === 'B');
assert.strictEqual(fA.solved, 2, 'A solved 2');
assert.strictEqual(fB.solved, 2, 'B solved 2');
// problem[0] counts for both
assert.ok(friendlyRoom.problems[0].solvedBy['A'] != null, 'A has p0');
assert.ok(friendlyRoom.problems[0].solvedBy['B'] != null, 'B has p0');
// No lock in friendly mode
assert.strictEqual(friendlyRoom.problems[0].lockedBy, null);

// 14. Lockout mode — first solver gets the lock, second gets nothing for that problem
const lockRoom = C.makeRoom({
  problems: rProblems.slice(0, 2), handles: ['A', 'B'], durationMin: 120,
  startAtMs: t0r, lockout: true, myHandle: 'A', now: t0r
});
lockRoom.status = 'running';
const lockSubs = {
  A: [ subFn(rProblems[0], 10, 'OK', 'A') ],         // A solves p0 at 10m
  B: [ subFn(rProblems[0], 12, 'OK', 'B'),            // B "solves" p0 at 12m — AFTER A — should NOT score
       subFn(rProblems[1], 8, 'OK', 'B') ]            // B solves p1 at 8m
};
C.applyRoomRows(lockRoom, C.evaluateRoom(lockRoom, lockSubs));
assert.strictEqual(lockRoom.problems[0].lockedBy, 'A', 'A locks p0 (solved first)');
assert.strictEqual(lockRoom.problems[1].lockedBy, 'B', 'B locks p1');
const lStandings = C.summarizeRoom(lockRoom);
const lA = lStandings.find(s => s.handle === 'A');
const lB = lStandings.find(s => s.handle === 'B');
assert.strictEqual(lA.solved, 1); assert.strictEqual(lA.locked, 1);
assert.strictEqual(lB.solved, 1); assert.strictEqual(lB.locked, 1);
// Points: each locked problem is worth its rating
assert.strictEqual(lA.points, rProblems[0].rating);
assert.strictEqual(lB.points, rProblems[1].rating);

// 15. lockoutDecided fires when leader has >50% of total points
const bigLock = C.makeRoom({
  problems: rProblems, handles: ['A', 'B'], durationMin: 120,
  startAtMs: t0r, lockout: true, myHandle: 'A', now: t0r
});
bigLock.status = 'running';
// A locks all 4 problems
const allSubs = { A: rProblems.map((p, i) => subFn(p, 5 + i, 'OK', 'A')), B: [] };
C.applyRoomRows(bigLock, C.evaluateRoom(bigLock, allSubs));
assert.ok(C.lockoutDecided(bigLock), 'lockout decided when one player has all points');

// Not decided if neither player has strictly >50% (equal problems, equal points)
const evenProbs = [rProblems[0], { ...rProblems[0], key: rProblems[1].key, contestId: rProblems[1].contestId, index: rProblems[1].index }];
const evenRoom = C.makeRoom({
  problems: evenProbs, handles: ['A', 'B'], durationMin: 120,
  startAtMs: t0r, lockout: true, myHandle: 'A', now: t0r
});
evenRoom.status = 'running';
const evenSubs = {
  A: [ subFn(evenProbs[0], 5, 'OK', 'A') ],
  B: [ subFn(evenProbs[1], 5, 'OK', 'B') ]
};
C.applyRoomRows(evenRoom, C.evaluateRoom(evenRoom, evenSubs));
// A: rating pts for p0, B: same rating pts for p1 (cloned from p0) → perfect tie → neither >50%
assert.ok(!C.lockoutDecided(evenRoom), 'lockout not decided with true 50/50 split');

// 16. resolveShare still works for room codes via decodeRoom + resolveShare
const resolved = C.resolveShare(bank, rDec);
assert.deepStrictEqual(resolved.problems.map(p => p.key), rProblems.map(p => p.key));
assert.strictEqual(resolved.missing.length, 0);

// 17. isRoomCompleteForAll detects when contest is finished for all players vs ongoing
const testRoom = C.makeRoom({
  problems: rProblems.slice(0, 2), handles: ['A', 'B', 'C'], durationMin: 60,
  startAtMs: t0r, lockout: true, myHandle: 'C', now: t0r
});
// At minute 25, contest duration is 60m, neither problem locked -> not complete
assert.strictEqual(C.isRoomCompleteForAll(testRoom, t0r + 25 * 60000), false, 'not complete at 25m');
// At minute 60 (time expires) -> complete for all
assert.strictEqual(C.isRoomCompleteForAll(testRoom, t0r + 60 * 60000), true, 'complete when time expires');
assert.strictEqual(C.isRoomCompleteForAll(testRoom, t0r + 75 * 60000), true, 'complete after time expired');

// In lockout: all problems locked before time expires -> complete for all
testRoom.problems[0].lockedBy = 'A';
assert.strictEqual(C.isRoomCompleteForAll(testRoom, t0r + 25 * 60000), false, '1 of 2 locked -> not complete');
testRoom.problems[1].lockedBy = 'B';
assert.strictEqual(C.isRoomCompleteForAll(testRoom, t0r + 25 * 60000), true, 'all problems locked -> complete for all');

// 18. Out-of-order arrival (earlier solve arrives late and flips sticky lock)
const flipRoom = C.makeRoom({
  problems: rProblems.slice(0, 2), handles: ['A', 'B'], durationMin: 60,
  startAtMs: t0r, lockout: true, myHandle: 'A', now: t0r
});
const subWithId = (p, minOffset, secOffset, verdict, id) => ({
  id,
  problem: { contestId: p.contestId, index: p.index },
  verdict,
  creationTimeSeconds: Math.floor((t0r + minOffset * 60000 + secOffset * 1000) / 1000)
});
// Poll 1 sees B's solve at 10m05s first
C.applyRoomRows(flipRoom, C.evaluateRoom(flipRoom, {
  A: [],
  B: [subWithId(rProblems[0], 10, 5, 'OK', 1002)]
}), { now: t0r + 10 * 60000 + 10000 });
assert.strictEqual(flipRoom.problems[0].lockedBy, 'B', 'initially locked by B');
assert.strictEqual(C.isLockProvisional(flipRoom.problems[0], t0r + 10 * 60000 + 20000), true, 'lock is provisional within 30s');
// Poll 2 receives A's earlier solve at 10m02s -> lock MUST flip to A!
C.applyRoomRows(flipRoom, C.evaluateRoom(flipRoom, {
  A: [subWithId(rProblems[0], 10, 2, 'OK', 1001)],
  B: [subWithId(rProblems[0], 10, 5, 'OK', 1002)]
}), { now: t0r + 10 * 60000 + 25000 });
assert.strictEqual(flipRoom.problems[0].lockedBy, 'A', 'earlier solve flips sticky lock to A');
// Provisional lock prevents early room completion even if all problems are locked
flipRoom.problems[1].lockedBy = 'B';
flipRoom.problems[1].lockedAt = t0r + 10 * 60000 + 20000;
assert.strictEqual(C.isRoomCompleteForAll(flipRoom, t0r + 10 * 60000 + 40000), false, 'not complete while provisional lock active');
assert.strictEqual(C.isRoomCompleteForAll(flipRoom, t0r + 10 * 60000 + 56000), true, 'complete once 30s provisional window passes');

// 19. Partial failure round (allowLock: false) does not hand out locks
const partialRoom = C.makeRoom({
  problems: rProblems.slice(0, 1), handles: ['A', 'B'], durationMin: 60,
  startAtMs: t0r, lockout: true, myHandle: 'A', now: t0r
});
C.applyRoomRows(partialRoom, C.evaluateRoom(partialRoom, {
  B: [subWithId(rProblems[0], 5, 0, 'OK', 2005)]
}), { now: t0r + 6 * 60000, allowLock: false });
assert.strictEqual(partialRoom.problems[0].lockedBy, null, 'no lock handed out when a handle failed');
assert.ok(partialRoom.problems[0].solvedBy['B'] > 0, 'solvedBy still recorded safely');
// When A also succeeds in next complete poll with earlier solve, A wins lock cleanly
C.applyRoomRows(partialRoom, C.evaluateRoom(partialRoom, {
  A: [subWithId(rProblems[0], 4, 0, 'OK', 2001)],
  B: [subWithId(rProblems[0], 5, 0, 'OK', 2005)]
}), { now: t0r + 7 * 60000, allowLock: true });
assert.strictEqual(partialRoom.problems[0].lockedBy, 'A', 'A wins after full poll recovers');

// 20. Same-second ties in both handle orders ([A, B] vs [B, A])
const tieProb = rProblems[0];
const subA = subWithId(tieProb, 10, 0, 'OK', 500001);
const subB = subWithId(tieProb, 10, 0, 'OK', 500009); // same second, higher submission id
const tieRoomAB = C.makeRoom({ problems: [tieProb], handles: ['A', 'B'], durationMin: 60, startAtMs: t0r, lockout: true, now: t0r });
C.applyRoomRows(tieRoomAB, C.evaluateRoom(tieRoomAB, { A: [subA], B: [subB] }), { now: t0r + 11 * 60000 });
const tieRoomBA = C.makeRoom({ problems: [tieProb], handles: ['B', 'A'], durationMin: 60, startAtMs: t0r, lockout: true, now: t0r });
C.applyRoomRows(tieRoomBA, C.evaluateRoom(tieRoomBA, { B: [subB], A: [subA] }), { now: t0r + 11 * 60000 });
assert.strictEqual(tieRoomAB.problems[0].lockedBy, 'A', '[A,B] picks lower submission id (A)');
assert.strictEqual(tieRoomBA.problems[0].lockedBy, 'A', '[B,A] also picks lower submission id (A)');

// 21. Shuffled-input equality
const shufSubsA = [subWithId(rProblems[1], 15, 0, 'OK', 602), subWithId(rProblems[0], 8, 10, 'WRONG_ANSWER', 600), subWithId(rProblems[0], 10, 0, 'OK', 601)];
const shufSubsB = [subWithId(rProblems[1], 15, 0, 'OK', 603), subWithId(rProblems[2], 20, 0, 'OK', 604)];
const rOrder1 = C.makeRoom({ problems: rProblems.slice(0, 3), handles: ['A', 'B'], durationMin: 60, startAtMs: t0r, lockout: true, now: t0r });
C.applyRoomRows(rOrder1, C.evaluateRoom(rOrder1, { A: shufSubsA, B: shufSubsB }), { now: t0r + 25 * 60000 });
const rOrder2 = C.makeRoom({ problems: rProblems.slice(0, 3), handles: ['B', 'A'], durationMin: 60, startAtMs: t0r, lockout: true, now: t0r });
C.applyRoomRows(rOrder2, C.evaluateRoom(rOrder2, { B: [...shufSubsB].reverse(), A: [...shufSubsA].reverse() }), { now: t0r + 25 * 60000 });
assert.deepStrictEqual(rOrder1.problems.map(p => p.lockedBy), rOrder2.problems.map(p => p.lockedBy), 'shuffled submissions and handle order yield identical locks');
assert.deepStrictEqual(C.summarizeRoom(rOrder1), C.summarizeRoom(rOrder2), 'shuffled inputs yield identical standings');

// 22. Security: decodeRoom rejects XSS / invalid handles, decodeShare rejects CFXR-
function rawEncodeMaliciousHandle(badHandle) {
  const b64 = C.encodeRoom(rProblems.slice(0, 1), 60, t0r, ['tourist', 'RIGZ'], false).slice(5).replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Array.from(Buffer.from(b64, 'base64'));
  const data = bytes.slice(0, -2);
  // Replace last handle bytes dynamically by crafting full payload matching decodeRoom layout
  const pushV = (out, n) => { while (n >= 128) { out.push((n & 127) | 128); n = Math.floor(n / 128); } out.push(n); };
  const csum = arr => { let a = 0, b = 0; for (const x of arr) { a = (a + x) % 255; b = (b + a) % 255; } return [a, b]; };
  const out = [1, 0];
  pushV(out, 60); pushV(out, Math.round(t0r / 1000));
  out.push(1); pushV(out, rProblems[0].contestId); out.push(rProblems[0].index.length, ...[...rProblems[0].index].map(c => c.charCodeAt(0)));
  out.push(1, badHandle.length, ...[...badHandle].map(c => c.charCodeAt(0)));
  out.push(...csum(out));
  return 'CFXR-' + Buffer.from(out).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
assert.throws(() => C.decodeRoom(rawEncodeMaliciousHandle('<img src=x>')), /damaged/);
assert.throws(() => C.decodeRoom(rawEncodeMaliciousHandle('bad handle!')), /damaged/);
assert.strictEqual(C.sanitizeRoom({ handles: ['<img src=x>'], problems: [rProblems[0]] }), null, 'sanitizeRoom rejects XSS handles');
assert.throws(() => C.decodeShare(rCode), /room code/i, 'decodeShare detects CFXR- and directs to Join room');

// 23. Fuzz run over corrupted CFXR- room codes
let roomCaught = 0, roomTotal = 0;
for (let i = 5; i < rCode.length; i++) {
  const alt = rCode[i] === 'A' ? 'B' : 'A';
  const corrupted = rCode.slice(0, i) + alt + rCode.slice(i + 1);
  roomTotal++;
  try {
    const d = C.decodeRoom(corrupted);
    assert.deepStrictEqual(d.ids, rDec.ids);
    assert.deepStrictEqual(d.handles, rDec.handles);
  } catch (e) {
    assert.match(e.message, /typo|damaged|short/);
    roomCaught++;
  }
}
assert.ok(roomCaught >= roomTotal - 1, `corrupted room codes rejected ${roomCaught}/${roomTotal}`);
for (let k = 1; k < rCode.length - 4; k += 5) {
  assert.throws(() => C.decodeRoom(rCode.slice(0, k)), /typo|damaged|short|look like/, `truncated room code len ${k} rejected`);
}

// 24. Merge-not-rebuild for final standings preserves older solves beyond pagination/missing window
const mergeRoom = C.makeRoom({
  problems: rProblems.slice(0, 2), handles: ['A', 'B'], durationMin: 60,
  startAtMs: t0r, lockout: false, myHandle: 'A', now: t0r
});
C.applyRoomRows(mergeRoom, C.evaluateRoom(mergeRoom, {
  A: [subWithId(rProblems[0], 5, 0, 'OK', 701)],
  B: []
}), { now: t0r + 10 * 60000 });
// Later final fetch only sees B solving p1 (A's p0 solve dropped out of window if truncated)
C.applyRoomRows(mergeRoom, C.evaluateRoom(mergeRoom, {
  A: [],
  B: [subWithId(rProblems[1], 15, 0, 'OK', 702)]
}), { now: t0r + 65 * 60000 });
assert.ok(mergeRoom.problems[0].solvedBy['A'] > 0, 'A prior solve on p0 preserved on merge');
assert.ok(mergeRoom.problems[1].solvedBy['B'] > 0, 'B new solve on p1 merged cleanly');

// 25. Clock offset math & roomPollMs bounds
C.setClockOffset(120000, true);
assert.ok(Math.abs(C.serverNow() - (Date.now() + 120000)) < 500, 'serverNow reflects offset');
C.setClockOffset(0, false);
assert.strictEqual(C.roomPollMs(2), 15000);
assert.strictEqual(C.roomPollMs(8), 19600);

// 26. recordServerDate: ignores Age > 1, applies +500ms & half-RTT, throttles storage writes to once per 60 s
const writes = [];
const prevChrome = global.chrome;
global.chrome = {
  runtime: { id: 'test-ext' },
  storage: { local: { set: async obj => { writes.push(obj); } } }
};
try {
  C.setClockOffset(0, false);
  const baseServerSec = 1790000000; // whole second
  const hdr1 = new Date(baseServerSec * 1000).toUTCString();
  const t1 = baseServerSec * 1000 - 5000; // local clock 5 s behind server
  // Age > 1 must be ignored completely
  assert.strictEqual(C.recordServerDate(hdr1, 200, '2', t1), false, 'ignores Age: 2');
  assert.strictEqual(C.recordServerDate(hdr1, 200, '1.2', t1), false, 'ignores Age: 1.2');
  assert.strictEqual(writes.length, 0, 'no write on ignored Age header');
  // Valid sample (Age <= 1): serverMs = baseServerSec*1000 + 500, localMid = t1 - 300 (for rtt=600)
  // Expected offset = (baseServerSec*1000 + 500) - (t1 - 300) = 5000 + 800 = 5800
  assert.strictEqual(C.recordServerDate(hdr1, 600, '1', t1), true, 'accepts Age: 1');
  assert.strictEqual(C.getClockState().offset, 5800, 'applies +500ms & half-RTT correction');
  assert.strictEqual(writes.length, 1, 'persists first valid sample');

  // 20 s later (< 60 s): updates in-memory offset, throttles storage write
  const t2 = t1 + 20000;
  const hdr2 = new Date((baseServerSec + 20 + 2) * 1000).toUTCString(); // +2 s shift on top of existing +5 s base offset
  assert.strictEqual(C.recordServerDate(hdr2, 0, '0', t2), true);
  assert.strictEqual(C.getClockState().offset, 7500, 'in-memory offset updates immediately');
  assert.strictEqual(writes.length, 1, 'storage write throttled within 60 s');

  // 60 s after t1: storage writes again
  const t3 = t1 + 60000;
  const hdr3 = new Date((baseServerSec + 60 + 3) * 1000).toUTCString();
  assert.strictEqual(C.recordServerDate(hdr3, 400, null, t3), true);
  assert.strictEqual(C.getClockState().offset, 8700, 'in-memory offset accurate with RTT');
  assert.strictEqual(writes.length, 2, 'persists again once 60 s elapsed');
} finally {
  if (prevChrome === undefined) delete global.chrome;
  else global.chrome = prevChrome;
  C.setClockOffset(0, false);
}

// 27. replaceSolved handles rating re-sorting & counts unreplaceable keys accurately
const sP1 = { key: '10A', contestId: 10, index: 'A', name: 'Easy', rating: 800, tags: ['math'] };
const sP2 = { key: '11A', contestId: 11, index: 'A', name: 'Mid', rating: 1200, tags: ['math'] };
const sP3 = { key: '12A', contestId: 12, index: 'A', name: 'Hard', rating: 1400, tags: ['math'] };
const sRep1 = { key: '13A', contestId: 13, index: 'A', name: 'Rep1', rating: 1600, tags: ['math'] };
const sRep2 = { key: '14A', contestId: 14, index: 'A', name: 'Rep2', rating: 1500, tags: ['math'] };
const customBank = [sP1, sP2, sP3, sRep1, sRep2];
const repOpts = { tags: ['math'], tagMode: 'any', lo: 800, hi: 1600, count: 3, uniqueContest: true, exclude: new Set() };
// Both sP1 (idx 0) and sP2 (idx 1) are solved. Replacing sP1 picks high rating -> sorts sP2 down to idx 0!
const repAll = C.replaceSolved(customBank, repOpts, [sP1, sP2, sP3], new Set(['10A', '11A']), () => 0.1);
assert.strictEqual(repAll.swapped, 2, 'both solved problems swapped despite sort shift');
assert.strictEqual(repAll.unreplaceable, 0, 'zero unreplaceable');
assert.ok(!repAll.problems.some(p => p.key === '10A' || p.key === '11A'), 'no solved key remains');
// When only 1 unused candidate (sRep1) exists for 2 solved problems (sP1 & sP2): swaps 1, reports 1 unreplaceable
const partialRep = C.replaceSolved([sP1, sP2, sP3, sRep1], repOpts, [sP1, sP2, sP3], new Set(['10A', '11A']), () => 0.1);
assert.strictEqual(partialRep.swapped, 1);
assert.strictEqual(partialRep.unreplaceable, 1);

// 28. shouldAutoFinishSolo pure decision helper (Web Locks themselves require browser runtime)
const soloC = C.makeContest({ problems: rProblems.slice(0, 2), handle: 'A', durationMin: 60, now: t0r });
assert.strictEqual(C.shouldAutoFinishSolo(soloC, null), false, 'not solved yet');
soloC.problems[0].apiAt = t0r + 60000;
assert.strictEqual(C.shouldAutoFinishSolo(soloC, null), false, 'half solved');
soloC.problems[1].apiAt = t0r + 120000;
assert.strictEqual(C.shouldAutoFinishSolo(soloC, 'API error'), false, 'error blocks auto-finish');
assert.strictEqual(C.shouldAutoFinishSolo(soloC, null), true, 'triggers auto-finish when all solved cleanly');
soloC.status = 'finished';
assert.strictEqual(C.shouldAutoFinishSolo(soloC, null), false, 'does not trigger once finished');

// 29. uniqueContest is strictly enforced (reports shortage instead of picking multiple from one contest)
const twoContestBank = [
  { key: '100A', contestId: 100, index: 'A', name: 'P1', rating: 1000, tags: ['math'] },
  { key: '100B', contestId: 100, index: 'B', name: 'P2', rating: 1200, tags: ['math'] },
  { key: '100C', contestId: 100, index: 'C', name: 'P3', rating: 1400, tags: ['math'] },
  { key: '200A', contestId: 200, index: 'A', name: 'P4', rating: 1100, tags: ['math'] }
];
const ucOpts = { tags: ['math'], tagMode: 'any', lo: 1000, hi: 1400, count: 4, uniqueContest: true, exclude: new Set() };
const ucGen = C.generate(twoContestBank, ucOpts, rng);
assert.strictEqual(ucGen.problems.length, 2, 'strictly at most one problem per contest');
assert.strictEqual(ucGen.shortage, 2, 'reports shortage when distinct contests are exhausted');
assert.strictEqual(new Set(ucGen.problems.map(p => p.contestId)).size, 2);
const idx200 = ucGen.problems.findIndex(p => p.contestId === 200);
assert.strictEqual(C.reroll(twoContestBank, ucOpts, ucGen.problems, idx200, rng), null, 'reroll returns null if remaining candidates share contest');
const nonUcGen = C.generate(twoContestBank, { ...ucOpts, uniqueContest: false }, rng);
assert.strictEqual(nonUcGen.problems.length, 4);
assert.strictEqual(nonUcGen.shortage, 0);

// 30. Solo evaluate breaks same-second ties by submission id ascending
const tieSolo = C.makeContest({ problems: rProblems.slice(0, 2), handle: 'x', durationMin: 120, now: t0r });
const [sp0, sp1] = tieSolo.problems;
const sameSec = Math.floor((t0r + 10 * 60000) / 1000);
// Newest-first (like Codeforces API): WA (id 200) arrives before OK (id 100) at the same second -> OK happened first -> 0 wrong
const soloEval1 = C.evaluate(tieSolo, [
  { id: 200, problem: { contestId: sp0.contestId, index: sp0.index }, verdict: 'WRONG_ANSWER', creationTimeSeconds: sameSec },
  { id: 100, problem: { contestId: sp0.contestId, index: sp0.index }, verdict: 'OK', creationTimeSeconds: sameSec },
  // WA (id 300) before OK (id 301), arrived newest-first -> WA happened first -> 1 wrong
  { id: 301, problem: { contestId: sp1.contestId, index: sp1.index }, verdict: 'OK', creationTimeSeconds: sameSec },
  { id: 300, problem: { contestId: sp1.contestId, index: sp1.index }, verdict: 'WRONG_ANSWER', creationTimeSeconds: sameSec }
]);
assert.strictEqual(soloEval1.find(r => r.key === sp0.key).wrong, 0, 'does not count WA submitted after OK in the same second');
assert.strictEqual(soloEval1.find(r => r.key === sp1.key).wrong, 1, 'still counts WA submitted before OK in the same second');

// 31. Host role is explicit (isHost), never inferred from handles[0]
const hostCreated = C.makeRoom({ problems: rProblems.slice(0, 1), handles: ['HostOne', 'GuestTwo'], durationMin: 60, startAtMs: t0r, lockout: false, myHandle: 'HostOne', isHost: true, now: t0r });
const guestSpoofed = C.makeRoom({ problems: rProblems.slice(0, 1), handles: ['HostOne', 'GuestTwo'], durationMin: 60, startAtMs: t0r, lockout: false, myHandle: 'HostOne', isHost: false, now: t0r });
const guestDefault = C.makeRoom({ problems: rProblems.slice(0, 1), handles: ['HostOne', 'GuestTwo'], durationMin: 60, startAtMs: t0r, lockout: false, myHandle: 'HostOne', now: t0r });
assert.strictEqual(hostCreated.isHost, true);
assert.strictEqual(guestSpoofed.isHost, false);
assert.strictEqual(guestDefault.isHost, false);
assert.ok(C.sanitizeRoom(guestSpoofed));
assert.strictEqual(C.sanitizeRoom({ ...guestSpoofed, isHost: 'yes' }), null);

console.log('all room / duel tests passed');
