// Setup page logic. Talks only to the agent on this PC (same origin); the agent talks to Drect HR.
'use strict';

const $ = (id) => document.getElementById(id);

/** Builds an element; strings become text (never HTML). */
function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c instanceof Node ? c : String(c));
  return node;
}

async function call(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function say(id, text, kind) {
  const m = $(id);
  m.textContent = text || '';
  m.className = 'msg' + (kind ? ' ' + kind : '');
}

async function busy(button, fn) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Please wait…';
  try { await fn(); } finally { button.disabled = false; button.textContent = label; }
}

const fmt = (iso) => (iso ? new Date(iso).toLocaleString() : '—');
const dot = (n, kind) => { $('dot' + n).className = 'dot' + (kind ? ' ' + kind : ''); };

let state = {};

async function refresh() {
  state = await call('/api/state');
  render();
}

function render() {
  $('sub').textContent = `Setup · PC ${state.machine || ''} · v${state.version}`;

  // Summary
  const summary = $('summary');
  summary.replaceChildren();
  if (state.secretsError) {
    summary.classList.remove('hidden');
    summary.append(el('p', { class: 'msg bad' }, state.secretsError));
  } else if (state.activated) {
    summary.classList.remove('hidden');
    const c = state.config;
    const svc = state.service;
    summary.append(
      el('h2', {}, 'Status'),
      el('dl', {},
        el('div', {}, el('dt', {}, 'Company'), el('dd', {}, state.organizationName || '—')),
        el('div', {}, el('dt', {}, 'Service'), el('dd', {}, el('span', { class: 'pill ' + (svc === 'running' ? 'ok' : svc === 'not installed' ? 'warn' : 'bad') }, svc))),
        el('div', {}, el('dt', {}, 'Sync'), el('dd', {}, c ? (c.enabled ? 'On' : 'Turned off in Drect HR') : '—')),
        el('div', {}, el('dt', {}, 'Synced up to'), el('dd', {}, c && c.syncedThrough ? fmt(c.syncedThrough) : 'Not yet')),
        el('div', {}, el('dt', {}, 'Next run'), el('dd', {}, c && c.nextRun ? fmt(c.nextRun) : '—')),
      ),
    );
    if (state.configError) summary.append(el('p', { class: 'msg bad' }, 'Cannot reach Drect HR: ' + state.configError));
  } else {
    summary.classList.add('hidden');
  }

  // Step 1
  const s1 = $('s1body');
  s1.replaceChildren();
  const codeForm = () => {
    const input = el('input', { class: 'code', placeholder: 'XXXX-XXXX-XXXX', maxlength: 20, autocomplete: 'off', 'aria-label': 'Activation code' });
    const btn = el('button', { type: 'submit' }, 'Connect');
    const form = el('form', { class: 'actions' }, input, btn, el('span', { class: 'msg', id: 'actMsg' }));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(btn, async () => {
        try {
          const r = await call('/api/activate', { code: input.value });
          await refresh();
          say('actMsg', `Connected to ${r.organizationName || 'Drect HR'}.`, 'ok');
        } catch (err) { say('actMsg', err.message, 'bad'); }
      });
    });
    return [el('p', { class: 'muted' }, 'Paste the activation code from the Control Panel (company → Biometric → Generate activation code). It works once, for 24 hours.'), form];
  };
  if (state.activated) {
    dot(1, 'ok');
    const again = el('button', { class: 'ghost', type: 'button' }, 'Use a new code');
    again.addEventListener('click', () => { again.remove(); s1.append(...codeForm()); });
    s1.append(el('p', {}, 'Connected to ', el('strong', {}, state.organizationName || 'Drect HR'), '.'), again);
  } else {
    dot(1, '');
    s1.append(...codeForm());
  }

  // Step 2
  const f = $('sqlForm');
  const sql = state.sql;
  dot(2, sql ? 'ok' : '');
  if (sql && !f.dataset.filled) {
    f.server.value = sql.server; f.instance.value = sql.instance || ''; f.port.value = sql.port || '';
    f.database.value = sql.database; f.user.value = sql.user; f.encrypt.checked = sql.encrypt; f.trust.checked = sql.trust;
    $('pw').placeholder = sql.hasPassword ? 'Saved (leave blank to keep)' : '';
    f.dataset.filled = '1';
  }
  for (const id of ['discover', 'runNow']) $(id).disabled = !(state.activated && sql);

  // Step 3 status dot
  if (state.config) dot(3, state.config.sourceSet ? 'ok' : 'warn');

  // Step 4
  const s4 = $('s4body');
  s4.replaceChildren();
  const svc = state.service;
  const action = (label, act, cls) => {
    const b = el('button', { class: cls || 'secondary', type: 'button' }, label);
    b.addEventListener('click', () => busy(b, async () => {
      try {
        if (act === 'uninstall' && !confirm('Remove the service? Syncing stops until it is installed again.')) return;
        await call('/api/service', { action: act });
        await refresh();
      } catch (err) { say('runMsg', err.message, 'bad'); }
    }));
    return b;
  };
  if (svc === 'not installed') {
    dot(4, '');
    const b = el('button', { type: 'button' }, 'Install and start service');
    b.disabled = !(state.activated && sql);
    b.addEventListener('click', () => busy(b, async () => {
      try {
        await call('/api/install', {});
        await refresh();
        say('runMsg', 'Installed: the service is syncing now and will follow the schedule.', 'ok');
      } catch (err) { say('runMsg', err.message, 'bad'); }
    }));
    s4.append(el('div', { class: 'actions' }, b));
  } else if (svc && svc.startsWith('n/a')) {
    s4.append(el('p', { class: 'muted' }, 'The Windows service is only available on Windows.'));
  } else {
    dot(4, svc === 'running' ? 'ok' : 'bad');
    s4.append(el('div', { class: 'actions' },
      el('span', {}, 'Service: ', el('span', { class: 'pill ' + (svc === 'running' ? 'ok' : 'bad') }, svc)),
      svc === 'running' ? action('Restart', 'restart') : action('Start', 'start'),
      svc === 'running' ? action('Stop', 'stop', 'ghost') : null,
      action('Uninstall', 'uninstall', 'danger'),
    ));
  }
}

