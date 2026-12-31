'use strict';

/* Fernsteuerungs-UI: spricht nur mit der /api des Tools auf dem Server. */

const $ = (id) => document.getElementById(id);
const i18n = (() => {
  let initial = 'de';
  try { initial = localStorage.getItem('tmb_lang') || ''; } catch (_) { initial = ''; }
  if (!initial) { try { initial = (navigator.language || '').slice(0, 2); } catch (_) { initial = ''; } }
  if (window.TMB_createI18n) return window.TMB_createI18n(initial);
  return { getLang: () => 'de', setLang: (v) => v, t: (x) => x, loose: (x) => x, apply: () => {}, observe: () => {}, translateValue: (x) => x };
})();
function tr(template, vars) { return i18n.t(template, vars); }
function looseText(s) { return i18n.loose(s); }
function proxyLabel(pOrLabel) {
  const label = typeof pOrLabel === 'string' ? pOrLabel : (pOrLabel && pOrLabel.proxyLabel) || '';
  return looseText(label);
}
function syncLanguageSelects(lang) {
  const code = lang || i18n.getLang();
  document.querySelectorAll('.lang-select').forEach((sel) => { if (sel.value !== code) sel.value = code; });
}
function populateLanguageSelects() {
  const langs = window.TMB_I18N_LANGS || [{ code: 'de', label: 'Deutsch' }, { code: 'en', label: 'English' }, { code: 'es', label: 'Español' }, { code: 'tr', label: 'Türkçe' }, { code: 'fr', label: 'Français' }, { code: 'ru', label: 'Русский' }];
  document.querySelectorAll('.lang-select').forEach((sel) => {
    sel.innerHTML = '';
    for (const l of langs) {
      const o = document.createElement('option');
      o.value = l.code;
      o.textContent = l.label;
      sel.appendChild(o);
    }
    sel.value = i18n.getLang();
  });
}
function applyServerLanguage() {
  const code = state && state.settings && state.settings.language;
  if (code && i18n.getLang() !== code) i18n.setLang(code);
  try { localStorage.setItem('tmb_lang', i18n.getLang()); } catch (_) { /* ignorieren */ }
  syncLanguageSelects(i18n.getLang());
  try { document.title = tr('Twitch Multi Browser – Fernsteuerung'); } catch (_) { /* ignorieren */ }
}
populateLanguageSelects();
try { i18n.observe(document.body); i18n.apply(document.body); document.title = tr('Twitch Multi Browser – Fernsteuerung'); } catch (_) { /* i18n optional */ }
document.querySelectorAll('.lang-select').forEach((sel) => {
  sel.addEventListener('change', async () => {
    const code = sel.value;
    i18n.setLang(code);
    try { localStorage.setItem('tmb_lang', code); } catch (_) { /* ignorieren */ }
    syncLanguageSelects(code);
    try { document.title = tr('Twitch Multi Browser – Fernsteuerung'); } catch (_) { /* ignorieren */ }
    if (state) {
      render();
      try {
        state = await postJson('/api/settings', { language: code });
        applyServerLanguage();
        render();
      } catch (_) { /* Sprache bleibt lokal aktiv */ }
    }
  });
});
let token = '';
try { token = localStorage.getItem('tmb_token') || ''; } catch (_) { token = ''; }
let state = null;
let viewerId = '';
let lastMouseSent = 0;
let autoRunning = false;

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toast(message, type) {
  const div = document.createElement('div');
  div.className = 'toast' + (type ? ' ' + type : '');
  div.textContent = looseText(message);
  $('toasts').appendChild(div);
  setTimeout(() => div.remove(), type === 'error' ? 9000 : 5000);
}

async function api(path, opts) {
  const options = opts || {};
  const headers = Object.assign({}, options.headers || {});
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(path, Object.assign({}, options, { headers }));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

function postJson(path, body) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
}

const ipResults = {};
const proxyIpResults = {};

