// CF Themer — Floating HUD overlay for active mashup contests and rooms
(() => {
  'use strict';

  const alive = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; } };
  if (!alive() || typeof CFX_MC === 'undefined') return;

  const root = document.documentElement;
  const K_ACTIVE = 'cfx-mc:active', K_HANDLE = 'cfx-mc:handle', K_LOG = 'cfx-mc:log',
        K_CONSENT = 'cfx-mc:consent', K_ROOM = 'cfx-room:active';
  const POLL_MS = 30000;

  // ─── Solo mashup state ────────────────────────────────────────────────────
  let c = null;
  let el = null, refs = null;
  let tick = null, poller = null;
  let polling = false, finishing = false;

  // ─── Room state ───────────────────────────────────────────────────────────
  let room = null;
  let roomEl = null, roomRefs = null, roomToastEl = null, roomToastTimer = null;
  let roomTick = null, roomPoller = null;
  let roomPolling = false, roomFinishing = false;
  let prevLocksRoomId = null, prevLocks = new Map();
  let nextApiMs = 0; // synchronous queue slot across solo + room pollers

  const pad = n => String(n).padStart(2, '0');
  const fmt = ms => {
    const t = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(t / 3600),
          m = Math.floor(t % 3600 / 60), s = t % 60;
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  };
  const endAt    = ()    => c.startedAt + c.durationMin * 60000;
  const roomEnd  = ()    => room.startedAt + room.durationMin * 60000;
  const get      = async key => (await chrome.storage.local.get(key))[key];
  const hasConsent = async () => { try { const v = await get(K_CONSENT); return !!(v && v.v >= CFX_MC.CONSENT_V); } catch (e) { return false; } };

  function syncLiveFlag() {
    const live = !!(c && c.status === 'running') || !!(room && (room.status === 'running' || room.status === 'finalizing'));
    if (live) root.setAttribute('data-cfx-mc-live', '');
    else root.removeAttribute('data-cfx-mc-live');
  }

  async function withPollLock(ifAvailable, fn) {
    const locks = typeof navigator !== 'undefined' && navigator.locks;
    if (locks && typeof locks.request === 'function') {
      let ran = false;
      try {
        return await locks.request('cfx-room-poll', { ifAvailable: !!ifAvailable }, async lock => {
          if (!lock) return false;
          ran = true;
          return await fn();
        });
      } catch (e) { if (ran) throw e; }
    }
    return await fn();
  }

  let clockStarted = false;
  async function ensureClock() {
    if (clockStarted || !(c || room)) return;
    if (!(await hasConsent()) || clockStarted) return;
    clockStarted = true;
    CFX_MC.syncClock().then(() => { if (room) roomPaint(); if (c) paintTime(); }).catch(() => {});
  }

  // ─── Queued & rate-limited Codeforces API fetch ───────────────────────────
  async function cfFetch(url) {
    const now = Date.now();
    const slot = Math.max(now, nextApiMs);
    nextApiMs = slot + 2200;
    if (slot > now) await new Promise(r => setTimeout(r, slot - now));
    const reqStart = Date.now();
    const res = await fetch(url);
    const rtt = Date.now() - reqStart;
    if (res.headers && typeof res.headers.get === 'function') {
      CFX_MC.recordServerDate(res.headers.get('date'), rtt, res.headers.get('age'));
    }
    if (res.status === 429) {
      nextApiMs = Math.max(nextApiMs, Date.now() + 5000);
      throw new Error('Call limit exceeded');
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) {
      throw new Error(res.ok ? 'Invalid response from Codeforces' : `HTTP ${res.status}`);
    }
    if (!res.ok || !data || data.status !== 'OK') {
      const msg = (data && data.comment) || `HTTP ${res.status || 500}`;
      if (/call limit exceeded/i.test(msg)) nextApiMs = Math.max(nextApiMs, Date.now() + 5000);
      throw new Error(msg);
    }
    return data.result;
  }

  // Page through user.status until submissions fall before sinceMs (bounded to prevent runaway fetches)
  async function fetchPagedSubs(handle, sinceMs, full) {
    const PAGE = 100;
    const MAX_SUBS = full ? 500 : 100;
    const all = [];
    for (let from = 1; from <= MAX_SUBS; from += PAGE) {
      const subs = await cfFetch('/api/user.status?handle=' + encodeURIComponent(handle) + `&from=${from}&count=${PAGE}`);
      if (!Array.isArray(subs) || subs.length === 0) break;
      all.push(...subs);
      if (subs.length < PAGE) break;
      const oldest = subs[subs.length - 1];
      if (oldest && typeof oldest.creationTimeSeconds === 'number' && oldest.creationTimeSeconds * 1000 < sinceMs - 60000) break;
    }
    return all;
  }

  // ─── Solo mashup helpers (unchanged logic) ────────────────────────────────
  async function mutate(fn) {
    if (!alive()) return null;
    try {
      const cur = await get(K_ACTIVE);
      if (!cur) return null;
      fn(cur);
      await chrome.storage.local.set({ [K_ACTIVE]: cur });
      c = cur; sync(); return cur;
    } catch (e) { return null; }
  }

  async function detectHandle() {
    if (!(await hasConsent())) return;
    const a = document.querySelector('.lang-chooser a[href^="/profile/"]');
    if (!a) return;
    let h = '';
    try { h = decodeURIComponent(a.getAttribute('href').slice('/profile/'.length)).trim(); } catch (e) { return; }
    if (!/^[\w.-]{2,24}$/.test(h)) return;
    try { if ((await get(K_HANDLE)) !== h) await chrome.storage.local.set({ [K_HANDLE]: h }); } catch (e) {}
  }

  // Unlocked inner solo poll: must only run when caller holds withPollLock
  async function pollOnce(force) {
    const fresh = await get(K_ACTIVE);
    if (!fresh || fresh.status !== 'running' || !fresh.handle) return { autoFinish: false };
    const now = CFX_MC.serverNow();
    if (!force && now - (fresh.lastPoll || 0) < POLL_MS - 1000) return { autoFinish: false };
    polling = true;
    let err = null, rows = null;
    const pollStart = now;
    try {
      const result = await fetchPagedSubs(fresh.handle, fresh.startedAt, !!force);
      rows = CFX_MC.evaluate(fresh, result);
    } catch (e) { err = e.message || 'Could not reach the Codeforces API'; }
    finally { polling = false; }
    const updated = await mutate(cc => { cc.lastPoll = pollStart; cc.error = err; if (rows) CFX_MC.applyRows(cc, rows); });
    return { autoFinish: CFX_MC.shouldAutoFinishSolo(updated || c, err) };
  }

  async function poll(force) {
    if (!c || c.status !== 'running' || !c.handle || polling) return;
    if (!(await hasConsent())) return;
    const res = await withPollLock(!force, () => pollOnce(force));
    // Trigger finish AFTER releasing withPollLock to avoid non-reentrant Web Lock deadlock
    if (res && res.autoFinish) await finish(true);
  }

  async function finish(isAuto = false) {
    if (!c || c.status !== 'running' || finishing) return;
    await withPollLock(!!isAuto, async () => {
      const fresh = await get(K_ACTIVE);
      if (!fresh || fresh.status !== 'running') return;
      finishing = true;
      try {
        await pollOnce(true);
        let done = false;
        const now = CFX_MC.serverNow();
        const cur = await mutate(cc => {
          if (cc.status !== 'running') return;
          cc.status = 'finished'; cc.endedAt = Math.min(now, cc.startedAt + cc.durationMin * 60000);
          done = true;
        });
        if (done && cur) {
          const sm = CFX_MC.summarize(cur);
          const log = (await get(K_LOG)) || [];
          if (!log.some(x => x.id === cur.id)) {
            log.unshift({
              id: cur.id, startedAt: cur.startedAt, durationMin: cur.durationMin, solved: sm.solved,
              total: cur.problems.length, penalty: sm.penalty, code: CFX_MC.encodeShare(cur.problems, cur.durationMin),
              lo: cur.problems[0].rating, hi: cur.problems[cur.problems.length - 1].rating
            });
            await chrome.storage.local.set({ [K_LOG]: log.slice(0, 30) });
          }
        }
      } catch (e) {} finally { finishing = false; }
    });
  }

  // ─── Solo HUD DOM ─────────────────────────────────────────────────────────
  function mount() {
    if (el) return;
    el = document.createElement('div');
    el.id = 'cfx-mc';
    el.className = 'cfx-hud';
    el.innerHTML =
      '<div id="cfx-mc-panel">' +
        '<div class="cfx-mc-head"><span class="cfx-mc-title"></span><span class="cfx-mc-spacer"></span><span class="cfx-mc-sum"></span></div>' +
        '<div class="cfx-mc-list"></div>' +
        '<div class="cfx-mc-note"></div>' +
        '<div class="cfx-mc-actions"></div>' +
      '</div>' +
      '<button type="button" id="cfx-mc-chip" aria-label="Mashup contest">' +
        '<span class="cfx-mc-dot"></span><span class="cfx-mc-time"></span><span class="cfx-mc-score"></span></button>';
    refs = {
      title: el.querySelector('.cfx-mc-title'), sum: el.querySelector('.cfx-mc-sum'),
      list: el.querySelector('.cfx-mc-list'), note: el.querySelector('.cfx-mc-note'),
      actions: el.querySelector('.cfx-mc-actions'), time: el.querySelector('.cfx-mc-time'),
      score: el.querySelector('.cfx-mc-score')
    };
    el.querySelector('#cfx-mc-chip').addEventListener('click', () => el.classList.toggle('open'));
    document.body.appendChild(el);
  }
  function unmount() { if (el) { el.remove(); el = null; refs = null; } }

  const button = (text, title, onClick) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'cfx-mc-btn'; b.textContent = text;
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  };

  function paintTime() {
    if (!el || !c) return;
    const running = c.status === 'running';
    const left = endAt() - CFX_MC.serverNow();
    refs.time.textContent = running ? fmt(left) : 'Done';
    el.classList.toggle('low', running && left < 5 * 60000);
    el.classList.toggle('over', !running);
  }

  function paint() {
    if (!el || !c) return;
    const running = c.status === 'running';
    const sm = CFX_MC.summarize(c);
    refs.title.textContent = running ? 'Mashup contest' : 'Mashup contest · finished';
    refs.sum.textContent = running ? `${sm.solved}/${c.problems.length} solved` : `penalty ${sm.penalty}`;
    refs.score.textContent = `${sm.solved}/${c.problems.length}`;

    refs.list.textContent = '';
    c.problems.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'cfx-mc-prob';
      const letter = document.createElement('span');
      letter.className = 'cfx-mc-letter'; letter.textContent = p.letter || String.fromCharCode(65 + i);
      const name = document.createElement('a');
      name.className = 'cfx-mc-name'; name.href = CFX_MC.problemPath(p);
      name.textContent = running ? p.name : `${p.name} (${p.rating})`;
      const at = p.apiAt || p.manualAt;
      const stat = document.createElement('span');
      stat.className = 'cfx-mc-stat' + (at ? ' ok' : '');
      if (at) stat.textContent = `✓ ${Math.max(0, Math.floor((at - c.startedAt) / 60000))}m` + (p.wrong ? ` (−${p.wrong})` : '');
      else if (p.wrong) stat.textContent = `−${p.wrong}`;
      row.append(letter, name, stat);
      if (running) {
        row.append(button(p.manualAt ? '↺' : '✓',
          p.manualAt ? 'Undo manual mark' : 'Mark solved by hand', () => mutate(cc => {
            const q = cc.problems[i];
            q.manualAt = q.manualAt ? null : CFX_MC.serverNow();
          })));
      }
      refs.list.appendChild(row);
    });

    if (running) {
      refs.note.textContent = (c.error ? 'Submission check failed: ' + c.error + '. '
        : c.handle ? 'Your submissions are checked every 30 s. '
        : 'No handle set: mark problems solved by hand. ') + 'Tags and difficulty are hidden until the end.';
    } else {
      refs.note.textContent = `Solved ${sm.solved} of ${c.problems.length}, penalty ${sm.penalty}. Build another one from the extension popup.`;
    }

    refs.actions.textContent = '';
    if (running) {
      refs.actions.append(
        button('Check now', 'Look at your latest submissions', () => poll(true)),
        button('End contest', 'Finish now and score it', () => { if (confirm('End the mashup contest now?')) finish(false); }));
    } else {
      refs.actions.append(button('Dismiss', 'Remove this contest from the page', () => chrome.storage.local.remove(K_ACTIVE)));
    }
    paintTime();
  }

  function startTimers() {
    if (!tick) tick = setInterval(() => {
      if (!c || c.status !== 'running') return;
      if (CFX_MC.serverNow() >= endAt()) finish(true); else paintTime();
    }, 1000);
    if (!poller) {
      poller = setInterval(() => { if (!document.hidden) poll(false); }, 5000);
      poll(false);
    }
  }
  function stopTimers() { clearInterval(tick); clearInterval(poller); tick = poller = null; }

  function sync() {
    syncLiveFlag();
    ensureClock();
    if (!c) { unmount(); stopTimers(); return; }
    if (!document.body) return;
    mount(); paint();
    if (c.status === 'running') startTimers(); else stopTimers();
  }

  // ─── Room HUD DOM ─────────────────────────────────────────────────────────
  function roomMount() {
    if (roomEl) return;
    roomEl = document.createElement('div');
    roomEl.id = 'cfx-room';
    roomEl.className = 'cfx-hud';
    roomEl.innerHTML =
      '<div id="cfx-room-panel">' +
        '<div class="cfx-room-head">' +
          '<span class="cfx-room-title"></span>' +
          '<span class="cfx-room-spacer"></span>' +
          '<span class="cfx-room-mode"></span>' +
        '</div>' +
        '<div class="cfx-room-scores"></div>' +
        '<div class="cfx-room-list"></div>' +
        '<div class="cfx-room-note"></div>' +
        '<div class="cfx-room-actions"></div>' +
      '</div>' +
      '<div class="cfx-room-toast" hidden></div>' +
      '<button type="button" id="cfx-room-chip" aria-label="Room contest">' +
        '<span class="cfx-room-dot"></span>' +
        '<span class="cfx-room-time"></span>' +
        '<span class="cfx-room-score"></span>' +
      '</button>';
    roomToastEl = roomEl.querySelector('.cfx-room-toast');
    roomRefs = {
      title: roomEl.querySelector('.cfx-room-title'),
      mode: roomEl.querySelector('.cfx-room-mode'),
      scores: roomEl.querySelector('.cfx-room-scores'),
      list: roomEl.querySelector('.cfx-room-list'),
      note: roomEl.querySelector('.cfx-room-note'),
      actions: roomEl.querySelector('.cfx-room-actions'),
      time: roomEl.querySelector('.cfx-room-time'),
      score: roomEl.querySelector('.cfx-room-score')
    };
    roomEl.querySelector('#cfx-room-chip').addEventListener('click', () => {
      roomEl.classList.toggle('open');
      if (roomToastEl) roomToastEl.hidden = true;
    });
    document.body.appendChild(roomEl);
  }
  function roomUnmount() {
    clearTimeout(roomToastTimer);
    if (roomEl) { roomEl.remove(); roomEl = null; roomRefs = null; roomToastEl = null; }
  }
  function showRoomToast(msg) {
    if (!roomToastEl) return;
    roomToastEl.textContent = msg;
    roomToastEl.hidden = false;
    clearTimeout(roomToastTimer);
    roomToastTimer = setTimeout(() => { if (roomToastEl) roomToastEl.hidden = true; }, 4500);
  }

  const roomBtn = (text, title, onClick) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'cfx-mc-btn'; b.textContent = text;
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  };

  function roomPaintTime() {
    if (!roomEl || !room) return;
    const now = CFX_MC.serverNow();
    if (room.status === 'waiting') {
      const left = room.startedAt - now;
      roomRefs.time.textContent = left > 0 ? `Starts ${fmt(left)}` : 'Starting…';
      roomEl.classList.remove('low', 'over');
    } else if (room.status === 'running') {
      const left = roomEnd() - now;
      roomRefs.time.textContent = fmt(Math.max(0, left));
      roomEl.classList.toggle('low', left < 5 * 60000);
      roomEl.classList.remove('over');
    } else if (room.status === 'finalizing') {
      const finAt = room.finalizeAt || (roomEnd() + CFX_MC.FINALIZE_GRACE_MS);
      const left = Math.max(0, finAt - now);
      roomRefs.time.textContent = `Finalizing ${Math.ceil(left / 1000)}s`;
      roomEl.classList.remove('low', 'over');
    } else {
      roomRefs.time.textContent = 'Done';
      roomEl.classList.add('over');
    }
  }

  const roomPollMs = () => CFX_MC.roomPollMs(room && room.handles ? room.handles.length : 2);

  function roomPaint() {
    if (!roomEl || !room) return;
    const now = CFX_MC.serverNow();
    const running = room.status === 'running', finalizing = room.status === 'finalizing', finished = room.status === 'finished';
    const waiting = room.status === 'waiting';
    const activePlay = running || finalizing;
    const myH = room.myHandle || '';
    const isHost = room.isHost === true;
    const standings = CFX_MC.summarizeRoom(room);
    const myStanding = standings.find(s => s.handle.toLowerCase() === myH.toLowerCase());

    // Header
    const modeLabel = room.lockout ? 'Lockout' : 'Friendly';
    roomRefs.title.textContent = waiting ? 'Room — waiting to start'
      : finalizing ? 'Room — finalizing'
      : finished ? 'Room — finished' : 'Room';
    roomRefs.mode.textContent = modeLabel;

    // Chip summary
    if (waiting) {
      roomRefs.score.textContent = `${room.handles.length} players`;
    } else if (myStanding) {
      roomRefs.score.textContent = `${myStanding.points}pts`;
    }

    // Scoreboard
    roomRefs.scores.textContent = '';
    if (waiting) {
      const waitDiv = document.createElement('div');
      waitDiv.style.cssText = 'padding:6px 0;font-size:12px;color:var(--cfx-muted,#9a9eb2);line-height:1.4';
      waitDiv.textContent = `Contest scheduled to start in ${fmt(Math.max(0, room.startedAt - now))}. Standings and scores will appear once live.`;
      roomRefs.scores.appendChild(waitDiv);
    } else {
      standings.forEach((s, rank) => {
        const row = document.createElement('div');
        row.className = 'cfx-room-score-row' + (s.handle.toLowerCase() === myH.toLowerCase() ? ' me' : '');
        const rankEl = document.createElement('span');
        rankEl.className = 'cfx-room-rank';
        rankEl.textContent = `#${rank + 1}`;
        const handleEl = document.createElement('span');
        handleEl.className = 'cfx-room-handle';
        handleEl.textContent = s.handle + (s.handle.toLowerCase() === myH.toLowerCase() ? ' (you)' : '');
        const ptsEl = document.createElement('span');
        ptsEl.className = 'cfx-room-pts';
        ptsEl.textContent = finished || activePlay
          ? `${s.points}pts · ${s.solved}/${room.problems.length} · pen ${s.penalty}`
          : `${s.solved} solved`;
        row.append(rankEl, handleEl, ptsEl);
        roomRefs.scores.appendChild(row);
      });
    }

    // Problem list
    roomRefs.list.textContent = '';
    room.problems.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'cfx-mc-prob';
      row.style.cssText = 'display:flex !important;align-items:center !important;gap:10px !important;padding:6px 0 !important;border-top:1px solid var(--cfx-border,#ddd) !important;box-sizing:border-box !important;';

      const letter = document.createElement('span');
      letter.className = 'cfx-mc-letter';
      letter.style.cssText = 'width:18px !important;min-width:18px !important;font-weight:700 !important;color:var(--cfx-accent,#36c) !important;flex-shrink:0 !important;';
      letter.textContent = p.letter || String.fromCharCode(65 + i);

      if (waiting && !isHost) {
        // Blind mode in UI until start
        const name = document.createElement('span');
        name.className = 'cfx-mc-name';
        name.style.cssText = 'flex:1 1 auto !important;min-width:0 !important;overflow:hidden !important;text-overflow:ellipsis !important;white-space:nowrap !important;font-style:italic;opacity:0.7;';
        name.textContent = 'Hidden here until start';
        const stat = document.createElement('span');
        stat.className = 'cfx-mc-stat pts';
        stat.style.cssText = 'flex-shrink:0 !important;font-size:12px !important;font-weight:600 !important;padding:2px 6px !important;border-radius:4px !important;';
        stat.textContent = 'Locked';
        row.append(letter, name, stat);
      } else if (waiting && isHost) {
        // Host preview mode: host created the room so problems and links are visible
        const name = document.createElement('a');
        name.className = 'cfx-mc-name'; name.href = CFX_MC.problemPath(p);
        name.style.cssText = 'flex:1 1 auto !important;min-width:0 !important;overflow:hidden !important;text-overflow:ellipsis !important;white-space:nowrap !important;';
        name.textContent = `${p.name} (${p.rating})`;
        const stat = document.createElement('span');
        stat.className = 'cfx-mc-stat pts';
        stat.style.cssText = 'flex-shrink:0 !important;font-size:12px !important;font-weight:600 !important;padding:2px 6px !important;border-radius:4px !important;';
        stat.textContent = 'Host preview';
        row.append(letter, name, stat);
      } else {
        const name = document.createElement('a');
        name.className = 'cfx-mc-name'; name.href = CFX_MC.problemPath(p);
        name.style.cssText = 'flex:1 1 auto !important;min-width:0 !important;overflow:hidden !important;text-overflow:ellipsis !important;white-space:nowrap !important;';
        name.textContent = activePlay ? p.name : `${p.name} (${p.rating})`;
        const stat = document.createElement('span');
        stat.style.cssText = 'flex-shrink:0 !important;font-size:12px !important;font-weight:600 !important;padding:2px 6px !important;border-radius:4px !important;';
        if (room.lockout) {
          if (p.lockedBy) {
            const prov = !finished && CFX_MC.isLockProvisional(p, now);
            const iLocked = p.lockedBy.toLowerCase() === myH.toLowerCase();
            stat.className = 'cfx-mc-stat' + (prov ? ' prov' : iLocked ? ' ok' : ' locked');
            stat.textContent = prov
              ? (iLocked ? `✓ You (prov.)` : `${p.lockedBy} (prov.)`)
              : (iLocked ? `✓ You locked (${p.rating || 100}pts)` : `🔒 ${p.lockedBy}`);
            if (prov) stat.title = 'Provisional for ~30 s while earlier submissions may still finish judging';
          } else {
            stat.className = 'cfx-mc-stat pts';
            stat.textContent = `${p.rating || 100} pts`;
          }
        } else {
          // Friendly: show who solved it
          const solvers = Object.keys(p.solvedBy || {});
          if (solvers.length) {
            const iSolved = solvers.some(h => h.toLowerCase() === myH.toLowerCase());
            stat.className = 'cfx-mc-stat' + (iSolved ? ' ok' : '');
            stat.textContent = solvers.length === 1
              ? (iSolved ? `✓ You (${p.rating || 100}pts)` : `✓ ${solvers[0]} (${p.rating || 100}pts)`)
              : `✓ ${solvers.length} solved`;
          } else {
            stat.className = 'cfx-mc-stat pts';
            stat.textContent = `${p.rating || 100} pts`;
          }
        }
        row.append(letter, name, stat);
      }
      roomRefs.list.appendChild(row);
    });

    // Note
    const pollSec = Math.round(roomPollMs() / 1000);
    const clockWarn = !CFX_MC.getClockState().synced ? ' (Local clock fallback — Codeforces time unverified)' : '';
    if (waiting) {
      roomRefs.note.textContent = (isHost
        ? 'Waiting for contest to start. Problems are previewable here; hidden in the UI for guests until start.'
        : `Waiting for contest to start. All ${room.handles.length} players share this countdown.`) + clockWarn;
    } else if (finalizing) {
      roomRefs.note.textContent = (room.error ? room.error + '. ' : '') +
        'Contest ended — waiting ~45 s for pending Codeforces verdicts before finalizing.';
    } else if (running) {
      const decidedPrefix = room.lockout && CFX_MC.lockoutDecided(room)
        ? `Clinched by ${standings[0].handle} (remaining problems still open). ` : '';
      roomRefs.note.textContent = (room.error
        ? room.error + `. Checking every ${pollSec} s.`
        : `${decidedPrefix}Submissions checked every ${pollSec} s. Tags hidden; points equal each problem's rating.`) + clockWarn;
    } else {
      const winner = standings[0];
      const iWon = winner && winner.handle.toLowerCase() === myH.toLowerCase();
      roomRefs.note.textContent = iWon
        ? `You won with ${winner.points} points!`
        : winner
          ? `${winner.handle} wins with ${winner.points} points.`
          : 'Contest finished.';
    }

    // Actions
    roomRefs.actions.textContent = '';
    if (running || finalizing) {
      roomRefs.actions.append(
        roomBtn('Check now', 'Poll submissions now', () => roomPoll(true)),
        roomBtn('End contest', 'Leave or finish contest', () => {
          const curNow = CFX_MC.serverNow();
          const complete = CFX_MC.isRoomCompleteForAll(room, curNow);
          const schedEnd = room.scheduledEndAt || (room.startedAt + room.durationMin * 60000);
          const endStr = new Date(schedEnd).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          const msg = complete
            ? 'End the room contest now? Latest submissions will be checked to compute final standings.'
            : `Leave the room contest early?\n\nThe contest is still active for other participants until ${endStr}.\nYour current score will be recorded, and true final standings will be fetched when the contest time ends.`;
          if (confirm(msg)) roomFinish(!complete, false);
        }));
    } else if (finished) {
      roomRefs.actions.append(roomBtn('Dismiss', 'Close this room', () => chrome.storage.local.remove(K_ROOM)));
    }
    roomPaintTime();
  }

  async function roomMutate(fn) {
    if (!alive()) return null;
    try {
      const cur = CFX_MC.sanitizeRoom(await get(K_ROOM));
      if (!cur) return null;
      fn(cur);
      await chrome.storage.local.set({ [K_ROOM]: cur });
      room = cur; roomSync(); return cur;
    } catch (e) { return null; }
  }

  async function roomPoll(force) {
    if (!room || (room.status !== 'running' && room.status !== 'finalizing') || roomPolling) return;
    if (!(await hasConsent())) return;
    await withPollLock(!force, async () => {
      const fresh = CFX_MC.sanitizeRoom(await get(K_ROOM));
      if (!fresh || (fresh.status !== 'running' && fresh.status !== 'finalizing')) return;
      const pollStart = CFX_MC.serverNow();
      const interval = CFX_MC.roomPollMs(fresh.handles.length);
      if (!force && pollStart - (fresh.lastPoll || 0) < interval) return;
      roomPolling = true;
      const rowsByHandle = {}, failedHandles = [];
      try {
        for (const handle of fresh.handles) {
          try {
            rowsByHandle[handle] = await fetchPagedSubs(handle, fresh.startedAt, !!force || fresh.status === 'finalizing');
          } catch (e) {
            failedHandles.push(handle);
          }
        }
        await roomMutate(r => {
          r.lastPoll = pollStart;
          r.error = failedHandles.length ? `Couldn't read ${failedHandles.join(', ')} — retrying` : null;
          const evaluated = CFX_MC.evaluateRoom(r, rowsByHandle);
          CFX_MC.applyRoomRows(r, evaluated, { now: CFX_MC.serverNow(), allowLock: failedHandles.length === 0 });
        });
      } finally { roomPolling = false; }
    });
  }

  async function roomFinish(leftEarly = false, isAuto = false) {
    if (!room || roomFinishing) return;
    await withPollLock(!!isAuto, async () => {
      const fresh = CFX_MC.sanitizeRoom(await get(K_ROOM));
      if (!fresh || (fresh.status !== 'running' && fresh.status !== 'finalizing' && !leftEarly)) return;
      roomFinishing = true;
      try {
        // Inline final poll inside lock so we don't deadlock on withPollLock
        const pollStart = CFX_MC.serverNow();
        const rowsByHandle = {}, failedHandles = [];
        for (const handle of fresh.handles) {
          try {
            rowsByHandle[handle] = await fetchPagedSubs(handle, fresh.startedAt, true);
          } catch (e) { failedHandles.push(handle); }
        }
        let updatedRoom = null;
        await roomMutate(r => {
          r.lastPoll = pollStart;
          r.error = failedHandles.length ? `Couldn't read ${failedHandles.join(', ')} — retrying` : null;
          const evaluated = CFX_MC.evaluateRoom(r, rowsByHandle);
          CFX_MC.applyRoomRows(r, evaluated, { now: CFX_MC.serverNow(), allowLock: failedHandles.length === 0 });
          updatedRoom = r;
        });

        const cur = updatedRoom || fresh;
        const now = CFX_MC.serverNow();
        const scheduledEndAt = cur.scheduledEndAt || (cur.startedAt + cur.durationMin * 60000);

        if (leftEarly) {
          const sm = CFX_MC.summarizeRoom(cur);
          const log = (await get('cfx-room:log')) || [];
          const entry = {
            id: cur.id,
            startedAt: cur.startedAt,
            scheduledEndAt,
            endedAt: now,
            durationMin: cur.durationMin,
            lockout: cur.lockout,
            handles: cur.handles,
            myHandle: cur.myHandle,
            standings: sm,
            winner: null,
            totalProblems: cur.problems.length,
            contestOngoing: true,
            problems: cur.problems,
            code: CFX_MC.encodeRoom(cur.problems, cur.durationMin, cur.startedAt, cur.handles, cur.lockout)
          };
          const idx = log.findIndex(x => x.id === cur.id);
          if (idx >= 0) log[idx] = entry; else log.unshift(entry);
          await chrome.storage.local.set({ ['cfx-room:log']: log.slice(0, 30) });
          await chrome.storage.local.remove(K_ROOM);
        } else {
          let finishedRoom = null;
          await roomMutate(r => {
            if (r.status === 'finished') return;
            r.status = 'finished';
            r.endedAt = Math.min(now, r.startedAt + r.durationMin * 60000);
            finishedRoom = r;
          });
          if (finishedRoom) {
            const sm = CFX_MC.summarizeRoom(finishedRoom);
            const log = (await get('cfx-room:log')) || [];
            const entry = {
              id: finishedRoom.id,
              startedAt: finishedRoom.startedAt,
              scheduledEndAt,
              endedAt: finishedRoom.endedAt || now,
              durationMin: finishedRoom.durationMin,
              lockout: finishedRoom.lockout,
              handles: finishedRoom.handles,
              myHandle: finishedRoom.myHandle,
              standings: sm,
              winner: sm[0] ? sm[0].handle : null,
              totalProblems: finishedRoom.problems.length,
              contestOngoing: false,
              finalFetched: failedHandles.length === 0,
              problems: finishedRoom.problems,
              code: CFX_MC.encodeRoom(finishedRoom.problems, finishedRoom.durationMin, finishedRoom.startedAt, finishedRoom.handles, finishedRoom.lockout)
            };
            const idx = log.findIndex(x => x.id === finishedRoom.id);
            if (idx >= 0) log[idx] = entry; else log.unshift(entry);
            await chrome.storage.local.set({ ['cfx-room:log']: log.slice(0, 30) });
          }
        }
      } catch (e) {
        console.error('roomFinish error', e);
      } finally {
        roomFinishing = false;
      }
    });
  }

  function startRoomTimers() {
    if (!roomTick) roomTick = setInterval(() => {
      if (!room) return;
      const now = CFX_MC.serverNow();
      if (room.status === 'waiting' && now >= room.startedAt) {
        withPollLock(true, () => roomMutate(r => { if (r.status === 'waiting') r.status = 'running'; }));
      } else if (room.status === 'running' && now >= roomEnd()) {
        const finAt = roomEnd() + CFX_MC.FINALIZE_GRACE_MS;
        if (now >= finAt) {
          roomFinish(false, true);
        } else {
          withPollLock(true, () => roomMutate(r => {
            if (r.status === 'running') { r.status = 'finalizing'; r.finalizeAt = finAt; }
          }));
        }
      } else if (room.status === 'running' && CFX_MC.isRoomCompleteForAll(room, now)) {
        roomFinish(false, true);
      } else if (room.status === 'finalizing' && now >= (room.finalizeAt || roomEnd() + CFX_MC.FINALIZE_GRACE_MS)) {
        roomFinish(false, true);
      } else {
        roomPaintTime();
      }
    }, 1000);
    if (!roomPoller) {
      roomPoller = setInterval(() => { if (!document.hidden) roomPoll(false); }, 5000);
      if (room.status === 'running' || room.status === 'finalizing') roomPoll(false);
    }
  }
  function stopRoomTimers() { clearInterval(roomTick); clearInterval(roomPoller); roomTick = roomPoller = null; }

  // Background resolver for past rooms left early that have since concluded (single-tab locked + merged + fresh patch)
  async function checkOngoingPastRooms() {
    if (!alive() || !(await hasConsent())) return;
    await withPollLock(true, async () => {
      try {
        const log = (await get('cfx-room:log')) || [];
        const now = CFX_MC.serverNow();
        for (const e of log) {
          const sanitized = CFX_MC.sanitizeRoom(e);
          if (!sanitized) continue;
          const schedEnd = e.scheduledEndAt || (e.startedAt + e.durationMin * 60000);
          const readyToFinalize = now >= schedEnd + CFX_MC.FINALIZE_GRACE_MS ||
            (now < schedEnd && CFX_MC.isRoomCompleteForAll(e, now));
          if (e.contestOngoing && readyToFinalize && !e.finalFetched) {
            const rowsByHandle = {}, failedHandles = [];
            for (const h of e.handles) {
              try {
                rowsByHandle[h] = await fetchPagedSubs(h, e.startedAt, true);
              } catch (_) { failedHandles.push(h); }
            }
            const clonedProblems = (e.problems || []).map(p => ({
              ...p,
              solvedBy: { ...(p.solvedBy || {}) },
              solvedById: { ...(p.solvedById || {}) },
              wrongBy: { ...(p.wrongBy || {}) }
            }));
            const tempRoom = {
              startedAt: e.startedAt,
              durationMin: e.durationMin,
              lockout: e.lockout,
              handles: e.handles,
              problems: clonedProblems
            };
            const evaluated = CFX_MC.evaluateRoom(tempRoom, rowsByHandle);
            CFX_MC.applyRoomRows(tempRoom, evaluated, { now, allowLock: failedHandles.length === 0 });
            const updated = CFX_MC.summarizeRoom(tempRoom);
            const isComplete = CFX_MC.isRoomCompleteForAll(tempRoom, now);
            const allSucceeded = failedHandles.length === 0;

            // Re-read log right before writing so a concurrently deleted entry is never resurrected
            const freshLog = (await get('cfx-room:log')) || [];
            const idx = freshLog.findIndex(x => x.id === e.id);
            if (idx >= 0) {
              freshLog[idx] = {
                ...freshLog[idx],
                problems: tempRoom.problems,
                standings: updated,
                winner: isComplete && updated[0] ? updated[0].handle : null,
                contestOngoing: !isComplete,
                finalFetched: isComplete && allSucceeded
              };
              await chrome.storage.local.set({ ['cfx-room:log']: freshLog });
            }
          }
        }
      } catch (_) {}
    });
  }

  function roomSync() {
    syncLiveFlag();
    ensureClock();
    if (!room) {
      prevLocksRoomId = null; prevLocks = new Map();
      roomUnmount(); stopRoomTimers(); return;
    }
    if (!document.body) return;
    roomMount();
    if (prevLocksRoomId !== room.id) {
      prevLocksRoomId = room.id;
      prevLocks = new Map();
      for (const p of room.problems || []) prevLocks.set(p.key, p.lockedBy || null);
    } else if (room.lockout) {
      for (const p of room.problems || []) {
        const was = prevLocks.get(p.key);
        if (p.lockedBy && p.lockedBy !== was) {
          showRoomToast(`${p.letter || '?'} locked by ${p.lockedBy}`);
        }
        prevLocks.set(p.key, p.lockedBy || null);
      }
    }
    roomPaint();
    if (room.status === 'waiting' || room.status === 'running' || room.status === 'finalizing') startRoomTimers();
    else stopRoomTimers();
  }

  // ─── Bootstrap ────────────────────────────────────────────────────────────
  get(K_ACTIVE).then(v => { c = v || null; sync(); }).catch(() => {});
  get(K_ROOM).then(v => { room = CFX_MC.sanitizeRoom(v); roomSync(); }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[K_ACTIVE]) { c = changes[K_ACTIVE].newValue || null; sync(); }
    if (changes[K_ROOM])   { room = CFX_MC.sanitizeRoom(changes[K_ROOM].newValue); roomSync(); }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      paintTime(); poll(false);
      roomPaintTime(); roomPoll(false);
      checkOngoingPastRooms();
    }
  });

  const ready = () => { sync(); roomSync(); detectHandle(); checkOngoingPastRooms(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();
})();