$('sqlForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = f.querySelector('button[type=submit]');
  busy(btn, async () => {
    say('sqlMsg', 'Connecting…');
    try {
      await call('/api/sql', {
        server: f.server.value, instance: f.instance.value, port: Number(f.port.value) || 0,
        database: f.database.value, user: f.user.value, password: f.password.value,
        encrypt: f.encrypt.checked, trust: f.trust.checked,
      });
      f.password.value = '';
      f.dataset.filled = '';
      await refresh();
      say('sqlMsg', 'Connected and saved.', 'ok');
    } catch (err) { say('sqlMsg', err.message, 'bad'); }
  });
});

$('discover').addEventListener('click', (e) => busy(e.target, async () => {
  const body = $('discBody');
  body.replaceChildren();
  say('discMsg', 'Reading…');
  try {
    const r = await call('/api/discover', {});
    const d = r.discovery;
    if (d.error) {
      say('discMsg', d.error, 'bad');
      dot(3, 'bad');
      return;
    }
    body.append(
      el('p', { class: 'muted' }, `${d.view}: ${d.columns.length} columns.`),
      el('div', { class: 'table' }, el('table', {},
        el('thead', {}, el('tr', {}, d.columns.map((c) => el('th', { title: c.type }, c.name)))),
        el('tbody', {}, d.sample.map((row) => el('tr', {}, row.map((cell) => el('td', {}, cell))))),
      )),
    );
    if (r.uploadError) say('discMsg', 'Read, but could not send to Drect HR: ' + r.uploadError, 'bad');
    else if (!r.mappingSet) { say('discMsg', 'Sent to Drect HR. Now match the columns in the Control Panel (company → Biometric), then press this button again.', 'warn'); dot(3, 'warn'); }
    else if (r.testError) { say('discMsg', 'The column mapping set in Drect HR does not work yet: ' + r.testError, 'bad'); dot(3, 'bad'); }
    else { say('discMsg', `OK: the column mapping works (${r.testCount} punch(es) since yesterday).`, 'ok'); dot(3, 'ok'); }
  } catch (err) { say('discMsg', err.message, 'bad'); dot(3, 'bad'); }
}));

$('runNow').addEventListener('click', (e) => busy(e.target, async () => {
  say('runMsg', 'Syncing…');
  try {
    const r = await call('/api/run-now', {});
    say('runMsg', `Done: read ${r.read} punch(es) from ${fmt(r.from)} to ${fmt(r.to)}, ${r.inserted} new.`, 'ok');
    await refresh();
  } catch (err) { say('runMsg', err.message, 'bad'); }
}));

$('finish').addEventListener('click', async () => {
  try { await call('/api/finish', {}); } catch { /* already closed */ }
  document.querySelectorAll('main > section').forEach((s) => s.classList.add('hidden'));
  $('closed').classList.remove('hidden');
  $('finish').disabled = true;
});

refresh().catch((err) => {
  const s = $('summary');
  s.classList.remove('hidden');
  s.replaceChildren(el('p', { class: 'msg bad' }, err.message));
});
