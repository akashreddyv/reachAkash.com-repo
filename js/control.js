/* js/control.js: the bots' control panel (/bots/control), for its owner only.
   This file is public: it holds no data, names of strategies, or amounts. Tabs, labels, numbers, choices and limits all
   come from the API after the GitHub sign-in, and are gone from the page again after signing out.
   Rules kept here:
   - API text is only ever set as text (textContent), never as HTML.
   - What a save would change is worked out by the API (?check=1), never here.
   - After a command the page shows the state the API answers, never the one that was asked for. */
(function () {
  'use strict';
  const root = document.querySelector('[data-control]');
  if (!root) return;

  const API = 'https://bots-api.reachakash.com';
  const REFRESH_MS = 10000;
  const MANUAL_REFRESH_MS = 2000;  // My bets: a new bet of his shows within seconds
  const QUOTE_MS = 1500;         // the prices of the market chosen in the form
  const TRADE_KEY = 'bots-control-trade';
  const STALE_MS = 30000;        // numbers older than this are marked as old
  const COMMAND_MS = 90000;      // stop, resume and save wait for the bots to confirm
  const TAB_KEY = 'bots-control-tab';
  const GENERAL = 'general';     // the first tab: every bot's switch. Not a group of the API
  const SORT_KEY = 'bots-control-sort';

  const gate = root.querySelector('[data-view="gate"]');
  const app = root.querySelector('[data-view="app"]');
  const gateMsg = root.querySelector('[data-slot="gate-msg"]');
  const signinBtn = root.querySelector('[data-slot="signin"]');
  const retryBtn = root.querySelector('[data-slot="retry"]');

  let me = null;                 // the signed-in user's name
  let groups = [];               // [{group, venue, title, status}], the tabs
  let current = null;            // the open group's id
  let panels = {};               // group id -> {data, version, base, draft, behind, bets, audit, loadedAt, ...}
  let ui = {};                   // the elements of the page that get updated in place
  let epoch = 0;                 // goes up with every command: an answer asked for before it is thrown away
  let ticks = 0;
  let pollTimer = null;
  let openDialog = null;

  // ── Small helpers ───────────────────────────────────────────────
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (k in n && typeof v !== 'string') n[k] = v;
      else n.setAttribute(k, v === true ? '' : v);
    }
    n.append(...kids.flat().filter((c) => c != null && c !== false));
    return n;
  }
  const fill = (n, ...kids) => n.replaceChildren(...kids.flat().filter((c) => c != null && c !== false));
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const DASH = '–';
  const isNum = (v) => typeof v === 'number' && isFinite(v);
  const usdFmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const usd = (v) => (isNum(v) ? (v < 0 ? '−' : '') + '$' + usdFmt.format(Math.abs(v)) : DASH);
  const gain = (v) => (isNum(v) ? (v > 0 ? '+' : '') + usd(v) : DASH);
  const pct = (v) => (isNum(v) ? (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1) + '%' : DASH);
  const count = (v) => (isNum(v) ? v.toLocaleString() : DASH);
  const cents = (v) => (isNum(v) ? Number((v * 100).toFixed(4)) + '¢' : DASH);
  const signClass = (v) => (isNum(v) && v !== 0 ? (v > 0 ? 'ctl-pos' : 'ctl-neg') : '');
  const plural = (n, word) => count(n) + ' ' + word + (n === 1 ? '' : 's');

  function when(iso) {
    const d = new Date(iso);
    if (!iso || isNaN(d)) return DASH;
    const time = { hour: 'numeric', minute: '2-digit' };
    if (d.toDateString() === new Date().toDateString()) return d.toLocaleTimeString([], time);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleString([], { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), ...time });
  }
  // The API writes times into some sentences in UTC; show those in the viewer's time too.
  const localTimes = (text) => String(text).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?Z/g, when);
  function ago(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + ' s ago';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    return Math.floor(s / 86400) + ' days ago';
  }
  // <input type="datetime-local"> has no time zone: it shows and takes the viewer's own time.
  function toLocalInput(iso) {
    const d = new Date(iso);
    if (!iso || isNaN(d)) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function fromLocalInput(text) {
    const d = new Date(text);
    return !text || isNaN(d) ? '' : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  function groupName(id) {
    const g = groups.find((x) => x.group === id);
    if (!g) return id;
    return groups.filter((x) => x.venue === g.venue).length > 1 ? g.venue + ' ' + g.title : g.venue;
  }
  const names = (ids) => ids.map(groupName).join(' and ');

  // Real money is green, paper is blue, everywhere on the page. The amounts keep red for a loss and green for a gain.
  const MODES = {
    real: { word: 'Real', title: 'Real money' },
    paper: { word: 'Paper', title: 'No money. A bet counts only if the price was still there when asked a second time. Real orders miss even some of those.' }
  };
  const modeTag = (mode) => el('span', { class: 'ctl-mode-tag is-' + mode, title: MODES[mode].title, text: MODES[mode].word });
  // One line of numbers: real or paper, the sum, its % of the money staked, how many bets.
  function numbers(mode, s, { big, short } = {}) {
    s = s || {};
    const some = s.bets || s.unfilled;
    return el('div', { class: 'ctl-nums' + (big ? ' is-big' : '') }, modeTag(mode),
      el('span', { class: 'ctl-nums-main' },
        s.bets ? el('strong', { class: signClass(s.pnl), text: gain(s.pnl) }) : null,
        s.bets && !short && isNum(s.pct_on_stakes) ? el('span', { class: signClass(s.pct_on_stakes) || 'ctl-muted', text: pct(s.pct_on_stakes) }) : null,
        el('span', { class: 'ctl-muted' + (s.bets ? '' : ' ctl-none'), text: !some ? 'no bets' : [plural(s.bets, 'bet'),
          s.bets && !short ? count(s.won) + ' won' : null, s.bets ? count(s.lost) + ' lost' : null,
          s.open ? count(s.open) + ' open' : null, s.unfilled && !short ? count(s.unfilled) + ' missed' : null].filter(Boolean).map((x) => x.replace(/ /g, '\u00a0')).join(' · ') })));
  }

  const STATES = {
    running: { word: 'Running', cls: 'running' },
    halted: { word: 'Stopped', cls: 'halted' },
    paper: { word: 'Paper only', cls: 'paper' },
    off: { word: 'Off', cls: 'off' },
    offline: { word: 'Not reporting', cls: 'offline' }
  };
  // A state this page doesn't know is shown as a problem, not as fine.
  const stateOf = (s) => STATES[s] || { word: s ? String(s) : 'Unknown', cls: 'offline' };

  // ── Talking to the API ──────────────────────────────────────────
  class ApiError extends Error {
    constructor(status, body, message) {
      super((body && body.message) || message || 'Something went wrong (' + status + ').');
      this.status = status;
      this.body = body || {};
      this.code = this.body.error;
      this.field = this.body.field;
    }
  }
  async function call(path, { method = 'GET', body, timeout = 20000 } = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    let res, data = null;
    try {
      res = await fetch(API + path, {
        method, credentials: 'include', cache: 'no-store', signal: ctl.signal,
        headers: { 'X-Panel': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      data = await res.json().catch(() => null);
    } catch (e) {
      throw new ApiError(0, null, 'No answer from the bots’ server.');
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401) {
      showGate(me ? 'Your sign-in has ended. Sign in again to go on.' : '');
      throw new ApiError(401, data);
    }
    if (!res.ok) throw new ApiError(res.status, data);
    if (data === null || typeof data !== 'object') throw new ApiError(0, null, 'The bots’ server sent an answer this page can’t read.');
    return data;
  }
  const groupPath = (g, rest = '') => '/api/v1/groups/' + encodeURIComponent(g) + rest;

  // ── Signed out ──────────────────────────────────────────────────
  // Also drops everything that was loaded: nothing stays on screen or in memory.
  function showGate(message, { retry = false } = {}) {
    me = null; groups = []; panels = {}; ui = {}; current = null; epoch++;
    dropSizes();
    clearTimeout(pollTimer);
    if (openDialog) openDialog.close();
    app.replaceChildren();
    app.hidden = true;
    gate.hidden = false;
    gateMsg.textContent = message;
    gateMsg.hidden = !message;
    signinBtn.hidden = retry;
    retryBtn.hidden = !retry;
  }

  async function start() {
    const q = new URLSearchParams(location.search).get('signin');
    if (q) history.replaceState(null, '', location.pathname);
    const why = { denied: 'That GitHub account can’t use this page.', expired: 'The sign-in didn’t finish. Please try again.' }[q] || '';
    gateMsg.hidden = false;
    gateMsg.textContent = 'Checking your sign-in…';
    signinBtn.hidden = retryBtn.hidden = true;
    try {
      const who = await call('/api/v1/me');
      const list = (await call('/api/v1/groups')).groups || [];
      me = String(who.user || 'Signed in');
      groups = list;
      general.loadedAt = Date.now();
      if (!groups.length) throw new ApiError(0, null, 'The bots’ server lists no bots.');
      gate.hidden = true;
      app.hidden = false;
      buildApp();
      let saved = null;
      try { saved = localStorage.getItem(TAB_KEY); } catch (e) {}
      openGroup(groups.some((g) => g.group === saved) ? saved : GENERAL);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) showGate(why);
      else {
        showGate((e instanceof ApiError ? e.message : 'This page couldn’t start.') +
          ' The bots don’t need this page: they carry on with whatever they were doing.', { retry: true });
        if (!(e instanceof ApiError)) console.error(e);
      }
    }
  }
  retryBtn.addEventListener('click', start);

  // ── Frame: top bar, notices, tabs ───────────────────────────────
  function buildApp() {
    ui = {
      stopAll: el('button', { class: 'ctl-stopall', type: 'button', text: 'Stop all', onclick: stopAll }),
      notices: el('div', { class: 'ctl-notices', 'aria-live': 'polite' }),
      tabs: el('div', { class: 'ctl-tabs' }),
      panel: el('div', { class: 'ctl-panel' })
    };
    ui.top = el('div', { class: 'ctl-top' },
      el('div', { class: 'ctl-bar' },
        el('div', { class: 'ctl-who' },
          el('span', { class: 'ctl-user', text: me }),
          el('button', { class: 'ctl-link', type: 'button', text: 'Sign out', onclick: signOut })),
        ui.stopAll));
    ui.main = el('div', { class: 'ctl-main' }, ui.panel);
    fill(app,
      el('h1', { class: 'visually-hidden', text: 'Bots control panel' }),
      el('div', { class: 'ctl-side' }, ui.top, ui.tabs), ui.main);
    placeNotices();
  }
  // Messages stay in view: under the top bar on a phone, above the panel beside the left column.
  const wide = window.matchMedia('(min-width: 1100px)');        // as in control.css
  function placeNotices() {
    if (ui.notices) { if (wide.matches) ui.main.prepend(ui.notices); else ui.top.append(ui.notices); }
  }
  wide.addEventListener('change', placeNotices);

  // kind: ok (goes away by itself), error, alarm (a stop that may not have worked)
  function notice(kind, text, details) {
    const box = el('div', { class: 'ctl-notice ctl-notice-' + kind, role: kind === 'ok' ? 'status' : 'alert' },
      el('div', { class: 'ctl-notice-text' },
        el('p', { text }),
        details && details.length ? el('ul', {}, details.map((d) => el('li', { text: d }))) : null),
      el('button', { class: 'ctl-x', type: 'button', 'aria-label': 'Close this message', text: '×', onclick: () => box.remove() }));
    fill(ui.notices, box);
    if (kind === 'ok') setTimeout(() => box.remove(), 10000);
  }
  function clearNotices() { if (ui.notices) ui.notices.replaceChildren(); }

  // On a wide screen the tabs are a column on the left with every bot on its own line; on a phone they are two rows: the
  // exchanges, then the bots of the open one.
  function renderTabs() {
    const now = groups.find((g) => g.group === current);
    const tab = (label, cls, on, go, text) => el('button', { class: 'ctl-tab', type: 'button', 'aria-pressed': String(on), onclick: go },
      el('span', { class: 'ctl-tab-name', text: label }), el('span', { class: 'ctl-tab-state ctl-is-' + cls, text }));
    const isOn = (g) => g.status.state === 'running';
    // Several bots behind one tab: the one state they share, else how many are on. A bot that doesn't report comes first.
    const summary = (list) => {
      const lost = list.find((g) => stateOf(g.status.state).cls === 'offline'), on = list.filter(isOn).length;
      if (lost || list.every((g) => g.status.state === list[0].status.state)) { const s = stateOf((lost || list[0]).status.state); return [s.cls, s.word]; }
      return [on ? 'running' : 'off', on + ' of ' + list.length + ' on'];
    };
    const focused = ui.tabs.contains(document.activeElement) ? [...ui.tabs.querySelectorAll('button')].indexOf(document.activeElement) : -1;
    const paper = groups.filter((g) => g.status.state === 'paper').length;
    const general = tab('General', summary(groups)[0], current === GENERAL, () => switchTo(GENERAL),
      groups.filter(isOn).length + ' of ' + groups.length + ' on' + (paper ? ' · ' + paper + ' paper' : ''));
    fill(ui.tabs, general, [...new Set(groups.map((g) => g.venue))].map((v) => {
      const list = groups.filter((g) => g.venue === v), open = !!now && now.venue === v, [cls, word] = summary(list);
      const venue = tab(v, cls, open, () => { if (!open) switchTo((list.find((g) => g.group === lastIn[v]) || list[0]).group); }, word);
      venue.classList.add('ctl-tab-venue');
      return el('div', { class: 'ctl-venue' + (open ? ' is-open' : '') + (list.length > 1 ? '' : ' is-single'), role: 'group', 'aria-label': v },
        venue, el('p', { class: 'ctl-venue-name', 'aria-hidden': 'true', text: v }),
        el('div', { class: 'ctl-venue-bots' }, list.map((g) => { const s = stateOf(g.status.state); return tab(g.title, s.cls, g.group === current, () => switchTo(g.group), s.word); })));
    }));
    if (focused >= 0) { const b = ui.tabs.querySelectorAll('button')[focused]; if (b) b.focus({ preventScroll: true }); }   // never scroll the page on a refresh
  }
  const lastIn = {};

  async function switchTo(g) {
    if (g === current || !await mayLeave()) return;
    clearNotices();
    openGroup(g);
    if (ui.panel.getBoundingClientRect().top < 0) window.scrollTo({ top: 0, behavior: 'instant' });   // the left column stays in view: start the new tab at its top
  }
  // Asks before unsaved changes are dropped.
  async function mayLeave() {
    const p = panels[current], onSizes = current === GENERAL && newSizes().length > 0;
    if (!onSizes && (!p || !isDirty(p))) return true;
    const a = await ask({
      title: 'Leave without saving?', body: [onSizes ? 'The bet sizes you entered are not saved.' : 'Your changes to ' + groupName(current) + ' are not saved.'],
      ok: 'Discard changes', cancel: 'Stay here', focus: 'cancel'
    });
    if (a.ok) { if (onSizes) clearSizes(); else resetDraft(p); }
    return a.ok;
  }
  function openGroup(g) {
    current = g;
    if (g !== GENERAL) lastIn[groups.find((x) => x.group === g).venue] = g;
    try { localStorage.setItem(TAB_KEY, g); } catch (e) {}
    renderTabs();
    if (g === GENERAL) buildGeneral(); else buildPanel();
    refresh(true);
  }

  // ── Confirm dialog ──────────────────────────────────────────────
  // ask() answers {ok} or, with `run`, {ok, result} / {ok, error}: the dialog stays open while `run` works, so nothing
  // can be pressed twice.
  function ask({ title, body, ok, cancel = 'Cancel', danger = false, focus = 'ok', run, busy = 'Working…' }) {
    return new Promise((resolve) => {
      let answer = { ok: false }, working = false;
      const okBtn = el('button', { class: 'btn ' + (danger ? 'ctl-btn-red' : 'btn-primary'), type: 'button', text: ok });
      const noBtn = el('button', { class: 'btn btn-outline', type: 'button', text: cancel, onclick: () => dlg.close() });
      const dlg = el('dialog', { class: 'ctl-dialog', 'aria-labelledby': 'ctl-dialog-title' },
        el('h2', { id: 'ctl-dialog-title', text: title }),
        el('div', { class: 'ctl-dialog-body' }, body.filter(Boolean).map((b) => (typeof b === 'string' ? el('p', { text: b }) : b))),
        el('div', { class: 'ctl-dialog-actions' }, noBtn, okBtn));
      okBtn.addEventListener('click', async () => {
        if (working) return;
        answer = { ok: true };
        if (run) {
          working = true;
          okBtn.disabled = noBtn.disabled = true;
          okBtn.textContent = busy;
          try { answer.result = await run(); } catch (e) { answer.error = e; }
          working = false;
        }
        dlg.close();
      });
      dlg.addEventListener('cancel', (e) => { if (working) e.preventDefault(); });
      dlg.addEventListener('close', () => { dlg.remove(); openDialog = null; resolve(answer); });
      root.append(dlg);
      openDialog = dlg;
      dlg.showModal();
      (focus === 'ok' ? okBtn : noBtn).focus();
    });
  }

  // ── Commands ────────────────────────────────────────────────────
  const OPEN_BETS = 'Bets already open run to their end.';
  // A stop's reason as the exchange wrote it can be long and full of underscores: shown short, all of it on hover.
  const tidy = (t) => { t = String(t).replace(/_/g, ' ').trim(); t = t[0].toUpperCase() + t.slice(1); return t.length > 140 ? t.slice(0, 137).trimEnd() + '…' : t; };
  const NO_ANSWER = 'No answer from the bots’ server, so it may or may not have worked. Check the status below.';

  // The sign-in had ended when the button was pressed: say on the sign-in screen that nothing happened.
  function wasSignedOut(a, what) {
    if (me) return false;
    if (a.error && a.error.status === 401) gateMsg.textContent = what + ': your sign-in had ended. Sign in and try again.';
    return true;
  }
  async function afterCommand() {
    epoch++;
    await refresh(true);
  }

  async function stopAll() {
    const a = await ask({
      title: 'Stop everything?', danger: true, ok: 'Stop all', busy: 'Stopping…',
      body: ['No new real-money bets on any tab until you resume them.', OPEN_BETS,
        groups.some(isManual) ? 'None of your own bets is sold for you either.' : null],
      run: () => { epoch++; return call('/api/v1/stop-all', { method: 'POST', timeout: COMMAND_MS }); }
    });
    if (!a.ok || wasSignedOut(a, 'NOTHING was stopped')) return;
    const answer = a.result || a.error.body;
    const results = Array.isArray(answer.results) ? answer.results : [];
    const left = results.filter((r) => !r.ok || r.state !== 'halted');
    if (a.result && a.result.ok && !left.length) notice('ok', 'Everything is stopped.');
    else {
      notice('alarm', a.error && !a.error.status ? 'NOT confirmed: no answer from the bots’ server. Bots may still be betting. Try again.'
        : (answer.message || (a.error && a.error.message) || 'NOT everything is stopped') + '. Bots may still be betting. Try again.',
      left.map((r) => groupName(r.group) + ': ' + stateOf(r.state).word.toLowerCase() + (r.message ? ' (' + r.message + ')' : '')));
    }
    afterCommand();
  }

  async function command(g, action, dialog) {
    const p = panels[g];
    const a = await ask({
      ...dialog,
      body: [...dialog.body, action !== 'stop' && isDirty(p) ? 'Your unsaved changes are not part of this: save them first if you want them used.' : null],
      run: () => { epoch++; return call(groupPath(g, '/' + action), { method: 'POST', timeout: COMMAND_MS }); }
    });
    if (!a.ok || wasSignedOut(a, action === 'stop' ? 'NOTHING was stopped' : 'Nothing was changed')) return;
    const bad = action === 'stop' ? 'alarm' : 'error';
    if (a.error) {
      const said = a.error.status ? a.error.message.replace(/[.\s]*$/, '.') : NO_ANSWER;
      notice(bad, action === 'stop' ? groupName(g) + ' may still be betting. Try again. (' + said + ')' : said);
    }
    else {
      const r = a.result, where = names(r.applies_to && r.applies_to.length ? r.applies_to : [g]);
      const wanted = action === 'stop' ? 'halted' : 'running';
      const text = where + ': ' + stateOf(r.state).word.toLowerCase() + '.' + (r.new_session ? ' A new session has started.' : '');
      const said = r.message ? ' ' + r.message[0].toUpperCase() + r.message.slice(1) + (/[.!?]$/.test(r.message) ? '' : '.') : '';
      notice(r.ok && r.state === wanted ? 'ok' : bad, text + said);
    }
    afterCommand();
  }

  // The open tab has fresher numbers than the list of all bots.
  const known = (g) => (g === current && panels[g] && panels[g].data) || groups.find((x) => x.group === g) || {};
  const isManual = (g) => (typeof g === 'string' ? known(g) : g).kind === 'manual';
  function stopGroup(g) {
    if (isManual(g)) {
      return command(g, 'stop', {
        title: 'Stop selling your bets for you?', ok: 'Stop selling', danger: true, busy: 'Switching off…',
        body: ['No bet of yours is sold for you until you switch this back on. Your bets, stops and switches stay as they are.']
      });
    }
    const others = (known(g).stops_with || [g]).filter((x) => x !== g);
    command(g, 'stop', {
      title: 'Stop ' + groupName(g) + '?', ok: 'Stop', danger: true, busy: 'Stopping…',
      body: ['No new real-money bets until you resume.', OPEN_BETS, others.length ? alsoLine('This also stops ' + names(others) + '.') : null]
    });
  }
  function resumeGroup(g) {
    if (isManual(g)) {
      return command(g, 'resume', {
        title: 'Sell your bets for you again?', ok: 'Switch on', busy: 'Switching on…', focus: 'cancel',
        body: ['Each stop you set sells that bet again once it sells for the stop or less.']
      });
    }
    const halt = (known(g).status || {}).halt || {};
    const others = (halt.applies_to || [g]).filter((x) => x !== g);
    const fresh = halt.kind === 'session_stop';
    command(g, 'resume', {
      title: fresh ? 'Start a new session?' : 'Resume ' + groupName(g) + '?', focus: 'cancel',
      ok: fresh ? 'Start new session' : 'Resume', busy: 'Starting…',
      body: [
        halt.reason ? el('p', { class: 'ctl-reason', text: 'It stopped because: ' + halt.reason }) : null,
        halt.kind === 'error' ? alsoLine('It stopped on an error. Check the exchange’s app first: are the open bets and the balance what you expect?') : null,
        'It goes back to betting real money.' + (fresh ? ' The session’s counters and stops start from zero.' : ''),
        others.length ? alsoLine('This also resumes ' + names(others) + '.') : null
      ]
    });
  }
  function newSession() {
    const g = current;
    command(g, 'session', {
      title: 'Start a new session?', ok: 'Start new session', busy: 'Starting…', focus: 'cancel',
      body: ['The session’s counters and stops start from zero now, so losses so far no longer count toward them. The daily loss and the account floor keep counting.']
    });
  }
  async function startAll() {
    const off = groups.filter((g) => g.status.state === 'halted');
    const a = await ask({
      title: 'Turn everything on?', ok: 'Turn all on', busy: 'Starting…', focus: 'cancel',
      body: [
        'These go back to betting real money:',
        el('ul', { class: 'ctl-changes' }, off.map((g) => el('li', { text: groupName(g.group) + (isManual(g) ? ': sold for you again' : '') + (g.status.halt && g.status.halt.reason ? ' (stopped: ' + g.status.halt.reason + ')' : '') }))),
        off.some((g) => g.status.halt && g.status.halt.kind === 'error') ? alsoLine('One of them stopped on an error. Check the exchange’s app first: are the open bets and the balance what you expect?') : null,
        off.some((g) => g.status.halt && g.status.halt.kind === 'session_stop') ? 'Where a session’s limit was reached, a new session starts: its counters go back to zero.' : null
      ],
      run: () => { epoch++; return call('/api/v1/start-all', { method: 'POST', timeout: COMMAND_MS }); }
    });
    if (!a.ok || wasSignedOut(a, 'Nothing was turned on')) return;
    const answer = a.result || a.error.body, left = (Array.isArray(answer.results) ? answer.results : []).filter((r) => !r.ok);
    if (a.result && a.result.ok) notice('ok', 'Everything is on.');
    else notice('error', a.error && !a.error.status ? NO_ANSWER : 'Not everything is on.', left.map((r) => groupName(r.group) + ': ' + (r.message || 'still stopped')));
    afterCommand();
  }
  const alsoLine = (text) => el('p', { class: 'ctl-warn', text });

  async function signOut() {
    if (!await mayLeave()) return;
    try {
      await call('/auth/logout', { method: 'POST' });
      showGate('You’re signed out.');
    } catch (e) {
      if (e.status !== 401) notice('error', 'Signing out didn’t work: ' + e.message);
    }
  }

  // ── Loading and refreshing ──────────────────────────────────────
  // Every 10 s while the page is visible. `full` also reloads the tabs' states and the change log.
  async function refresh(full) {
    clearTimeout(pollTimer);
    if (me && current === GENERAL) return refreshGeneral(full);
    const g = current, asked = epoch, p = panels[g];
    if (!me || !g || !p) return;
    const mine = p.asked = (p.asked || 0) + 1;
    const ok = () => me && epoch === asked && p === panels[g] && p.asked === mine;
    const jobs = [
      call(groupPath(g)).then((d) => { if (ok()) applyGroup(g, d); }),
      call(groupPath(g, '/bets?limit=50')).then((d) => { if (ok()) { p.bets = d.bets || []; if (g === current) renderBets(); } })
    ];
    if (full || ticks % 3 === 0) {
      jobs.push(
        call('/api/v1/groups').then((d) => { if (ok() && d.groups && d.groups.length) { groups = d.groups; general.loadedAt = Date.now(); renderTabs(); } }),
        call('/api/v1/audit?limit=20&group=' + encodeURIComponent(g)).then((d) => { if (ok()) { p.audit = d.changes || []; if (g === current) renderAudit(); } }));
    }
    ticks++;
    const done = await Promise.allSettled(jobs);
    for (const d of done) if (d.status === 'rejected' && !(d.reason instanceof ApiError)) console.error(d.reason);
    if (!me || p.asked !== mine) return;
    if (g === current && epoch === asked) {
      p.error = done[0].status === 'rejected' ? done[0].reason.message : null;
      for (const [i, k] of [[1, 'betsError'], [3, 'auditError']]) if (done[i]) p[k] = done[i].status === 'rejected' ? done[i].reason.message : null;
      if (p.betsError && !p.bets) renderBets();
      if (p.auditError && !p.audit) renderAudit();
      tick();
    }
    schedule();
  }
  async function refreshGeneral(full) {
    const asked = epoch, mine = general.asked = (general.asked || 0) + 1;
    const ok = () => me && epoch === asked && general.asked === mine;
    let d = null, error = null;
    // Bet sizes change rarely. A late answer still counts, unless something was saved meanwhile; an older server has none: no section.
    if (full || !sizes.data || ticks % 3 === 0) call('/api/v1/sizes').then((s) => { if (me && epoch === asked) applySizes(s); }).catch(() => {});
    ticks++;
    try { d = await call('/api/v1/groups'); } catch (e) { error = e.message; }
    if (ok()) {
      if (d && d.groups && d.groups.length) { groups = d.groups; general.loadedAt = Date.now(); renderTabs(); }
      general.error = error;
      if (current === GENERAL) renderGeneral();
    }
    if (me && general.asked === mine) schedule();
  }
  function schedule() {
    clearTimeout(pollTimer);
    const fast = current && current !== GENERAL && isManual(current);
    if (me && !document.hidden) pollTimer = setTimeout(() => refresh(false), fast ? MANUAL_REFRESH_MS : REFRESH_MS);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && me) refresh(true); else clearTimeout(pollTimer); });
  window.addEventListener('beforeunload', (e) => {
    if (me && (Object.values(panels).some(isDirty) || newSizes().length)) { e.preventDefault(); e.returnValue = ''; }
  });

  const isDirty = (p) => !!(p && p.draft) && JSON.stringify(p.draft) !== p.base;
  function resetDraft(p) { p.draft = JSON.parse(p.base); p.behind = false; }

  function applyGroup(g, d) {
    if (d.kind === 'manual') return applyManual(g, d);
    const p = panels[g], sent = JSON.stringify(d.settings), first = !p.data;
    const meta = JSON.stringify([d.limits, d.catalog, d.editable, d.editable_note]);
    p.data = d;
    p.loadedAt = Date.now();
    let rebuild = first;
    if (first || !isDirty(p) || sent === JSON.stringify(p.draft)) {
      rebuild = first || p.version !== d.version || p.meta !== meta || p.base !== sent;
      p.version = d.version; p.base = sent; p.meta = meta; p.behind = false;
      // The fields write into this very draft: a new one only together with new fields, or edits would go nowhere.
      if (rebuild) p.draft = JSON.parse(sent);
    } else if (sent === p.base) p.version = d.version;      // same settings, so the edits still fit
    else p.behind = true;                                   // changed elsewhere: keep the edits, say so
    if (g !== current) return;
    if (first) buildPanel();
    else if (rebuild) renderSettings();
    renderStatus();
    renderRowStats();
    updateSaveBar();
  }

  // ── Every strategy explained: a window over the page, read like a document ──
  // The names and the text come from the API: this file is public and they are not.
  const guideBtn = () => el('button', { class: 'btn btn-outline ctl-guide-btn', type: 'button', text: 'Strategies explained', onclick: openGuide });
  function openGuide() {
    if (openDialog) return;
    const text = el('div', { class: 'ctl-doc-text', tabindex: '0', role: 'document' });
    const close = el('button', { class: 'ctl-x', type: 'button', 'aria-label': 'Close', text: '×', onclick: () => dlg.close() });
    const dlg = el('dialog', { class: 'ctl-dialog ctl-doc', 'aria-labelledby': 'ctl-doc-title' },
      el('div', { class: 'ctl-doc-head' }, el('h2', { id: 'ctl-doc-title', text: 'Strategies explained' }), close), text);
    const load = async () => {
      fill(text, el('p', { class: 'ctl-muted', role: 'status', text: 'Loading…' }));
      try {
        const d = await call('/api/v1/guide');
        if (dlg.isConnected) renderGuide(text, d);
      } catch (e) {
        if (dlg.isConnected) fill(text, el('p', { class: 'ctl-warn', text: e.message }),
          el('p', {}, el('button', { class: 'btn btn-outline', type: 'button', text: 'Try again', onclick: load })));
        if (!(e instanceof ApiError)) console.error(e);
      }
    };
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });      // beside the window
    dlg.addEventListener('close', () => {
      dlg.remove(); openDialog = null;
      const b = app.querySelector('.ctl-guide-btn');       // the page may have redrawn the button meanwhile
      if (b) b.focus({ preventScroll: true });
    });
    root.append(dlg);
    openDialog = dlg;
    dlg.showModal();
    text.focus();
    load();
  }
  function renderGuide(box, d) {
    const place = (w) => [el('span', { class: 'ctl-is-' + (w.mode === 'real' ? 'running' : 'paper'), text: MODES[w.mode].word }),
      ' on ' + w.title + (w.stopped ? ' (stopped)' : '') + (w.settings ? ', ' + w.settings : '')];
    fill(box,
      (d.intro || []).map((t) => el('p', { text: t })),
      (d.sections || []).map((s) => [
        el('h3', { text: s.letter + ' · ' + s.title }),
        s.entries.map((e) => {
          const on = e.where.filter((w) => MODES[w.mode]);
          return [el('h4', { text: e.name + ' · ' + e.title }), el('p', { text: e.text }),
            on.length ? el('p', { class: 'ctl-doc-where' }, on.map((w, i) => [i ? el('br') : null, place(w)]).flat(2).filter(Boolean))
              : e.where.length ? el('p', { class: 'ctl-doc-where', text: 'Off everywhere' }) : null];
        })]).flat(3));
  }

  // ── General: every bot, each with its switch ────────────────────
  const general = {};
  function buildGeneral() {
    ui.status = ui.form = ui.saveBar = ui.countdown = null;
    ui.panel.className = 'ctl-panel is-general';
    ui.general = el('section', { class: 'ctl-card ctl-general', 'aria-label': 'All bots' });
    ui.sizes = el('section', { class: 'ctl-card ctl-sizes', hidden: true });
    ui.sizeBar = null;
    fill(ui.panel, ui.general, ui.sizes);
    renderGeneral();
    renderSizes();
  }
  function renderGeneral() {
    const box = ui.general, focusKey = box.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const age = Date.now() - (general.loadedAt || Date.now()), old = !!general.error && age > STALE_MS;
    // Today over every bot, real and paper each on their own
    const total = (key) => {
      const t = { bets: 0, won: 0, lost: 0, open: 0, unfilled: 0, pnl: 0 };
      for (const g of groups) for (const k of Object.keys(t)) t[k] += ((g.status[key] || {})[k] || 0);
      return { ...t, pnl: Number(t.pnl.toFixed(2)) };
    };
    const halted = groups.filter((g) => g.status.state === 'halted').length;
    const mayBet = groups.some((g) => g.status.state === 'running' || (g.status.state === 'offline' && !g.status.halt));
    const row = (g) => {
      const st = g.status, halt = st.halt, paper = st.state === 'paper', on = st.state === 'running' || (st.state === 'offline' && !halt);
      const s = old ? { word: 'Last seen: ' + stateOf(st.state).word, cls: 'offline' } : stateOf(st.state);
      const sw = toggle((isManual(g) ? 'Stops on ' : paper ? 'Paper bets of ' : 'Bets of ') + groupName(g.group), on || paper, () => {
        sw.querySelector('input').checked = on || paper;    // it shows what is true; the dialog does the asking
        if (on) stopGroup(g.group); else resumeGroup(g.group);
      }, { hideLabel: true });
      const input = sw.querySelector('input');
      input.dataset.key = g.group;
      input.disabled = st.state === 'off' || paper;         // nothing to stop or resume: real money is switched on in its own tab
      sw.classList.toggle('is-paper', paper);
      const why = halt ? halt.reason : st.state === 'off' ? st.note : null;
      return el('li', { class: 'ctl-ses' },
        el('div', { class: 'ctl-ses-text' },
          el('button', { class: 'ctl-ses-name', type: 'button', 'data-key': 'open ' + g.group, 'aria-label': 'Open ' + groupName(g.group), text: g.title, onclick: () => switchTo(g.group) }),
          el('span', { class: 'ctl-tab-state ctl-is-' + s.cls, text: s.word }),
          st.summary != null ? el('p', { class: 'ctl-hint', text: st.summary })
            : el('div', { class: 'ctl-both' }, numbers('real', st.today, { short: true }), numbers('paper', st.today_paper, { short: true })),
          why ? el('p', { class: 'ctl-hint ctl-ses-why', text: tidy(why), title: why }) : null),
        sw);
    };
    fill(box,
      old ? el('p', { class: 'ctl-old', role: 'status', text: 'Can’t refresh: this is from ' + ago(age) + '. ' + general.error }) : null,
      el('div', { class: 'ctl-score' },
        el('div', { class: 'ctl-head' }, el('h2', { class: 'ctl-ses-title', text: 'Today, all bots' }), guideBtn()),
        numbers('real', total('today'), { big: true }), numbers('paper', total('today_paper'), { big: true })),
      [...new Set(groups.map((g) => g.venue))].map((v) => {
        const list = groups.filter((g) => g.venue === v), acc = list.map((g) => g.status).find((s) => isNum(s.account_total)) || {};
        return el('div', { class: 'ctl-ses-venue' },
          el('h3', {}, v, el('span', { class: 'ctl-muted', text: 'Account ' + usd(acc.account_total) })),
          el('ul', { class: 'ctl-ses-list' }, list.map(row)));
      }),
      el('div', { class: 'ctl-actions' },
        el('button', { class: 'btn btn-primary', type: 'button', 'data-key': 'all-on', text: 'Turn all on', disabled: !halted, onclick: startAll }),
        el('button', { class: 'btn ctl-btn-red', type: 'button', 'data-key': 'all-off', text: 'Turn all off', disabled: !mayBet, onclick: stopAll })));
    if (focusKey) { const b = box.querySelector('[data-key="' + focusKey + '"]'); if (b) b.focus({ preventScroll: true }); }
  }

  // ── Bet sizes: what every bot bets now, and a box for dollars or a % of the account ──
  // The rows are kept and only updated in place, so a number being typed is never wiped by a refresh. A box left empty changes
  // nothing; what a save would do is worked out by the API.
  const UNITS = [['usd', '$', 'dollars a bet'], ['pct', '%', '% of the account a bet']];
  let sizes = { data: null, rows: new Map(), saving: false };
  function dropSizes() { sizes = { data: null, rows: new Map(), saving: false }; }
  const whole = (v) => (isNum(v) ? '$' + v.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: Number.isInteger(v) ? 0 : 2 }) : DASH);
  const sizeText = (r) => (r.input.validity.badInput ? 'not a number' : r.input.value.trim());
  // What is typed for this bot, if it differs from what the bots have: {group, id, unit, value}
  function newSize(r) {
    const text = sizeText(r), v = Number(text);
    if (text === '' || (r.unit === r.bot.unit && v === r.bot.value)) return null;
    return { group: r.tab.group, id: r.bot.id, unit: r.unit, value: isNaN(v) ? text : v };
  }
  const newSizes = () => [...sizes.rows.values()].map(newSize).filter(Boolean);
  // Shows the size the bot has in this unit; none set in it: an empty box.
  function setUnit(r, unit) {
    r.unit = unit;
    r.input.value = r.bot.unit === unit ? String(r.bot.value) : '';
    UNITS.forEach(([u], i) => { r.units[i].querySelector('input').checked = u === unit; });
    sizeError(r);
  }
  const ownUnit = (bot) => (bot.unit === 'pct' ? 'pct' : 'usd');
  function clearSizes() {
    for (const r of sizes.rows.values()) { setUnit(r, ownUnit(r.bot)); drawSize(r); }
    updateSizeBar();
  }
  function sizeError(r, message) {
    r.error.textContent = message || '';
    r.error.hidden = !message;
    r.li.classList.toggle('has-error', !!message);
    if (message) r.input.setAttribute('aria-invalid', 'true'); else r.input.removeAttribute('aria-invalid');
  }
  function sizeRow(tab, bot) {
    const key = tab.group + '.' + bot.id, r = { key, tab, bot };
    r.name = el('strong', {});
    r.words = el('span', { class: 'ctl-size-words' });
    r.now = el('span', { class: 'ctl-size-now' });
    r.tag = el('span', {});
    r.hint = el('p', { class: 'ctl-hint', id: 'ctl-size-hint-' + key.replace(/\W+/g, '-') });
    r.error = el('p', { class: 'ctl-error', role: 'alert', hidden: true });
    r.input = el('input', { type: 'number', min: '0', autocomplete: 'off', 'aria-describedby': r.hint.id,
      oninput: () => { sizeError(r); drawSize(r); updateSizeBar(); }, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); saveSizes(); } } });
    r.input.addEventListener('wheel', () => r.input.blur(), { passive: true });
    r.units = UNITS.map(([unit, sign, words]) => el('label', {},
      el('input', { type: 'radio', name: 'size ' + key, 'aria-label': words, onchange: () => { setUnit(r, unit); drawSize(r); updateSizeBar(); } }),
      el('span', { 'aria-hidden': 'true', text: sign })));
    r.li = el('li', { class: 'ctl-size' },
      el('div', { class: 'ctl-size-text' }, el('p', { class: 'ctl-size-name' }, r.name, r.now, r.words, r.tag), r.hint),
      el('div', { class: 'ctl-size-set' }, r.input, el('div', { class: 'ctl-seg', role: 'radiogroup', 'aria-label': 'Bet in' }, r.units)),
      r.error);
    setUnit(r, ownUnit(bot));
    return r;
  }
  function drawSize(r) {
    const b = r.bot, t = r.tab, lim = (t.limits || {})[r.unit] || {}, ro = t.editable !== true, want = newSize(r);
    r.name.textContent = b.name;
    r.words.textContent = b.words || '';
    r.now.textContent = b.now_text || '';
    r.tag.className = b.mode === 'off' ? 'ctl-muted ctl-small' : 'ctl-mode-tag is-' + b.mode;
    r.tag.textContent = b.mode === 'off' ? 'off' : MODES[b.mode] ? MODES[b.mode].word : '';
    r.tag.hidden = b.mode === 'real';                        // the list says it
    r.input.setAttribute('aria-label', b.name + ', ' + UNITS.find(([u]) => u === r.unit)[2]);
    r.input.step = isNum(lim.step) ? String(lim.step) : 'any';
    r.input.max = isNum(lim.max) ? String(lim.max) : '';
    r.input.inputMode = Number.isInteger(lim.step) ? 'numeric' : 'decimal';
    const same = r.unit === 'pct' ? b.now_pct : isNum(b.now_usd) ? Math.floor(b.now_usd) : null;
    r.input.placeholder = isNum(same) ? String(same) : '';
    r.input.disabled = ro || sizes.saving;
    for (const l of r.units) l.querySelector('input').disabled = ro || sizes.saving;
    // While typing: what it comes to on today's account. The save asks the API, which has the last word.
    let text = b.size || '';
    if (want && isNum(want.value) && isNum(t.account) && t.account > 0) {
      const dollars = r.unit === 'usd' ? want.value : Math.floor(t.account * want.value / 100 + 1e-9), most = ((t.limits || {}).usd || {}).max;
      text = isNum(most) && dollars > most ? 'New: ' + whole(dollars) + '. The most here is ' + whole(most) + ' a bet'
        : 'New: ' + (r.unit === 'usd' ? Number((100 * dollars / t.account).toFixed(1)) + '% of the account' : whole(dollars) + ' a bet now');
    }
    r.hint.textContent = text;
    r.hint.hidden = !text;
    r.li.classList.toggle('is-new', !!want);
  }
  function applySizes(d) {
    if (!d || !Array.isArray(d.tabs) || sizes.saving) return;
    sizes.data = d;
    const seen = new Set();
    for (const tab of d.tabs) {
      for (const bot of tab.bots) {
        const key = tab.group + '.' + bot.id, r = sizes.rows.get(key);
        seen.add(key);
        if (!r) { sizes.rows.set(key, sizeRow(tab, bot)); continue; }
        const typed = newSize(r), moved = r.bot.unit !== bot.unit || r.bot.value !== bot.value;
        r.tab = tab; r.bot = bot;
        if (moved && !typed) setUnit(r, ownUnit(bot));       // changed somewhere else, nothing typed here: show the new one
      }
    }
    for (const k of [...sizes.rows.keys()]) if (!seen.has(k)) sizes.rows.delete(k);
    renderSizes();
  }
  function renderSizes() {
    const box = ui.sizes, d = sizes.data;
    if (!box) return;
    box.hidden = !d;
    if (!d) return;
    for (const r of sizes.rows.values()) drawSize(r);
    // Drawn anew only when a bot came, went or changed between real and paper: moving rows would lose the typing focus.
    const made = JSON.stringify([d.title, d.text, d.tabs.map((t) => [t.group, t.editable, t.note, t.bots.map((b) => [b.id, b.mode === 'real'])])]);
    if (ui.sizeBar && ui.sizesMade === made) {
      for (const [v, n] of ui.sizeAccounts) n.textContent = 'Account ' + usd((d.tabs.find((t) => t.venue === v) || {}).account);
      return updateSizeBar();
    }
    ui.sizesMade = made;
    ui.sizeAccounts = new Map();
    ui.sizeSaveText = el('p', { class: 'ctl-save-text', role: 'status' });
    ui.sizeSave = el('button', { class: 'btn btn-primary', type: 'button', text: 'Save', onclick: saveSizes });
    ui.sizeBar = el('div', { class: 'ctl-save' }, ui.sizeSaveText,
      el('button', { class: 'ctl-link', type: 'button', text: 'Discard', onclick: () => { clearNotices(); clearSizes(); } }), ui.sizeSave);
    const byBot = (a, b) => a.bot.name.localeCompare(b.bot.name, 'en', { numeric: true });
    const list = (rows) => el('ul', { class: 'ctl-size-list' }, rows.sort(byBot).map((r) => r.li));
    fill(box, el('h2', { text: d.title }), el('p', { class: 'ctl-muted ctl-size-intro', text: d.text }),
      [...new Set(d.tabs.map((t) => t.venue))].map((v) => {
        const tabs = d.tabs.filter((t) => t.venue === v), rows = tabs.flatMap((t) => t.bots.map((b) => sizes.rows.get(t.group + '.' + b.id)));
        const real = rows.filter((r) => r.bot.mode === 'real'), rest = rows.filter((r) => r.bot.mode !== 'real');
        const total = el('span', { class: 'ctl-muted', text: 'Account ' + usd(tabs[0].account) });
        ui.sizeAccounts.set(v, total);
        const more = el('details', { class: 'ctl-more', open: sizes['open ' + v] === true, ontoggle: () => { sizes['open ' + v] = more.open; } },
          el('summary', {}, el('span', { class: 'ctl-more-label', text: 'Not on real money' }), el('span', { class: 'ctl-more-text', text: plural(rest.length, 'bot') })), list(rest));
        return el('div', { class: 'ctl-ses-venue' }, el('h3', {}, v, total),
          tabs.filter((t) => !t.editable && t.note).map((t) => el('p', { class: 'ctl-hint', text: t.title + ': ' + t.note + '.' })),
          real.length ? list(real) : el('p', { class: 'ctl-hint', text: 'No bot is on with real money.' }), rest.length ? more : null);
      }), ui.sizeBar);
    updateSizeBar();
  }
  function updateSizeBar() {
    if (!ui.sizeBar) return;
    const n = newSizes().length, text = sizes.saving ? 'Checking…' : n ? plural(n, 'new size') + ', not saved yet' : '';
    ui.sizeBar.classList.toggle('is-dirty', n > 0);
    if (ui.sizeSaveText.textContent !== text) ui.sizeSaveText.textContent = text;
    ui.sizeSave.disabled = !n || sizes.saving;
  }
  async function saveSizes() {
    const want = newSizes(), mine = sizes;
    if (!want.length || sizes.saving) return;
    const body = { versions: Object.fromEntries(sizes.data.tabs.map((t) => [t.group, t.version])), sizes: want };
    const put = (check) => call('/api/v1/sizes' + (check ? '?check=1' : ''), { method: 'PUT', body, timeout: COMMAND_MS });
    const lock = (on) => { mine.saving = on; if (mine === sizes) { for (const r of sizes.rows.values()) drawSize(r); updateSizeBar(); } };
    const failed = (e, wasSaving) => {
      const r = e.field && sizes.rows.get(e.field);
      if (r) { const fold = r.li.closest('details'); if (fold) fold.open = true; sizeError(r, e.message); r.input.focus(); }
      notice('error', !e.status && wasSaving ? NO_ANSWER : e.code === 'changed' ? 'These settings were changed somewhere else meanwhile. The newer ones are loaded now: look at the sizes and press Save again.'
        : (r ? 'Not saved. ' : '') + e.message);
    };
    clearNotices();
    for (const r of sizes.rows.values()) sizeError(r);
    lock(true);
    let plan;
    try { plan = await put(true); } catch (e) { if (me) { lock(false); failed(e, false); if (e.code === 'changed') afterCommand(); } return; }
    if (!me) return;
    lock(false);
    if (!plan.changes || !plan.changes.length) { clearSizes(); notice('ok', 'Nothing to save: the bots already bet these sizes.'); return; }
    const a = await ask({
      title: 'Save these bet sizes?', ok: 'Save', busy: 'Saving…', focus: 'cancel',
      body: [el('ul', { class: 'ctl-changes' }, plan.changes.map((c) => el('li', { text: c }))), ...(plan.warnings || []).map((w) => alsoLine(w))],
      run: () => { epoch++; return put(false); }
    });
    if (!a.ok || wasSignedOut(a, 'Nothing was saved')) return;
    if (a.error) failed(a.error, true);
    else if (!a.result.saved) notice('error', 'Nothing was saved.');
    else {
      for (const w of want) { const r = sizes.rows.get(w.group + '.' + w.id); if (r) r.bot = { ...r.bot, unit: w.unit, value: w.value }; }     // until the reload brings them
      notice('ok', 'Saved. In use ' + (a.result.effective || 'now') + '.');
    }
    await afterCommand();
  }

  // ── Panel ───────────────────────────────────────────────────────
  function buildPanel() {
    const p = panels[current] || (panels[current] = {});
    if (isManual(current)) return buildManual(p);
    ui.manual = null;
    ui.panel.className = 'ctl-panel is-bots';
    ui.status = el('section', { class: 'ctl-card ctl-status', 'aria-label': 'Status' });
    ui.settings = el('div', { class: 'ctl-settings' });
    ui.bets = el('section', { class: 'ctl-section' });
    ui.audit = el('section', { class: 'ctl-section' });
    fill(ui.panel, ui.status, ui.settings, ui.bets, ui.audit);
    if (!p.data) {
      fill(ui.status, el('p', { class: 'ctl-muted', text: 'Loading…' }));
      return;
    }
    renderStatus();
    renderSettings();
    renderBets();
    renderAudit();
  }

  // 1. Status
  function renderStatus() {
    if (isManual(current)) return renderManualStatus();
    const p = panels[current], d = p.data, st = d.status || {}, s = stateOf(st.state), halt = st.halt;
    const focusKey = ui.status.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const reason = (halt && halt.reason) || st.halt_reason;
    ui.age = el('span', {});
    ui.countdown = el('strong', { class: 'ctl-count' });
    ui.old = el('p', { class: 'ctl-old', role: 'status', hidden: true });
    ui.badge = el('span', { class: 'ctl-badge ctl-is-' + s.cls, text: s.word });

    const btn = (key, text, cls, onclick) => el('button', { class: 'btn ' + cls, type: 'button', 'data-key': key, text, onclick });
    const stopBtn = () => btn('stop', 'Stop', 'ctl-btn-red', () => stopGroup(current));
    const resumeBtn = () => btn('resume', halt && halt.kind === 'session_stop' ? 'Start new session' : 'Resume', 'btn-primary', () => resumeGroup(current));
    const buttons = {
      running: () => [stopBtn(), btn('session', 'Start new session', 'btn-outline', newSession)],
      halted: () => [resumeBtn()],
      paper: () => [],
      off: () => [],
      offline: () => [halt ? resumeBtn() : stopBtn()]        // a bot that doesn't report may still be betting
    };
    fill(ui.status,
      el('h2', { class: 'visually-hidden', text: 'Status of ' + groupName(current) }),
      ui.old,
      el('div', { class: 'ctl-state' }, ui.badge,
        halt && halt.since ? el('span', { class: 'ctl-muted', text: 'since ' + when(halt.since) }) : null),
      reason ? el('p', { class: 'ctl-reason' + (halt && halt.kind === 'error' ? ' ctl-reason-error' : ''), text: tidy(reason), title: reason }) : null,
      st.note ? el('p', { class: st.state === 'offline' ? 'ctl-warn' : 'ctl-muted', text: st.note[0].toUpperCase() + st.note.slice(1) + (/[.!?]$/.test(st.note) ? '' : '.') }) : null,
      el('dl', { class: 'ctl-facts' },
        fact('Account total', el('strong', { class: 'ctl-big', text: usd(st.account_total) })),
        fact('Open bets', el('strong', { class: 'ctl-big', text: count(st.open_bets) })),
        fact('Next decision', ui.countdown)),
      el('div', { class: 'ctl-scores' },
        score('This session', st.session, st.session_paper, st.session && st.session.started ? 'since ' + when(st.session.started) +
          (isNum(st.session.start_total) ? ', started with ' + usd(st.session.start_total) : '') : ''),
        score('Today', st.today, st.today_paper, 'since midnight in New York')),
      el('div', { class: 'ctl-actions' }, (buttons[st.state] || buttons.offline)()));
    if (focusKey) { const b = ui.status.querySelector('[data-key="' + focusKey + '"]'); if (b) b.focus({ preventScroll: true }); }
    tick();
  }
  const fact = (label, ...value) => el('div', {}, el('dt', { text: label }), el('dd', {}, value));
  function score(title, real, paper, sub) {
    // Little text on purpose. Each block: a line for real money and one for paper; since when it counts shows on hover.
    return el('div', { class: 'ctl-score', title: sub || null },
      el('h3', { text: title }), numbers('real', real, { big: true }), numbers('paper', paper, { big: true }));
  }

  // Once a second: the countdown, and how old the numbers are.
  function tick() {
    const p = panels[current];
    if (!me || !p || !p.data || !ui.countdown) return;
    const st = p.data.status || {}, age = Date.now() - p.loadedAt, old = age > STALE_MS;
    if (ui.age) ui.age.textContent = st.account_checked ? 'read ' + ago(Date.now() - Date.parse(st.account_checked)) : '';
    const left = st.next_decision && !old ? Math.ceil((Date.parse(st.next_decision) - Date.now()) / 1000) : null;
    ui.countdown.textContent = left == null ? DASH : left > 0
      ? (left >= 3600 ? Math.floor(left / 3600) + ':' + String(Math.floor(left / 60) % 60).padStart(2, '0') : Math.floor(left / 60)) +
        ':' + String(left % 60).padStart(2, '0')
      : 'now';
    ui.status.classList.toggle('is-old', old);
    ui.old.hidden = !old;
    if (old) {
      const text = 'Can’t refresh: these numbers are from ' + ago(age) + '.' + (p.error ? ' ' + p.error : '');
      if (ui.old.textContent !== text) ui.old.textContent = text;
    }
    // A green "Running" that may no longer be true must not look like one.
    const s = stateOf(st.state);
    ui.badge.className = 'ctl-badge ctl-is-' + (old ? 'offline' : s.cls);
    const word = (old ? 'Last seen: ' : '') + (st.state === 'running' && isManual(current) ? 'Watching' : s.word);
    if (ui.badge.textContent !== word) ui.badge.textContent = word;
    if (ui.manual && isManual(current)) { renderManual(); tradeTick(); }      // the time left each second; a bet whose time is up goes
  }
  setInterval(tick, 1000);

  // ── Settings form ───────────────────────────────────────────────
  // Every field changes the draft; nothing reaches the bots before Save.
  function renderSettings() {
    const p = panels[current], d = p.data, ro = d.editable !== true;
    ui.rowStats = {};
    ui.saveText = el('p', { class: 'ctl-save-text', role: 'status' });
    ui.discard = el('button', { class: 'ctl-link', type: 'button', text: 'Discard', onclick: () => { resetDraft(p); applyAgain(); } });
    ui.save = el('button', { class: 'btn btn-primary', type: 'button', text: 'Save', onclick: () => save(current) });
    ui.saveBar = el('div', { class: 'ctl-save' }, ui.saveText, ui.discard, ui.save);
    const set = el('fieldset', { class: 'ctl-form', disabled: ro },
      el('legend', { class: 'visually-hidden', text: 'Settings' }),
      strategiesSection(p), el('div', { class: 'ctl-folds' }, sessionSection(p), stopsSection(p), telegramSection(p)));
    ui.form = set;
    fill(ui.settings,
      ro ? el('p', { class: 'ctl-readonly', text: 'These settings are read-only for now' + (d.editable_note ? ': ' + d.editable_note : '') + (/[.!?]$/.test(d.editable_note || '') ? '' : '.') }) : null,
      set, ro ? null : ui.saveBar);
    renderRowStats();
    updateSaveBar();
  }
  function applyAgain() {                       // after discarding: show what the server last sent
    const p = panels[current];
    clearNotices();
    p.version = p.data.version; p.base = JSON.stringify(p.data.settings); p.draft = JSON.parse(p.base); p.behind = false;
    renderSettings();
  }
  function changed(field) {
    if (field) clearFieldError(field);
    updateSaveBar();
  }
  function updateSaveBar() {
    const p = panels[current];
    if (!ui.saveBar || !p || !p.draft) return;
    const dirty = isDirty(p), behind = dirty && p.behind;
    ui.saveBar.classList.toggle('is-dirty', dirty);
    const text = behind ? 'These settings were changed somewhere else meanwhile. Load the newer ones to go on; your unsaved changes are dropped.'
      : dirty ? 'Unsaved changes' : 'No unsaved changes';
    if (ui.saveText.textContent !== text) ui.saveText.textContent = text;
    ui.discard.hidden = !dirty;
    ui.discard.textContent = behind ? 'Load newer settings' : 'Discard';
    ui.save.disabled = !dirty || behind || p.saving || p.data.editable !== true;
  }

  // A labelled field. `path` is the API's name for it, so an error it answers finds its place.
  function field(path, label, control, { hint, cls } = {}) {
    const id = 'ctl-' + path.replace(/\W+/g, '-');
    const isGroup = control.matches('.ctl-chips');
    const target = isGroup ? control : control.matches('input, select') ? control : control.querySelector('input, select');
    target.id = id;
    if (isGroup) { control.setAttribute('role', 'group'); control.setAttribute('aria-labelledby', id + '-label'); }
    target.setAttribute('aria-describedby', id + '-error');
    return el('div', { class: 'ctl-field' + (cls ? ' ' + cls : ''), 'data-field': path },
      el(isGroup ? 'span' : 'label', { class: 'ctl-label', id: id + '-label', ...(isGroup ? {} : { for: id }), text: label }),
      control,
      hint ? el('p', { class: 'ctl-hint', text: hint }) : null,
      el('p', { class: 'ctl-error', id: id + '-error', hidden: true }));
  }
  const findField = (path) => [...ui.form.querySelectorAll('[data-field]')].find((f) => f.dataset.field === path);
  function showFieldError(path, message) {
    let f = null;
    for (let at = path; at && !f; at = at.includes('.') ? at.slice(0, at.lastIndexOf('.')) : '') f = findField(at);
    if (!f) return false;
    const box = f.closest('details');
    if (box) box.open = true;
    const e = f.querySelector('.ctl-error'), input = f.querySelector('input, select, button');
    e.textContent = message;
    e.hidden = false;
    f.classList.add('has-error');
    if (input) { input.setAttribute('aria-invalid', 'true'); input.focus({ preventScroll: true }); }
    f.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    return true;
  }
  function clearFieldError(path) {
    const f = findField(path);
    if (!f || !f.classList.contains('has-error')) return;
    f.classList.remove('has-error');
    f.querySelector('.ctl-error').hidden = true;
    f.querySelectorAll('[aria-invalid]').forEach((i) => i.removeAttribute('aria-invalid'));
  }
  function clearFieldErrors() { ui.form.querySelectorAll('.has-error').forEach((f) => clearFieldError(f.dataset.field)); }

  // A number box. Prices are 0-1 in the API and shown in cents. Text that is no number is sent as text, so the API
  // refuses it: as "empty" it could silently mean "no limit".
  function numberBox(path, value, lim, set, { money, unit, inCents, placeholder } = {}) {
    lim = lim || {};
    const shown = (v) => (inCents ? Number((v * 100).toFixed(4)) : v);
    const attr = (v) => (isNum(v) ? String(shown(v)) : null);
    const input = el('input', {
      type: 'number', inputmode: Number.isInteger(shown(lim.step || 1)) ? 'numeric' : 'decimal', autocomplete: 'off',
      min: attr(lim.min), max: attr(lim.max), step: attr(lim.step) || 'any', placeholder: placeholder || null,
      value: isNum(value) ? String(shown(value)) : ''
    });
    input.addEventListener('input', () => {
      const n = input.validity.badInput ? 'not a number' : input.value === '' ? null : Number(input.value);
      set(isNum(n) && inCents ? Number((n / 100).toFixed(6)) : n);
      changed(path);
    });
    // Scrolling the page with the pointer over a focused box must not change the number in it.
    input.addEventListener('wheel', () => input.blur(), { passive: true });
    return money || unit || inCents
      ? el('span', { class: 'ctl-unit' }, money ? el('span', { 'aria-hidden': 'true', text: '$' }) : null, input,
        unit || inCents ? el('span', { 'aria-hidden': 'true', text: unit || '¢' }) : null)
      : input;
  }
  function toggle(label, on, set, { hideLabel } = {}) {
    const input = el('input', { type: 'checkbox', role: 'switch', checked: !!on, onchange: () => set(input.checked) });
    return el('label', { class: 'ctl-switch' }, input, el('span', { class: 'ctl-track', 'aria-hidden': 'true' }),
      el('span', { class: hideLabel ? 'visually-hidden' : 'ctl-switch-label', text: label }));
  }
  // A strategy's switch, in two steps: off, paper (blue),
  // real money (green), and the next press switches it off. `was`: the row as the bots have it now.
  function modeSwitch(r, was, paperOnly, set) {
    const word = el('span', { class: 'ctl-tri-word' });
    const btn = el('button', { class: 'ctl-tri', type: 'button', onclick: () => {
      const now = state();
      r.enabled = now !== 'real' && !(now === 'paper' && paperOnly);
      // Switched off, a row keeps the mode it had: off, paper, real and off again is then no change to save.
      r.mode = r.enabled ? (now === 'off' ? 'paper' : 'real') : was ? was.mode : r.mode;
      look();
      set();
    } }, el('span', { class: 'ctl-tri-track', 'aria-hidden': 'true' }), word);
    const state = () => (!r.enabled ? 'off' : r.mode === 'real' ? 'real' : 'paper');
    const look = () => {
      const now = state(), next = now === 'off' ? 'paper' : now === 'paper' && !paperOnly ? 'real money' : 'off';
      btn.className = 'ctl-tri is-' + now;
      word.textContent = now === 'off' ? 'Off' : MODES[now].word;
      btn.setAttribute('aria-label', r.label + ': ' + (now === 'off' ? 'off' : MODES[now].title.split('.')[0].toLowerCase().replace('no money', 'on, paper')) + '. Press for ' + next + '.');
      btn.title = 'Press for ' + next;
    };
    look();
    return btn;
  }
  const range = (lim, f = String) => (lim && isNum(lim.min) && isNum(lim.max) ? f(lim.min) + ' to ' + f(lim.max) : null);

  // 2. Strategies
  function strategiesSection(p) {
    // The tiles' order is only how they are shown: each keeps its place in the settings (`at`), so sorting changes nothing to save.
    const tiles = (p.draft.strategies || []).map((r, i) => ({ r, card: strategyCard(p, r, i) }));
    const box = el('div', { class: 'ctl-rows' });
    const sort = (key) => fill(box, tiles.sort(SORTS.find((s) => s[0] === key)[2](p)).map((t) => t.card));
    let now = SORTS[0][0];
    try { now = (SORTS.find((s) => s[0] === localStorage.getItem(SORT_KEY)) || SORTS[0])[0]; } catch (e) {}
    const pick = el('select', { onchange: () => { sort(pick.value); try { localStorage.setItem(SORT_KEY, pick.value); } catch (e) {} } },
      SORTS.map(([key, text]) => el('option', { value: key, text, selected: key === now })));
    sort(now);
    return el('section', { class: 'ctl-section' },
      el('div', { class: 'ctl-head' }, el('h2', { text: 'Strategies' }),
        tiles.length > 1 ? el('label', { class: 'ctl-sort' }, el('span', { text: 'Sort' }), pick) : null, guideBtn()),
      tiles.length ? box : el('p', { class: 'ctl-muted', text: 'None.' }));
  }
  // By this session's numbers. Real and paper are never added up, so each has its own order; a strategy without bets comes last.
  const byName = (a, b) => a.r.label.localeCompare(b.r.label, 'en', { numeric: true });
  const byNumber = (mode, key) => (p) => {
    const of = (t) => { const s = (((p.data.status || {}).strategies || []).find((x) => x.id === t.r.id) || {})[mode] || {}; return s.bets ? s[key] : -Infinity; };
    return (a, b) => { const x = of(a), y = of(b); return x === y ? byName(a, b) : y - x; };
  };
  const SORTS = [
    ['name', 'Name, A to Z', () => byName],
    ['bets-real', 'Most bets, real', byNumber('real', 'bets')],
    ['bets-paper', 'Most bets, paper', byNumber('paper', 'bets')],
    ['pnl-real', 'Highest profit, real', byNumber('real', 'pnl')],
    ['pnl-paper', 'Highest profit, paper', byNumber('paper', 'pnl')]
  ];
  function strategyCard(p, r, i) {
    const d = p.data, lim = d.limits || {}, at = 'strategies.' + i + '.';
    const known = (d.catalog || []).find((c) => c.strategy === r.strategy) || {};
    const card = el('article', { class: 'ctl-row', 'aria-label': r.label });
    const look = () => {
      card.classList.toggle('is-off', !r.enabled);
      card.classList.toggle('is-real', r.enabled && r.mode === 'real');
      card.classList.toggle('is-paper', r.enabled && r.mode !== 'real');
    };
    const was = JSON.parse(p.base).strategies.find((x) => x.id === r.id);
    const onOff = modeSwitch(r, was, known.paper_only, () => { look(); changed(at + 'mode'); });
    // A bot can bet dollars or a share of the account (Bet sizes, on General) instead of a number of shares, until a number is typed here.
    const other = () => (isNum(r.usd) ? whole(r.usd) + ' a bet' : isNum(r.account_pct) ? r.account_pct + '% of the account a bet' : null);

    const timings = (known.timings || (lim.timing || []).map((t) => ({ value: t, label: t + ' s before the close' }))).slice();
    if (!timings.some((t) => t.value === r.timing)) timings.unshift({ value: r.timing, label: r.timing + ' s before the close' });
    // The same strategy can have more than one card: those also say when they buy.
    const twin = p.draft.strategies.filter((x) => x.label === r.label).length > 1;
    const buysWhen = el('span', { text: timings.find((t) => t.value === r.timing).label });
    const buys = el('select', { onchange: () => { r.timing = timings[buys.selectedIndex].value; buysWhen.textContent = timings[buys.selectedIndex].label; changed(at + 'timing'); } },
      timings.map((t) => el('option', { text: t.label, selected: t.value === r.timing })));

    const had = r.coins.slice();
    const coins = [...new Set([...(known.coins || []), ...had])];
    const pickCoins = (c, on) => {
      const picked = coins.filter((x) => (x === c ? on : r.coins.includes(x)));
      // Back to the same coins: also back to the API's order, so it doesn't count as a change.
      r.coins = picked.length === had.length && had.every((x) => picked.includes(x)) ? had.slice() : picked;
      changed(at + 'coins');
    };
    const chips = el('div', { class: 'ctl-chips' }, coins.map((c) => el('label', { class: 'ctl-chip' },
      el('input', {
        type: 'checkbox', value: c, checked: r.coins.includes(c),
        onchange: (e) => pickCoins(c, e.target.checked)
      }), el('span', { text: c }))));

    ui.rowStats[r.id] = el('div', { class: 'ctl-row-stats' });
    const open = p.open || (p.open = new Set());
    const sumText = el('span', { class: 'ctl-more-text' });
    const summarize = () => {
      const t = timings.find((x) => x.value === r.timing);
      sumText.textContent = [other() || plural(r.shares, 'share'), t ? t.label.replace(/^(\d+) s before the close$/, '$1 s left') : null,
        (isNum(r.min_price) ? cents(r.min_price) + '–' : 'up to ') + cents(r.max_price),
        isNum(r.max_bets_per_session) ? 'max ' + plural(r.max_bets_per_session, 'bet') : null,
        r.coins.length ? r.coins.join(' ') : 'no ' + (known.coins_label || 'coins').toLowerCase()].filter(Boolean).join(' · ');
    };
    card.addEventListener('input', summarize);
    card.addEventListener('change', summarize);
    const more = el('details', { class: 'ctl-more', open: open.has(r.id) },
      el('summary', {}, el('span', { class: 'ctl-more-label', text: 'Settings' }), sumText));
    more.addEventListener('toggle', () => { if (more.open) open.add(r.id); else open.delete(r.id); });
    summarize();
    fill(card,
      el('div', { 'data-field': at + 'mode' },
        el('div', { class: 'ctl-row-head' },
          el('div', { class: 'ctl-row-title' }, el('h3', { text: r.label }), twin ? buysWhen : null), onOff),
        el('p', { class: 'ctl-error', hidden: true })),
      ui.rowStats[r.id],
      more);
    more.append(
      known.description ? el('p', { class: 'ctl-muted ctl-desc', text: known.description }) : null,
      el('div', { class: 'ctl-details' },
        field(at + 'shares', 'Shares per bet', numberBox(at + 'shares', r.shares, lim.shares, (v) => { r.shares = v; delete r.usd; delete r.account_pct; }),
          { hint: other() ? 'Not used: it bets ' + other() + '. Type a number to use that instead.' : range(lim.shares) }),
        field(at + 'max_bets_per_session', 'Max bets per session', numberBox(at + 'max_bets_per_session', r.max_bets_per_session, lim.max_bets, (v) => { r.max_bets_per_session = v; }, { placeholder: 'No limit' })),
        field(at + 'timing', 'Buys', buys, { cls: 'ctl-half' }),
        field(at + 'min_price', 'Lowest price', numberBox(at + 'min_price', r.min_price, lim.price, (v) => { r.min_price = v; }, { inCents: true, placeholder: 'Any' })),
        field(at + 'max_price', 'Highest price', numberBox(at + 'max_price', r.max_price, lim.price, (v) => { r.max_price = v; }, { inCents: true }), { hint: range(lim.price, cents) }),
        field(at + 'coins', known.coins_label || 'Coins', chips, { cls: 'ctl-wide' })));
    look();
    return card;
  }
  function renderRowStats() {
    const p = panels[current], list = (p.data.status || {}).strategies || [];
    for (const [id, box] of Object.entries(ui.rowStats || {})) {
      const s = list.find((x) => x.id === id);
      if (!s) { box.textContent = ''; continue; }
      fill(box, numbers('real', s.real), numbers('paper', s.paper));
    }
  }

  // A settings section shown as one line of what is set; it opens on a tap and stays open across refreshes.
  function fold(p, key, title, content, summarize) {
    const open = p.open || (p.open = new Set()), text = el('span', { class: 'ctl-more-text' });
    const box = el('details', { class: 'ctl-section ctl-fold', open: open.has('fold:' + key) },
      el('summary', {}, el('h2', { text: title }), text), content);
    box.addEventListener('toggle', () => { if (box.open) open.add('fold:' + key); else open.delete('fold:' + key); });
    const update = () => { text.textContent = summarize(); };
    box.addEventListener('input', update);
    box.addEventListener('change', update);
    update();
    return box;
  }

  // 3. Session
  function sessionSection(p) {
    const s = p.draft.session || {}, lim = p.data.limits || {};
    const input = el('input', { type: 'datetime-local', value: toLocalInput(s.ends_at) });
    input.addEventListener('input', () => { s.ends_at = fromLocalInput(input.value); changed('session.ends_at'); });
    const wrap = el('div', { class: 'ctl-end' });
    const ends = toggle('End at a set time', s.ends_at !== null, (on) => {
      if (on) {                                             // start from this hour tomorrow
        const t = new Date(Date.now() + 86400000);
        t.setMinutes(0, 0, 0);
        s.ends_at = fromLocalInput(toLocalInput(t.toISOString()));
        input.value = toLocalInput(s.ends_at);
      } else s.ends_at = null;
      look();
      changed('session.ends_at');
    });
    const look = () => { endField.hidden = s.ends_at === null; };
    const endField = field('session.ends_at', 'Session end, your time', input);
    fill(wrap, ends, endField);
    look();
    const open = lim.max_open || {};
    return fold(p, 'session', 'Session',
      el('div', { class: 'ctl-card ctl-details' },
        field('session.max_bets', 'Max bets per session', numberBox('session.max_bets', s.max_bets, lim.max_bets, (v) => { s.max_bets = v; }, { placeholder: 'No limit' })),
        field('session.max_open', 'Open bets at once', numberBox('session.max_open', s.max_open, open, (v) => { s.max_open = v; }, { placeholder: open.optional ? 'No limit' : '' }), { hint: open.optional ? null : range(open) }),
        el('div', { class: 'ctl-wide' }, wrap)),
      () => [isNum(s.max_bets) ? 'max ' + plural(s.max_bets, 'bet') : 'no bet limit', isNum(s.max_open) ? count(s.max_open) + ' open at once' : null,
        s.ends_at ? 'ends ' + when(s.ends_at) : 'no end'].filter(Boolean).join(' · '));
  }

  // 4. Stop loss and take profit
  function stopsSection(p) {
    const s = p.draft.stops || {}, lim = p.data.limits || {}, daily = s.daily_loss || {};
    const line = (box, path, key, title, text, opts) => {
      if (!box) return null;
      const num = numberBox(path + '.value', box.value, lim[key], (v) => { box.value = v; }, opts);
      const input = num.matches('input') ? num : num.querySelector('input');
      const row = el('div', { class: 'ctl-stop', title: text });      // what it counts: on hover
      const look = () => { row.classList.toggle('is-off', !box.on); input.disabled = !box.on; };
      const f = field(path + '.value', title + ', value', num);
      f.querySelector('.ctl-label').classList.add('visually-hidden');
      fill(row,
        el('div', { class: 'ctl-stop-text' }, toggle(title, box.on, (on) => { box.on = on; look(); changed(path + '.value'); })),
        f);
      look();
      return row;
    };
    const perRow = daily.per === 'strategy';
    const set = [[s.pct_loss, '% loss', (v) => v + '%'], [s.losing_bets, 'losing bets', count], [s.amount_lost, 'amount lost', usd],
      [s.daily_loss, perRow ? 'daily loss per strategy' : 'daily loss', usd], [s.account_floor, 'floor', usd], [p.draft.take_profit, 'take profit', usd]];
    return fold(p, 'stops', 'Stop loss',
      el('div', { class: 'ctl-card ctl-stops' },
        line(s.pct_loss, 'stops.pct_loss', 'pct_loss', '% loss', 'of the account’s total when the session started', { unit: '%' }),
        line(s.losing_bets, 'stops.losing_bets', 'losing_bets', 'Losing bets', 'lost since the session started', {}),
        line(s.amount_lost, 'stops.amount_lost', 'amount_lost', 'Amount lost', 'down since the session started', { money: true }),
        line(s.daily_loss, 'stops.daily_loss', 'daily_loss', perRow ? 'Daily loss per strategy' : 'Daily loss',
          (perRow ? 'each strategy on its own, ' : '') + 'per calendar day, New York time', { money: true }),
        line(s.account_floor, 'stops.account_floor', 'account_floor', 'Account floor', 'stops when the account’s total falls to this', { money: true }),
        line(p.draft.take_profit, 'take_profit', 'take_profit', 'Take profit', 'stops when the session is up this much', { money: true })),
      () => set.filter(([b]) => b && b.on).map(([b, name, f]) => name + ' ' + f(b.value)).join(' · ') || 'none on');
  }

  // 5. Telegram: which messages to send. The API names them; nothing to switch means only its note.
  function telegramSection(p) {
    const t = p.data.telegram, on = p.draft.telegram || {};
    if (!t) return null;
    return fold(p, 'telegram', 'Telegram',
      el('div', { class: 'ctl-card ctl-stops', title: t.note || null },
        (t.options || []).map((o) => {
          const path = 'telegram.' + o.key, row = el('div', { class: 'ctl-stop ctl-note', 'data-field': path, title: o.description || null });
          const look = () => row.classList.toggle('is-off', !on[o.key]);
          fill(row,
            toggle(o.label, on[o.key], (v) => { on[o.key] = v; look(); changed(path); }),
            el('p', { class: 'ctl-error', hidden: true }));
          look();
          return row;
        })),
      () => (t.options || []).filter((o) => on[o.key]).map((o) => o.label).join(', ') || 'all off');
  }

  // ── Saving ──────────────────────────────────────────────────────
  async function save(g) {
    const p = panels[g], body = { version: p.version, settings: clone(p.draft) };
    const put = (check) => call(groupPath(g, '/settings') + (check ? '?check=1' : ''), { method: 'PUT', body, timeout: COMMAND_MS });
    const lock = (on) => { p.saving = on; if (g === current && ui.form) { ui.form.inert = on; ui.save.textContent = on ? 'Checking…' : 'Save'; updateSaveBar(); } };
    clearNotices();
    clearFieldErrors();
    lock(true);
    let plan;
    try { plan = await put(true); } catch (e) { if (me) { lock(false); saveFailed(p, e, false); } return; }
    if (!me) return;
    lock(false);
    if (!plan.changes || !plan.changes.length) {
      resetDraft(p);
      renderSettings();
      notice('ok', 'Nothing to save: the bots already use these settings.');
      return;
    }
    const a = await ask({
      title: 'Save these changes?', ok: 'Save', busy: 'Saving…', focus: 'cancel',
      body: [
        el('p', { class: 'ctl-muted', text: groupName(g) }),
        el('ul', { class: 'ctl-changes' }, plan.changes.map((c) => el('li', { text: localTimes(c) }))),
        ...(plan.warnings || []).map((w) => alsoLine(localTimes(w))),
        isNum(plan.at_risk) ? 'After this, up to ' + usd(plan.at_risk) + ' can be in bets at the same moment.' : null
      ],
      run: () => { epoch++; return put(false); }
    });
    if (!a.ok || wasSignedOut(a, 'Nothing was saved')) return;
    if (a.error) { saveFailed(p, a.error, true); await afterCommand(); return; }
    const r = a.result;
    if (!r.saved) notice('error', 'Nothing was saved.');
    else {
      p.base = JSON.stringify(p.draft);                     // no longer unsaved; the reload brings the server's own copy
      notice('ok', 'Saved. In use ' + (r.effective || 'now') + '.' +
        (r.also_changed && r.also_changed.length ? ' Also changed: ' + names(r.also_changed) + '.' : ''));
    }
    await afterCommand();
  }
  function saveFailed(p, e, wasSaving) {
    if (e.code === 'changed') { p.behind = true; updateSaveBar(); refresh(false); }
    const shown = e.field && showFieldError(e.field, e.message);
    notice('error', !e.status && wasSaving ? 'No answer from the bots’ server, so this may or may not be saved. Check the settings below.'
      : (shown ? 'Not saved. ' : '') + e.message);
  }

  // ── My bets: his own bets, a stop on each ──────────────────────
  // The 5-minute bot reads his bets every few seconds; a stop set here sells that bet once its side sells for the stop
  // or less. The rows are kept and updated in place, so a stop being typed is never wiped by the next refresh.
  function buildManual(p) {
    ui.form = ui.saveBar = ui.settings = null;
    ui.panel.className = 'ctl-panel is-manual';
    ui.status = el('section', { class: 'ctl-card ctl-status', 'aria-label': 'Status' });
    ui.manual = el('section', { class: 'ctl-section', 'aria-label': 'Your open bets' });
    ui.mlist = el('ul', { class: 'ctl-list ctl-mb-list' });
    ui.mhead = el('p', { class: 'ctl-muted ctl-small' });
    ui.mempty = el('p', { class: 'ctl-muted' });
    ui.mrows = new Map();
    ui.mkeys = '';
    ui.mturn = el('div', { class: 'ctl-mb-turn', hidden: true });
    ui.mturnKeys = null;
    ui.mswitch = new Map();
    fill(ui.manual, el('h2', { text: 'Your open bets' }), ui.mhead, ui.mempty, ui.mlist);
    ui.trade = el('section', { class: 'ctl-section ctl-tr', 'aria-label': 'Buy at your price', hidden: true });
    ui.mauto = el('section', { class: 'ctl-section ctl-ma', 'aria-label': 'Sold for you' });
    ui.mdef = el('div', { class: 'ctl-mb-turn', hidden: true });
    fill(ui.mauto, ui.mdef, ui.mturn);
    ui.tform = ui.defRows = null;
    ui.bets = el('section', { class: 'ctl-section' });
    ui.audit = el('section', { class: 'ctl-section' });
    fill(ui.panel, ui.status, ui.trade, ui.manual, ui.mauto, ui.bets, ui.audit);
    if (!p.data) {
      fill(ui.status, el('p', { class: 'ctl-muted', text: 'Loading…' }));
      return;
    }
    renderManualStatus();
    renderManual();
    renderBets();
    renderAudit();
  }
  function applyManual(g, d) {
    const p = panels[g], first = !p.data;
    p.data = d;
    p.loadedAt = Date.now();
    if (g !== current) return;
    if (first || !ui.manual) buildManual(p);
    else { renderManualStatus(); renderManual(); }
  }
  function renderManualStatus() {
    const p = panels[current], d = p.data, st = d.status || {}, s = stateOf(st.state), halt = st.halt;
    const focusKey = ui.status.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const shared = !!(halt && (halt.applies_to || []).length > 1);
    ui.age = el('span', {});
    ui.countdown = el('strong', {});             // tick() writes it; My bets has no next decision
    ui.old = el('p', { class: 'ctl-old', role: 'status', hidden: true });
    ui.badge = el('span', { class: 'ctl-badge ctl-is-' + s.cls, text: s.word === 'Running' ? 'Watching' : s.word });
    const btn = (key, text, cls, onclick) => el('button', { class: 'btn ' + cls, type: 'button', 'data-key': key, text, onclick });
    const armed = openBets(d).filter((r) => r.stop && ['watching', 'partly sold', 'off'].includes(r.stop.state)).length;
    fill(ui.status,
      el('h2', { class: 'visually-hidden', text: 'Status of the sales on your bets' }),
      ui.old,
      el('div', { class: 'ctl-state' }, ui.badge, halt && halt.since ? el('span', { class: 'ctl-muted', text: 'since ' + when(halt.since) }) : null),
      halt && halt.reason ? el('p', { class: 'ctl-reason' + (halt.kind === 'error' ? ' ctl-reason-error' : ''), text: halt.reason[0].toUpperCase() + halt.reason.slice(1) }) : null,
      shared ? el('p', { class: 'ctl-warn', text: 'Every Polymarket bot is stopped, so none of your bets is sold for you. Resume them on a Polymarket bots tab (or Turn all on) and your bets are watched again.' }) : null,
      st.note ? el('p', { class: st.state === 'offline' ? 'ctl-warn' : 'ctl-muted', text: st.note[0].toUpperCase() + st.note.slice(1) + (/[.!?]$/.test(st.note) ? '' : '.') }) : null,
      el('dl', { class: 'ctl-facts' },
        fact('Account total', el('strong', { class: 'ctl-big', text: usd(st.account_total) })),
        fact('Your open bets', el('strong', { class: 'ctl-big', text: count(st.open_bets) })),
        fact(d.trades ? 'With a price or stop' : 'With a stop', el('strong', { class: 'ctl-big', text: count(armed) }))),
      el('p', { class: 'ctl-muted ctl-small', text: (d.trades ? 'Sell at: never for less than your price. ' : '') + 'A stop sells at the best bids, down to ' + cents(isNum(d.slip_px) ? d.slip_px : 0.1) + ' under it.' }),
      d.trades && !d.trades.live && st.state === 'running' ? el('p', { class: 'ctl-warn', text: 'The live prices are not connected, so prices are checked once a second.' }) : null,
      el('div', { class: 'ctl-actions' },
        st.state === 'halted' ? (shared ? null : btn('resume', 'Sell for me again', 'btn-primary', () => resumeGroup(current)))
          : btn('stop', 'Stop selling for me', 'ctl-btn-red', () => stopGroup(current))));
    if (focusKey) { const b = ui.status.querySelector('[data-key="' + focusKey + '"]'); if (b) b.focus({ preventScroll: true }); }
    tick();
  }
  // A bet that is over or sold is gone from the list, so it is never mistaken for an open one. The bot stops listing it
  // too; this hides it the second its window ends, without waiting.
  const openBets = (d) => (d.positions || []).filter((r) => !r.end || Date.parse(r.end) > Date.now());
  function leftText(iso) {
    if (!iso) return null;
    const s = Math.round((Date.parse(iso) - Date.now()) / 1000);
    if (s <= 0) return 'ended';
    return (s >= 3600 ? Math.floor(s / 3600) + ' h ' + Math.floor(s / 60) % 60 + ' min' : Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')) + ' left';
  }
  // Sales the bot makes for him by itself: the title, the text and the switches all come from the API.
  function renderTurn(d) {
    const t = d.turn;
    ui.mturn.hidden = !t;
    if (!t) return;
    const keys = t.switches.map((s) => s.key).join(' ');
    if (ui.mturnKeys !== keys) {                 // once: a switch being pressed must not be drawn anew under his finger
      ui.mturnKeys = keys;
      ui.mswitch.clear();
      fill(ui.mturn, el('h2', { text: t.title }), el('p', { class: 'ctl-muted', text: t.text }),
        el('div', { class: 'ctl-mb-switches' }, t.switches.map((s) => {
          const label = toggle(s.label, s.on, (on) => setTurn(s.key, on));
          ui.mswitch.set(s.key, label.querySelector('input'));
          return label;
        })));
    }
    for (const s of t.switches) { const input = ui.mswitch.get(s.key); if (!input.disabled) input.checked = s.on; }
  }
  async function setTurn(key, on) {
    const input = ui.mswitch.get(key), had = document.activeElement === input;
    input.disabled = true;
    try {
      const r = await call('/api/v1/manual/turn', { method: 'POST', body: { key, on }, timeout: COMMAND_MS });
      const g = Object.keys(panels).find((k) => isManual(k)), d = g && panels[g].data;
      const s = d && d.turn && d.turn.switches.find((x) => x.key === key);
      if (s) s.on = r.on;                        // until the next refresh brings it
      input.checked = r.on;
      notice('ok', r.message ? r.message[0].toUpperCase() + r.message.slice(1) + '.' : 'Done.');
    } catch (e) {
      input.checked = !on;
      if (e.status !== 401) notice('error', (e.status ? e.message : NO_ANSWER) + (e.status ? ' Nothing was changed.' : ''));
    } finally {
      input.disabled = false;
      if (had) input.focus({ preventScroll: true });
    }
    if (me) afterCommand();
  }
  // What a bet is sold at, in words, and what became of it.
  function stopText(r, d) {
    const x = r.stop;
    if (r.selling) return 'Selling now…';
    if (!x) return '';
    const n = isNum(x.sold) ? count(x.sold) : '';
    const set = [isNum(x.target_px) ? 'Sells at ' + cents(x.target_px) : null, isNum(x.stop_px) ? (isNum(x.target_px) ? 'stop ' : 'Stop at ') + cents(x.stop_px) : null].filter(Boolean).join(' · ')
      + (x.src === 'default' ? ' (your default)' : x.src === 'plan' ? ' (set with your buy)' : '');
    switch (x.state) {
      case 'watching': return set + (x.tries ? ' · no buyer yet, trying again' : '');
      case 'partly sold': return set + ' · ' + n + ' sold at ' + cents(x.px) + ', trying again for the rest';
      case 'sold': return 'Sold ' + n + ' at ' + cents(x.px) + (x.why === 'target' ? ' at your price' : ' at your stop');
      case 'gone': return set + ' · no longer held';
      case 'ended': return set + ' · too late to sell';
      case 'off': return set + ' · paused: ' + (d.blocked || 'switched off');
      default: return set + ' · ' + x.state;
    }
  }
  const upper = (t) => (t ? t[0].toUpperCase() + t.slice(1) : '');
  // Asks the bots for one thing and says how it went. true: done.
  async function tell(path, body, busy) {
    busy.forEach((b) => { b.disabled = true; });
    try {
      const r = await call('/api/v1/manual/' + path, { method: 'POST', body, timeout: COMMAND_MS });
      notice('ok', r.message ? upper(r.message) + '.' : 'Done.');
      return true;
    } catch (e) {
      if (e.status !== 401) notice('error', (e.status ? e.message : NO_ANSWER) + (e.status ? ' Nothing was changed.' : ''));
      return false;
    } finally {
      busy.forEach((b) => { b.disabled = false; });
      if (me) afterCommand();
    }
  }
  // A button that acts on the second press: the first one says what the second will do.
  function twice(btn, again, run) {
    const text = btn.textContent;
    let timer = null;
    const back = () => { clearTimeout(timer); timer = null; btn.textContent = text; btn.classList.remove('is-armed'); };
    btn.addEventListener('click', () => {
      if (timer) { back(); run(); return; }
      const words = again();
      if (!words) return;
      btn.textContent = words;
      btn.classList.add('is-armed');
      timer = setTimeout(back, 5000);
    });
    return back;
  }
  // A box for whole cents (or shares). '' = none; NaN = not understood.
  function wholeBox(label, unit, props) {
    const input = el('input', { type: 'number', min: '1', max: unit === '¢' ? '99' : '10000', step: '1', inputmode: 'numeric', autocomplete: 'off', 'aria-label': label, ...props });
    input.addEventListener('wheel', () => input.blur(), { passive: true });
    return { input, node: el('label', { class: 'ctl-tr-box' }, el('span', { class: 'ctl-tr-name', text: label }),
      el('span', { class: 'ctl-unit' }, input, unit ? el('span', { 'aria-hidden': 'true', text: unit }) : null)) };
  }
  const readBox = (box) => (box.input.validity.badInput ? NaN : box.input.value.trim() === '' ? null : Number(box.input.value));
  const okCents = (n) => n === null || (Number.isInteger(n) && n >= 1 && n <= 99);

  function manualRow(key) {
    const row = { dirty: false };
    row.title = el('strong', {});
    row.pnl = el('strong', {});
    row.sub = el('div', { class: 'ctl-li-sub' });
    row.up = wholeBox('Sell at', '¢');
    row.down = wholeBox('Stop loss', '¢');
    row.input = row.down.input;                  // the older bots know only the stop
    const save = async () => {
      if (!row.trades) return setStop(row, key, row.input.value);
      const up = readBox(row.up), down = readBox(row.down);
      if (!okCents(up) || !okCents(down)) return notice('error', 'A price is a whole number of cents, 1 to 99, or empty for none.');
      if (await tell('exits', { key, sell_cents: up, stop_cents: down }, [row.set, row.now])) row.dirty = false;
    };
    for (const box of [row.up, row.down]) {
      box.input.addEventListener('input', () => { row.dirty = true; row.set.hidden = false; });
      box.input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
    }
    row.set = el('button', { class: 'btn btn-primary', type: 'button', text: 'Save', onclick: save });
    row.remove = el('button', { class: 'ctl-link', type: 'button', text: 'Remove stop', onclick: () => setStop(row, key, null) });
    row.now = el('button', { class: 'btn btn-outline ctl-tr-now', type: 'button', text: 'Sell now' });
    twice(row.now, () => 'Tap again to sell' + (isNum(row.bid) ? ' at about ' + cents(row.bid) : ''), () => tell('sell', { key }, [row.now]));
    row.state = el('p', { class: 'ctl-hint' });
    row.turn = el('p', { class: 'ctl-hint' });
    row.li = el('li', { class: 'ctl-mb' },
      el('div', { class: 'ctl-li-main' }, row.title, el('span', { class: 'ctl-li-end' }, row.pnl)),
      row.sub,
      el('div', { class: 'ctl-mb-stop' }, row.up.node, row.down.node, row.set, row.remove, row.now),
      row.state, row.turn);
    return row;
  }
  function renderManual() {
    const p = panels[current], d = p.data;
    if (!ui.manual || !d) return;
    renderTurn(d);
    renderTrade(d);
    renderDefaults(d);
    const rows = openBets(d);
    ui.mhead.textContent = d.read_at ? 'Updated ' + ago(Date.now() - Date.parse(d.read_at)) : '';
    ui.mempty.textContent = rows.length ? '' : 'No bets of yours are open now.';
    ui.mempty.hidden = !!rows.length;
    const keys = rows.map((r) => r.key);
    for (const r of rows) {
      const row = ui.mrows.get(r.key) || manualRow(r.key), x = r.stop || {}, on = ['watching', 'partly sold', 'off'].includes(x.state);
      ui.mrows.set(r.key, row);
      row.trades = d.trades;
      row.bid = r.bid;
      row.title.textContent = r.label || r.key;
      row.pnl.textContent = isNum(r.pnl_now) ? gain(r.pnl_now) + ' now' : DASH;
      row.pnl.className = signClass(r.pnl_now);
      fill(row.sub,
        el('span', { text: count(r.contracts) + ' at ' + cents(isNum(r.paid_px) ? r.paid_px : r.avg_px) }),
        el('span', { text: 'now ' + cents(r.bid) }),
        r.end ? el('span', { text: leftText(r.end) }) : null,
        r.title && r.title !== r.label && !r.coin ? el('span', { text: r.title }) : null);
      row.state.textContent = stopText(r, d);
      row.state.hidden = !row.state.textContent;
      row.turn.textContent = r.turn_text || '';
      row.turn.hidden = !r.turn_text;
      row.li.classList.toggle('has-stop', ['watching', 'partly sold'].includes(x.state));
      row.up.node.hidden = row.now.hidden = !d.trades;
      row.remove.hidden = !!d.trades || !r.stop_set;
      // the boxes show what is set now, except while he is typing in them
      if (d.trades && !row.dirty && !row.li.contains(document.activeElement)) {
        row.up.input.value = on && isNum(x.target_px) ? String(Math.round(x.target_px * 100)) : '';
        row.down.input.value = on && isNum(x.stop_px) ? String(Math.round(x.stop_px * 100)) : '';
      }
      row.set.hidden = !!d.trades && !row.dirty;
      row.set.textContent = d.trades ? 'Save' : r.stop_set ? 'Change stop' : 'Set stop';
    }
    for (const k of [...ui.mrows.keys()]) if (!keys.includes(k)) ui.mrows.delete(k);
    const joined = keys.join('\n');
    if (joined !== ui.mkeys) {                   // only when bets came or went: moving rows would lose the typing focus
      ui.mkeys = joined;
      fill(ui.mlist, keys.map((k) => ui.mrows.get(k).li));
    }
  }

  // His defaults: what every bet he makes from now on is sold at, one line for each length.
  function renderDefaults(d) {
    const t = d.trades;
    ui.mdef.hidden = !t;
    if (!t) return;
    if (!ui.defRows) {
      const save = el('button', { class: 'btn btn-primary', type: 'button', text: 'Save', hidden: true });
      ui.defRows = t.defaults.map((x) => {
        const up = wholeBox('Sell at +', '¢'), down = wholeBox('Stop at −', '¢'), row = { key: x.key, up, down, dirty: false };
        for (const b of [up, down]) b.input.addEventListener('input', () => { row.dirty = true; save.hidden = false; });
        row.node = el('fieldset', { class: 'ctl-tr-def' }, el('legend', { text: x.label }), up.node, down.node);
        return row;
      });
      save.addEventListener('click', async () => {
        const body = {};
        for (const r of ui.defRows.filter((r) => r.dirty)) {
          const up = readBox(r.up), down = readBox(r.down);
          if (![up, down].every((n) => n === null || (Number.isInteger(n) && n >= 1 && n <= 98))) return notice('error', 'Whole cents, 1 to 98, or empty for none.');
          body[r.key] = { up, down };
        }
        if (await tell('defaults', body, [save])) { ui.defRows.forEach((r) => { r.dirty = false; }); save.hidden = true; }
      });
      fill(ui.mdef, el('h2', { text: 'Every bet you make yourself' }),
        el('p', { class: 'ctl-muted', text: 'Set once, and every bet you make from now on, in the app too, is sold at these prices by itself: so many cents over or under what you paid. Empty means off. You can change each bet afterwards.' }),
        ui.defRows.map((r) => r.node), el('div', { class: 'ctl-actions' }, save));
    }
    for (const x of t.defaults) {
      const r = ui.defRows.find((y) => y.key === x.key);
      if (!r || r.dirty || r.node.contains(document.activeElement)) continue;
      r.up.input.value = isNum(x.up) ? String(x.up) : '';
      r.down.input.value = isNum(x.down) ? String(x.down) : '';
    }
  }

  // ── A new bet at his prices: buy at, sell at, stop, shares ─────
  // The form is drawn once and updated in place. The market's prices come from the API while the form is on the screen.
  function remembered() {
    try { return JSON.parse(localStorage.getItem(TRADE_KEY)) || {}; } catch (e) { return {}; }
  }
  function remember(v) {
    try { localStorage.setItem(TRADE_KEY, JSON.stringify({ ...remembered(), ...v })); } catch (e) { /* private window */ }
  }
  function renderTrade(d) {
    const t = d.trades;
    ui.trade.hidden = !t;
    if (!t) { ui.tform = null; return; }
    const f = ui.tform || buildTrade();
    f.max = t;
    const shown = new Set(t.plans.map((p) => p.id));
    for (const [id, row] of f.plans) if (!shown.has(id)) { row.li.remove(); f.plans.delete(id); }
    for (const p of [...t.plans].reverse()) {
      let row = f.plans.get(p.id);
      if (!row) {
        row = { title: el('strong', {}), end: el('span', { class: 'ctl-li-end' }), sub: el('div', { class: 'ctl-li-sub' }) };
        row.cancel = el('button', { class: 'ctl-link', type: 'button', text: 'Take it back', onclick: () => tell('plan/cancel', { id: p.id }, [row.cancel]) });
        row.li = el('li', {}, el('div', { class: 'ctl-li-main' }, row.title, row.end), row.sub, row.cancel);
        f.plans.set(p.id, row);
        f.list.prepend(row.li);
      }
      const waits = p.state === 'waiting' || p.state === 'buying', made = isNum(p.out_px) && isNum(p.avg_px) ? p.sold * (p.out_px - p.avg_px) : null;
      row.title.textContent = p.label;
      row.end.textContent = waits ? (isNum(p.ask) ? 'now ' + cents(p.ask) : '') : p.state === 'sold' ? gain(made) : '';
      row.end.className = 'ctl-li-end ' + (waits ? '' : signClass(made));
      const then = [isNum(p.target_px) ? 'sell at ' + cents(p.target_px) : null, isNum(p.stop_px) ? 'stop ' + cents(p.stop_px) : null].filter(Boolean).join(', ');
      const got = p.got ? count(p.got) + ' at ' + cents(p.avg_px) : '';
      row.sub.textContent = {
        waiting: 'Waiting to buy ' + count(p.qty) + ' at ' + cents(p.buy_px) + (p.how === 'climb' ? ' once it climbs there' : ' or lower') + (p.got ? ' (' + got + ' so far)' : '') + (then ? ' · then ' + then : ''),
        buying: 'Buying now…', unclear: upper(p.note || 'checking whether it bought'),
        bought: 'Bought ' + got + (then ? ' · ' + then : ' · runs to its end'),
        sold: 'Bought ' + got + ', sold at ' + cents(p.out_px) + (p.why === 'stop' ? ' at your stop' : p.why === 'target' ? ' at your price' : ''),
        ended: 'Bought ' + got + ' · ' + (p.note || 'over'), cancelled: 'Taken back, nothing bought', 'not bought': 'Your price never came, nothing bought',
        failed: 'Not bought: ' + (p.note || 'refused')
      }[p.state] || p.state;
      row.cancel.hidden = p.state !== 'waiting';
      row.li.classList.toggle('is-paper', !waits && p.state !== 'bought' && p.state !== 'unclear');
    }
    f.listTitle.hidden = !t.plans.length;
    f.look();
  }
  function buildTrade() {
    const mem = remembered();
    const f = ui.tform = { plans: new Map(), windows: [], market: null, quote: null, side: null, coin: mem.coin || 'BTC', length: mem.length || '5m', next: false, other: null, asked: 0, buyTouched: false };
    const pick = (name, options, value, set, cls) => el('div', { class: cls || 'ctl-chips', role: 'radiogroup', 'aria-label': name }, options.map(([v, text]) =>
      el('label', { class: 'ctl-chip' }, el('input', { type: 'radio', name: 'tr-' + name, checked: v === value, onchange: () => set(v) }), el('span', { text }))));
    f.shares = wholeBox('Shares', '', { value: mem.shares ? String(mem.shares) : '' });
    f.buy = wholeBox('Buy at', '¢');
    f.up = wholeBox('Sell at', '¢');
    f.down = wholeBox('Stop loss', '¢');
    f.climb = el('input', { type: 'checkbox', role: 'switch', onchange: () => f.look() });
    f.climbText = el('span', { class: 'ctl-switch-label' });
    f.climbBox = el('label', { class: 'ctl-switch', hidden: true }, f.climb, el('span', { class: 'ctl-track', 'aria-hidden': 'true' }), f.climbText);
    f.sides = el('div', { class: 'ctl-tr-sides', role: 'radiogroup', 'aria-label': 'Side' });
    f.when = el('p', { class: 'ctl-muted ctl-small' });
    f.sum = el('p', { class: 'ctl-hint', role: 'status' });
    f.find = el('input', { type: 'search', autocomplete: 'off', placeholder: 'Team, question or link', 'aria-label': 'Find a market' });
    f.found = el('ul', { class: 'ctl-list ctl-tr-found' });
    f.otherBox = el('div', { class: 'ctl-tr-other', hidden: true }, f.find, f.found);
    f.crypto = el('div', { class: 'ctl-tr-crypto' });
    f.go = el('button', { class: 'btn btn-primary ctl-tr-go', type: 'button', text: 'Start' });
    f.list = el('ul', { class: 'ctl-list ctl-tr-plans' });
    f.listTitle = el('h3', { text: 'Your buys', hidden: true });
    const choose = () => {                       // the window of the chosen coin and length, or the market he found
      const m = f.length === 'other' ? f.other : f.windows.find((w) => w.coin === f.coin && w.length === f.length && w.next === f.next);
      const slug = m ? m.slug : null;
      if (slug !== (f.market && f.market.slug)) { f.market = m || null; f.quote = null; f.side = null; f.buyTouched = false; f.buy.input.value = f.up.input.value = f.down.input.value = ''; drawSides(); f.ask(true); }
      f.crypto.hidden = f.length === 'other';
      f.otherBox.hidden = f.length !== 'other';
      f.look();
    };
    const drawSides = () => fill(f.sides, (f.quote ? f.quote.sides : []).map((s) => el('label', { class: 'ctl-chip ctl-tr-side' },
      el('input', { type: 'radio', name: 'tr-side', checked: f.side === s.side, onchange: () => { f.side = s.side; f.preset(); f.look(); } }),
      el('span', {}, el('strong', { text: s.name }), el('em', { text: cents(s.ask) })))));
    f.preset = () => {                           // once a side is chosen: buy at what it costs now, and his last distances
      const s = f.quote && f.quote.sides.find((x) => x.side === f.side), m = remembered();
      if (!s || !isNum(s.ask) || f.buyTouched) return;
      const at = Math.min(99, Math.ceil(s.ask * 100 - 1e-6)), put = (box, n) => { box.input.value = n >= 1 && n <= 99 ? String(n) : ''; };
      put(f.buy, at);
      put(f.up, m.up ? at + m.up : 0);
      put(f.down, m.down ? at - m.down : 0);
    };
    f.buy.input.addEventListener('input', () => { f.buyTouched = true; });
    for (const b of [f.shares, f.buy, f.up, f.down]) b.input.addEventListener('input', () => f.look());
    f.ask = async (now) => {
      if (!f.market || document.hidden || !ui.trade || !ui.trade.isConnected || (!now && Date.now() - f.asked < QUOTE_MS)) return;
      f.asked = Date.now();
      const slug = f.market.slug;
      try {
        const q = await call('/api/v1/manual/quote?slug=' + encodeURIComponent(slug));
        if (!f.market || f.market.slug !== slug) return;
        const names = JSON.stringify(q.sides.map((s) => s.name)), had = f.quote && JSON.stringify(f.quote.sides.map((s) => s.name));
        f.quote = q;
        if (names !== had) drawSides();          // a side under his finger is never drawn anew: only its price changes
        else [...f.sides.querySelectorAll('em')].forEach((e, i) => { e.textContent = cents(q.sides[i].ask); });
        f.look();
      } catch (e) { if (e.status === 404) { f.quote = null; f.look(); } }
    };
    f.load = async () => {
      try { f.windows = (await call('/api/v1/manual/markets')).windows; choose(); } catch (e) { /* the next round asks again */ }
    };
    let typing = null;
    f.find.addEventListener('input', () => {
      clearTimeout(typing);
      typing = setTimeout(async () => {
        const q = f.find.value.trim();
        if (q.length < 2) return fill(f.found);
        try {
          const r = await call('/api/v1/manual/find?q=' + encodeURIComponent(q));
          if (f.find.value.trim() !== q) return;
          fill(f.found, r.markets.length ? r.markets.map((m) => el('li', {}, el('button', { class: 'ctl-link ctl-tr-hit', type: 'button', onclick: () => {
            f.other = m; f.find.value = m.what || m.event; fill(f.found); choose();
          } }, el('strong', { text: m.what || m.event }), el('span', { class: 'ctl-muted', text: [m.what ? m.event : null, m.start ? when(m.start) : null].filter(Boolean).join(' · ') }))))
            : el('li', { class: 'ctl-muted', text: 'Nothing found.' }));
        } catch (e) { fill(f.found, el('li', { class: 'ctl-muted', text: e.message || 'No answer.' })); }
      }, 350);
    });
    f.read = () => {                             // {body} or {why}: what is still missing
      const s = f.quote && f.quote.sides.find((x) => x.side === f.side);
      const [n, buy, up, down] = [f.shares, f.buy, f.up, f.down].map(readBox);
      if (!f.market) return { why: f.length === 'other' ? 'Find a market first.' : '' };
      if (!s) return { why: f.quote ? 'Choose a side.' : 'Waiting for the prices…' };
      if (!Number.isInteger(n) || n < 1) return { why: 'How many shares?' };
      if (!Number.isInteger(buy) || buy < 1 || buy > 99) return { why: 'Buy at: 1 to 99 cents.' };
      if (!okCents(up) || !okCents(down)) return { why: 'Prices are whole cents, 1 to 99, or empty for none.' };
      if (up !== null && up <= buy) return { why: 'Sell at must be more than Buy at.' };
      if (down !== null && down >= buy) return { why: 'The stop must be less than Buy at.' };
      const now = isNum(s.ask) ? Math.round(s.ask * 10000) / 100 : null, over = now !== null && now < buy - 1e-9, climb = over && f.climb.checked;
      return { s, n, buy, up, down, now, over, climb, body: { slug: f.market.slug, side: f.side, shares: n, buy_cents: buy, how: climb ? 'climb' : 'under', sell_cents: up, stop_cents: down } };
    };
    f.look = () => {
      const x = f.read(), end = f.quote && f.quote.end, m = f.market;
      f.when.textContent = !m ? '' : m.start && Date.parse(m.start) > Date.now() ? (m.length ? 'Starts ' : '') + when(m.start) + (m.length ? ' · not open yet, it waits for it' : '') : end ? leftText(end) : '';
      const buy = readBox(f.buy), s = f.quote && f.quote.sides.find((y) => y.side === f.side);
      f.climbBox.hidden = !(s && isNum(s.ask) && Number.isInteger(buy) && buy > s.ask * 100 + 1e-6);
      f.climbText.textContent = 'Wait until it climbs to ' + buy + '¢';
      if (x.why !== undefined) f.sum.textContent = x.why;
      else {
        const at = x.climb || x.now === null || !x.over ? x.buy : x.now, lines = [];
        lines.push(x.climb ? 'Buys once it has climbed to ' + x.buy + '¢' : x.now !== null && x.now <= x.buy + 1e-9 ? 'Buys right away: it costs ' + x.now + '¢ now' : 'Buys as soon as it costs ' + x.buy + '¢ or less');
        lines.push('up to ' + usd(x.n * Math.min(99, x.climb ? x.buy + 2 : x.buy) / 100));
        if (x.up !== null) lines.push(gain(x.n * (x.up - at) / 100) + ' at your price');
        if (x.down !== null) lines.push(gain(x.n * (x.down - at) / 100) + ' at your stop');
        f.sum.textContent = lines.join(' · ') + ' (before fees)';
      }
      f.go.disabled = x.why !== undefined;
    };
    f.disarm = twice(f.go, () => { const x = f.read(); return x.body ? 'Tap again: ' + count(x.n) + ' ' + x.s.name + ' at ' + x.buy + '¢' : null; }, async () => {
      const x = f.read();
      if (!x.body) return;
      if (await tell('plan', x.body, [f.go])) {
        remember({ shares: x.n, coin: f.coin, length: f.length, up: x.up === null ? null : x.up - x.buy, down: x.down === null ? null : x.buy - x.down });
        f.side = null; f.buyTouched = false; f.climb.checked = false;
        f.buy.input.value = f.up.input.value = f.down.input.value = '';
        drawSides();
      }
      f.look();
    });
    fill(f.crypto, pick('coin', [['BTC', 'BTC'], ['ETH', 'ETH'], ['SOL', 'SOL'], ['XRP', 'XRP']], f.coin, (v) => { f.coin = v; choose(); }),
      pick('window', [[false, 'This one'], [true, 'The next one']], f.next, (v) => { f.next = v; choose(); }));
    fill(ui.trade, el('div', { class: 'ctl-card' }, el('h2', { text: 'Buy and sell at your prices' }),
      pick('length', [['5m', '5 min'], ['15m', '15 min'], ['1h', '1 hour'], ['other', 'Other']], f.length, (v) => { f.length = v; choose(); }),
      f.crypto, f.otherBox, f.sides, f.when,
      el('div', { class: 'ctl-tr-boxes' }, f.shares.node, f.buy.node, f.up.node, f.down.node), f.climbBox, f.sum, f.go),
      f.listTitle, f.list);
    f.look();
    f.load();
    return f;
  }
  // Each second (tick): the window that has begun, and fresh prices.
  function tradeTick() {
    const f = ui.tform;
    if (!f || !ui.trade || ui.trade.hidden) return;
    const w = f.windows.find((x) => x.coin === f.coin && x.length === f.length && x.next === f.next);
    if (f.length !== 'other' && (!w || Date.now() >= Date.parse(f.next ? w.start : w.end)) && Date.now() - (f.loaded || 0) > 2000) { f.loaded = Date.now(); f.load(); }
    f.ask(false);
  }

  // ── 6. Recent bets, 7. Changes ──────────────────────────────────
  // A list that starts short, with a button for the rest.
  // `folded`: closed until clicked, its title line saying what is inside; it stays open across refreshes.
  function longList(box, title, items, short, error, empty, draw, folded) {
    const all = box.dataset.all === '1';
    const was = box.contains(document.activeElement) ? document.activeElement : null;
    const more = items && items.length > short ? el('button', {
      class: 'ctl-link', type: 'button', text: all ? 'Show fewer' : 'Show all ' + items.length,
      onclick: () => { box.dataset.all = all ? '' : '1'; longList(box, title, items, short, error, empty, draw, folded); }
    }) : null;
    const body = [!items ? el('p', { class: 'ctl-muted', text: error || 'Loading…' })
      : !items.length ? el('p', { class: 'ctl-muted', text: empty })
        : el('ul', { class: 'ctl-list' }, (all ? items : items.slice(0, short)).map(draw)), more];
    if (!folded) {
      fill(box, el('h2', { text: title }), body);
      if (was && more) more.focus({ preventScroll: true });
      return;
    }
    const head = el('summary', {}, el('h2', { text: title }), el('span', { class: 'ctl-more-text', text: items ? folded(items) : '' }));
    const fold = el('details', { class: 'ctl-fold', open: box.dataset.open === '1' }, head, el('div', { class: 'ctl-fold-body' }, body));
    fold.addEventListener('toggle', () => { box.dataset.open = fold.open ? '1' : ''; });
    fill(box, fold);
    if (was) (was.matches('summary') || !more ? head : more).focus({ preventScroll: true });
  }
  const latest = (items) => items.length ? 'latest ' + when(items[0].time) : 'none yet';
  const STATUS_WORDS = { unfilled: 'Not filled', skipped: 'Skipped', filled: 'Filled', partial: 'Partly filled' };
  const RESULT_WORDS = { won: 'Won', lost: 'Lost', open: 'Open' };
  function renderBets() {
    const p = panels[current], mine = isManual(current);
    const words = mine ? { filled: 'Sold', unfilled: 'No buyer' } : {};
    const bought = p.bets && (mine ? p.bets : p.bets.filter((b) => b.status === 'filled' || b.status === 'partial'));
    longList(ui.bets, mine ? 'Bets sold for you' : 'Recent bets', bought, 8, p.betsError, mine ? 'None yet.' : 'No bets yet.', (b) => el('li', { class: b.mode === 'paper' ? 'is-paper' : '' },
      el('div', { class: 'ctl-li-main' },
        el('span', {}, el('strong', { text: [b.coin, b.side].filter(Boolean).join(' ') || DASH }),
          ' ' + (b.shares ? count(b.shares) + ' at ' : 'at ') + cents(b.price)),
        el('span', { class: 'ctl-li-end' },
          words[b.status] || RESULT_WORDS[b.result] || STATUS_WORDS[b.status] || String(b.status || DASH),
          isNum(b.pnl) ? el('strong', { class: signClass(b.pnl), text: ' ' + gain(b.pnl) }) : null)),
      el('div', { class: 'ctl-li-sub' },
        el('span', { text: when(b.time) }), b.strategy_label ? el('span', { text: b.strategy_label }) : null,
        mine ? null : modeTag(b.mode === 'paper' ? 'paper' : 'real'),
        mine && b.note ? el('span', { text: b.note }) : null)), mine ? latest : null);
  }
  function renderAudit() {
    const p = panels[current];
    longList(ui.audit, 'Changes', p.audit, 5, p.auditError, 'No changes yet.', (c) => el('li', { title: c.user || null },
      el('p', { text: c.what ? localTimes(c.what) : DASH }),
      el('div', { class: 'ctl-li-sub' }, el('span', { text: when(c.time) }))), latest);
  }

  start();
})();
