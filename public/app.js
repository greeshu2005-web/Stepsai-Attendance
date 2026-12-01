(() => {
  'use strict';

  // ------------------------------------------------------------ constants
  const LABELS = { present: 'Present', wfh: 'Work from home', leave: 'On leave' };
  const SHORT = { present: 'Present', wfh: 'WFH', leave: 'Leave' };
  const HINT = { present: 'Working from the office', wfh: 'Working remotely', leave: 'Out of office' };
  const ORDER = ['present', 'wfh', 'leave'];

  const state = {
    config: null,
    me: null,
    today: '',
    month: '',
    selected: '',
    records: {},
    team: { date: '', month: '' },
  };

  // -------------------------------------------------------------- helpers
  const $ = (sel, root = document) => root.querySelector(sel);

  // Builds DOM safely: all text goes through text nodes, never innerHTML.
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (k in node) node[k] = v;
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  const pad = (n) => String(n).padStart(2, '0');
  const parse = (s) => {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d));
  };
  const fmtLong = (s) =>
    parse(s).toLocaleDateString('en-IN', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
    });
  const fmtShort = (s) =>
    parse(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const fmtMonth = (m) =>
    parse(`${m}-01`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const monthOf = (s) => s.slice(0, 7);
  const shiftMonth = (m, delta) => {
    const [y, mo] = m.split('-').map(Number);
    const d = new Date(Date.UTC(y, mo - 1 + delta, 1));
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  };

  let toastTimer;
  function toast(msg, isError = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = `toast show${isError ? ' error' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = 'toast'; }, 3400);
  }

  async function api(path, { method = 'GET', body } = {}) {
    const headers = {};
    let payload;
    if (method !== 'GET' && method !== 'DELETE') {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body ?? {});
    }
    const res = await fetch(path, { method, headers, body: payload, credentials: 'same-origin' });
    let data = null;
    if ((res.headers.get('content-type') || '').includes('application/json')) {
      data = await res.json();
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status})`);
      err.status = res.status;
      if (res.status === 401 && state.me) {
        state.me = null;
        showAuth();
        toast('Your session expired. Please sign in again.', true);
      }
      throw err;
    }
    return data;
  }

  const badge = (status) =>
    el('span', { class: `badge ${status || 'none'}` }, status ? LABELS[status] : 'Not marked');

  // ----------------------------------------------------------------- auth
  let authMode = 'login';

  function setAuthMode(mode) {
    authMode = mode;
    const login = mode === 'login';
    const canRegister = state.config && state.config.allowRegistration;
    $('#auth-title').textContent = login ? 'Welcome back' : 'Create your account';
    $('#auth-sub').textContent = login
      ? 'Sign in to mark your attendance.'
      : 'It takes a few seconds.';
    $('#name-field').hidden = login;
    $('#auth-submit').textContent = login ? 'Sign in' : 'Create account';
    $('#password').autocomplete = login ? 'current-password' : 'new-password';
    $('#auth-switch-text').textContent = login ? 'New here?' : 'Already have an account?';
    $('#auth-switch').textContent = login ? 'Create an account' : 'Sign in';
    $('#auth-switch').parentElement.hidden = !canRegister;
    $('#first-user-note').hidden = !(state.config && state.config.firstUser && !login);
    $('#auth-error').textContent = '';
  }

  function showAuth() {
    $('#app-view').hidden = true;
    $('#userbox').hidden = true;
    $('#auth-view').hidden = false;
    // The very first visitor has to create the admin account.
    setAuthMode(state.config && state.config.firstUser ? 'register' : 'login');
  }

  $('#auth-switch').addEventListener('click', () => {
    setAuthMode(authMode === 'login' ? 'register' : 'login');
  });

  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#auth-submit');
    $('#auth-error').textContent = '';
    btn.disabled = true;
    try {
      const payload = { email: $('#email').value, password: $('#password').value };
      if (authMode === 'register') payload.name = $('#name').value;
      await api(authMode === 'login' ? '/api/login' : '/api/register', { method: 'POST', body: payload });
      $('#password').value = '';
      await boot();
    } catch (err) {
      $('#auth-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('#logout').addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
    state.me = null;
    state.config = await api('/api/config');
    showAuth();
  });

  // ----------------------------------------------------------------- boot
  async function boot() {
    state.config = await api('/api/config');
    try {
      const me = await api('/api/me');
      state.me = me.user;
      state.today = me.today;
    } catch (err) {
      if (err.status === 401) return showAuth();
      throw err;
    }
    showApp();
  }

  function showApp() {
    $('#auth-view').hidden = true;
    $('#app-view').hidden = false;
    $('#userbox').hidden = false;
    $('#user-name').textContent = state.me.name;
    $('#user-role').textContent = state.me.role;
    $('#team-tab').hidden = state.me.role !== 'admin';
    state.month = monthOf(state.today);
    state.selected = state.today;
    state.team = { date: state.today, month: monthOf(state.today) };
    switchTab('mine');
  }

  function switchTab(name) {
    for (const b of document.querySelectorAll('.tab')) {
      const on = b.dataset.tab === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    }
    $('#tab-mine').hidden = name !== 'mine';
    $('#tab-team').hidden = name !== 'team';
    if (name === 'team') loadTeam();
    else loadMonth();
  }
  for (const b of document.querySelectorAll('.tab')) {
    b.addEventListener('click', () => switchTab(b.dataset.tab));
  }

  // ------------------------------------------------------ my attendance
  async function loadMonth() {
    try {
      const { records } = await api(`/api/attendance?month=${state.month}`);
      state.records = Object.fromEntries(records.map((r) => [r.date, r]));
      renderMine();
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderMine() {
    renderMark();
    renderStats();
    renderCalendar();
  }

  function goToMonth(month) {
    state.month = month;
    state.selected = month === monthOf(state.today) ? state.today : `${month}-01`;
    loadMonth();
  }
  $('#prev-month').addEventListener('click', () => goToMonth(shiftMonth(state.month, -1)));
  $('#next-month').addEventListener('click', () => goToMonth(shiftMonth(state.month, 1)));
  $('#go-today').addEventListener('click', () => {
    state.selected = state.today;
    goToMonth(monthOf(state.today));
  });

  function renderMark() {
    const date = state.selected;
    const rec = state.records[date];
    const isToday = date === state.today;
    const isFuture = date > state.today;

    const note = el('input', {
      id: 'note', type: 'text', maxLength: 200, value: rec ? rec.note : '',
      placeholder: 'e.g. Client visit, doctor appointment', 'aria-label': 'Note (optional)',
    });

    const choices = ORDER.map((s) =>
      el('button', {
        type: 'button',
        class: `choice ${s}${rec && rec.status === s ? ' on' : ''}`,
        'aria-pressed': String(!!rec && rec.status === s),
        disabled: s === 'present' && isFuture,
        onclick: () => mark(s),
      },
      el('span', { class: 'choice-title' }, LABELS[s]),
      el('span', { class: 'choice-sub' }, HINT[s]))
    );

    $('#mark-panel').replaceChildren(
      el('div', { class: 'mark-head' },
        el('div', {},
          el('p', { class: 'eyebrow' }, isToday ? 'Today' : isFuture ? 'Upcoming' : 'Earlier'),
          el('h2', {}, fmtLong(date))),
        badge(rec && rec.status)),
      el('div', { class: 'choices' }, ...choices),
      el('label', { class: 'field' }, el('span', {}, 'Note'), note),
      el('div', { class: 'mark-foot' },
        el('span', { class: 'hint' },
          isFuture ? 'Planning ahead: book WFH or leave.' : 'Your note is saved with your choice.'),
        rec ? el('button', { class: 'btn ghost small', type: 'button', onclick: clearDay }, 'Clear') : null)
    );
  }

  async function mark(status) {
    const note = $('#note').value.trim();
    try {
      const { record } = await api('/api/attendance', {
        method: 'PUT', body: { date: state.selected, status, note },
      });
      state.records[record.date] = record;
      renderMine();
      toast(`${LABELS[status]} saved for ${fmtShort(record.date)}`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function clearDay() {
    try {
      await api(`/api/attendance/${state.selected}`, { method: 'DELETE' });
      delete state.records[state.selected];
      renderMine();
      toast(`Cleared ${fmtShort(state.selected)}`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderStats() {
    const counts = { present: 0, wfh: 0, leave: 0 };
    for (const r of Object.values(state.records)) counts[r.status] += 1;

    // Weekdays up to today (within this month) with nothing marked.
    const [y, m] = state.month.split('-').map(Number);
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    let unmarked = 0;
    for (let d = 1; d <= days; d++) {
      const date = `${state.month}-${pad(d)}`;
      if (date > state.today) break;
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      if (dow !== 0 && dow !== 6 && !state.records[date]) unmarked += 1;
    }

    const tile = (cls, n, label) =>
      el('div', { class: `tile ${cls}` }, el('b', {}, n), el('span', {}, label));

    $('#stats').replaceChildren(
      el('h2', {}, fmtMonth(state.month)),
      el('div', { class: 'tiles' },
        tile('present', counts.present, 'Present'),
        tile('wfh', counts.wfh, 'Work from home'),
        tile('leave', counts.leave, 'On leave'),
        tile('none', unmarked, 'Weekdays not marked'))
    );
  }

  function renderCalendar() {
    $('#month-label').textContent = fmtMonth(state.month);
    const [y, m] = state.month.split('-').map(Number);
    const lead = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7; // Monday first
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const grid = $('#cal-grid');
    grid.replaceChildren();

    for (const d of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']) {
      grid.append(el('div', { class: 'dow' }, d));
    }
    for (let i = 0; i < lead; i++) grid.append(el('div', { class: 'cell empty', 'aria-hidden': 'true' }));

    for (let d = 1; d <= days; d++) {
      const date = `${state.month}-${pad(d)}`;
      const rec = state.records[date];
      const dow = (lead + d - 1) % 7;
      const cls = ['cell', rec ? rec.status : '', dow >= 5 ? 'weekend' : '',
        date === state.today ? 'today' : '', date === state.selected ? 'selected' : '']
        .filter(Boolean).join(' ');
      grid.append(
        el('button', {
          type: 'button', class: cls,
          'aria-label': `${fmtLong(date)}: ${rec ? LABELS[rec.status] : 'not marked'}`,
          'aria-pressed': String(date === state.selected),
          onclick: () => { state.selected = date; renderCalendar(); renderMark(); },
        },
        el('span', { class: 'num' }, d),
        rec ? el('span', { class: 'tag' },
          el('span', { class: 't-full' }, SHORT[rec.status]),
          el('span', { class: 't-init', 'aria-hidden': 'true' }, SHORT[rec.status][0])) : null)
      );
    }
  }

  // ------------------------------------------------------------ team (admin)
  async function loadTeam() {
    $('#team-date').value = state.team.date;
    await Promise.all([loadDay(), loadSummary(), loadUsers()]);
  }

  const th = (text, cls) => el('th', { class: cls || '' }, text);

  async function loadDay() {
    try {
      const { rows } = await api(`/api/admin/day?date=${state.team.date}`);
      const counts = { present: 0, wfh: 0, leave: 0, none: 0 };
      for (const r of rows) counts[r.status || 'none'] += 1;

      $('#team-counts').replaceChildren(
        ...ORDER.map((s) => el('span', { class: `badge ${s}` }, `${LABELS[s]}: ${counts[s]}`)),
        el('span', { class: 'badge none' }, `Not marked: ${counts.none}`)
      );

      const body = rows.map((r) =>
        el('tr', {},
          el('td', {}, el('div', { class: 'who' }, el('strong', {}, r.name), el('span', {}, r.email))),
          el('td', {}, badge(r.status)),
          el('td', { class: 'note-cell', title: r.note || '' }, r.note || ''),
          el('td', {},
            el('select', {
              class: 'select', 'aria-label': `Set status for ${r.name}`,
              onchange: (e) => override(r, e.target.value),
            },
            el('option', { value: '', selected: !r.status }, 'Not marked'),
            ...ORDER.map((s) => el('option', { value: s, selected: r.status === s }, LABELS[s])))))
      );

      $('#team-table').replaceChildren(
        el('thead', {}, el('tr', {}, th('Person'), th('Status'), th('Note'), th('Set status'))),
        el('tbody', {}, ...body)
      );
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function override(row, value) {
    const date = state.team.date;
    try {
      if (value) {
        await api('/api/admin/attendance', {
          method: 'PUT', body: { user_id: row.id, date, status: value, note: row.note || '' },
        });
      } else {
        await api(`/api/admin/attendance/${row.id}/${date}`, { method: 'DELETE' });
      }
      toast(`Updated ${row.name} for ${fmtShort(date)}`);
      await Promise.all([loadDay(), loadSummary()]);
    } catch (err) {
      toast(err.message, true);
      loadDay();
    }
  }

  $('#team-date').addEventListener('change', (e) => {
    if (!e.target.value) return;
    state.team.date = e.target.value;
    loadDay();
  });

  async function loadSummary() {
    const month = state.team.month;
    $('#sum-label').textContent = fmtMonth(month);
    $('#export-link').href = `/api/admin/export?month=${month}`;
    try {
      const { rows } = await api(`/api/admin/month?month=${month}`);
      const body = rows.map((r) =>
        el('tr', {},
          el('td', {}, el('div', { class: 'who' }, el('strong', {}, r.name), el('span', {}, r.email))),
          el('td', { class: 'num' }, r.present),
          el('td', { class: 'num' }, r.wfh),
          el('td', { class: 'num' }, r.leave_days),
          el('td', { class: 'num' }, r.present + r.wfh + r.leave_days))
      );
      $('#sum-table').replaceChildren(
        el('thead', {}, el('tr', {}, th('Person'), th('Present', 'num'), th('WFH', 'num'), th('Leave', 'num'), th('Total', 'num'))),
        el('tbody', {}, ...body)
      );
    } catch (err) {
      toast(err.message, true);
    }
  }
  $('#sum-prev').addEventListener('click', () => { state.team.month = shiftMonth(state.team.month, -1); loadSummary(); });
  $('#sum-next').addEventListener('click', () => { state.team.month = shiftMonth(state.team.month, 1); loadSummary(); });

  async function loadUsers() {
    try {
      const { users } = await api('/api/admin/users');
      const body = users.map((u) =>
        el('tr', {},
          el('td', {}, el('div', { class: 'who' }, el('strong', {}, u.name), el('span', {}, u.email))),
          el('td', {},
            el('select', {
              class: 'select', 'aria-label': `Role for ${u.name}`, disabled: u.id === state.me.id,
              onchange: (e) => changeRole(u, e.target.value),
            },
            el('option', { value: 'employee', selected: u.role === 'employee' }, 'Employee'),
            el('option', { value: 'admin', selected: u.role === 'admin' }, 'Admin'))))
      );
      $('#users-table').replaceChildren(
        el('thead', {}, el('tr', {}, th('Person'), th('Role'))),
        el('tbody', {}, ...body)
      );
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function changeRole(user, role) {
    try {
      await api(`/api/admin/users/${user.id}/role`, { method: 'POST', body: { role } });
      toast(`${user.name} is now ${role === 'admin' ? 'an admin' : 'an employee'}`);
    } catch (err) {
      toast(err.message, true);
    }
    loadUsers();
  }

  // ---------------------------------------------------------------- start
  boot().catch((err) => {
    console.error(err);
    toast('Could not reach the server. Please refresh.', true);
  });
})();