function render() {
  if (!state) return;
  const tabs = (state.tabs && state.tabs.openTabs) || [];
  $('connStatus').textContent = tr('🟢 Server verbunden · {count} Tab(s) offen', { count: tabs.length });

  // Viewer-Auswahl
  const sel = $('viewerSelect');
  const prev = sel.value;
  sel.innerHTML = '';
  const ph = document.createElement('option');
  ph.value = '';
  ph.textContent = tr('– Profil wählen –');
  sel.appendChild(ph);
  for (const p of state.profiles) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name;
    sel.appendChild(o);
  }
  sel.value = viewerId || prev || '';

  // Pool-Auswahl im Formular
  const poolSel = $('npPool');
  const poolPrev = poolSel.value;
  poolSel.innerHTML = '';
  for (const px of state.proxies) {
    const o = document.createElement('option');
    o.value = px.id;
    o.textContent = px.name + ' (' + px.proxyLabel + ')';
    poolSel.appendChild(o);
  }
  poolSel.value = poolPrev;

  renderProfiles();
  renderProxies();
  renderAuto(state.autoTest);
}

function renderProfiles() {
  const tabs = (state.tabs && state.tabs.openTabs) || [];
  const byId = {};
  for (const t of tabs) byId[t.id] = t;
  const wrap = $('profileList');
  wrap.innerHTML = '';
  if (!state.profiles.length) {
    wrap.innerHTML = '<p class="hint">' + escapeHtml(tr('Noch keine Profile – lege oben eines an.')) + '</p>';
    return;
  }
  for (const p of state.profiles) {
    const tab = byId[p.id];
    const isOpen = !!tab;
    const isSleeping = !!(tab && tab.sleeping);
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML =
      '<div class="card-head">' +
        '<span class="card-dot" style="background:' + escapeHtml(p.color || '#9146ff') + '">' + escapeHtml((p.name || '?').trim().charAt(0).toUpperCase()) + '</span>' +
        '<span class="card-name"></span>' +
      '</div>' +
      '<div class="card-meta"></div>' +
      (ipResults[p.id] ? '<div class="ip-result"></div>' : '') +
      '<div class="card-actions"></div>';
    card.querySelector('.card-name').textContent = p.name;
    card.querySelector('.card-meta').textContent =
      '🌐 ' + proxyLabel(p) + ' · ' + (isOpen ? (isSleeping ? tr('💤 schläft (pausiert)') : tr('🟢 Tab geöffnet')) : tr('geschlossen'));
    if (ipResults[p.id]) card.querySelector('.ip-result').textContent = ipResults[p.id];
    const actions = card.querySelector('.card-actions');
    actions.innerHTML =
      '<button class="btn btn-accent btn-small" data-act="view">' + escapeHtml(tr('Ansehen')) + '</button>' +
      '<button class="btn btn-ghost btn-small" data-act="testIp">' + escapeHtml(tr('IP testen')) + '</button>' +
      (isOpen ? '<button class="btn btn-ghost btn-small" data-act="close">' + escapeHtml(tr('Tab schließen')) + '</button>' : '') +
      '<button class="btn btn-danger btn-small" data-act="delete">' + escapeHtml(tr('Löschen')) + '</button>';
    actions.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.getAttribute('data-act');
        try {
          if (act === 'view') {
            await openViewer(p.id);
          } else if (act === 'close') {
            state = await postJson('/api/profiles/' + encodeURIComponent(p.id) + '/close', {});
          } else if (act === 'testIp') {
            ipResults[p.id] = tr('⏳ prüfe …');
            renderProfiles();
            try {
              const info = await postJson('/api/profiles/' + encodeURIComponent(p.id) + '/test-ip', {});
              ipResults[p.id] = tr('Ausgang: {ip}', { ip: info.ip }) + (info.country ? ' · ' + info.country + (info.city ? ' (' + info.city + ')' : '') : '') + (info.isp ? '\n' + info.isp : '');
            } catch (e) {
              ipResults[p.id] = '❌ ' + looseText(e.message);
            }
          } else if (act === 'delete') {
            if (!window.confirm(tr('Profil „{name}“ wirklich löschen (inkl. Login)?', { name: p.name }))) return;
            state = await api('/api/profiles/' + encodeURIComponent(p.id), { method: 'DELETE' });
            delete ipResults[p.id];
          }
          render();
        } catch (err) {
          toast(err.message || String(err), 'error');
        }
      });
    });
    wrap.appendChild(card);
  }
}

