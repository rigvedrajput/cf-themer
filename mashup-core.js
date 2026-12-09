// CF Themer — Core mashup contest generation and scoring logic
(function (g) {
  'use strict';

  const PENALTY_MIN = 10; // ICPC penalty: 10 minutes per rejected submission
  const CONSENT_V = 2;
  const PROVISIONAL_MS = 30000;
  const FINALIZE_GRACE_MS = 45000;
  const HANDLE_RE = /^[\w.-]{2,24}$/;
  const CLOCK_KEY = 'cfx-mc:clock';
  const WRONG = new Set(['WRONG_ANSWER', 'RUNTIME_ERROR', 'TIME_LIMIT_EXCEEDED', 'MEMORY_LIMIT_EXCEEDED',
    'IDLENESS_LIMIT_EXCEEDED', 'PRESENTATION_ERROR']);

  const keyOf = (contestId, index) => String(contestId) + String(index);
  const problemPath = p => `/problemset/problem/${p.contestId}/${p.index}`;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const isValidHandle = h => typeof h === 'string' && HANDLE_RE.test(h);
  const roomPollMs = n => Math.max(15000, Math.round((Math.max(1, n || 2) * 2200 + 2000)));

  // ─── Server Clock Sync ────────────────────────────────────────────────────
  const CLOCK_PERSIST_MS = 60000;
  let clockOffset = 0, clockSynced = false, clockSyncedAt = 0, lastClockPersistAt = -Infinity, clockPromise = null;
  const serverNow = () => Date.now() + clockOffset;
  const getClockState = () => ({ offset: clockOffset, synced: clockSynced, syncedAt: clockSyncedAt });
  function setClockOffset(offset, synced = true) {
    clockOffset = Number.isFinite(offset) ? Math.round(offset) : 0;
    clockSynced = !!synced;
    clockSyncedAt = synced ? Date.now() : 0;
    if (!synced) lastClockPersistAt = -Infinity;
  }
  function recordServerDate(dateHeader, rttMs = 0, ageHeader = null, nowMs = Date.now()) {
    if (!dateHeader) return false;
    if (ageHeader != null && ageHeader !== '') {
      const ageSec = parseFloat(ageHeader);
      if (Number.isFinite(ageSec) && ageSec > 1) return false;
    }
    const parsed = Date.parse(dateHeader);
    if (!Number.isFinite(parsed)) return false;
    const serverMs = parsed + 500; // Date header has 1 s granularity
    const halfRtt = Math.min(Math.max(0, rttMs || 0), 10000) / 2;
    const localMid = nowMs - halfRtt;
    clockOffset = Math.round(serverMs - localMid);
    clockSynced = true;
    clockSyncedAt = nowMs;
    if (nowMs - lastClockPersistAt >= CLOCK_PERSIST_MS) {
      lastClockPersistAt = nowMs;
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && chrome.runtime && chrome.runtime.id) {
          chrome.storage.local.set({ [CLOCK_KEY]: { offset: clockOffset, t: clockSyncedAt } }).catch(() => {});
        }
      } catch (_) {}
    }
    return true;
  }
  async function syncClock(force = false, timeoutMs = 4000) {
    if (!force && clockSynced && Date.now() - clockSyncedAt < 5 * 60000) return getClockState();
    if (!force) {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local && chrome.runtime && chrome.runtime.id) {
          const r = await chrome.storage.local.get(CLOCK_KEY);
          const c = r && r[CLOCK_KEY];
          if (c && Number.isFinite(c.offset) && Date.now() - (c.t || 0) < 5 * 60000) {
            clockOffset = c.offset; clockSynced = true; clockSyncedAt = c.t;
            return getClockState();
          }
        }
      } catch (_) {}
    }
    if (clockPromise) return clockPromise;
    clockPromise = (async () => {
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
      try {
        const sameOrigin = typeof location !== 'undefined' && location.hostname && location.hostname.endsWith('codeforces.com');
        const url = (sameOrigin ? '' : 'https://codeforces.com') + '/api/user.info?handles=tourist';
        const t0 = Date.now();
        const res = await fetch(url, ac ? { signal: ac.signal } : undefined);
        const rtt = Date.now() - t0;
        const dh = res.headers && res.headers.get && res.headers.get('date');
        const age = res.headers && res.headers.get && res.headers.get('age');
        recordServerDate(dh, rtt, age);
      } catch (_) {}
      finally { if (timer) clearTimeout(timer); }
      return getClockState();
    })();
    try { return await clockPromise; }
    finally { clockPromise = null; }
  }

  // Pack problemset rows from API into compact storage format
  function packBank(result) {
    const stats = new Map();
    for (const st of result.problemStatistics || []) stats.set(keyOf(st.contestId, st.index), st.solvedCount || 0);
    const rows = [];
    for (const p of result.problems || []) {
      if (typeof p.rating !== 'number' || p.contestId == null) continue;
      rows.push([p.contestId, p.index, p.name, p.rating, p.tags || [], stats.get(keyOf(p.contestId, p.index)) || 0]);
    }
    return rows;
  }
  const unpackBank = rows => rows.map(r => ({
    key: keyOf(r[0], r[1]), contestId: r[0], index: r[1], name: r[2], rating: r[3], tags: r[4], solved: r[5]
  }));

  function tagStats(bank) {
    const m = new Map();
    for (const p of bank) for (const t of p.tags) m.set(t, (m.get(t) || 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }

  // Estimated solving time (minutes) used for contest duration suggestions
  const estimateMinutes = rating => clamp(Math.round(8 * Math.pow(2, (rating - 800) / 400)), 5, 120);
  const suggestDuration = problems =>
    Math.max(15, Math.ceil(problems.reduce((s, p) => s + estimateMinutes(p.rating), 0) / 5) * 5);

  // Filter bank by tags, difficulty, and exclusions
  function buildPool(bank, o) {
    const tags = o.tags || [];
    const wantSpecial = tags.includes('*special');
    return bank.filter(p => {
      if (p.rating < o.lo || p.rating > o.hi) return false;
      if (o.exclude && o.exclude.has(p.key)) return false;
      if (!wantSpecial && p.tags.includes('*special')) return false;
      if (!tags.length) return true;
      return o.tagMode === 'all' ? tags.every(t => p.tags.includes(t)) : tags.some(t => p.tags.includes(t));
    });
  }

  function targets(count, lo, hi) {
    if (count <= 1) return [Math.round((lo + hi) / 2)];
    return Array.from({ length: count }, (_, i) => lo + (hi - lo) * i / (count - 1));
  }

  const newState = () => ({ keys: new Set(), contests: new Set(), covered: new Set() });
  function take(st, p) { st.keys.add(p.key); st.contests.add(p.contestId); p.tags.forEach(t => st.covered.add(t)); }

  function pickSlot(pool, st, target, o, rng) {
    const tags = o.tags || [];
    const spread = tags.length > 1 && o.tagMode !== 'all';
    let best = null, bestScore = -Infinity;
    for (const p of pool) {
      if (st.keys.has(p.key)) continue;
      if (o.uniqueContest && st.contests.has(p.contestId)) continue;
      let score = -Math.abs(p.rating - target) / 100 + rng() * 1.5;
      if (spread) {
        let fresh = 0;
        for (const t of tags) if (p.tags.includes(t) && !st.covered.has(t)) fresh++;
        score += 1.2 * Math.min(2, fresh);
      }
      if (score > bestScore) { bestScore = score; best = p; }
    }
    return best;
  }

  // Generate contest problems distributed evenly across difficulty range
  function generate(bank, o, rng = Math.random) {
    const pool = buildPool(bank, o);
    const st = newState();
    const picked = [];
    for (const target of targets(o.count, o.lo, o.hi)) {
      const p = pickSlot(pool, st, target, o, rng);
      if (!p) break;
      take(st, p);
      picked.push(p);
    }
    picked.sort((a, b) => a.rating - b.rating);
    return { problems: picked, poolSize: pool.length, shortage: o.count - picked.length };
  }

  // Replace a single problem with another of matching difficulty
  function reroll(bank, o, current, i, rng = Math.random) {
    const pool = buildPool(bank, o);
    const st = newState();
    current.forEach((p, j) => { if (j !== i) take(st, p); });
    st.keys.add(current[i].key);
    const p = pickSlot(pool, st, current[i].rating, o, rng);
    if (!p) return null;
    const next = current.slice();
    next[i] = p;
    return next.sort((a, b) => a.rating - b.rating);
  }

  // Replace any picked problems that appear in unionSolved even as reroll() re-sorts items
  function replaceSolved(bank, opts, current, unionSolved, rng = Math.random) {
    const poolOpts = { ...opts, exclude: new Set(opts && opts.exclude ? opts.exclude : []) };
    if (unionSolved) unionSolved.forEach(k => poolOpts.exclude.add(k));
    let nextList = (current || []).slice();
    const unreplaceableKeys = new Set();
    let swapped = 0;
    while (true) {
      const idx = nextList.findIndex(p => unionSolved && unionSolved.has(p.key) && !unreplaceableKeys.has(p.key));
      if (idx < 0) break;
      const rerolled = reroll(bank, poolOpts, nextList, idx, rng);
      if (rerolled) {
        nextList = rerolled;
        swapped++;
      } else {
        unreplaceableKeys.add(nextList[idx].key);
      }
    }
    return { problems: nextList, swapped, unreplaceable: unreplaceableKeys.size };
  }

  const shouldAutoFinishSolo = (contest, err) =>
    !err && !!contest && contest.status === 'running' && summarize(contest).solved === contest.problems.length;

  const LETTERS = 'ABCDEFGHIJ';
  function makeContest({ problems, handle, durationMin, now }) {
    return {
      id: now.toString(36), handle: handle || '', startedAt: now, durationMin, status: 'running',
      lastPoll: 0, error: null,
      problems: problems.map((p, i) => ({
        key: p.key, letter: LETTERS[i], contestId: p.contestId, index: p.index, name: p.name,
        rating: p.rating, tags: p.tags, apiAt: null, manualAt: null, wrong: 0
      }))
    };
  }

  // Evaluate submissions against contest problem set
  function evaluate(contest, subs) {
    const start = contest.startedAt, end = start + contest.durationMin * 60000;
    const st = new Map(contest.problems.map(p => [p.key, { apiAt: null, wrong: 0 }]));
    const ordered = (subs || []).filter(s => s && s.problem)
      .sort((a, b) => (a.creationTimeSeconds - b.creationTimeSeconds) || ((a.id != null ? a.id : 0) - (b.id != null ? b.id : 0)));
    for (const s of ordered) {
      const r = st.get(keyOf(s.problem.contestId, s.problem.index));
      if (!r || r.apiAt) continue;
      const t = s.creationTimeSeconds * 1000;
      if (t < start || t > end) continue;
      if (s.verdict === 'OK') r.apiAt = t;
      else if (WRONG.has(s.verdict)) r.wrong++;
    }
    return contest.problems.map(p => ({ key: p.key, ...st.get(p.key) }));
  }

  function applyRows(contest, rows) {
    const by = new Map(rows.map(r => [r.key, r]));
    for (const p of contest.problems) {
      const r = by.get(p.key);
      if (!r) continue;
      p.apiAt = r.apiAt || p.apiAt || null;
      p.wrong = Math.max(p.wrong || 0, r.wrong || 0);
    }
  }

  function summarize(contest) {
    let solved = 0, penalty = 0;
    for (const p of contest.problems) {
      const at = p.apiAt || p.manualAt;
      if (!at) continue;
      solved++;
      penalty += Math.floor(Math.max(0, at - contest.startedAt) / 60000) + (p.apiAt ? PENALTY_MIN * (p.wrong || 0) : 0);
    }
    return { solved, penalty };
  }

  // Compact share code encoder / decoder with checksum
  const SHARE_PREFIX = 'CFX-';
  const checksum = bytes => { let a = 0, b = 0; for (const x of bytes) { a = (a + x) % 255; b = (b + a) % 255; } return [a, b]; };
  const pushVarint = (out, n) => { while (n >= 128) { out.push((n & 127) | 128); n = Math.floor(n / 128); } out.push(n); };

  function encodeShare(problems, durationMin) {
    const out = [1];
    pushVarint(out, clamp(Math.round(durationMin) || 0, 0, 600));
    out.push(problems.length);
    for (const p of problems) {
      pushVarint(out, p.contestId);
      const idx = String(p.index);
      out.push(idx.length);
      for (const ch of idx) out.push(ch.charCodeAt(0) & 127);
    }
    out.push(...checksum(out));
    const b64 = btoa(String.fromCharCode(...out)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return SHARE_PREFIX + b64;
  }

  function decodeShare(text) {
    const bad = msg => new Error(msg);
    const t = String(text || '').trim();
    if (!t) throw bad('Paste a share code first.');
    if (/CFXR-/i.test(t)) {
      throw bad('That is a room code (CFXR-), not a solo contest code. Open "Create or join a room" → "Join room" to use it.');
    }
    const m = /CFX-([A-Za-z0-9_-]+)/i.exec(t);
    const body = (m ? m[1] : t.replace(/\s+/g, ''));
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(body)) throw bad('That does not look like a share code.');
    let bytes;
    try {
      const b64 = body.replace(/-/g, '+').replace(/_/g, '/');
      bytes = Array.from(atob(b64 + '='.repeat((4 - b64.length % 4) % 4)), c => c.charCodeAt(0));
    } catch (e) { throw bad('That does not look like a share code.'); }
    if (bytes.length < 8) throw bad('That share code is too short.');
    const data = bytes.slice(0, -2), sum = checksum(data);
    if (sum[0] !== bytes[bytes.length - 2] || sum[1] !== bytes[bytes.length - 1]) throw bad('This code has a typo or was cut off. Copy it again.');
    if (data[0] !== 1) throw bad('This code comes from a newer CF Themer. Update the extension.');
    let pos = 1;
    const readVarint = () => {
      let n = 0, mul = 1;
      for (let k = 0; k < 5; k++) {
        if (pos >= data.length) throw bad('This code is damaged.');
        const b = data[pos++];
        n += (b & 127) * mul; mul *= 128;
        if (b < 128) return n;
      }
      throw bad('This code is damaged.');
    };
    const durationMin = readVarint();
    const count = data[pos++];
    if (!(count >= 1 && count <= 10)) throw bad('This code is damaged.');
    const ids = [];
    for (let i = 0; i < count; i++) {
      const contestId = readVarint();
      const len = data[pos++];
      if (!(len >= 1 && len <= 4) || pos + len > data.length) throw bad('This code is damaged.');
      const index = String.fromCharCode(...data.slice(pos, pos + len)); pos += len;
      if (!/^[A-Za-z0-9]+$/.test(index) || contestId < 1) throw bad('This code is damaged.');
      ids.push({ contestId, index });
    }
    if (pos !== data.length) throw bad('This code is damaged.');
    return { durationMin: durationMin >= 5 ? durationMin : 0, ids };
  }

  function resolveShare(bank, decoded) {
    const by = new Map(bank.map(p => [p.key, p]));
    const problems = [], missing = [];
    for (const id of decoded.ids) {
      const k = keyOf(id.contestId, id.index), p = by.get(k);
      if (p) problems.push(p); else missing.push(k);
    }
    return { problems, missing };
  }


  // ─── Room (multi-player duel / lockout) ────────────────────────────────────
  // Share code format for rooms: 'CFXR-<base64url>'
  // Payload:
  //   byte 0:  version (1)
  //   byte 1:  flags: bit0 = lockout mode, bits 1-7 reserved
  //   varint:  durationMin (1-600)
  //   varint:  startAt in full seconds (unix timestamp, 32-bit seconds fits in 5 varint bytes)
  //   byte:    number of problems (1-10)
  //   per problem: varint contestId, byte indexLen, raw index bytes
  //   byte:    number of handles (1-8)
  //   per handle: byte nameLen, raw ASCII bytes
  //   2 bytes: Adler-like checksum over the data bytes

  const ROOM_PREFIX = 'CFXR-';

  function encodeRoom(problems, durationMin, startAtMs, handles, lockout) {
    const out = [1]; // version
    out.push(lockout ? 1 : 0); // flags
    pushVarint(out, clamp(Math.round(durationMin) || 60, 1, 600));
    // startAt in seconds (we need 5-byte varint for year-2026 timestamps ~1.76e9)
    pushVarint(out, Math.round(startAtMs / 1000));
    out.push(problems.length);
    for (const p of problems) {
      pushVarint(out, p.contestId);
      const idx = String(p.index);
      out.push(idx.length);
      for (const ch of idx) out.push(ch.charCodeAt(0) & 127);
    }
    out.push(handles.length);
    for (const h of handles) {
      const bytes = [...h].map(c => c.charCodeAt(0) & 127);
      out.push(bytes.length);
      out.push(...bytes);
    }
    out.push(...checksum(out));
    const b64 = btoa(String.fromCharCode(...out)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return ROOM_PREFIX + b64;
  }

  function decodeRoom(text) {
    const bad = msg => new Error(msg);
    const t = String(text || '').trim();
    if (!t) throw bad('Paste a room code first.');
    const m = /CFXR-([A-Za-z0-9_-]+)/i.exec(t);
    if (!m) {
      // If it looks like a plain share code, give a helpful message
      if (/CFX-[A-Za-z0-9_-]+/i.test(t)) throw bad('That is a solo contest code, not a room code.');
      throw bad('That does not look like a room code (should start with CFXR-).');
    }
    const body = m[1];
    if (!/^[A-Za-z0-9_-]{12,400}$/.test(body)) throw bad('That room code looks damaged.');
    let bytes;
    try {
      const b64 = body.replace(/-/g, '+').replace(/_/g, '/');
      bytes = Array.from(atob(b64 + '='.repeat((4 - b64.length % 4) % 4)), c => c.charCodeAt(0));
    } catch (e) { throw bad('That room code looks damaged.'); }
    if (bytes.length < 10) throw bad('That room code is too short.');
    const data = bytes.slice(0, -2), sum = checksum(data);
    if (sum[0] !== bytes[bytes.length - 2] || sum[1] !== bytes[bytes.length - 1])
      throw bad('This room code has a typo or was cut off. Copy it again.');
    if (data[0] !== 1) throw bad('This room code comes from a newer CF Themer. Update the extension.');
    const flags = data[1];
    const lockout = !!(flags & 1);
    let pos = 2;
    const readVarint = () => {
      let n = 0, mul = 1;
      for (let k = 0; k < 6; k++) {
        if (pos >= data.length) throw bad('This room code is damaged.');
        const b = data[pos++];
        n += (b & 127) * mul; mul *= 128;
        if (b < 128) return n;
      }
      throw bad('This room code is damaged.');
    };
    const durationMin = readVarint();
    const startAtSec = readVarint();
    const problemCount = data[pos++];
    if (!(problemCount >= 1 && problemCount <= 10)) throw bad('This room code is damaged.');
    const ids = [];
    for (let i = 0; i < problemCount; i++) {
      const contestId = readVarint();
      const len = data[pos++];
      if (!(len >= 1 && len <= 4) || pos + len > data.length) throw bad('This room code is damaged.');
      const index = String.fromCharCode(...data.slice(pos, pos + len)); pos += len;
      if (!/^[A-Za-z0-9]+$/.test(index) || contestId < 1) throw bad('This room code is damaged.');
      ids.push({ contestId, index });
    }
    const handleCount = data[pos++];
    if (!(handleCount >= 1 && handleCount <= 8)) throw bad('This room code is damaged.');
    const handles = [];
    for (let i = 0; i < handleCount; i++) {
      const len = data[pos++];
      if (!(len >= 2 && len <= 24) || pos + len > data.length) throw bad('This room code is damaged.');
      const h = String.fromCharCode(...data.slice(pos, pos + len)); pos += len;
      if (!HANDLE_RE.test(h)) throw bad('This room code is damaged.');
      handles.push(h);
    }
    if (pos !== data.length) throw bad('This room code is damaged.');
    return { durationMin, startAtMs: startAtSec * 1000, lockout, ids, handles };
  }

  // Validate room or log entry loaded from local storage
  function sanitizeRoom(r) {
    if (!r || typeof r !== 'object' || !Array.isArray(r.handles) || !r.handles.length) return null;
    if (!r.handles.every(isValidHandle)) return null;
    if (r.myHandle != null && r.myHandle !== '' && !isValidHandle(r.myHandle)) return null;
    if (r.isHost != null && typeof r.isHost !== 'boolean') return null;
    if (!Array.isArray(r.problems) || !r.problems.length) return null;
    return r;
  }

  // Create a room contest object (stored as cfx-room:active in local storage)
  function makeRoom({ problems, handles, durationMin, startAtMs, lockout, myHandle, isHost, now }) {
    return {
      id: now.toString(36),
      handles,            // all participant handles in order
      myHandle: myHandle || handles[0],
      isHost: !!isHost,
      startedAt: startAtMs,
      durationMin,
      lockout: !!lockout,
      status: 'waiting',  // 'waiting' | 'running' | 'finalizing' | 'finished'
      lastPoll: 0,
      error: null,
      problems: problems.map((p, i) => ({
        key: p.key, letter: LETTERS[i], contestId: p.contestId, index: p.index, name: p.name,
        rating: p.rating, tags: p.tags,
        // lockedBy: null | handle (lockout mode), lockedAt: ms | null, solvedBy: { handle -> solvedAtMs }, solvedById: { handle -> subId }
        lockedBy: null, lockedAt: null, solvedBy: {}, solvedById: {}, wrongBy: {}
      }))
    };
  }

  // Evaluate all participants' submissions for a room contest
  // Returns { handle -> [{ key, solvedAt, solvedId, wrong }] }
  function evaluateRoom(room, subsByHandle) {
    const start = room.startedAt, end = start + room.durationMin * 60000;
    const result = {};
    for (const [handle, subs] of Object.entries(subsByHandle)) {
      const st = new Map(room.problems.map(p => [p.key, { solvedAt: null, solvedId: null, wrong: 0 }]));
      const ordered = (subs || []).filter(s => s && s.problem)
        .sort((a, b) => (a.creationTimeSeconds - b.creationTimeSeconds) || ((a.id != null ? a.id : 0) - (b.id != null ? b.id : 0)));
      for (const s of ordered) {
        const r = st.get(keyOf(s.problem.contestId, s.problem.index));
        if (!r || r.solvedAt) continue;
        const t = s.creationTimeSeconds * 1000;
        if (t < start || t > end) continue;
        if (s.verdict === 'OK') {
          r.solvedAt = t;
          r.solvedId = s.id != null ? s.id : null;
        }
        else if (WRONG.has(s.verdict)) r.wrong++;
      }
      result[handle] = room.problems.map(p => ({ key: p.key, ...st.get(p.key) }));
    }
    return result;
  }

  // Apply evaluated rows back onto the room object
  // In lockout: recompute lockedBy on every call from all known solves, breaking same-second ties by submission id then handle
  function applyRoomRows(room, rowsByHandle, opts) {
    const o = typeof opts === 'number' ? { now: opts } : (opts || {});
    const allowLock = o.allowLock !== false;

    for (const p of room.problems) {
      if (!p.solvedBy) p.solvedBy = {};
      if (!p.solvedById) p.solvedById = {};
      if (!p.wrongBy) p.wrongBy = {};

      for (const [handle, rows] of Object.entries(rowsByHandle || {})) {
        const r = rows && rows.find(x => x.key === p.key);
        if (!r) continue;
        if (r.solvedAt) {
          const prevAt = p.solvedBy[handle];
          const prevId = p.solvedById[handle] != null ? p.solvedById[handle] : Infinity;
          const nextId = r.solvedId != null ? r.solvedId : Infinity;
          if (!prevAt || r.solvedAt < prevAt || (r.solvedAt === prevAt && nextId < prevId)) {
            p.solvedBy[handle] = r.solvedAt;
            if (r.solvedId != null) p.solvedById[handle] = r.solvedId;
          }
        }
        if (r.wrong > 0) {
          p.wrongBy[handle] = Math.max(p.wrongBy[handle] || 0, r.wrong);
        }
      }

      if (room.lockout && allowLock) {
        const allSolves = [];
        for (const [handle, solvedAt] of Object.entries(p.solvedBy)) {
          if (typeof solvedAt !== 'number' || solvedAt <= 0) continue;
          const solvedId = p.solvedById[handle] != null ? p.solvedById[handle] : Infinity;
          allSolves.push({ handle, solvedAt, solvedId });
        }
        if (allSolves.length > 0) {
          allSolves.sort((a, b) =>
            a.solvedAt !== b.solvedAt ? a.solvedAt - b.solvedAt :
            a.solvedId !== b.solvedId ? a.solvedId - b.solvedId :
            a.handle.toLowerCase().localeCompare(b.handle.toLowerCase())
          );
          const winner = allSolves[0];
          const prevLocked = p.lockedBy;
          p.lockedBy = winner.handle;
          if (prevLocked !== winner.handle) {
            p.lockedAt = typeof o.now === 'number' ? o.now : winner.solvedAt;
          }
        }
      }
    }
  }

  // Returns true if problem lock is still within the 30s provisional window
  function isLockProvisional(p, now) {
    if (!p || !p.lockedBy) return false;
    const curNow = typeof now === 'number' ? now : serverNow();
    const lockTime = p.lockedAt != null ? p.lockedAt : (p.solvedBy ? p.solvedBy[p.lockedBy] : null);
    if (typeof lockTime !== 'number') return false;
    return curNow - lockTime < PROVISIONAL_MS;
  }

  // Compute room standings: returns sorted array of { handle, solved, penalty, points }
  // Points: in lockout each problem is worth rating, in friendly each solved problem is worth rating
  function summarizeRoom(room) {
    const scores = {};
    for (const h of room.handles) scores[h] = { handle: h, solved: 0, penalty: 0, points: 0, locked: 0 };

    for (const p of room.problems) {
      const ptVal = p.rating || 100; // friendly: rating pts
      if (room.lockout) {
        if (p.lockedBy && scores[p.lockedBy]) {
          scores[p.lockedBy].solved++;
          scores[p.lockedBy].locked++;
          scores[p.lockedBy].points += ptVal;
          const wrong = (p.wrongBy && p.wrongBy[p.lockedBy]) || 0;
          const elapsed = Math.floor(Math.max(0, p.solvedBy[p.lockedBy] - room.startedAt) / 60000);
          scores[p.lockedBy].penalty += elapsed + PENALTY_MIN * wrong;
        }
      } else {
        // friendly: everyone who solved gets points
        for (const [handle, solvedAt] of Object.entries(p.solvedBy)) {
          if (!scores[handle]) continue;
          scores[handle].solved++;
          scores[handle].points += ptVal;
          const wrong = (p.wrongBy && p.wrongBy[handle]) || 0;
          const elapsed = Math.floor(Math.max(0, solvedAt - room.startedAt) / 60000);
          scores[handle].penalty += elapsed + PENALTY_MIN * wrong;
        }
      }
    }
    return Object.values(scores).sort((a, b) =>
      b.points !== a.points ? b.points - a.points :
      a.penalty !== b.penalty ? a.penalty - b.penalty : 0
    );
  }

  // Check if contest is completed for all participants (time over OR all problems confirmed finished)
  function isRoomCompleteForAll(room, now) {
    if (!room) return false;
    const curNow = typeof now === 'number' ? now : serverNow();
    const endAt = room.startedAt + room.durationMin * 60000;
    // 1. Contest duration expired
    if (curNow >= endAt) return true;
    // 2. Lockout mode: every single problem has a confirmed (non-provisional) lock
    if (room.lockout && Array.isArray(room.problems) && room.problems.length > 0) {
      if (room.problems.every(p => p.lockedBy && !isLockProvisional(p, curNow))) return true;
    }
    // 3. Friendly mode: all participants have solved all problems
    if (!room.lockout && Array.isArray(room.problems) && room.problems.length > 0 && Array.isArray(room.handles) && room.handles.length > 0) {
      const allSolved = room.problems.every(p =>
        p.solvedBy && room.handles.every(h => p.solvedBy[h])
      );
      if (allSolved) return true;
    }
    return false;
  }

  // Check if lockout is mathematically decided (leader has >50% of total points)
  function lockoutDecided(room) {
    if (!room.lockout) return false;
    const total = room.problems.reduce((s, p) => s + (p.rating || 100), 0);
    const standings = summarizeRoom(room);
    return standings.length > 0 && standings[0].points > total / 2;
  }

  const api = { keyOf, problemPath, clamp, packBank, unpackBank, tagStats, estimateMinutes, suggestDuration,
    buildPool, targets, generate, reroll, replaceSolved, shouldAutoFinishSolo,
    makeContest, evaluate, applyRows, summarize, PENALTY_MIN,
    CONSENT_V, PROVISIONAL_MS, FINALIZE_GRACE_MS, CLOCK_PERSIST_MS, HANDLE_RE, isValidHandle, roomPollMs, sanitizeRoom,
    syncClock, serverNow, getClockState, setClockOffset, recordServerDate,
    encodeShare, decodeShare, resolveShare,
    encodeRoom, decodeRoom, makeRoom, evaluateRoom, applyRoomRows, isLockProvisional,
    summarizeRoom, lockoutDecided, isRoomCompleteForAll,
    ROOM_PREFIX };
  g.CFX_MC = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
