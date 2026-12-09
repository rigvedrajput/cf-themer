// CF Themer — Mashup contest builder page
(() => {
  'use strict';

  const L = chrome.storage.local;
  const K = {
    bank: 'cfx-mc:bank', solved: 'cfx-mc:solved', hist: 'cfx-mc:history', active: 'cfx-mc:active',
    prefs: 'cfx-mc:prefs', handle: 'cfx-mc:handle', log: 'cfx-mc:log', consent: 'cfx-mc:consent',
    room: 'cfx-room:active', roomLog: 'cfx-room:log'
  };
  const CONSENT_V = CFX_MC.CONSENT_V;
  const PRIVACY_URL = 'https://rigvedrajput.github.io/cf-themer/privacy.html';
  const BANK_TTL = 24 * 3600e3, SOLVED_TTL = 15 * 60e3;
  const $ = id => document.getElementById(id);
  const get = async key => (await L.get(key))[key];
  const pad = n => String(n).padStart(2, '0');

  // Safe DOM builder using textContent to prevent HTML injection
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null) continue;
        if (k === 'className') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'style' && typeof v === 'string') node.style.cssText = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, v);
      }
    }
    for (const c of children) {
      if (c == null || c === false) continue;
      node.append(typeof c === 'string' || typeof c === 'number' ? String(c) : c);
    }
    return node;
  }

  let bank = [];
  let solved = new Set(), tried = new Set(), history = new Set(), roomHistory = new Set();
  let active = null;
  let picked = [], lastOpts = null, joined = false;
  const selTags = new Set();
  let nextApi = 0;

  const motion = () => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

  // Scroll contest preview into view if not fully visible
  function revealPreview() {
    const el = $('preview');
    if (el.hidden) return;
    const r = el.getBoundingClientRect();
    if (r.top >= 0 && r.bottom <= window.innerHeight) return;
    el.scrollIntoView({ behavior: motion(), block: r.height > window.innerHeight ? 'start' : 'nearest' });
  }

  // Apply theme CSS variables to mashup page
  const THEME_KEYS = [...new Set(Object.values(CFX_THEMES).flatMap(t => Object.keys(t.vars || {})))];
  function applyTheme(settings) {
    const st = document.documentElement.style;
    THEME_KEYS.forEach(k => st.removeProperty('--cfx-' + k));
    const t = CFX_THEMES[settings.theme];
    if (t && t.vars) for (const [k, v] of Object.entries(t.vars)) st.setProperty('--cfx-' + k, v);
  }

  function setStatus(text, isErr) {
    const s = $('status');
    s.textContent = text || '';
    s.classList.toggle('err', !!isErr);
  }

  // Codeforces public API client with synchronous queue slot reservation & 5 s call-limit backoff
  async function api(method, params) {
    const now = Date.now();
    const slot = Math.max(now, nextApi);
    nextApi = slot + 2100;
    if (slot > now) await new Promise(r => setTimeout(r, slot - now));
    let res, data;
    const reqStart = Date.now();
    try {
      res = await fetch('https://codeforces.com/api/' + method + (params ? '?' + params : ''));
      const rtt = Date.now() - reqStart;
      if (res.headers && typeof res.headers.get === 'function') {
        CFX_MC.recordServerDate(res.headers.get('date'), rtt, res.headers.get('age'));
      }
      if (res.status === 429) {
        nextApi = Math.max(nextApi, Date.now() + 5000);
        throw new Error('Call limit exceeded');
      }
      const text = await res.text();
      data = JSON.parse(text);
    } catch (e) {
      if (e && /call limit exceeded/i.test(e.message)) throw e;
      throw new Error('could not reach Codeforces');
    }
    if (!res.ok || !data || data.status !== 'OK') {
      const msg = (data && data.comment) || 'Codeforces API error';
      if (/call limit exceeded/i.test(msg)) nextApi = Math.max(nextApi, Date.now() + 5000);
      throw new Error(msg);
    }
    return data.result;
  }

  async function apiRetryOnce(method, params, onRetry) {
    try {
      return await api(method, params);
    } catch (e) {
      if (e && /call limit exceeded|429/i.test(e.message)) {
        if (onRetry) onRetry('Codeforces rate limit, retrying');
        await new Promise(r => setTimeout(r, 5000));
        return await api(method, params);
      }
      throw e;
    }
  }

  // Page through user.status until submissions fall before sinceMs (bounded)
  async function fetchPagedSubs(handle, sinceMs, full, onRetry) {
    const PAGE = 100;
    const MAX_SUBS = full ? 500 : 100;
    const all = [];
    for (let from = 1; from <= MAX_SUBS; from += PAGE) {
      const urlParams = 'handle=' + encodeURIComponent(handle) + `&from=${from}&count=${PAGE}`;
      const subs = onRetry
        ? await apiRetryOnce('user.status', urlParams, onRetry)
        : await api('user.status', urlParams);
      if (!Array.isArray(subs) || subs.length === 0) break;
      all.push(...subs);
      if (subs.length < PAGE) break;
      const oldest = subs[subs.length - 1];
      if (oldest && typeof oldest.creationTimeSeconds === 'number' && oldest.creationTimeSeconds * 1000 < sinceMs - 60000) break;
    }
    return all;
  }

  // Read / write per-handle 15-minute solved/tried cache
  async function fetchHandleSolvedCached(handle) {
    const lower = (handle || '').trim().toLowerCase();
    if (!lower) return { solved: new Set(), tried: new Set() };
    let store = await get(K.solved);
    // Migrate legacy single-handle cache format
    let byHandle = (store && store.byHandle) ? { ...store.byHandle } : {};
    if (store && store.handle && !store.byHandle) {
      byHandle[store.handle.toLowerCase()] = { handle: store.handle, t: store.t, solved: store.solved || [], tried: store.tried || [] };
    }
    const cached = byHandle[lower];
    if (cached && Date.now() - (cached.t || 0) < SOLVED_TTL) {
      return { solved: new Set(cached.solved), tried: new Set(cached.tried) };
    }
    const subs = await api('user.status', 'handle=' + encodeURIComponent(handle.trim()));
    const sSet = new Set(), tSet = new Set();
    for (const s of subs) {
      if (!s.problem || s.problem.contestId == null) continue;
      const key = CFX_MC.keyOf(s.problem.contestId, s.problem.index);
      if (s.verdict === 'OK') sSet.add(key); else tSet.add(key);
    }
    for (const k of sSet) tSet.delete(k);
    byHandle[lower] = { handle: handle.trim(), t: Date.now(), solved: [...sSet], tried: [...tSet] };
    // Prune expired or excessive handle cache entries (keep up to 25)
    const keys = Object.keys(byHandle);
    if (keys.length > 25) {
      keys.sort((a, b) => (byHandle[b].t || 0) - (byHandle[a].t || 0)).slice(25).forEach(k => delete byHandle[k]);
    }
    await L.set({ [K.solved]: { byHandle } });
    return { solved: sSet, tried: tSet };
  }

  // Fetch or retrieve cached problemset
  async function loadBank(force) {
    const cached = await get(K.bank);
    if (cached && !force && Date.now() - cached.t < BANK_TTL) { bank = CFX_MC.unpackBank(cached.rows); return; }
    try {
      setStatus('Downloading the problemset…');
      const rows = CFX_MC.packBank(await api('problemset.problems'));
      await L.set({ [K.bank]: { t: Date.now(), rows } });
      bank = CFX_MC.unpackBank(rows);
      setStatus('');
    } catch (e) {
      if (!cached) throw e;
      bank = CFX_MC.unpackBank(cached.rows);
      setStatus('Using an older copy of the problemset (' + e.message + ').', true);
    }
  }

  // Load current user's submissions to exclude solved/attempted problems
  async function loadSolved(handle) {
    solved = new Set(); tried = new Set();
    if (!handle) return;
    setStatus('Reading your submissions…');
    try {
      const res = await fetchHandleSolvedCached(handle);
      solved = res.solved;
      tried = res.tried;
      setStatus('');
    } catch (e) {
      setStatus('');
      throw e;
    }
  }

  function updateTagsHint() {
    const el = $('tagsHint');
    if (!el) return;
    if (!selTags.size) {
      el.textContent = 'none selected = any topic';
    } else if (selTags.size === 1) {
      el.textContent = `${[...selTags][0]} selected`;
    } else {
      el.textContent = `${selTags.size} tags selected`;
    }
  }

  function renderTags() {
    updateTagsHint();
    const box = $('tags');
    box.textContent = '';
    for (const [tag, n] of CFX_MC.tagStats(bank)) {
      if (tag === '*special') continue;
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'chip'; b.setAttribute('aria-pressed', selTags.has(tag));
      b.append(tag);
      const cnt = document.createElement('small'); cnt.textContent = n; b.append(cnt);
      b.addEventListener('click', () => {
        if (selTags.has(tag)) selTags.delete(tag); else selTags.add(tag);
        b.setAttribute('aria-pressed', selTags.has(tag));
        updateTagsHint();
        updatePool(); savePrefs();
      });
      box.appendChild(b);
    }
  }

  function readForm() {
    const num = (id, d) => { const v = parseInt($(id).value, 10); return Number.isFinite(v) ? v : d; };
    let lo = CFX_MC.clamp(num('lo', 800), 800, 3500), hi = CFX_MC.clamp(num('hi', 1600), 800, 3500);
    if (lo > hi) [lo, hi] = [hi, lo];
    const exclude = new Set();
    if ($('exSolved').checked) solved.forEach(k => exclude.add(k));
    if ($('exTried').checked) tried.forEach(k => exclude.add(k));
    if ($('avoidRepeats').checked) history.forEach(k => exclude.add(k));
    if ($('avoidRoomProblems') && $('avoidRoomProblems').checked) roomHistory.forEach(k => exclude.add(k));
    const dur = num('duration', 0);
    return {
      tags: [...selTags], tagMode: document.querySelector('input[name=tagMode]:checked').value,
      count: CFX_MC.clamp(num('count', 5), 1, 10), lo, hi, uniqueContest: $('unique').checked,
      exclude, duration: dur > 0 ? CFX_MC.clamp(dur, 10, 600) : 0
    };
  }

  function updatePool() {
    if (!bank.length) return;
    const o = readForm();
    const n = CFX_MC.buildPool(bank, o).length;
    const handle = $('handle').value.trim();
    const needSolved = $('exSolved').checked || $('exTried').checked;
    let note = '';
    if (needSolved && !handle) {
      note = ' (enter handle to exclude solved)';
    } else if (needSolved && !solved.size && !tried.size) {
      note = ' (solved list not loaded yet)';
    }
    $('pool').textContent = `${n} matching problem${n === 1 ? '' : 's'}${note}`;
  }

  function savePrefs() {
    const p = {
      tags: [...selTags], tagMode: document.querySelector('input[name=tagMode]:checked').value,
      count: $('count').value, lo: $('lo').value, hi: $('hi').value, duration: $('duration').value,
      exSolved: $('exSolved').checked, exTried: $('exTried').checked, avoidRepeats: $('avoidRepeats').checked,
      avoidRoomProblems: $('avoidRoomProblems') ? $('avoidRoomProblems').checked : true,
      unique: $('unique').checked
    };
    L.set({ [K.prefs]: p }).catch(() => {});
  }
  function restorePrefs(p) {
    if (!p) return;
    (p.tags || []).forEach(t => selTags.add(t));
    updateTagsHint();
    const r = document.querySelector(`input[name=tagMode][value=${p.tagMode === 'all' ? 'all' : 'any'}]`);
    if (r) r.checked = true;
    for (const id of ['count', 'lo', 'hi', 'duration']) if (p[id] !== undefined) $(id).value = p[id];
    for (const id of ['exSolved', 'exTried', 'avoidRepeats', 'avoidRoomProblems', 'unique']) if (typeof p[id] === 'boolean' && $(id)) $(id).checked = p[id];
  }

  async function copyText(text, btn) {
    const label = btn.textContent;
    try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied ✓'; }
    catch (e) {
      const f = $('shareCode'), prev = f.value;
      f.value = text; f.select();
      btn.textContent = document.execCommand && document.execCommand('copy') ? 'Copied ✓' : 'Press Ctrl+C';
      setTimeout(() => { f.value = prev; }, 4000);
    }
    setTimeout(() => { btn.textContent = label; }, 1500);
  }

  const contestLength = () => lastOpts.duration || CFX_MC.suggestDuration(picked);
  const currentCode = () => CFX_MC.encodeShare(picked, contestLength());
  function inviteText() {
    const r = picked.map(p => p.rating);
    return `Codeforces mashup: ${picked.length} problem${picked.length === 1 ? '' : 's'}, ` +
      `${Math.min(...r)}–${Math.max(...r)}, ${contestLength()} min.\n` +
      `Code: ${currentCode()}\n` +
      `(CF Themer extension → "Create a mashup contest…" → paste it under "Have a share code?")`;
  }

  // Load contest from entered share code
  async function onJoin() {
    const btn = $('joinBtn');
    btn.disabled = true;
    try {
      let dec;
      try { dec = CFX_MC.decodeShare($('joinCode').value); }
      catch (e) { setStatus(e.message, true); return; }
      let res = CFX_MC.resolveShare(bank, dec);
      if (res.missing.length) {
        setStatus('Refreshing the problemset…');
        try { await loadBank(true); res = CFX_MC.resolveShare(bank, dec); } catch (e) {}
      }
      if (res.missing.length) {
        setStatus(`${res.missing.length} problem${res.missing.length === 1 ? '' : 's'} from this code (${res.missing.join(', ')}) ` +
          'could not be found in the rated problemset, so the contest cannot be loaded.', true);
        return;
      }
      const handle = $('handle').value.trim();
      try { await loadSolved(handle); } catch (e) {}
      joined = true;
      picked = res.problems;
      const r = picked.map(p => p.rating);
      lastOpts = { duration: dec.durationMin, count: picked.length, lo: Math.min(...r), hi: Math.max(...r), tags: [], exclude: new Set() };
      setStatus('');
      renderPreview();
      revealPreview();
      updateCreateBtn();
    } finally { btn.disabled = !$('joinCode').value.trim(); }
  }

  function renderPreview(res) {
    const tbody = $('rows');
    tbody.textContent = '';
    picked.forEach((p, i) => {
      const tr = document.createElement('tr');
      const cell = (cls, text) => { const td = document.createElement('td'); if (cls) td.className = cls; if (text !== undefined) td.textContent = text; tr.appendChild(td); return td; };
      cell('letter', String.fromCharCode(65 + i));
      const name = cell();
      const a = document.createElement('a');
      a.href = 'https://codeforces.com' + CFX_MC.problemPath(p); a.target = '_blank'; a.rel = 'noopener';
      a.textContent = `${p.contestId}${p.index} · ${p.name}`;
      name.appendChild(a);
      cell('num', p.rating);
      cell('tags', p.tags.join(', '));
      cell('num', '~' + CFX_MC.estimateMinutes(p.rating));
      const act = cell();
      if (!joined) {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = '↻'; b.title = 'Replace with a similar problem';
        b.addEventListener('click', () => {
          const next = CFX_MC.reroll(bank, lastOpts, picked, i);
          if (!next) { setStatus('No other problem of that difficulty matches your filters.', true); return; }
          setStatus(''); picked = next; renderPreview();
        });
        act.appendChild(b);
      }
      tbody.appendChild(tr);
    });
    $('previewTitle').textContent = joined ? 'Shared contest' : 'Your contest';
    const est = CFX_MC.suggestDuration(picked);
    const len = lastOpts.duration || est;
    let msg = `Rough solving time ≈ ${est} min, contest length ${len} min${lastOpts.duration ? '' : ' (auto)'}.`;
    if (lastOpts.duration && lastOpts.duration < est * 0.7) msg += ' That is tight for these problems.';
    if (res && res.shortage) msg = `Only found ${picked.length} of ${lastOpts.count}: widen the rating range or relax a filter. ` + msg;
    const done = picked.filter(p => solved.has(p.key)).length;
    if (done) msg += ` You have already solved ${done} of these.`;
    $('summary').textContent = picked.length ? msg : '';
    $('shareCode').value = picked.length ? currentCode() : '';
    $('start').disabled = !picked.length;
    $('preview').hidden = false;
  }

  async function onGenerate() {
    const btn = $('generate');
    btn.disabled = true;
    try {
      const handle = $('handle').value.trim();
      const needSolved = $('exSolved').checked || $('exTried').checked;
      if (needSolved && !handle) { setStatus('Enter your handle to exclude solved problems, or untick that option.', true); return; }
      try { await loadSolved(handle); }
      catch (e) { setStatus(`Could not read submissions for "${handle}": ${e.message}`, true); return; }
      joined = false;
      lastOpts = readForm();
      savePrefs();
      const res = CFX_MC.generate(bank, lastOpts);
      picked = res.problems;
      setStatus(picked.length ? '' : 'No problem matches. Try more tags, "match any", or a wider rating range.', !picked.length);
      renderPreview(res);
      updatePool();
      if (picked.length) revealPreview();
      updateCreateBtn();
    } finally { btn.disabled = false; }
  }

  // Start contest: store active state and open problem A
  async function onStart() {
    if (!picked.length) return;
    if (active && active.status === 'running' && !confirm('A mashup contest is already running. Replace it?')) return;
    const curRoom = CFX_MC.sanitizeRoom(await get(K.room));
    if (curRoom && curRoom.status !== 'finished') {
      if (!confirm('An active room contest is currently in progress. Replace it with this solo mashup?')) return;
      await L.remove(K.room);
    }
    const handle = $('handle').value.trim();
    const contest = CFX_MC.makeContest({
      problems: picked, handle, durationMin: lastOpts.duration || CFX_MC.suggestDuration(picked), now: CFX_MC.serverNow()
    });
    picked.forEach(p => history.add(p.key));
    await L.set({ [K.active]: contest, [K.hist]: [...history].slice(-3000) });
    active = contest;
    chrome.tabs.create({ url: 'https://codeforces.com' + CFX_MC.problemPath(contest.problems[0]) });
  }

  function addEntryKeys(set, e, decodeCode) {
    if (!e) return;
    if (decodeCode && e.code) {
      try {
        const dec = decodeCode(e.code);
        if (dec && Array.isArray(dec.ids)) {
          dec.ids.forEach(id => set.add(CFX_MC.keyOf(id.contestId, id.index)));
        }
      } catch (_) {}
    }
    if (Array.isArray(e.problems)) {
      e.problems.forEach(p => {
        if (p.key) set.add(p.key);
        else if (p.contestId != null && p.index) set.add(CFX_MC.keyOf(p.contestId, p.index));
      });
    }
  }

  // Sync history problem keys from saved history, logs, and active contests
  async function syncHistory() {
    const [savedHist, log, act, rLog, rAct] = await Promise.all([
      get(K.hist), get(K.log), get(K.active), get(K.roomLog), get(K.room)
    ]);
    const newHist = new Set(Array.isArray(savedHist) ? savedHist : []);
    if (Array.isArray(log)) log.forEach(e => addEntryKeys(newHist, e, CFX_MC.decodeShare));
    if (act && act.status === 'running') addEntryKeys(newHist, act);
    history = newHist;

    const newRoomHist = new Set();
    if (Array.isArray(rLog)) rLog.forEach(e => addEntryKeys(newRoomHist, e, CFX_MC.decodeRoom));
    if (rAct && rAct.status !== 'finished') addEntryKeys(newRoomHist, rAct);
    roomHistory = newRoomHist;

    await L.set({ [K.hist]: [...history].slice(-3000) });
    updatePool();
  }

  // Render past mashup contest list
  async function loadPast() {
    const log = (await get(K.log)) || [];
    const list = $('pastList');
    list.textContent = '';
    for (const e of log.slice(0, 10)) {
      const li = document.createElement('li');
      const d = new Date(e.startedAt);
      const info = document.createElement('span');
      info.className = 'past-info';
      const bold = document.createElement('b');
      bold.textContent = `${e.solved}/${e.total} solved`;
      info.append(bold, ` · penalty ${e.penalty} · ${e.lo}–${e.hi} · ${e.durationMin} min · ` +
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
      li.appendChild(info);

      const btns = document.createElement('span');
      btns.className = 'past-btns';
      if (e.code) {
        const cb = document.createElement('button');
        cb.type = 'button'; cb.className = 'mini'; cb.textContent = 'Copy code'; cb.title = 'Share or replay this contest';
        cb.addEventListener('click', () => copyText(e.code, cb));
        btns.appendChild(cb);
      }

      const del = document.createElement('button');
      del.type = 'button'; del.className = 'mini del'; del.textContent = 'Delete'; del.title = 'Remove this contest from history';
      del.addEventListener('click', async () => {
        if (!confirm('Remove this mashup from your history?')) return;
        const [currentLog, savedHist, curAct] = await Promise.all([get(K.log), get(K.hist), get(K.active)]);
        const updated = (currentLog || []).filter(x => (e.id && x.id ? x.id !== e.id : !(x.startedAt === e.startedAt && x.code === e.code)));
        const removeAct = curAct && ((e.id && curAct.id === e.id) || (curAct.startedAt === e.startedAt));
        const delKeys = new Set();
        addEntryKeys(delKeys, e, CFX_MC.decodeShare);
        const keepKeys = new Set();
        updated.forEach(x => addEntryKeys(keepKeys, x, CFX_MC.decodeShare));
        if (!removeAct && curAct && curAct.status === 'running') addEntryKeys(keepKeys, curAct);
        const nextHist = new Set(Array.isArray(savedHist) ? savedHist : [...history]);
        delKeys.forEach(k => { if (!keepKeys.has(k)) nextHist.delete(k); });
        if (removeAct) {
          await L.remove(K.active);
          active = null;
        }
        await L.set({ [K.log]: updated, [K.hist]: [...nextHist].slice(-3000) });
        await syncHistory();
        loadPast();
      });
      btns.appendChild(del);

      li.appendChild(btns);
      list.appendChild(li);
    }
    $('past').hidden = !log.length;
  }

  function showConsent() {
    if (PRIVACY_URL) { const a = $('privacyLink'); a.href = PRIVACY_URL; a.hidden = false; }
    $('consent').hidden = false;
    $('agree').addEventListener('click', async () => {
      await L.set({ [K.consent]: { v: CONSENT_V, t: Date.now() } });
      $('consent').hidden = true;
      boot().catch(e => setStatus('Something went wrong: ' + e.message, true));
    });
    $('decline').addEventListener('click', () => { $('declined').hidden = false; $('decline').disabled = true; });
  }

  async function wipe(includeConsent) {
    const all = await L.get(null);
    const keys = Object.keys(all).filter(k =>
      k.startsWith('cfx-p:') ||
      k.startsWith('cfx-room:') ||
      (k.startsWith('cfx-mc:') && (includeConsent || k !== K.consent)));
    if (keys.length) await L.remove(keys);
    location.reload();
  }

  async function init() {
    const settings = cfxNormalize((await chrome.storage.sync.get('settings')).settings);
    applyTheme(settings);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'sync' && changes.settings) applyTheme(cfxNormalize(changes.settings.newValue));
      if (area === 'local' && (changes[K.log] || changes[K.active])) {
        syncHistory().then(loadPast).catch(() => {});
      }
      if (area === 'local' && (changes[K.room] || changes[K.roomLog])) {
        syncHistory().catch(() => {});
        get(K.room).then(r => renderActiveRoom(CFX_MC.sanitizeRoom(r))).catch(() => {});
        loadPastRooms().catch(() => {});
      }
    });
    const consent = await get(K.consent);
    if (!consent || consent.v < CONSENT_V) { showConsent(); return; }
    await boot();
  }

  let booted = false;
  async function boot() {
    if (booted) return;
    booted = true;
    $('app').hidden = false;
    if (PRIVACY_URL) { const pl = $('privacyLink2'); pl.href = PRIVACY_URL; pl.hidden = false; }
    $('clearData').addEventListener('click', () => {
      if (confirm('Delete your saved handle, solved list, mashup & room history, contests, share codes, timers and notes from this browser?')) wipe(false);
    });
    $('withdraw').addEventListener('click', () => {
      if (confirm('Delete all of that and withdraw your consent? The mashup builder will ask again next time.')) wipe(true);
    });

    const updateClockWarn = () => {
      const clkWarn = $('roomClockWarning');
      if (!clkWarn) return;
      if (!CFX_MC.getClockState().synced) {
        clkWarn.textContent = 'Could not sync clock with Codeforces — using local clock.';
        clkWarn.hidden = false;
      } else {
        clkWarn.hidden = true;
      }
    };
    const clockPromise = CFX_MC.syncClock().then(() => {
      updateClockWarn();
      updateStartTimePreview();
    }).catch(() => {});
    await Promise.race([clockPromise, new Promise(r => setTimeout(r, 1200))]);
    updateClockWarn();

    const [prefs, handle, act, roomData] = await Promise.all([get(K.prefs), get(K.handle), get(K.active), get(K.room)]);
    restorePrefs(prefs);
    active = act || null;
    if (active && active.status !== 'running') {
      await L.remove(K.active);
      active = null;
    }
    await syncHistory();
    $('handle').value = handle || '';
    if (handle) {
      if ($('roomMyHandle') && !$('roomMyHandle').value) $('roomMyHandle').value = handle;
      if ($('roomJoinHandle') && !$('roomJoinHandle').value) $('roomJoinHandle').value = handle;
    }
    loadPast();
    loadPastRooms();
    renderActiveRoom(CFX_MC.sanitizeRoom(roomData));

    try { await loadBank(); }
    catch (e) { setStatus('Could not load the problemset: ' + e.message, true); return; }
    renderTags();
    if (handle) loadSolved(handle).then(updatePool).catch(() => {});
    $('generate').disabled = false;
    $('joinBtn').disabled = !$('joinCode').value.trim();
    $('joinCode').addEventListener('input', () => { $('joinBtn').disabled = !$('joinCode').value.trim(); });
    $('joinCode').addEventListener('keydown', e => { if (e.key === 'Enter' && !$('joinBtn').disabled) onJoin(); });
    $('joinBtn').addEventListener('click', onJoin);
    $('joinCard').addEventListener('toggle', () => {
      if (!$('joinCard').open) return;
      $('joinCode').focus({ preventScroll: true });
    });
    $('copyCode').addEventListener('click', e => copyText(currentCode(), e.currentTarget));
    $('copyInvite').addEventListener('click', e => copyText(inviteText(), e.currentTarget));
    updatePool();

    async function onHandleInput() {
      const h = $('handle').value.trim();
      if (!h) {
        solved = new Set(); tried = new Set();
        L.set({ [K.handle]: '' }).catch(() => {});
        updatePool();
        if (picked.length) renderPreview();
      }
    }
    async function onHandleChange() {
      const h = $('handle').value.trim();
      L.set({ [K.handle]: h }).catch(() => {});
      if (h) {
        if ($('roomMyHandle')) $('roomMyHandle').value = h;
        if ($('roomJoinHandle')) $('roomJoinHandle').value = h;
      }
      try {
        await loadSolved(h);
      } catch (e) {
        if (h) setStatus(`Could not read submissions for "${h}": ${e.message}`, true);
      }
      updatePool();
      if (picked.length) renderPreview();
    }
    $('handle').addEventListener('input', onHandleInput);
    $('handle').addEventListener('change', onHandleChange);
    $('handle').addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        onHandleChange();
      }
    });

    for (const id of ['count', 'lo', 'hi', 'duration', 'exSolved', 'exTried', 'avoidRepeats', 'avoidRoomProblems', 'unique']) {
      const el = $(id);
      if (el) el.addEventListener('change', () => { updatePool(); savePrefs(); });
    }
    document.querySelectorAll('input[name=tagMode]').forEach(r => r.addEventListener('change', () => { updatePool(); savePrefs(); }));
    const tagModes = document.querySelector('#tagsCard .tag-modes');
    if (tagModes) tagModes.addEventListener('click', e => e.stopPropagation());

    $('clearTags').addEventListener('click', () => {
      selTags.clear();
      document.querySelectorAll('.chip').forEach(b => b.setAttribute('aria-pressed', 'false'));
      updateTagsHint();
      updatePool(); savePrefs();
    });
    $('generate').addEventListener('click', onGenerate);
    $('again').addEventListener('click', onGenerate);
    $('start').addEventListener('click', onStart);
    initRoomUI();
  }
  init().catch(e => setStatus('Something went wrong: ' + e.message, true));

  // ─── Room / Duel Logic ────────────────────────────────────────────────────

  let roomDecoded = null;
  let roomCountdownTimer = null;
  let activeRoomTimer = null;
  const handleVerificationCache = new Map();
  const verifyTimers = new Map();

  function roomSetStatus(id, text, isErr) {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('err', !!isErr);
  }

  const validHandle = h => CFX_MC.isValidHandle(h);

  async function checkHandle(handle, iconEl, onResult) {
    const h = (handle || '').trim();
    if (!h) {
      if (iconEl) { iconEl.textContent = ''; iconEl.className = 'handle-status-icon'; iconEl.title = ''; }
      if (onResult) onResult(false);
      return false;
    }
    if (!validHandle(h)) {
      if (iconEl) { iconEl.textContent = '✗'; iconEl.className = 'handle-status-icon invalid'; iconEl.title = 'Invalid handle characters'; }
      if (onResult) onResult(false);
      return false;
    }
    const lower = h.toLowerCase();
    if (handleVerificationCache.has(lower)) {
      const state = handleVerificationCache.get(lower); // 'valid' | 'invalid'
      if (iconEl) {
        iconEl.textContent = state === 'valid' ? '✓' : '✗';
        iconEl.className = 'handle-status-icon ' + state;
        iconEl.title = state === 'valid' ? 'Codeforces user exists' : 'Handle not found on Codeforces';
      }
      if (onResult) onResult(state === 'valid');
      return state === 'valid';
    }
    if (iconEl) {
      iconEl.textContent = '◌';
      iconEl.className = 'handle-status-icon checking';
      iconEl.title = 'Checking Codeforces…';
    }
    try {
      const info = await api('user.info', 'handles=' + encodeURIComponent(h));
      const exists = Array.isArray(info) && info.length > 0;
      handleVerificationCache.set(lower, exists ? 'valid' : 'invalid');
      if (iconEl) {
        iconEl.textContent = exists ? '✓' : '✗';
        iconEl.className = 'handle-status-icon ' + (exists ? 'valid' : 'invalid');
        iconEl.title = exists ? 'Codeforces user exists' : 'Handle not found on Codeforces';
      }
      if (onResult) onResult(exists);
      return exists;
    } catch (e) {
      const notFound = !!(e.message && /not found/i.test(e.message));
      if (notFound) {
        // Cache ONLY confirmed not-found handles; never cache transient network or rate-limit errors
        handleVerificationCache.set(lower, 'invalid');
        if (iconEl) {
          iconEl.textContent = '✗';
          iconEl.className = 'handle-status-icon invalid';
          iconEl.title = 'Handle not found on Codeforces';
        }
        if (onResult) onResult(false);
        return false;
      }
      if (iconEl) {
        iconEl.textContent = '?';
        iconEl.className = 'handle-status-icon unknown';
        iconEl.title = 'Could not verify (' + (e.message || 'network error') + ')';
      }
      if (onResult) onResult(null);
      return null;
    }
  }

  function queueVerify(inputEl, iconEl) {
    clearTimeout(verifyTimers.get(inputEl));
    const timer = setTimeout(() => {
      checkHandle(inputEl.value, iconEl, () => updateCreateBtn());
    }, 450);
    verifyTimers.set(inputEl, timer);
  }

  function addFriendRow(val = '') {
    const container = $('roomFriendsContainer');
    if (!container) return;
    const rows = container.querySelectorAll('.friend-row');
    if (rows.length >= 7) return;

    const div = document.createElement('div');
    div.className = 'handle-input-row friend-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'friend-handle-input';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = `Friend ${rows.length + 1} handle`;
    input.value = val;

    const icon = document.createElement('span');
    icon.className = 'handle-status-icon';

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'mini remove-handle-btn';
    removeBtn.title = 'Remove friend';
    removeBtn.textContent = '✕';
    removeBtn.addEventListener('click', () => {
      div.remove();
      updateCreateBtn();
      updateAddFriendBtn();
    });

    input.addEventListener('input', () => {
      queueVerify(input, icon);
      updateCreateBtn();
    });
    input.addEventListener('change', () => {
      checkHandle(input.value, icon, () => updateCreateBtn());
    });

    div.append(input, icon, removeBtn);
    container.appendChild(div);
    if (val) checkHandle(val, icon, () => updateCreateBtn());
    updateAddFriendBtn();
    updateCreateBtn();
  }

  function updateAddFriendBtn() {
    const btn = $('addFriendBtn');
    if (!btn) return;
    const container = $('roomFriendsContainer');
    const count = container ? container.querySelectorAll('.friend-row').length : 0;
    btn.disabled = count >= 7;
  }

  function readRoomHandles() {
    const me = ($('roomMyHandle') ? $('roomMyHandle').value : '').trim();
    const container = $('roomFriendsContainer');
    const friendInputs = container ? [...container.querySelectorAll('.friend-handle-input')] : [];
    const others = friendInputs.map(inp => inp.value.trim()).filter(h => h.length > 0);
    return { me, others };
  }

  function getStartMins() {
    const inp = $('roomStartMins');
    const v = parseInt(inp ? inp.value : '10', 10);
    return Math.max(1, Math.min(1440, Number.isFinite(v) ? v : 10));
  }

  function updateStartTimePreview() {
    const preview = $('roomStartTimePreview');
    if (!preview) return;
    const mins = getStartMins();
    const targetMs = CFX_MC.serverNow() + mins * 60000;
    const timeStr = new Date(targetMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    preview.textContent = `Contest will start at ${timeStr} (${mins} min from now)`;
  }

  function updateCreateBtn() {
    if (!$('createRoomBtn')) return;
    const { me, others } = readRoomHandles();
    const meValid = validHandle(me) && handleVerificationCache.get(me.toLowerCase()) !== 'invalid';
    const friendsValid = others.length >= 1 && others.every(h => validHandle(h) && handleVerificationCache.get(h.toLowerCase()) !== 'invalid');
    $('createRoomBtn').disabled = !meValid || !friendsValid || !picked.length;
  }

  const fmtMs = ms => {
    const t = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60;
    const p = n => String(n).padStart(2, '0');
    return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
  };

  function formatRoomResults(obj) {
    const mode = obj.lockout ? 'Lockout Duel' : 'Friendly Room';
    const total = obj.totalProblems || (obj.problems ? obj.problems.length : 0);
    const standings = obj.standings || (obj.problems ? CFX_MC.summarizeRoom(obj) : []);
    const lines = [`Codeforces ${mode} (${total} problems, ${obj.durationMin} min)`];
    standings.forEach((s, i) => {
      lines.push(`#${i + 1} ${s.handle} — ${s.points} pts (${s.solved}/${total}, pen ${s.penalty})`);
    });
    return lines.join('\n');
  }

  function startRematch(obj) {
    if (!obj || !Array.isArray(obj.handles) || obj.handles.length < 2) return;
    const myH = obj.myHandle || obj.handles[0];
    const friends = obj.handles.filter(h => h.toLowerCase() !== myH.toLowerCase());
    if ($('roomMyHandle')) $('roomMyHandle').value = myH;
    const container = $('roomFriendsContainer');
    if (container) {
      container.textContent = '';
      friends.slice(0, 7).forEach(f => addFriendRow(f));
    }
    const modeRadio = document.querySelector(`input[name=roomMode][value=${obj.lockout ? 'lockout' : 'friendly'}]`);
    if (modeRadio) modeRadio.checked = true;
    const card = $('roomCard');
    if (card) card.open = true;
    const createTab = $('tab-create');
    if (createTab) createTab.click();
    if ($('handle') && !$('handle').value.trim()) $('handle').value = myH;
    // Generate fresh contest if bank is loaded so host can immediately click Create room
    if (bank.length) {
      const targetCount = (obj.problems && obj.problems.length) || obj.totalProblems || parseInt($('count').value, 10) || 5;
      $('count').value = CFX_MC.clamp(targetCount, 1, 10);
      lastOpts = readForm();
      const res = CFX_MC.generate(bank, lastOpts);
      if (res.problems.length) {
        joined = false;
        picked = res.problems;
        renderPreview(res);
        updatePool();
      }
    }
    updateCreateBtn();
    roomSetStatus('roomCreateStatus', 'Handles and mode loaded for rematch. Adjust start time and click Create room.');
    if (card) card.scrollIntoView({ behavior: motion(), block: 'nearest' });
  }

  // Preview decoded room WITHOUT revealing participant handles (prevents identity spoofing)
  function renderRoomJoinPreview(dec) {
    const now = CFX_MC.serverNow();
    const msToStart = dec.startAtMs - now;
    const endAt = dec.startAtMs + dec.durationMin * 60000;
    const alreadyEnded = endAt <= now;
    const mode = dec.lockout ? 'Lockout' : 'Friendly';
    const modeClass = dec.lockout ? 'lockout' : 'friendly';

    let startNode;
    if (alreadyEnded) {
      startNode = el('span', { style: 'color:var(--bad)', text: 'This room already ended.' });
    } else if (msToStart > 0) {
      startNode = el('span', { className: 'rp-countdown', id: 'roomJoinCountdown', text: fmtMs(msToStart) });
    } else {
      startNode = el('span', { style: 'color:var(--ok)', text: 'Already live — join to start polling.' });
    }

    const joinInfo = $('roomJoinInfo');
    joinInfo.textContent = '';
    joinInfo.append(
      el('div', { className: 'rp-row' },
        el('span', { className: 'rp-label', text: 'Players' }),
        el('span', null, el('b', { text: `${dec.handles.length} players` }), ' invited')
      ),
      el('div', { className: 'rp-row', style: 'margin-top:8px' },
        el('span', { className: 'rp-label', text: 'Mode' }),
        el('span', { className: `rp-badge ${modeClass}`, text: mode })
      ),
      el('div', { className: 'rp-row', style: 'margin-top:8px' },
        el('span', { className: 'rp-label', text: 'Problems' }),
        el('span', { text: `${dec.ids.length} problems · ${dec.durationMin} min` })
      ),
      el('div', { className: 'rp-row', style: 'margin-top:8px' },
        el('span', { className: 'rp-label', text: 'Starts in' }),
        startNode
      )
    );

    const joinBtn = $('joinRoomBtn');
    const computeBtn = $('computeEndedRoomBtn');
    if (alreadyEnded) {
      if (joinBtn) joinBtn.hidden = true;
      if (computeBtn) {
        computeBtn.hidden = false;
        computeBtn.onclick = () => computeEndedRoom();
      }
      roomSetStatus('roomJoinStatus', 'This room already ended. You can compute its final results below.', true);
    } else {
      if (joinBtn) joinBtn.hidden = false;
      if (computeBtn) computeBtn.hidden = true;
    }

    // Pre-fill user's handle if available
    const myH = $('handle').value.trim();
    if (myH && $('roomJoinHandle') && !$('roomJoinHandle').value) {
      $('roomJoinHandle').value = myH;
    }

    clearInterval(roomCountdownTimer);
    if (!alreadyEnded && msToStart > 0) {
      roomCountdownTimer = setInterval(() => {
        const elNode = $('roomJoinCountdown');
        if (!elNode) { clearInterval(roomCountdownTimer); return; }
        const left = dec.startAtMs - CFX_MC.serverNow();
        elNode.textContent = left > 0 ? fmtMs(left) : 'Starting now…';
        if (left <= 0) clearInterval(roomCountdownTimer);
      }, 1000);
    }
    $('roomJoinPreview').hidden = false;
  }

  async function computeEndedRoom() {
    if (!roomDecoded) return;
    const btn = $('computeEndedRoomBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Computing…'; }
    roomSetStatus('roomJoinStatus', 'Fetching submissions for all players…');
    try {
      const now = CFX_MC.serverNow();
      const myH = ($('roomJoinHandle') ? $('roomJoinHandle').value : '').trim();
      const validMy = validHandle(myH) && roomDecoded.handles.some(h => h.toLowerCase() === myH.toLowerCase()) ? myH : roomDecoded.handles[0];
      const tempRoom = CFX_MC.makeRoom({
        problems: roomDecoded.problems, handles: roomDecoded.handles,
        durationMin: roomDecoded.durationMin, startAtMs: roomDecoded.startAtMs,
        lockout: roomDecoded.lockout, myHandle: validMy, isHost: false, now
      });
      const rowsByHandle = {}, failedHandles = [];
      for (const h of roomDecoded.handles) {
        try {
          rowsByHandle[h] = await fetchPagedSubs(h, roomDecoded.startAtMs, true, msg => roomSetStatus('roomJoinStatus', msg, false));
        } catch (_) { failedHandles.push(h); }
      }
      const evaluated = CFX_MC.evaluateRoom(tempRoom, rowsByHandle);
      CFX_MC.applyRoomRows(tempRoom, evaluated, { now, allowLock: failedHandles.length === 0 });
      tempRoom.status = 'finished';
      tempRoom.endedAt = tempRoom.startedAt + tempRoom.durationMin * 60000;
      await archiveRoom(tempRoom, false, failedHandles.length === 0);
      loadPastRooms();
      roomSetStatus('roomJoinStatus', failedHandles.length
        ? `Computed partial results (failed: ${failedHandles.join(', ')}). Saved to Past rooms.`
        : 'Final results computed and saved to Past rooms.');
      const pastCard = $('pastRooms');
      if (pastCard) {
        pastCard.open = true;
        pastCard.scrollIntoView({ behavior: motion(), block: 'start' });
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Compute final results'; }
    }
  }

  async function onRoomJoinLoad() {
    const btn = $('roomJoinBtn');
    btn.disabled = true;
    roomSetStatus('roomJoinStatus', '');
    clearInterval(roomCountdownTimer);
    $('roomJoinPreview').hidden = true;
    try {
      let dec;
      try { dec = CFX_MC.decodeRoom($('roomJoinCode').value); }
      catch (e) { roomSetStatus('roomJoinStatus', e.message, true); return; }
      let res = CFX_MC.resolveShare(bank, dec);
      if (res.missing.length) {
        roomSetStatus('roomJoinStatus', 'Refreshing the problemset…');
        try { await loadBank(true); res = CFX_MC.resolveShare(bank, dec); } catch (e) {}
      }
      if (res.missing.length) {
        roomSetStatus('roomJoinStatus', `${res.missing.length} problem(s) from this room code could not be found.`, true);
        return;
      }
      roomDecoded = { ...dec, problems: res.problems };
      roomSetStatus('roomJoinStatus', '');
      renderRoomJoinPreview(dec);
    } finally {
      btn.disabled = !$('roomJoinCode').value.trim();
    }
  }

  async function onJoinRoom() {
    if (!roomDecoded) return;
    const now = CFX_MC.serverNow();
    if (roomDecoded.startAtMs + roomDecoded.durationMin * 60000 <= now) {
      roomSetStatus('roomJoinStatus', 'This room already ended. Use "Compute final results" instead.', true);
      return;
    }
    const myH = $('roomJoinHandle').value.trim();
    if (!validHandle(myH)) { roomSetStatus('roomJoinStatus', 'Enter your Codeforces handle to join.', true); return; }

    // Security check: handle MUST be on the invite list (case-insensitive)
    if (!roomDecoded.handles.some(h => h.toLowerCase() === myH.toLowerCase())) {
      roomSetStatus('roomJoinStatus', `"${myH}" is not invited to this room. Ask the host to add your handle.`, true);
      return;
    }

    const existingRoom = CFX_MC.sanitizeRoom(await get(K.room));
    if (existingRoom && existingRoom.status !== 'finished') {
      if (!confirm('Another room contest is currently active. Replace it?')) return;
    }
    if (active && active.status === 'running') {
      if (!confirm('A solo mashup contest is running. Replace it to join this room?')) return;
      await L.remove(K.active);
      active = null;
    }

    const room = CFX_MC.makeRoom({
      problems: roomDecoded.problems, handles: roomDecoded.handles,
      durationMin: roomDecoded.durationMin, startAtMs: roomDecoded.startAtMs,
      lockout: roomDecoded.lockout, myHandle: myH, isHost: false, now
    });
    room.status = room.startedAt > now ? 'waiting' : 'running';
    await L.set({ [K.room]: room });

    roomSetStatus('roomJoinStatus', '');
    $('roomJoinBtn').disabled = true;
    clearInterval(roomCountdownTimer);
    renderActiveRoom(room);
    revealActiveRoom();
  }

  async function onCreateRoom() {
    if (!picked.length) { roomSetStatus('roomCreateStatus', 'Generate a contest first.', true); return; }
    roomSetStatus('roomCreateStatus', '');
    $('roomCodeOut').hidden = true;
    const { me, others } = readRoomHandles();
    if (!validHandle(me)) { roomSetStatus('roomCreateStatus', 'Enter your valid Codeforces handle.', true); return; }
    if (others.length < 1) { roomSetStatus('roomCreateStatus', 'Add at least one friend handle.', true); return; }
    if (others.length > 7) { roomSetStatus('roomCreateStatus', 'Maximum 7 friends (8 total).', true); return; }

    const seen = new Set([me.toLowerCase()]);
    const handles = [me];
    for (const h of others) { const k = h.toLowerCase(); if (!seen.has(k)) { seen.add(k); handles.push(h); } }
    if (handles.length < 2) { roomSetStatus('roomCreateStatus', 'Add at least one friend handle different from yours.', true); return; }
    const invalidHandles = handles.filter(h => handleVerificationCache.get(h.toLowerCase()) === 'invalid');
    if (invalidHandles.length) {
      roomSetStatus('roomCreateStatus', `Handle(s) not found on Codeforces: ${invalidHandles.join(', ')}.`, true);
      return;
    }
    const unverified = handles.filter(h => handleVerificationCache.get(h.toLowerCase()) !== 'valid');
    if (unverified.length) {
      if (!confirm(`Handle(s) ${unverified.join(', ')} could not be verified with Codeforces yet. Create room anyway?`)) return;
    }

    const existingRoom = CFX_MC.sanitizeRoom(await get(K.room));
    if (existingRoom && existingRoom.status !== 'finished') {
      if (!confirm('An active room contest already exists. Replace it with this new room?')) return;
    }
    if (active && active.status === 'running') {
      if (!confirm('A solo mashup contest is running. Replace it to start this room?')) return;
      await L.remove(K.active);
      active = null;
    }

    const createBtn = $('createRoomBtn');
    if (createBtn) createBtn.disabled = true;
    try {
      // #19: Fetch each participant's solved list (using 15-min per-handle cache) and avoid overlapping problems
      roomSetStatus('roomCreateStatus', 'Checking participants’ solved problems…');
      const unionSolved = new Set();
      const failedFetch = [];
      for (const h of handles) {
        try {
          const res = await fetchHandleSolvedCached(h);
          res.solved.forEach(k => unionSolved.add(k));
        } catch (_) {
          failedFetch.push(h);
        }
      }
      if (failedFetch.length) {
        if (!confirm(`Could not fetch solved history for: ${failedFetch.join(', ')}.\n\nContinue creating the room without checking their solved problems?`)) {
          roomSetStatus('roomCreateStatus', 'Room creation cancelled.', true);
          return;
        }
      }

      // Check if any currently generated problems were already solved by a participant (handles rating re-sorting cleanly)
      const opts = lastOpts || readForm();
      const rep = CFX_MC.replaceSolved(bank, opts, picked, unionSolved);
      if (rep.unreplaceable > 0) {
        if (!confirm(`${rep.unreplaceable} problem(s) were already solved by a participant and no unused replacement matched your filters. Create room anyway?`)) {
          roomSetStatus('roomCreateStatus', 'Adjust filters and regenerate to avoid solved problems.', true);
          return;
        }
      }
      if (rep.swapped > 0) {
        picked = rep.problems;
        renderPreview();
      }

      const mode = document.querySelector('input[name=roomMode]:checked').value;
      const lockout = mode === 'lockout';
      const now = CFX_MC.serverNow();
      const startMins = getStartMins();
      const startAtMs = now + startMins * 60000;
      const dur = lastOpts ? (lastOpts.duration || CFX_MC.suggestDuration(picked)) : CFX_MC.suggestDuration(picked);
      const code = CFX_MC.encodeRoom(picked, dur, startAtMs, handles, lockout);

      $('roomCodeField').value = code;
      const startStr = new Date(startAtMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      $('roomStartNote').textContent = `Starts at ${startStr} (${startMins} min from now). Share the code with your friends!`;
      $('roomCodeOut').hidden = false;

      const room = CFX_MC.makeRoom({
        problems: picked, handles, durationMin: dur, startAtMs, lockout, myHandle: me, isHost: true, now
      });
      room.status = 'waiting';
      await L.set({ [K.room]: room });
      await syncHistory();

      roomSetStatus('roomCreateStatus', rep.swapped > 0 ? `Replaced ${rep.swapped} problem(s) already solved by participants.` : '');
      renderActiveRoom(room);
      revealActiveRoom();
    } finally {
      updateCreateBtn();
    }
  }

  function revealActiveRoom() {
    const elNode = $('activeRoomCard');
    if (!elNode || elNode.hidden) return;
    elNode.scrollIntoView({ behavior: motion(), block: 'start' });
  }

  async function mutateRoom(fn) {
    const cur = CFX_MC.sanitizeRoom(await get(K.room));
    if (!cur) return null;
    fn(cur);
    await L.set({ [K.room]: cur });
    return cur;
  }

  // ─── Archive Room Helper (Both Host & Guests) ─────────────────────────────
  async function archiveRoom(r, isOngoing = false, allSucceeded = true) {
    if (!r || !r.id) return;
    const now = CFX_MC.serverNow();
    const standings = CFX_MC.summarizeRoom(r);
    const code = CFX_MC.encodeRoom(r.problems, r.durationMin, r.startedAt, r.handles, r.lockout);
    const scheduledEndAt = r.scheduledEndAt || (r.startedAt + r.durationMin * 60000);
    const complete = !isOngoing && CFX_MC.isRoomCompleteForAll(r, now);

    const entry = {
      id: r.id,
      startedAt: r.startedAt,
      scheduledEndAt,
      endedAt: r.endedAt || now,
      durationMin: r.durationMin,
      lockout: r.lockout,
      handles: r.handles,
      myHandle: r.myHandle,
      standings,
      winner: complete && standings[0] ? standings[0].handle : null,
      totalProblems: r.problems.length,
      contestOngoing: !complete,
      finalFetched: complete && allSucceeded,
      problems: r.problems,
      code
    };
    const log = (await get(K.roomLog)) || [];
    const idx = log.findIndex(x => x.id === r.id);
    if (idx >= 0) log[idx] = entry; else log.unshift(entry);
    await L.set({ [K.roomLog]: log.slice(0, 30) });
  }

  function ensureRoomStatusEl(parentId, statusId) {
    let node = $(statusId);
    if (node) return node;
    const parent = $(parentId);
    if (!parent) return null;
    node = el('p', { id: statusId, className: 'status', role: 'status' });
    parent.appendChild(node);
    return node;
  }

  // Fetch true final standings for a room entry across all participants (paged + merge-not-rebuild + fresh write)
  async function fetchFinalRoomStandings(e, onStatus) {
    if (!e || !e.handles || !e.problems) return;
    const pastSt = ensureRoomStatusEl('pastRooms', 'pastRoomsStatus');
    const reportStatus = msg => {
      if (pastSt) { pastSt.textContent = msg || ''; pastSt.classList.toggle('err', !!msg); }
      if (onStatus) onStatus(msg);
    };
    reportStatus('');
    try {
      const now = CFX_MC.serverNow();
      const rowsByHandle = {}, failedHandles = [];
      for (const h of e.handles) {
        try {
          rowsByHandle[h] = await fetchPagedSubs(h, e.startedAt, true, reportStatus);
        } catch (_) { failedHandles.push(h); }
      }
      const clonedProblems = e.problems.map(p => ({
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
      const updatedStandings = CFX_MC.summarizeRoom(tempRoom);
      const isComplete = CFX_MC.isRoomCompleteForAll(tempRoom, now);
      const allSucceeded = failedHandles.length === 0;

      // Re-read log right before writing so a concurrent delete is preserved
      const freshLog = (await get(K.roomLog)) || [];
      const idx = freshLog.findIndex(x => x.id === e.id);
      if (idx >= 0) {
        freshLog[idx] = {
          ...freshLog[idx],
          problems: tempRoom.problems,
          standings: updatedStandings,
          winner: isComplete && updatedStandings[0] ? updatedStandings[0].handle : null,
          contestOngoing: !isComplete,
          finalFetched: isComplete && allSucceeded
        };
        await L.set({ [K.roomLog]: freshLog.slice(0, 30) });
      }
      reportStatus(failedHandles.length ? `Could not read ${failedHandles.join(', ')}` : '');
      loadPastRooms();
    } catch (err) {
      reportStatus('');
      console.error('Failed to fetch final standings', err);
    }
  }

  // ─── Active Room Card Rendering & Live Timer ──────────────────────────────

  function renderActiveRoom(room) {
    const card = $('activeRoomCard');
    if (!card) return;
    clearInterval(activeRoomTimer);

    room = CFX_MC.sanitizeRoom(room);
    if (!room) {
      card.hidden = true;
      return;
    }

    card.hidden = false;
    const now = CFX_MC.serverNow();
    const myH = room.myHandle || '';
    const code = CFX_MC.encodeRoom(room.problems, room.durationMin, room.startedAt, room.handles, room.lockout);
    const waiting = room.status === 'waiting' && now < room.startedAt;
    const finished = room.status === 'finished';
    const isHost = room.isHost === true;

    // Header info
    $('activeRoomModeTag').textContent = room.lockout ? 'Lockout' : 'Friendly';
    $('activeRoomTitle').textContent = `Active Room · ${room.problems.length} problems (${room.durationMin} min)`;
    $('activeRoomCodeInput').value = code;

    // Leaderboard / Waiting Roster (strictly DOM + textContent, zero innerHTML)
    const standingsTable = $('activeRoomStandingsTable');
    const waitingRoster = $('activeRoomWaitingRoster');
    const standingsTitle = $('activeRoomStandingsTitle');

    if (waiting) {
      if (standingsTable) standingsTable.hidden = true;
      if (waitingRoster) {
        waitingRoster.hidden = false;
        waitingRoster.textContent = '';
        room.handles.forEach(h => {
          const isMe = h.toLowerCase() === myH.toLowerCase();
          waitingRoster.appendChild(
            el('div', { className: 'waiting-player-chip' + (isMe ? ' me' : ''), text: isMe ? `${h} (you)` : h })
          );
        });
      }
      if (standingsTitle) standingsTitle.textContent = `Participants waiting (${room.handles.length})`;
    } else {
      if (waitingRoster) waitingRoster.hidden = true;
      if (standingsTable) standingsTable.hidden = false;
      if (standingsTitle) standingsTitle.textContent = finished ? 'Final Standings' : 'Live Standings';

      const standings = CFX_MC.summarizeRoom(room);
      const standingsBody = $('activeRoomStandingsBody');
      standingsBody.textContent = '';
      standings.forEach((s, rank) => {
        const isMe = s.handle.toLowerCase() === myH.toLowerCase();
        standingsBody.appendChild(
          el('tr', isMe ? { className: 'me' } : null,
            el('td', { className: 'rp-rank', text: `#${rank + 1}` }),
            el('td', { className: 'rp-player' }, s.handle, isMe ? el('b', { text: ' (you)' }) : null),
            el('td', { className: 'rp-pts', text: `${s.points} pts` }),
            el('td', { className: 'rp-solved', text: `${s.solved}/${room.problems.length}` }),
            el('td', { className: 'rp-pen', text: String(s.penalty) })
          )
        );
      });
    }

    // Host notice & Problems table
    const hostNotice = $('activeRoomHostNotice');
    if (hostNotice) hostNotice.hidden = !(waiting && isHost);

    const probBody = $('activeRoomProblemsBody');
    probBody.textContent = '';
    room.problems.forEach((p, i) => {
      const letter = p.letter || String.fromCharCode(65 + i);
      let tr;

      if (waiting && !isHost) {
        tr = el('tr', null,
          el('td', { className: 'rp-let', text: letter }),
          el('td', { className: 'rp-name' }, el('span', { className: 'blind-name', text: 'Hidden here until contest starts' })),
          el('td', { className: 'rp-val', text: '—' }),
          el('td', null, el('span', { className: 'rp-status', style: 'color:var(--muted)', text: 'Locked until start' }))
        );
      } else if (waiting && isHost) {
        tr = el('tr', null,
          el('td', { className: 'rp-let', text: letter }),
          el('td', { className: 'rp-name' },
            el('a', { href: 'https://codeforces.com' + CFX_MC.problemPath(p), target: '_blank', rel: 'noopener', text: `${p.contestId}${p.index} · ${p.name}` })
          ),
          el('td', { className: 'rp-val', text: `${p.rating || 100} pts` }),
          el('td', null, el('span', { className: 'rp-status', style: 'color:var(--accent)', text: 'Host preview (hidden in UI until start)' }))
        );
      } else {
        let statusEl;
        if (room.lockout) {
          if (p.lockedBy) {
            const prov = !finished && CFX_MC.isLockProvisional(p, now);
            const isMe = p.lockedBy.toLowerCase() === myH.toLowerCase();
            statusEl = el('span', {
              className: 'rp-status ' + (prov ? 'prov' : isMe ? 'ok' : 'locked'),
              text: prov
                ? (isMe ? '✓ You locked (provisional)' : `${p.lockedBy} (provisional)`)
                : (isMe ? '✓ You locked' : `Locked by ${p.lockedBy}`),
              title: prov ? 'Provisional for ~30 s while earlier submissions may still finish judging' : ''
            });
          } else {
            statusEl = el('span', { className: 'rp-status', style: 'color:var(--muted)', text: `Open (${p.rating || 100} pts)` });
          }
        } else {
          const solvers = Object.keys(p.solvedBy || {});
          if (solvers.length) {
            const isMe = solvers.some(h => h.toLowerCase() === myH.toLowerCase());
            statusEl = el('span', { className: 'rp-status ok', text: isMe ? '✓ You solved' : `✓ ${solvers.length} solved` });
          } else {
            statusEl = el('span', { className: 'rp-status', style: 'color:var(--muted)', text: `Open (${p.rating || 100} pts)` });
          }
        }

        tr = el('tr', null,
          el('td', { className: 'rp-let', text: letter }),
          el('td', { className: 'rp-name' },
            el('a', { href: 'https://codeforces.com' + CFX_MC.problemPath(p), target: '_blank', rel: 'noopener', text: `${p.contestId}${p.index} · ${p.name}` })
          ),
          el('td', { className: 'rp-val', text: `${p.rating || 100} pts` }),
          el('td', null, statusEl)
        );
      }
      probBody.appendChild(tr);
    });

    const pollSec = Math.round(CFX_MC.roomPollMs(room.handles.length) / 1000);
    const clockWarn = !CFX_MC.getClockState().synced ? ' (Local clock fallback — Codeforces time unverified)' : '';

    // Passive banner updater: ONLY renders phase; the lock-holding HUD tab on Codeforces handles auto-transitions & finalizing
    function updateBanner() {
      const curNow = CFX_MC.serverNow();
      const chip = $('activeRoomStatusChip');
      const banner = $('activeRoomBanner');
      const bannerTitle = $('activeRoomBannerTitle');
      const bannerSub = $('activeRoomBannerSub');
      const goBtn = $('activeRoomGoBtn');
      const endMs = room.startedAt + room.durationMin * 60000;
      const finAt = room.finalizeAt || (endMs + CFX_MC.FINALIZE_GRACE_MS);

      if (room.status === 'finished') {
        chip.textContent = 'Finished';
        chip.className = 'active-room-status-chip';
        banner.className = 'active-room-banner';
        const standings = CFX_MC.summarizeRoom(room);
        const winner = standings[0];
        const isMe = winner && winner.handle.toLowerCase() === myH.toLowerCase();
        bannerTitle.textContent = isMe ? 'You won!' : winner ? `${winner.handle} wins!` : 'Contest Finished';
        bannerSub.textContent = winner ? `Winner scored ${winner.points} pts with ${winner.solved} problems solved.` : 'Room contest completed.';
        goBtn.style.display = 'none';
      } else if (curNow < room.startedAt) {
        const left = room.startedAt - curNow;
        chip.textContent = `Starts in ${fmtMs(left)}`;
        chip.className = 'active-room-status-chip';
        banner.className = 'active-room-banner';
        bannerTitle.textContent = `Contest starts in ${fmtMs(left)}`;
        const startStr = new Date(room.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        bannerSub.textContent = (isHost
          ? `Contest is scheduled for ${startStr}. Problems are previewable here; hidden in UI until the clock starts.`
          : `Contest is scheduled for ${startStr}. Problems and scores remain hidden here until the clock starts.`) + clockWarn;
        goBtn.style.display = 'none';
      } else if (waiting) {
        renderActiveRoom(room);
      } else if (room.status !== 'finalizing' && curNow < endMs) {
        const left = endMs - curNow;
        chip.textContent = `Live · ${fmtMs(left)}`;
        chip.className = 'active-room-status-chip live';
        banner.className = 'active-room-banner live';
        const decided = room.lockout && CFX_MC.lockoutDecided(room);
        const standings = decided ? CFX_MC.summarizeRoom(room) : [];
        const decidedMsg = decided && standings[0] ? ` · Clinched by ${standings[0].handle} (open until end)` : '';
        bannerTitle.textContent = `Contest is LIVE (${fmtMs(left)} remaining${decidedMsg})`;
        bannerSub.textContent = (room.error
          ? `${room.error}. Checking every ${pollSec} seconds.`
          : `Solve problems on Codeforces as normal — submissions checked every ${pollSec} seconds on your Codeforces tab.`) + clockWarn;
        goBtn.style.display = 'inline-flex';
        const p0 = room.problems[0];
        goBtn.textContent = `Open Problem ${p0.letter || 'A'} on Codeforces →`;
        goBtn.onclick = () => {
          window.open('https://codeforces.com' + CFX_MC.problemPath(p0), '_blank');
        };
      } else {
        const leftFin = Math.max(0, finAt - curNow);
        chip.textContent = leftFin > 0 ? `Finalizing · ${Math.ceil(leftFin / 1000)}s` : 'Past end time';
        chip.className = 'active-room-status-chip';
        banner.className = 'active-room-banner';
        bannerTitle.textContent = leftFin > 0 ? `Finalizing (${Math.ceil(leftFin / 1000)}s for pending verdicts)` : 'Contest ended — waiting to finalize';
        bannerSub.textContent = leftFin > 0
          ? 'Waiting ~45 s for pending verdicts. Open any Codeforces page to finalize, or click End contest.'
          : 'Open any Codeforces page to finalize, or click End contest.';
        goBtn.style.display = 'none';
      }
    }

    updateBanner();
    activeRoomTimer = setInterval(updateBanner, 1000);

    // Dynamic Action Buttons
    const checkBtn = $('activeRoomCheckBtn');
    const endBtn = $('activeRoomEndBtn');
    const copyResBtn = $('activeRoomCopyResultsBtn');
    const rematchBtn = $('activeRoomRematchBtn');
    const closeBtn = $('activeRoomCloseBtn');

    if (waiting) {
      if (checkBtn) checkBtn.hidden = true;
      if (endBtn) { endBtn.hidden = false; endBtn.textContent = 'Cancel / Leave room'; }
      if (copyResBtn) copyResBtn.hidden = true;
      if (rematchBtn) rematchBtn.hidden = true;
      if (closeBtn) closeBtn.hidden = true;
    } else if (!finished) {
      if (checkBtn) { checkBtn.hidden = false; checkBtn.textContent = 'Check submissions now'; }
      if (endBtn) { endBtn.hidden = false; endBtn.textContent = 'End contest'; }
      if (copyResBtn) copyResBtn.hidden = true;
      if (rematchBtn) rematchBtn.hidden = true;
      if (closeBtn) closeBtn.hidden = true;
    } else {
      if (checkBtn) { checkBtn.hidden = false; checkBtn.textContent = 'Re-check submissions'; }
      if (endBtn) endBtn.hidden = true;
      if (copyResBtn) {
        copyResBtn.hidden = false;
        copyResBtn.onclick = e => copyText(formatRoomResults(room), e.currentTarget);
      }
      if (rematchBtn) {
        rematchBtn.hidden = false;
        rematchBtn.onclick = () => startRematch(room);
      }
      if (closeBtn) { closeBtn.hidden = false; closeBtn.textContent = 'Close room'; }
    }

    // Bind action buttons
    $('activeRoomCopyCode').onclick = e => copyText(code, e.currentTarget);
    $('activeRoomCopyInvite').onclick = e => {
      const invite =
        `Codeforces ${room.lockout ? 'Lockout Duel' : 'Friendly Room'}: ${room.problems.length} problems (${room.durationMin} min)\n` +
        `Room code: ${code}\n(Paste in CF Themer → "Create or join a room" → "Join room")`;
      copyText(invite, e.currentTarget);
    };

    const activeSt = ensureRoomStatusEl('activeRoomCard', 'activeRoomStatus');
    const setActiveStatus = msg => {
      if (!activeSt) return;
      activeSt.textContent = msg || '';
      activeSt.classList.toggle('err', !!msg);
    };
    setActiveStatus('');

    if (checkBtn) {
      checkBtn.onclick = async () => {
        checkBtn.disabled = true;
        checkBtn.textContent = 'Checking…';
        setActiveStatus('');
        try {
          const rowsByHandle = {}, failedHandles = [];
          for (const h of room.handles) {
            try {
              rowsByHandle[h] = await fetchPagedSubs(h, room.startedAt, true, setActiveStatus);
            } catch (_) { failedHandles.push(h); }
          }
          const updated = await mutateRoom(r => {
            r.lastPoll = CFX_MC.serverNow();
            r.error = failedHandles.length ? `Couldn't read ${failedHandles.join(', ')} — retrying` : null;
            const evaluated = CFX_MC.evaluateRoom(r, rowsByHandle);
            CFX_MC.applyRoomRows(r, evaluated, { now: CFX_MC.serverNow(), allowLock: failedHandles.length === 0 });
          });
          if (updated && updated.status === 'finished') {
            await archiveRoom(updated, false, failedHandles.length === 0);
            loadPastRooms();
          }
          if (updated) renderActiveRoom(updated);
        } finally {
          checkBtn.disabled = false;
          checkBtn.textContent = room.status === 'finished' ? 'Re-check submissions' : 'Check submissions now';
        }
      };
    }

    if (endBtn) {
      endBtn.onclick = async () => {
        const curNow = CFX_MC.serverNow();
        if (room.status === 'waiting' && curNow < room.startedAt) {
          if (!confirm('Leave or cancel this room contest?')) return;
          await L.remove(K.room);
          renderActiveRoom(null);
          return;
        }

        const scheduledEnd = room.startedAt + room.durationMin * 60000;
        const isComplete = CFX_MC.isRoomCompleteForAll(room, curNow);
        const endStr = new Date(scheduledEnd).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

        const msg = isComplete
          ? 'End contest and compute final standings?'
          : `The contest is still running for other players until ${endStr}.\n\nLeave the room now? Your solves up to now will be saved, and final standings will be fetched once the contest ends at ${endStr}.`;

        if (!confirm(msg)) return;

        endBtn.disabled = true;
        endBtn.textContent = 'Updating submissions…';
        setActiveStatus('');
        try {
          const rowsByHandle = {}, failedHandles = [];
          for (const h of room.handles) {
            try {
              rowsByHandle[h] = await fetchPagedSubs(h, room.startedAt, true, setActiveStatus);
            } catch (_) { failedHandles.push(h); }
          }

          if (isComplete) {
            const finishedRoom = await mutateRoom(r => {
              const evaluated = CFX_MC.evaluateRoom(r, rowsByHandle);
              CFX_MC.applyRoomRows(r, evaluated, { now: CFX_MC.serverNow(), allowLock: failedHandles.length === 0 });
              r.status = 'finished';
              r.endedAt = Math.min(CFX_MC.serverNow(), scheduledEnd);
              r.error = failedHandles.length ? `Couldn't read ${failedHandles.join(', ')}` : null;
            });
            if (finishedRoom) {
              await archiveRoom(finishedRoom, false, failedHandles.length === 0);
              renderActiveRoom(finishedRoom);
              loadPastRooms();
            }
          } else {
            const updatedRoom = await mutateRoom(r => {
              const evaluated = CFX_MC.evaluateRoom(r, rowsByHandle);
              CFX_MC.applyRoomRows(r, evaluated, { now: CFX_MC.serverNow(), allowLock: failedHandles.length === 0 });
              r.endedAt = CFX_MC.serverNow();
            });
            if (updatedRoom) await archiveRoom(updatedRoom, true, false);
            await L.remove(K.room);
            renderActiveRoom(null);
            loadPastRooms();
            const pastCard = $('pastRooms');
            if (pastCard) {
              pastCard.open = true;
              pastCard.scrollIntoView({ behavior: motion(), block: 'start' });
            }
          }
        } finally {
          endBtn.disabled = false;
        }
      };
    }

    if (closeBtn) {
      closeBtn.onclick = async () => {
        await archiveRoom(room, false, true);
        await L.remove(K.room);
        renderActiveRoom(null);
        loadPastRooms();
        const pastCard = $('pastRooms');
        if (pastCard) {
          pastCard.open = true;
          pastCard.scrollIntoView({ behavior: motion(), block: 'start' });
        }
      };
    }
  }

  // ─── Past Rooms History with Statistics Drawer ───────────────────────────

  const finalFetchInFlight = new Set();

  async function loadPastRooms() {
    const list = $('pastRoomsList');
    const card = $('pastRooms');
    if (!list || !card) return;
    const rawLog = (await get(K.roomLog)) || [];
    const log = rawLog.filter(e => CFX_MC.sanitizeRoom(e));
    list.textContent = '';

    for (const e of log.slice(0, 15)) {
      const li = el('li');
      const d = new Date(e.startedAt);
      const mode = e.lockout ? 'Lockout' : 'Friendly';
      const scheduledEnd = e.scheduledEndAt || (e.startedAt + e.durationMin * 60000);
      const now = CFX_MC.serverNow();
      const isOver = now >= scheduledEnd;
      const isOngoing = e.contestOngoing && !isOver;

      // Auto-fetch final standings once grace window after deadline passes
      if (e.contestOngoing && now >= scheduledEnd + CFX_MC.FINALIZE_GRACE_MS && !e.finalFetched && !finalFetchInFlight.has(e.id)) {
        finalFetchInFlight.add(e.id);
        fetchFinalRoomStandings(e).catch(() => {}).finally(() => finalFetchInFlight.delete(e.id));
      }

      let statusNode;
      if (isOngoing) {
        const endStr = new Date(scheduledEnd).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        statusNode = el('span', { style: 'color:var(--accent);font-weight:700', text: `Ongoing (ends at ${endStr})` });
      } else if (e.winner) {
        statusNode = el('b', { text: `${e.winner} won` });
      } else {
        statusNode = el('b', { text: 'Finished' });
      }

      const info = el('span', { className: 'past-info' },
        statusNode,
        ` · ${mode} · ${e.handles.length} players · ${e.totalProblems} problems · ${e.durationMin} min · ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
      );

      const refreshBtn = el('button', {
        type: 'button', className: 'mini', text: '↻ Refresh',
        title: 'Fetch latest submissions from Codeforces for all players',
        onClick: async () => {
          refreshBtn.disabled = true;
          refreshBtn.textContent = '↻ Checking…';
          try { await fetchFinalRoomStandings(e); }
          finally { refreshBtn.disabled = false; refreshBtn.textContent = '↻ Refresh'; }
        }
      });

      const statsBtn = el('button', { type: 'button', className: 'mini', text: 'Statistics', title: 'View standings and scores' });

      const delBtn = el('button', {
        type: 'button', className: 'mini del', text: 'Delete', title: 'Remove this room from history',
        onClick: async () => {
          if (!confirm('Remove this room from history?')) return;
          const curLog = (await get(K.roomLog)) || [];
          await L.set({ [K.roomLog]: curLog.filter(x => x.id !== e.id) });
          await syncHistory();
          loadPastRooms();
        }
      });

      const mainRow = el('div', { className: 'past-room-main-row' },
        info,
        el('span', { className: 'past-btns' }, refreshBtn, statsBtn, delBtn)
      );
      li.appendChild(mainRow);

      // Statistics Drawer (strictly DOM + textContent)
      const drawer = el('div', { className: 'past-room-stats-drawer' });
      drawer.hidden = true;

      const myH = e.myHandle || '';
      const standings = e.standings || [];
      const tbody = el('tbody');
      if (standings.length) {
        standings.forEach((s, idx) => {
          const isMe = s.handle && myH && s.handle.toLowerCase() === myH.toLowerCase();
          tbody.appendChild(
            el('tr', isMe ? { className: 'me' } : null,
              el('td', { text: `#${idx + 1}` }),
              el('td', null, el('b', { text: s.handle }), isMe ? ' (you)' : null),
              el('td', { text: `${s.points} pts` }),
              el('td', { text: `${s.solved}/${e.totalProblems}` }),
              el('td', { text: String(s.penalty) })
            )
          );
        });
      } else {
        tbody.appendChild(el('tr', null, el('td', { colspan: '5', text: 'No standings recorded' })));
      }

      const headerTitle = isOngoing
        ? `Current Standings · ${mode} · Ongoing until ${new Date(scheduledEnd).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
        : `Final Standings · ${mode} · ${e.winner ? `${e.winner} won` : 'Finished'}`;

      const copyResBtn = el('button', {
        type: 'button', className: 'mini', text: 'Copy results',
        title: 'Copy standings to clipboard',
        onClick: ev => copyText(formatRoomResults(e), ev.currentTarget)
      });
      const rematchPastBtn = el('button', {
        type: 'button', className: 'mini', text: 'Rematch',
        title: 'Load handles and mode into Create room for a rematch',
        onClick: () => startRematch(e)
      });

      drawer.append(
        el('div', { className: 'past-room-stats-head' }, el('span', { text: headerTitle })),
        isOngoing ? el('div', {
          className: 'hint', style: 'margin-bottom:8px;color:var(--accent)',
          text: 'You left early. Scores below reflect submissions so far; final standings will be fetched once the contest clock expires.'
        }) : null,
        el('table', { className: 'past-room-stats-table' },
          el('thead', null,
            el('tr', null,
              el('th', { text: '#' }),
              el('th', { text: 'Player' }),
              el('th', { text: 'Points' }),
              el('th', { text: 'Solved' }),
              el('th', { text: 'Penalty' })
            )
          ),
          tbody
        ),
        el('div', { className: 'past-room-stats-actions' }, copyResBtn, rematchPastBtn)
      );

      statsBtn.addEventListener('click', () => {
        drawer.hidden = !drawer.hidden;
        statsBtn.textContent = drawer.hidden ? 'Statistics' : 'Hide stats';
      });

      li.appendChild(drawer);
      list.appendChild(li);
    }

    card.hidden = !log.length;
  }

  function initRoomUI() {
    // Tab switching
    ['create', 'join'].forEach(tab => {
      const btn = $(`tab-${tab}`);
      const pane = $(`room-${tab}`);
      if (!btn || !pane) return;
      btn.addEventListener('click', () => {
        document.querySelectorAll('.room-tab').forEach(t => { t.classList.remove('active'); t.setAttribute('aria-selected', 'false'); });
        document.querySelectorAll('.room-pane').forEach(p => { p.hidden = true; });
        btn.classList.add('active'); btn.setAttribute('aria-selected', 'true');
        pane.hidden = false;
      });
    });

    // Create pane - Host Handle validation
    const myHandleInput = $('roomMyHandle');
    const myHandleStatus = $('roomMyHandleStatus');
    if (myHandleInput) {
      myHandleInput.addEventListener('input', () => {
        queueVerify(myHandleInput, myHandleStatus);
        updateCreateBtn();
      });
      myHandleInput.addEventListener('change', () => {
        checkHandle(myHandleInput.value, myHandleStatus, () => updateCreateBtn());
      });
      if (myHandleInput.value) {
        checkHandle(myHandleInput.value, myHandleStatus, () => updateCreateBtn());
      }
    }

    // Dynamic Friend Handles Builder
    if ($('addFriendBtn')) {
      $('addFriendBtn').addEventListener('click', () => addFriendRow());
    }
    const friendsContainer = $('roomFriendsContainer');
    if (friendsContainer && !friendsContainer.children.length) {
      addFriendRow(); // initial empty friend row
    }

    // Arbitrary Start Minutes Input & Quick Buttons
    const startMinsInput = $('roomStartMins');
    if (startMinsInput) {
      startMinsInput.addEventListener('input', updateStartTimePreview);
      startMinsInput.addEventListener('change', updateStartTimePreview);
    }
    document.querySelectorAll('.quick-start-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const delta = parseInt(btn.dataset.min, 10) || 0;
        if (startMinsInput) {
          startMinsInput.value = getStartMins() + delta;
          updateStartTimePreview();
        }
      });
    });
    updateStartTimePreview();
    setInterval(updateStartTimePreview, 30000);

    if ($('createRoomBtn')) $('createRoomBtn').addEventListener('click', onCreateRoom);
    if ($('copyRoomCode')) $('copyRoomCode').addEventListener('click', e => copyText($('roomCodeField').value, e.currentTarget));
    if ($('copyRoomInvite')) $('copyRoomInvite').addEventListener('click', e => {
      const code = $('roomCodeField').value;
      const { me } = readRoomHandles();
      const mode = document.querySelector('input[name=roomMode]:checked').value;
      const invite =
        `Codeforces ${mode === 'lockout' ? 'Lockout Duel' : 'Friendly Room'}: ${picked.length} problems vs ${me}\n` +
        `Room code: ${code}\n(CF Themer → "Create or join a room" → "Join room" → paste code)`;
      copyText(invite, e.currentTarget);
    });

    // Join pane
    if ($('roomJoinCode')) {
      $('roomJoinCode').addEventListener('input', () => {
        $('roomJoinBtn').disabled = !$('roomJoinCode').value.trim();
        $('roomJoinPreview').hidden = true;
        if ($('computeEndedRoomBtn')) $('computeEndedRoomBtn').hidden = true;
        roomDecoded = null;
        clearInterval(roomCountdownTimer);
      });
      $('roomJoinCode').addEventListener('keydown', e => { if (e.key === 'Enter' && !$('roomJoinBtn').disabled) onRoomJoinLoad(); });
    }
    if ($('roomJoinBtn')) $('roomJoinBtn').addEventListener('click', onRoomJoinLoad);
    if ($('joinRoomBtn')) $('joinRoomBtn').addEventListener('click', onJoinRoom);

    // Auto-open room card if active room exists
    L.get(K.room).then(r => {
      if (r && r.status !== 'finished') {
        $('roomCard').open = true;
      }
    }).catch(() => {});
  }

})();