function renderProxies() {
  const wrap = $('proxyList');
  wrap.innerHTML = '';
  if (!state.proxies.length) {
    wrap.innerHTML = '<p class="hint">' + escapeHtml(tr('Noch keine Proxys im Pool.')) + '</p>';
    return;
  }
  for (const px of state.proxies) {
    const row = document.createElement('div');
    row.className = 'proxy-row';
    row.innerHTML =
      '<div class="grow-info"><div class="proxy-name"></div><div class="proxy-sub"></div>' +
      (proxyIpResults[px.id] ? '<div class="ip-result"></div>' : '') + '</div>' +
      '<button class="btn btn-ghost btn-small" data-act="test">' + escapeHtml(tr('Testen')) + '</button>' +
      '<button class="btn btn-danger btn-small" data-act="delete">✕</button>';
    row.querySelector('.proxy-name').textContent = px.name;
    row.querySelector('.proxy-sub').textContent = tr('{label} · {count} Profil(e)', { label: proxyLabel(px), count: px.assignedProfiles });
    if (proxyIpResults[px.id]) row.querySelector('.ip-result').textContent = proxyIpResults[px.id];
    row.querySelector('[data-act="test"]').addEventListener('click', async () => {
      proxyIpResults[px.id] = tr('⏳ teste …');
      renderProxies();
      try {
        const info = await postJson('/api/proxies/' + encodeURIComponent(px.id) + '/test', {});
        proxyIpResults[px.id] = tr('Ausgang: {ip}', { ip: info.ip }) + (info.country ? ' · ' + info.country : '') + (info.isp ? ' · ' + info.isp : '');
      } catch (e) {
        proxyIpResults[px.id] = '❌ ' + looseText(e.message);
      }
      renderProxies();
    });
    row.querySelector('[data-act="delete"]').addEventListener('click', async () => {
      if (!window.confirm(tr('Proxy „{name}“ löschen? Profile mit diesem Pool-Proxy fallen auf „Direkt“ zurück.', { name: px.name }))) return;
      try {
        state = await api('/api/proxies/' + encodeURIComponent(px.id), { method: 'DELETE' });
        render();
      } catch (err) { toast(err.message || String(err), 'error'); }
    });
    wrap.appendChild(row);
  }
}

const PHASE_LABELS = {
  listen: 'Listen werden geladen',
  geo: 'Globale Liste wird auf DE/US/GB gefiltert',
  clean: 'Alte Pool-Proxys werden geprüft (tote werden gelöscht)',
  assign: 'Auto-Profile bekommen neue Proxys zugewiesen',
  testen: 'Proxys werden getestet',
  import: 'DE/US/GB-Proxys werden übernommen',
  done: 'Fertig',
  error: 'Fehler',
};

function renderAuto(at) {
  if (!at) return;
  const bar = $('autoProgress');
  const txt = $('autoResult');
  if (at.running) {
    autoRunning = true;
    bar.hidden = false;
    bar.max = Math.max(at.total || 1, 1);
    bar.value = at.done || 0;
    const phaseLabel = tr(PHASE_LABELS[at.phase] || at.phase);
    txt.textContent = (at.phase === 'testen' || at.phase === 'clean')
      ? tr('⏳ {phase} … {done}/{total} geprüft · lebend: {alive}', { phase: phaseLabel, done: at.done, total: at.total, alive: at.alive })
      : tr('⏳ {phase} …', { phase: phaseLabel });
  } else if (at.phase === 'done') {
    bar.hidden = false;
    bar.max = Math.max(at.total || 1, 1);
    bar.value = at.total || 0;
    txt.textContent = tr('✅ Fertig: {total} Kandidaten geprüft · {alive} erreichbar · {de} mit DE/US/GB-Ausgang · {added} neue Proxys (DE/US/GB) übernommen.', { total: at.total, alive: at.alive, de: at.de, added: at.added }) +
      (at.removed ? ' ' + tr('{removed} alte tote Proxys gelöscht.', { removed: at.removed }) : '');
    autoRunning = false;
  } else if (at.phase === 'error') {
    txt.textContent = tr('❌ {error}', { error: looseText(at.error || tr('Unbekannter Fehler')) });
    autoRunning = false;
  }
}

async function loadState() {
  state = await api('/api/state');
  applyServerLanguage();
  render();
  return state;
}

// --- Viewer / Stream -------------------------------------------------------
async function openViewer(id) {
  if (!id) return;
  viewerId = id;
  $('viewerSelect').value = id;
  $('streamPlaceholder').style.display = '';
  $('streamPlaceholder').textContent = tr('Verbinde mit dem Server-Tab …');
  $('streamImg').removeAttribute('src');
  await postJson('/api/profiles/' + encodeURIComponent(id) + '/activate', {});
  $('streamImg').src = '/stream/' + encodeURIComponent(id) + '?token=' + encodeURIComponent(token) + '&t=' + Date.now();
  $('streamWrap').focus();
  await loadState().catch(() => {});
}

$('viewerSelect').addEventListener('change', (e) => { viewerId = e.target.value; });

$('streamImg').addEventListener('load', () => {
  $('streamPlaceholder').style.display = 'none';
});
$('streamImg').addEventListener('error', () => {
  $('streamPlaceholder').style.display = '';
  $('streamPlaceholder').textContent = tr('Stream konnte nicht geladen werden – Tab auf dem Server geöffnet? Erneut auf „Ansehen“ klicken.');
});

function sendInput(payload) {
  if (!viewerId) return;
  fetch('/api/tabs/' + encodeURIComponent(viewerId) + '/input', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

function relPos(e) {
  const rect = $('streamImg').getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  return { relX: clamp01((e.clientX - rect.left) / rect.width), relY: clamp01((e.clientY - rect.top) / rect.height) };
}

$('streamWrap').addEventListener('mousemove', (e) => {
  const now = Date.now();
  if (now - lastMouseSent < 80) return;
  lastMouseSent = now;
  const p = relPos(e);
  if (p) sendInput(Object.assign({ type: 'mouse', event: 'move' }, p));
});
$('streamWrap').addEventListener('mousedown', (e) => {
  $('streamWrap').focus();
  const p = relPos(e);
  if (p) sendInput(Object.assign({ type: 'mouse', event: 'down', button: e.button === 2 ? 'right' : 'left', clickCount: e.detail || 1 }, p));
});
window.addEventListener('mouseup', (e) => {
  if (!viewerId) return;
  const p = relPos(e);
  if (p) sendInput(Object.assign({ type: 'mouse', event: 'up', button: e.button === 2 ? 'right' : 'left', clickCount: e.detail || 1 }, p));
});
$('streamWrap').addEventListener('wheel', (e) => {
  e.preventDefault();
  const p = relPos(e);
  if (p) sendInput({ type: 'wheel', deltaX: e.deltaX, deltaY: e.deltaY, relX: p.relX, relY: p.relY });
}, { passive: false });
$('streamWrap').addEventListener('contextmenu', (e) => e.preventDefault());
$('streamWrap').addEventListener('keydown', (e) => {
  if (!viewerId) return;
  const active = document.activeElement;
  if (active && ['INPUT', 'SELECT', 'TEXTAREA'].indexOf(active.tagName) >= 0 && active !== $('streamWrap')) return;
  let payload;
  if (e.key && e.key.length === 1) payload = { type: 'text', text: e.key };
  else payload = { type: 'key', key: e.key, code: e.code };
  sendInput(payload);
  if ([' ', 'Tab', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].indexOf(e.key) >= 0) e.preventDefault();
});

async function viewerNavigate(action) {
  if (!viewerId) { toast(tr('Erst ein Profil auswählen.')); return; }
  try {
    state = await postJson('/api/tabs/' + encodeURIComponent(viewerId) + '/navigate', { action });
    render();
  } catch (err) { toast(err.message || String(err), 'error'); }
}
$('vBack').addEventListener('click', () => viewerNavigate('back'));
$('vForward').addEventListener('click', () => viewerNavigate('forward'));
$('vReload').addEventListener('click', () => viewerNavigate('reload'));
$('vHome').addEventListener('click', () => viewerNavigate('home'));
$('viewerCloseTab').addEventListener('click', async () => {
  if (!viewerId) return;
  try {
    state = await postJson('/api/profiles/' + encodeURIComponent(viewerId) + '/close', {});
    $('streamImg').removeAttribute('src');
    $('streamPlaceholder').style.display = '';
    $('streamPlaceholder').textContent = tr('Tab geschlossen.');
    render();
  } catch (err) { toast(err.message || String(err), 'error'); }
});

// --- Kopfbereich / Formulare ----------------------------------------------
$('openAllBtn').addEventListener('click', async () => {
  try { state = await postJson('/api/tabs/open-all', {}); render(); } catch (e) { toast(e.message, 'error'); }
});
$('closeAllBtn').addEventListener('click', async () => {
  try { state = await postJson('/api/tabs/close-all', {}); render(); } catch (e) { toast(e.message, 'error'); }
});
async function copyDonateAddressRemote() {
  const addr = ($('donateAddressRemote') && $('donateAddressRemote').textContent || '').trim();
  if (!addr) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(addr);
    else {
      const ta = document.createElement('textarea');
      ta.value = addr; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
    }
    toast(tr('ETH-Adresse kopiert'), 'success');
  } catch (err) { toast(err.message || String(err), 'error'); }
}
['copyDonateBtnRemote', 'copyDonateBtnTopRemote'].forEach((id) => {
  const btn = $(id);
  if (btn) btn.addEventListener('click', copyDonateAddressRemote);
});

$('logoutBtn').addEventListener('click', () => {
  try { localStorage.removeItem('tmb_token'); } catch (_) {}
  window.location.reload();
});

$('addProfileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    state = await postJson('/api/profiles', {
      name: $('npName').value,
      color: '#9146ff',
      proxyMode: $('npMode').value,
      proxyId: $('npMode').value === 'pool' ? $('npPool').value : '',
      proxyRaw: $('npProxyRaw').value,
      userAgent: '',
      homepage: '',
    });
    $('npName').value = '';
    $('npProxyRaw').value = '';
    render();
    toast(tr('Profil angelegt'), 'success');
  } catch (err) { toast(err.message || String(err), 'error'); }
});

$('addProxyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    state = await postJson('/api/proxies', { name: $('pxName').value, proxyRaw: $('pxRaw').value });
    $('pxName').value = '';
    $('pxRaw').value = '';
    render();
    toast(tr('Proxy gespeichert'), 'success');
  } catch (err) { toast(err.message || String(err), 'error'); }
});


// --- Login ------------------------------------------------------------------
async function tryConnect(tok) {
  token = String(tok || '').trim();
  if (!token) throw new Error(tr('Bitte Token eingeben'));
  await loadState();
  try { localStorage.setItem('tmb_token', token); } catch (_) {}
  $('loginView').hidden = true;
  $('appView').hidden = false;
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('loginError').textContent = '';
  try {
    await tryConnect($('tokenInput').value);
  } catch (err) {
    $('loginError').textContent = looseText(err.message || String(err));
    token = '';
  }
});

if (token) {
  tryConnect(token).catch(() => {
    try { localStorage.removeItem('tmb_token'); } catch (_) {}
    token = '';
  });
}

// Regelmäßig Status aktualisieren (Server-Modus: nur alle 15 s, um den Server zu schonen)
function scheduleRemotePoll() {
  const serverPerf = !state || !state.settings || state.settings.performanceMode !== 'balanced';
  setTimeout(async () => {
    if (state && !document.hidden) {
      try { await loadState(); } catch (_) { /* naechste Runde versucht es erneut */ }
    }
    scheduleRemotePoll();
  }, serverPerf ? 15000 : 5000);
}
scheduleRemotePoll();
