'use strict';

/* Renderer: Manager-UI + Tab-Leiste. Die eigentlichen Twitch-Tabs laufen
   als WebContentsView im Main-Prozess (je Profil eine eigene Session). */

const COLORS = ['#9146ff', '#00a8fc', '#e91e63', '#ff9800', '#4caf50', '#009688', '#795548', '#607d8b', '#f44336', '#3f51b5'];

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
function uiLocale() { return i18n.getLang ? i18n.getLang() : 'de'; }
function syncLanguageFromSettings() {
  const code = state && state.settings && state.settings.language;
  if (code && i18n.getLang() !== code) i18n.setLang(code);
  try { localStorage.setItem('tmb_lang', i18n.getLang()); } catch (_) { /* ignorieren */ }
  const sel = $('setLanguage');
  if (sel) sel.value = i18n.getLang();
}
const els = {
  header: $('appHeader'),
  managerTab: $('managerTab'),
  tabs: $('tabs'),
  navbar: $('navbar'),
  backBtn: $('backBtn'),
  forwardBtn: $('forwardBtn'),
  reloadBtn: $('reloadBtn'),
  homeBtn: $('homeBtn'),
  addressInput: $('addressInput'),
  activeProxyBadge: $('activeProxyBadge'),
  testActiveIpBtn: $('testActiveIpBtn'),
  closeTabBtn: $('closeTabBtn'),
  managerView: $('managerView'),
  profileGrid: $('profileGrid'),
  emptyState: $('emptyState'),
  proxyList: $('proxyList'),
  statProfiles: $('statProfiles'),
  statOpen: $('statOpen'),
  statProxies: $('statProxies'),
  searchInput: $('searchInput'),
  profileSort: $('profileSort'),
  toasts: $('toasts'),
};

try { i18n.observe(document.body); i18n.apply(document.body); } catch (_) { /* i18n optional */ }

let state = { profiles: [], proxies: [], settings: {}, tabs: { activeTabId: 'manager', openTabs: [] } };
let ipResults = {}; // profileId -> {text, error}
let proxyIpResults = {}; // proxyId -> {text, error}
let selectedColor = COLORS[0];
let confirmResolver = null;

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function initialOf(name) {
  const ch = (String(name || '?').trim().charAt(0) || '?').toUpperCase();
  return escapeHtml(ch);
}

function profileById(id) {
  return state.profiles.find((p) => p.id === id) || null;
}

function toast(message, type) {
  const div = document.createElement('div');
  div.className = 'toast' + (type ? ' ' + type : '');
  div.textContent = looseText(message);
  els.toasts.appendChild(div);
  setTimeout(() => div.remove(), type === 'error' ? 9000 : 5000);
}

async function showError(err, fallback) {
  const msg = (err && err.message) ? err.message : String(err || fallback || tr('Unbekannter Fehler'));
  toast(msg, 'error');
}

function showConfirm(title, text, okLabel) {
  return new Promise((resolve) => {
    confirmResolver = resolve;
    $('confirmTitle').textContent = looseText(title);
    $('confirmText').textContent = looseText(text);
    $('confirmOk').textContent = looseText(okLabel || tr('Bestätigen'));
    $('confirmModal').hidden = false;
  });
}

function closeConfirm(value) {
  $('confirmModal').hidden = true;
  if (confirmResolver) { const r = confirmResolver; confirmResolver = null; r(value); }
}
$('confirmCancel').addEventListener('click', () => closeConfirm(false));
$('confirmOk').addEventListener('click', () => closeConfirm(true));

function openModal(id) { $(id).hidden = false; }
function closeModal(id) { $(id).hidden = true; }
document.querySelectorAll('[data-close-modal]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal')));
});

// ---------------------------------------------------------------------------
// Layout an Main melden (WebContentsView beginnt unterhalb des Headers)
// ---------------------------------------------------------------------------
function sendLayout() {
  requestAnimationFrame(() => {
    const top = els.header.getBoundingClientRect().bottom;
    if (window.api) window.api.setLayout({ top: Math.round(top) });
  });
}
window.addEventListener('resize', sendLayout);

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderTabs() {
  const tabs = (state.tabs && state.tabs.openTabs) || [];
  const active = (state.tabs && state.tabs.activeTabId) || 'manager';
  els.managerTab.classList.toggle('active', active === 'manager');
  const reopenBtn = $('reopenTabBtn');
  if (reopenBtn) reopenBtn.disabled = !(state.tabs && state.tabs.closedCount > 0);

  els.tabs.innerHTML = '';
  for (const t of tabs) {
    const profile = profileById(t.id);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tab' + (active === t.id ? ' active' : '') + (t.sleeping ? ' sleeping' : '') + (t.pinned ? ' pinned' : '');
    btn.title = (profile ? profile.name + ' – ' : '') + (t.url || '') + (t.sleeping ? '\n\u{1F4A4} ' + tr('Schläft (pausiert, RAM gespart) – Klick lädt den Tab weiter') : '') + (t.pinned ? '\n📌 ' + tr('Angeheftet (schläft nie)') : '');
    const color = profile ? profile.color : COLORS[0];
    btn.innerHTML =
      (t.loading ? '<span class="spinner"></span>' : '') +
      '<span class="avatar-dot" style="background:' + escapeHtml(color) + '">' + initialOf(profile ? profile.name : '?') + '</span>' +
      '<span class="tab-title"></span>' +
      (t.sleeping ? '' : '<span class="tab-mute" title="' + escapeHtml(t.muted ? tr('Ton ist aus – klicken zum Einschalten') : tr('Klicken zum Stummschalten')) + '">' + (t.muted ? '🔇' : '🔊') + '</span>') +
      (t.pinned ? '<span class="tab-pin" title="' + escapeHtml(tr('Angeheftet – Klick löst')) + '">📌</span>' : '') +
      '<span class="tab-close" title="' + escapeHtml(tr('Tab schließen (Login bleibt)')) + '">✕</span>';
    btn.querySelector('.tab-title').textContent = (profile ? profile.name : t.title) + (t.sleeping ? ' 💤' : '');
    btn.addEventListener('click', (ev) => {
      if (ev.target.classList.contains('tab-close') || ev.target.classList.contains('tab-mute') || ev.target.classList.contains('tab-pin')) return;
      window.api.activateTab(t.id);
    });
    btn.querySelector('.tab-close').addEventListener('click', () => {
      window.api.closeTab(t.id);
    });
    const muteEl = btn.querySelector('.tab-mute');
    if (muteEl) muteEl.addEventListener('click', () => { window.api.toggleTabMute(t.id); });
    const pinEl = btn.querySelector('.tab-pin');
    if (pinEl) pinEl.addEventListener('click', async () => {
      state = await window.api.setProfilePinned(t.id);
      renderAll();
    });
    els.tabs.appendChild(btn);
  }

  const isManager = active === 'manager';
  els.navbar.hidden = isManager;
  els.managerView.style.display = isManager ? '' : 'none';

  const current = tabs.find((t) => t.id === active);
  if (current && !isManager) {
    els.backBtn.disabled = !current.canGoBack;
    els.forwardBtn.disabled = !current.canGoForward;
    if (document.activeElement !== els.addressInput) {
      els.addressInput.value = current.url || '';
    }
    const profile = profileById(current.id);
    els.activeProxyBadge.textContent = profile ? proxyLabel(profile) : '–';
    els.activeProxyBadge.title = profile ? tr('Proxy: {label}', { label: proxyLabel(profile) }) : '';
    if (current.error) {
      // Fehler nur einmal anzeigen (Text im Toast, klein halten)
      if (els.addressInput.dataset.lastError !== current.error) {
        els.addressInput.dataset.lastError = current.error;
        toast(current.error, 'error');
      }
    }
  } else {
    els.addressInput.dataset.lastError = '';
  }
  sendLayout();
}

function renderProfiles() {
  const q = (els.searchInput.value || '').trim().toLowerCase();
  const list = state.profiles.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.proxyLabel || '').toLowerCase().includes(q) || proxyLabel(p).toLowerCase().includes(q));
  const sortMode = (els.profileSort && els.profileSort.value) || 'custom';
  if (sortMode === 'name') list.sort((a, b) => a.name.localeCompare(b.name, uiLocale()));
  else if (sortMode === 'newest') list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  else if (sortMode === 'mode') list.sort((a, b) => String(a.proxyMode || '').localeCompare(String(b.proxyMode || '')) || a.name.localeCompare(b.name, uiLocale()));
  const openIds = new Set(((state.tabs && state.tabs.openTabs) || []).map((t) => t.id));
  const sleepingIds = new Set(((state.tabs && state.tabs.openTabs) || []).filter((t) => t.sleeping).map((t) => t.id));
  const loadingIds = new Set(((state.tabs && state.tabs.openTabs) || []).filter((t) => t.loading).map((t) => t.id));

  els.statProfiles.textContent = String(state.profiles.length);
  els.statOpen.textContent = String(openIds.size);
  els.statProxies.textContent = String(state.proxies.length);

  els.emptyState.hidden = state.profiles.length !== 0;
  els.profileGrid.hidden = state.profiles.length === 0;

  els.profileGrid.innerHTML = '';
  for (const p of list) {
    const isOpen = openIds.has(p.id);
    const isSleeping = sleepingIds.has(p.id);
    const ip = ipResults[p.id];
    const card = document.createElement('article');
    card.className = 'profile-card' + (isOpen ? ' is-open' : '');
    card.innerHTML =
      '<div class="profile-head">' +
        '<div class="profile-avatar" style="background:' + escapeHtml(p.color || COLORS[0]) + '">' + initialOf(p.name) + '</div>' +
        '<div>' +
          '<div class="profile-name"></div>' +
          '<div class="profile-status">' +
            (loadingIds.has(p.id) ? '<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> ' : '') +
            '<span class="status-pill ' + (isOpen ? 'open' : '') + '">' + (isOpen ? (isSleeping ? tr('Tab schläft 💤 (pausiert, RAM gespart)') : tr('Tab geöffnet')) : tr('Geschlossen')) + '</span>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="profile-meta">🌐 <code class="proxy-label"></code>' +
        (p.proxyMode === 'direct' ? '<br>' + escapeHtml(tr('Keine Proxy-Route – Twitch sieht deine eigene IP.')) : '') +
        (isSleeping ? '<br>' + escapeHtml(tr('💤 Nicht geladen (pausiert) – lädt beim Öffnen automatisch weiter.')) : '') +
      '</div>' +
      (ip ? '<div class="ip-result"></div>' : '') +
      '<div class="card-actions">' +
        '<button class="btn btn-accent btn-small" data-action="' + (isOpen ? 'activate' : 'open') + '">' + escapeHtml(isOpen ? tr('Zum Tab') : tr('Öffnen')) + '</button>' +
        (isOpen ? '<button class="btn btn-ghost btn-small" data-action="close">' + escapeHtml(tr('Schließen')) + '</button>' : '') +
        '<button class="btn btn-ghost btn-small" data-action="testIp">' + escapeHtml(tr('IP testen')) + '</button>' +
        '<span class="spacer"></span>' +
        '<button class="btn btn-ghost btn-small" data-action="pin" title="' + escapeHtml(tr('Angeheftet = immer vorn + schläft nie')) + '">' + escapeHtml(p.pinned ? tr('📌 Loslösen') : tr('📍 Anheften')) + '</button>' +
        '<button class="btn btn-ghost btn-small" data-action="clearCache" title="' + escapeHtml(tr('Nur Cache leeren (Login bleibt gespeichert)')) + '">' + escapeHtml(tr('Cache leeren')) + '</button>' +
        '<button class="btn btn-ghost btn-small" data-action="edit">' + escapeHtml(tr('Bearbeiten')) + '</button>' +
        '<button class="btn btn-ghost btn-small" data-action="duplicate" title="' + escapeHtml(tr('Profil kopieren (neuer leerer Login, gleiche Proxy-Einstellungen)')) + '">' + escapeHtml(tr('Kopie')) + '</button>' +
        '<button class="btn btn-ghost btn-small" data-action="delete">' + escapeHtml(tr('Löschen')) + '</button>' +
      '</div>';
    card.querySelector('.profile-name').textContent = p.name;
    card.querySelector('.proxy-label').textContent = proxyLabel(p);
    if (ip) {
      const ipEl = card.querySelector('.ip-result');
      ipEl.textContent = ip.text;
      if (ip.error) ipEl.style.color = '#ff6b60';
    }
    card.querySelectorAll('button[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => onProfileAction(p.id, btn.getAttribute('data-action')));
    });
    els.profileGrid.appendChild(card);
  }
}

function renderProxyEvents() {
  const el = $('proxyEventLog');
  if (!el) return;
  const events = (state && state.proxyEvents) || [];
  if (!events.length) {
    el.textContent = tr('🤖 Auto-Proxy: noch keine Ereignisse (Zuweisung/Ersatz erscheint hier).');
    return;
  }
  el.textContent = tr('🤖 Auto-Proxy:') + '\n' + events.slice(0, 5).map((e) => {
    let t = e.time || '';
    try { t = new Date(e.time).toLocaleTimeString(uiLocale()); } catch (_) { /* ignorieren */ }
    return t + ' · ' + (e.profileName || '?') + ': ' + looseText(e.message);
  }).join('\n');
}

function renderProxies() {
  els.proxyList.innerHTML = '';
  if (!state.proxies.length) {
    const d = document.createElement('p');
    d.className = 'hint';
    d.textContent = tr('Noch keine Proxys im Pool. Lege oben einen an oder trage pro Profil einen eigenen Proxy ein.');
    els.proxyList.appendChild(d);
    return;
  }
  for (const px of state.proxies) {
    const ip = proxyIpResults[px.id];
    const row = document.createElement('div');
    row.className = 'proxy-row';
    row.innerHTML =
      '<div class="proxy-info">' +
        '<div class="proxy-name"></div>' +
        '<div class="proxy-sub"></div>' +
        (ip ? '<div class="ip-result"></div>' : '') +
      '</div>' +
      '<button class="btn btn-ghost btn-small" data-action="test">' + escapeHtml(tr('Testen')) + '</button>' +
      '<button class="btn btn-ghost btn-small" data-action="edit">' + escapeHtml(tr('Bearbeiten')) + '</button>' +
      '<button class="btn btn-ghost btn-small" data-action="delete">' + escapeHtml(tr('Löschen')) + '</button>';
    row.querySelector('.proxy-name').textContent = px.name;
    row.querySelector('.proxy-sub').textContent = tr('{label} · {count} Profil(e) zugewiesen', { label: proxyLabel(px), count: px.assignedProfiles });
    if (ip) {
      const ipEl = row.querySelector('.ip-result');
      ipEl.textContent = ip.text;
      if (ip.error) ipEl.style.color = '#ff6b60';
    }
    row.querySelectorAll('button[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => onProxyAction(px.id, btn.getAttribute('data-action')));
    });
    els.proxyList.appendChild(row);
  }
}

function updateRemoteHint() {
  const hint = $('remoteAccessHint');
  if (!hint) return;
  const r = state.remote || {};
  if (r.running) {
    const addrs = (r.addresses && r.addresses.length) ? r.addresses : ['127.0.0.1'];
    hint.textContent = tr('Web-Panel läuft: http://{addr}:{port} (weitere Adressen: {addrs}) – Token im Browser eingeben. Nur LAN/VPN, nicht ins offene Internet!', { addr: addrs[0], port: r.port || 8787, addrs: addrs.join(', ') });
  } else if (r.error) {
    hint.textContent = tr('Web-Panel-Fehler: {error}', { error: looseText(r.error) });
  } else {
    hint.textContent = tr('Nach dem Speichern mit aktivierter Fernsteuerung erreichbar unter http://<Server-IP>:<Port> – Token im Browser eingeben. Nur im LAN/VPN nutzen (kein HTTPS), besser per VPN/Tunnel zugreifen.');
  }
  const logEl = $('remoteAccessLog');
  if (logEl) {
    const log = (r && r.log) || [];
    logEl.textContent = log.length
      ? tr('Letzte Zugriffe am Server:\n') + log.slice(0, 8).map((l) => {
          let t = l.time || '';
          try { t = new Date(l.time).toLocaleTimeString(uiLocale()); } catch (_) { /* ignorieren */ }
          return t + ' · ' + (l.from || '?') + ' · ' + l.method + ' ' + l.path + ' → ' + l.status;
        }).join('\n')
      : tr('Letzte Zugriffe am Server: noch keine – wenn du die Adresse im Browser öffnest, muss hier ein Eintrag erscheinen (sonst kommt die Anfrage nicht am Tool an).');
  }
}

function renderSettings() {
  const s = state.settings || {};
  const langSel = $('setLanguage');
  if (langSel && document.activeElement !== langSel) langSel.value = s.language || i18n.getLang();
  if (document.activeElement !== $('setStartUrl')) $('setStartUrl').value = s.startUrl || '';
  if (document.activeElement !== $('setProxyBypass')) $('setProxyBypass').value = s.proxyBypass || '<local>';
  $('setOpenAll').checked = !!s.openAllOnStart;
  $('setMaximized').checked = s.startMaximized !== false;
  $('setHardware').checked = s.hardwareAcceleration !== false;
  if (document.activeElement !== $('setQualityMode')) $('setQualityMode').value = s.qualityMode || 'lowest';
  if (document.activeElement !== $('setPerformanceMode')) $('setPerformanceMode').value = s.performanceMode === 'balanced' ? 'balanced' : 'server';
  const mmValue = s.memoryMode === 'unload' ? 'smart' : (s.memoryMode || 'smart');
  if (document.activeElement !== $('setMemoryMode')) $('setMemoryMode').value = mmValue;
  if (document.activeElement !== $('setUnloadDelay')) $('setUnloadDelay').value = String(s.unloadDelaySec !== undefined ? s.unloadDelaySec : 120);
  $('setMuteInactive').checked = !!s.muteInactive;
  if (document.activeElement !== $('setProcessLimit')) $('setProcessLimit').value = String(s.rendererProcessLimit || 0);
  if (document.activeElement !== $('setJsHeap')) $('setJsHeap').value = String(s.jsHeapMb || 0);
  $('setRemoteEnabled').checked = !!s.remoteEnabled;
  if (document.activeElement !== $('setRemotePort')) $('setRemotePort').value = String(s.remotePort || 8787);
  if (document.activeElement !== $('setRemoteBind')) $('setRemoteBind').value = s.remoteBind || '0.0.0.0';
  if (document.activeElement !== $('setRemoteToken')) $('setRemoteToken').value = s.remoteToken || '';
  updateRemoteHint();
  $('setAutoWatchdog').checked = s.autoProxyWatchdog !== false;
  if (document.activeElement !== $('setAutoCheckMinutes')) $('setAutoCheckMinutes').value = String(s.autoProxyCheckMinutes !== undefined ? s.autoProxyCheckMinutes : 5);
  $('setAutoFetchGlobal').checked = !!s.autoIncludeGlobal;
  $('setAutoDownloadProxies').checked = s.autoDownloadProxies !== false;
  $('setAutoSupplyProfiles').checked = s.autoSupplyProfiles !== false;
  if (document.activeElement !== $('setAutoPoolRefreshHours')) $('setAutoPoolRefreshHours').value = String([1, 3, 6, 12, 24].includes(Number(s.autoProxyPoolRefreshHours)) ? Number(s.autoProxyPoolRefreshHours) : 6);
  $('setCloseToTray').checked = !!s.closeToTray;
  $('setAutoRetryTabs').checked = s.autoRetryTabs !== false;
}

function renderAll() {
  renderTabs();
  renderProfiles();
  renderProxies();
  renderSettings();
  renderAutoProgress(state.autoTest);
  renderProxyEvents();
  refreshProxySelect();
}

async function refresh() {
  try {
    state = await window.api.getState();
    syncLanguageFromSettings();
    renderAll();
  } catch (err) {
    showError(err, tr('Status konnte nicht geladen werden'));
  }
}

// ---------------------------------------------------------------------------
// Aktionen
// ---------------------------------------------------------------------------
async function onProfileAction(id, action) {
  const profile = profileById(id);
  if (!profile) return;
  try {
    if (action === 'open') {
      await window.api.openTab(id);
      toast(tr('Profil „{name}“ geöffnet', { name: profile.name }) + (profile.proxyMode !== 'direct' ? ' (' + tr('über') + ' ' + proxyLabel(profile) + ')' : ''));
    } else if (action === 'activate') {
      await window.api.activateTab(id);
    } else if (action === 'close') {
      await window.api.closeTab(id);
    } else if (action === 'pin') {
      state = await window.api.setProfilePinned(id);
      renderAll();
      toast(profile.pinned ? tr('Tab gelöst.') : tr('Tab angeheftet – bleibt immer vorn und schläft nie.'), 'success');
    } else if (action === 'clearCache') {
      state = await window.api.clearProfileCache(id);
      renderAll();
      toast(tr('Cache geleert (Login bleibt gespeichert).'), 'success');
    } else if (action === 'duplicate') {
      state = await window.api.duplicateProfile(id);
      renderAll();
      toast(tr('Profil kopiert – der Login darin ist neu/leer, die Proxy-Einstellungen wurden übernommen.'), 'success');
    } else if (action === 'edit') {
      openProfileModal(profile);
    } else if (action === 'delete') {
      const ok = await showConfirm(
        tr('Profil löschen?'),
        tr('Profil „{name}“ wird gelöscht – inklusive gespeichertem Twitch-Login, Cookies und Cache dieses Profils.\n\nDas ist nicht rückgängig zu machen.', { name: profile.name }),
        tr('Profil löschen')
      );
      if (!ok) return;
      state = await window.api.deleteProfile(id);
      delete ipResults[id];
      renderAll();
      toast(tr('Profil gelöscht'), 'success');
    } else if (action === 'testIp') {
      ipResults[id] = { text: tr('⏳ IP wird über {label} geprüft …', { label: proxyLabel(profile) }) };
      renderProfiles();
      try {
        const info = await window.api.testProfileIp(id);
        let ipText = tr('IP: {ip}', { ip: info.ip });
        if (info.country) ipText += ' · ' + info.country + (info.city ? ' (' + info.city + ')' : '');
        if (info.isp) ipText += '\n' + info.isp;
        if (info.ms) ipText += '\n' + tr('Antwortzeit: {ms} ms', { ms: info.ms });
        ipResults[id] = { text: ipText };
      } catch (err) {
        ipResults[id] = { text: '❌ ' + looseText((err && err.message) || tr('Verbindung fehlgeschlagen')), error: true };
      }
      renderProfiles();
    }
  } catch (err) {
    showError(err);
  }
}

async function onProxyAction(id, action) {
  const entry = state.proxies.find((p) => p.id === id);
  if (!entry) return;
  try {
    if (action === 'test') {
      proxyIpResults[id] = { text: tr('⏳ Proxy wird getestet …') };
      renderProxies();
      try {
        const info = await window.api.testProxy(id);
        let proxyText = tr('Ausgang: {ip}', { ip: info.ip });
        if (info.country) proxyText += ' · ' + info.country;
        if (info.isp) proxyText += ' · ' + info.isp;
        if (info.ms) proxyText += ' · ' + info.ms + ' ms';
        proxyIpResults[id] = { text: proxyText };
      } catch (err) {
        proxyIpResults[id] = { text: '❌ ' + looseText((err && err.message) || tr('Verbindung fehlgeschlagen')), error: true };
      }
      renderProxies();
    } else if (action === 'edit') {
      openProxyModal(entry);
    } else if (action === 'delete') {
      const ok = await showConfirm(
        tr('Proxy löschen?'),
        tr('Proxy „{name}“ ({label}) wird aus dem Pool entfernt.', { name: entry.name, label: proxyLabel(entry) }) + '\n' +
        (entry.assignedProfiles > 0
          ? tr('{count} Profil(e) nutzen ihn noch – sie fallen danach auf „Direkt“ zurück.', { count: entry.assignedProfiles })
          : tr('Kein Profil nutzt ihn aktuell.')),
        tr('Proxy löschen')
      );
      if (!ok) return;
      state = await window.api.deleteProxy(id);
      delete proxyIpResults[id];
      renderAll();
      toast(tr('Proxy gelöscht'), 'success');
    }
  } catch (err) {
    showError(err);
  }
}

// ---------------------------------------------------------------------------
// Profil-Dialog
// ---------------------------------------------------------------------------
function renderColorSwatches() {
  const wrap = $('pfColors');
  wrap.innerHTML = '';
  for (const c of COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'color-swatch' + (c === selectedColor ? ' selected' : '');
    b.style.background = c;
    b.title = c;
    b.addEventListener('click', () => {
      selectedColor = c;
      renderColorSwatches();
    });
    wrap.appendChild(b);
  }
}
renderColorSwatches();

function refreshProxySelect() {
  const sel = $('pfProxyPool');
  const current = sel.value;
  sel.innerHTML = '';
  if (!state.proxies.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = tr('– noch keine Proxys im Pool –');
    sel.appendChild(o);
    return;
  }
  for (const px of state.proxies) {
    const o = document.createElement('option');
    o.value = px.id;
    o.textContent = px.name + ' (' + px.proxyLabel + ')';
    sel.appendChild(o);
  }
  if (current) sel.value = current;
}

function updateProfileProxyFields() {
  const mode = $('pfProxyMode').value;
  $('pfProxyPoolWrap').hidden = mode !== 'pool';
  $('pfProxyRawWrap').hidden = mode !== 'custom';
}
$('pfProxyMode').addEventListener('change', updateProfileProxyFields);

function openProfileModal(profile) {
  const isNew = !profile;
  $('profileModalTitle').textContent = isNew ? tr('Neues Profil') : tr('Profil bearbeiten');
  $('pfId').value = profile ? profile.id : '';
  $('pfName').value = profile ? profile.name : '';
  selectedColor = (profile && profile.color) || COLORS[state.profiles.length % COLORS.length];
  renderColorSwatches();
  $('pfProxyMode').value = profile ? (profile.proxyMode || 'auto') : 'auto';
  refreshProxySelect();
  if (profile && profile.proxyId) $('pfProxyPool').value = profile.proxyId;
  $('pfProxyRaw').value = profile ? (profile.proxyRaw || '') : '';
  $('pfUserAgent').value = profile ? (profile.userAgent || '') : '';
  $('pfHomepage').value = profile ? (profile.homepage || '') : '';
  updateProfileProxyFields();
  openModal('profileModal');
  setTimeout(() => $('pfName').focus(), 30);
}

$('profileForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const mode = $('pfProxyMode').value;
  const payload = {
    id: $('pfId').value || '',
    name: $('pfName').value,
    color: selectedColor,
    proxyMode: mode,
    proxyId: $('pfProxyPool').value || '',
    proxyRaw: $('pfProxyRaw').value,
    userAgent: $('pfUserAgent').value,
    homepage: $('pfHomepage').value,
  };
  try {
    state = await window.api.saveProfile(payload);
    closeModal('profileModal');
    renderAll();
    toast(mode === 'direct' ? tr('Profil gespeichert (direkte Verbindung)') : tr('Profil gespeichert'), 'success');
  } catch (err) {
    showError(err);
  }
});

// ---------------------------------------------------------------------------
// Proxy-Dialog
// ---------------------------------------------------------------------------
function openProxyModal(entry) {
  $('proxyModalTitle').textContent = entry ? tr('Proxy bearbeiten') : tr('Neuer Proxy');
  $('pxId').value = entry ? entry.id : '';
  $('pxName').value = entry ? entry.name : '';
  $('pxRaw').value = entry ? (entry.proxyRaw || '') : '';
  openModal('proxyModal');
  setTimeout(() => $('pxRaw').focus(), 30);
}

$('proxyForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    state = await window.api.saveProxy({
      id: $('pxId').value || '',
      name: $('pxName').value,
      proxyRaw: $('pxRaw').value,
    });
    closeModal('proxyModal');
    renderAll();
    toast(tr('Proxy gespeichert'), 'success');
  } catch (err) {
    showError(err);
  }
});

// ---------------------------------------------------------------------------
// Toolbar, Navbar, Einstellungen
// ---------------------------------------------------------------------------
function wire(id, fn) {
  const el = $(id);
  if (el) el.addEventListener('click', fn);
}
wire('addProfileBtnTop', () => openProfileModal(null));
wire('addProfileBtn', () => openProfileModal(null));
wire('addProfileBtnEmpty', () => openProfileModal(null));
wire('addProxyBtn', () => openProxyModal(null));
wire('openAllBtn', async () => { try { await window.api.openAllTabs(); } catch (e) { showError(e); } });
wire('openAllBtn2', async () => { try { await window.api.openAllTabs(); } catch (e) { showError(e); } });
wire('closeAllBtn', async () => { try { await window.api.closeAllTabs(); } catch (e) { showError(e); } });
wire('reloadAllTabsBtn', async () => {
  try {
    await window.api.reloadAllTabs();
    toast(tr('Alle geladenen Tabs werden neu geladen …'));
  } catch (e) { showError(e); }
});
wire('unloadInactiveBtn', async () => {
  try {
    await window.api.unloadInactiveTabs();
    toast(tr('Nicht spielende Hintergrund-Tabs wurden entladen (💤 schlafen jetzt).'), 'success');
  } catch (e) { showError(e); }
});
wire('reopenTabBtn', async () => {
  try { await window.api.reopenClosedTab(); } catch (e) { showError(e); }
});
wire('testAllIpsBtn', async () => {
  const btn = $('testAllIpsBtn');
  const box = $('allIpResults');
  if (!box) return;
  box.hidden = false;
  box.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'all-ip-head';
  head.textContent = tr('⏳ Alle Profile werden getestet …');
  box.appendChild(head);
  if (btn) btn.disabled = true;
  try {
    const results = await window.api.testAllProfileIps();
    box.innerHTML = '';
    let okCount = 0;
    for (const r of results) {
      const line = document.createElement('div');
      if (r.ok) {
        okCount++;
        const geo = (r.country || '') + (r.city ? ' (' + r.city + ')' : '');
        line.textContent = '✅ ' + r.name + ': ' + r.ip + (geo ? ' · ' + geo : '') + ' · ' + r.ms + ' ms';
        let ipText = tr('IP: {ip}', { ip: r.ip });
        if (r.country) ipText += ' · ' + r.country + (r.city ? ' (' + r.city + ')' : '');
        if (r.isp) ipText += '\n' + r.isp;
        ipResults[r.id] = { text: ipText };
      } else {
        line.className = 'ip-result-line error';
        line.textContent = '❌ ' + r.name + ': ' + looseText(r.error || tr('Verbindung fehlgeschlagen'));
        ipResults[r.id] = { text: '❌ ' + looseText(r.error || tr('Verbindung fehlgeschlagen')), error: true };
      }
      box.appendChild(line);
    }
    const sum = document.createElement('div');
    sum.className = 'all-ip-head';
    sum.textContent = tr('Ergebnis: {ok}/{total} Profile erreichbar.', { ok: okCount, total: results.length });
    box.insertBefore(sum, box.firstChild);
    renderProfiles();
    toast(tr('IP-Test fertig: {ok}/{total} erreichbar.', { ok: okCount, total: results.length }), okCount === results.length ? 'success' : 'error');
  } catch (err) {
    head.textContent = '❌ ' + looseText((err && err.message) || tr('Fehler beim IP-Test'));
    showError(err);
  } finally {
    if (btn) btn.disabled = false;
  }
});

// --- Live-Galerie ------------------------------------------------------------
let galleryTimer = null;
let galleryBusy = false;
async function refreshGallery(force) {
  const grid = $('galleryGrid');
  const status = $('galleryStatus');
  if (!grid || galleryBusy || !window.api.getThumbnails) return;
  galleryBusy = true;
  if (status) status.textContent = tr('⏳ Vorschauen werden aufgenommen …');
  let items = [];
  try {
    items = await window.api.getThumbnails(!!force);
  } catch (err) {
    if (status) status.textContent = '❌ ' + looseText((err && err.message) || tr('Fehler'));
    galleryBusy = false;
    return;
  }
  grid.innerHTML = '';
  if (!items.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = tr('Keine geöffneten Tabs. Öffne ein Profil, dann erscheinen hier die Live-Vorschauen.');
    grid.appendChild(p);
  }
  for (const it of items) {
    const card = document.createElement('div');
    card.className = 'gallery-card';
    if (it.thumb) {
      const img = document.createElement('img');
      img.alt = it.name || '';
      img.src = it.thumb;
      card.appendChild(img);
    } else {
      const ph = document.createElement('div');
      ph.className = 'gallery-placeholder';
      ph.textContent = it.sleeping ? tr('💤 schläft') : tr('Kein Bild');
      card.appendChild(ph);
    }
    const cap = document.createElement('div');
    cap.className = 'gallery-caption';
    cap.textContent = (it.name || '') + (it.title && it.title !== it.name ? ' · ' + it.title : '') + (it.error ? ' · ' + tr('⚠ Fehler') : '');
    card.appendChild(cap);
    if (!it.sleeping) {
      const shotBtn = document.createElement('button');
      shotBtn.type = 'button';
      shotBtn.className = 'btn btn-ghost btn-small gallery-shot';
      shotBtn.textContent = tr('📸 Screenshot speichern');
      shotBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        try {
          const res = await window.api.saveScreenshot(it.id);
          if (res && !res.canceled) toast(tr('Screenshot gespeichert: {path}', { path: res.path }), 'success');
        } catch (err2) { showError(err2); }
      });
      card.appendChild(shotBtn);
    }
    card.addEventListener('click', async () => {
      closeGallery();
      try { await window.api.activateTab(it.id); } catch (e) { showError(e); }
    });
    grid.appendChild(card);
  }
  if (status) status.textContent = tr('{count} offene Tabs – Klick auf ein Bild wechselt dorthin. Aktualisiert sich automatisch.', { count: items.length });
  galleryBusy = false;
}
function openGallery() {
  const ov = $('galleryOverlay');
  if (!ov) return;
  ov.hidden = false;
  refreshGallery();
  if (galleryTimer) clearInterval(galleryTimer);
  const galleryInterval = state && state.settings && state.settings.performanceMode === 'balanced' ? 5000 : 15000;
  galleryTimer = setInterval(() => {
    const el = $('galleryOverlay');
    if (el && !el.hidden) refreshGallery(false);
  }, galleryInterval);
}
function closeGallery() {
  const ov = $('galleryOverlay');
  if (ov) ov.hidden = true;
  if (galleryTimer) { clearInterval(galleryTimer); galleryTimer = null; }
}
wire('galleryBtn', () => openGallery());
wire('galleryCloseBtn', () => closeGallery());
wire('galleryRefreshBtn', () => { refreshGallery(true); });

let alwaysOnTop = false;
wire('alwaysOnTopBtn', async () => {
  alwaysOnTop = !alwaysOnTop;
  try {
    await window.api.setAlwaysOnTop(alwaysOnTop);
    const b = $('alwaysOnTopBtn');
    if (b) b.classList.toggle('btn-accent', alwaysOnTop);
    toast(alwaysOnTop ? tr('🔝 Fenster bleibt immer im Vordergrund.') : tr('Vordergrund-Modus aus.'), 'success');
  } catch (e) {
    alwaysOnTop = !alwaysOnTop;
    showError(e);
  }
});
wire('managerTab', () => window.api.activateTab('manager'));

wire('remoteTestBtn', async () => {
  if (!window.api.remoteTest) { toast(tr('Bitte App neu starten (Update).'), 'error'); return; }
  const btn = $('remoteTestBtn');
  const out = $('remoteTestResult');
  btn.disabled = true;
  out.textContent = tr('⏳ Prüfe …');
  try {
    const res = await window.api.remoteTest();
    out.textContent = (res.steps || []).map((s) => (s.ok ? '✅ ' : '❌ ') + looseText(s.label) + (s.detail ? ' – ' + looseText(s.detail) : '')).join('\n');
  } catch (err) {
    out.textContent = '❌ ' + looseText((err && err.message) || err);
  }
  btn.disabled = false;
});

async function copyDonateAddress() {
  const addr = ($('donateAddress') && $('donateAddress').textContent || '').trim();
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
  } catch (e) { showError(e); }
}
wire('copyDonateBtn', copyDonateAddress);
wire('donateBtnTop', copyDonateAddress);

wire('genRemoteTokenBtn', () => {
  const arr = new Uint8Array(24);
  (window.crypto || window.msCrypto).getRandomValues(arr);
  const tok = Array.from(arr).map((n) => n.toString(16).padStart(2, '0')).join('');
  $('setRemoteToken').value = tok;
  toast(tr('Neues Token erzeugt – Einstellungen speichern, dann im Browser damit verbinden.'), 'success');
});

let autoTestRunning = false;
function renderAutoProgress(at) {
  if (!at) return;
  const bar = $('autoTestProgress');
  const txt = $('autoTestResult');
  if (!bar || !txt) return;
  const labels = {
    clean: tr('Alte Pool-Proxys werden geprüft (tote werden gelöscht)'),
    assign: tr('Auto-Profile bekommen neue Proxys zugewiesen'),
    listen: tr('Listen werden geladen'),
    geo: tr('Globale Liste wird auf DE/US/GB gefiltert'),
    testen: tr('Proxys werden getestet'),
    import: tr('DE/US/GB-Proxys werden in den Pool übernommen'),
    done: tr('Fertig'),
    error: tr('Fehler'),
  };
  if (at.running || at.phase === 'done' || at.phase === 'error') {
    bar.hidden = false;
    bar.max = Math.max(at.total || 1, 1);
    bar.value = at.done || 0;
    if (at.phase === 'error') {
      txt.textContent = tr('❌ {error}', { error: looseText(at.error || tr('Unbekannter Fehler')) });
    } else if (at.phase === 'done') {
      txt.textContent = tr('✅ Fertig: {total} Kandidaten geprüft · {alive} erreichbar · {de} mit DE/US/GB-Ausgang · {added} neue Proxys (DE/US/GB) übernommen.', { total: at.total, alive: at.alive, de: at.de, added: at.added }) +
        (at.removed ? ' ' + tr('{removed} alte tote Proxys gelöscht.', { removed: at.removed }) : '');
    } else {
      txt.textContent = tr('⏳ {phase} … {done}/{total} geprüft · lebend: {alive}', { phase: labels[at.phase] || looseText(at.phase), done: at.done, total: at.total, alive: at.alive });
    }
  }
}



if (window.api && window.api.onAutoTestProgress) {
  window.api.onAutoTestProgress(async (at) => {
    renderAutoProgress(at);
    if (at && (at.phase === 'done' || at.phase === 'error')) {
      await refresh();
    }
  });
}

wire('exportBtn', async () => {
  try {
    const res = await window.api.exportConfig();
    if (!res.canceled) toast(tr('Konfiguration exportiert: {path}', { path: res.path }), 'success');
  } catch (err) { showError(err); }
});
wire('importBtn', async () => {
  const ok = await showConfirm(
    tr('Konfiguration importieren?'),
    tr('Die importierte Datei ersetzt alle aktuellen Profile, Proxys und Einstellungen dieser App.\n\nWeiter?'),
    tr('Importieren')
  );
  if (!ok) return;
  try {
    const res = await window.api.importConfig();
    if (!res.canceled) {
      if (res.state) state = res.state;
      renderAll();
      toast(tr('Konfiguration importiert'), 'success');
    }
  } catch (err) { showError(err); }
});

els.backBtn.addEventListener('click', () => window.api.navigate('back'));
els.forwardBtn.addEventListener('click', () => window.api.navigate('forward'));
els.reloadBtn.addEventListener('click', () => window.api.navigate('reload'));
els.homeBtn.addEventListener('click', () => window.api.navigate('home'));
els.closeTabBtn.addEventListener('click', () => {
  const active = (state.tabs && state.tabs.activeTabId) || '';
  if (active && active !== 'manager') window.api.closeTab(active);
});
els.addressInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    window.api.navigate('load', els.addressInput.value);
    els.addressInput.blur();
  }
});
els.testActiveIpBtn.addEventListener('click', () => {
  const active = (state.tabs && state.tabs.activeTabId) || '';
  if (active && active !== 'manager') onProfileAction(active, 'testIp');
});

els.searchInput.addEventListener('input', () => renderProfiles());
if (els.profileSort) {
  try { els.profileSort.value = localStorage.getItem('tmb-profile-sort') || 'custom'; } catch (_) { /* ignorieren */ }
  els.profileSort.addEventListener('change', () => {
    try { localStorage.setItem('tmb-profile-sort', els.profileSort.value); } catch (_) { /* ignorieren */ }
    renderProfiles();
  });
}

const langSelInit = $('setLanguage');
if (langSelInit) langSelInit.addEventListener('change', () => {
  const code = langSelInit.value;
  if (state.settings) state.settings.language = code;
  i18n.setLang(code);
  try { localStorage.setItem('tmb_lang', code); } catch (_) { /* ignorieren */ }
  renderAll();
  langSelInit.value = code;
});

$('settingsForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const old = Object.assign({}, state.settings);
  const payload = {
    startUrl: $('setStartUrl').value.trim(),
    proxyBypass: $('setProxyBypass').value.trim(),
    openAllOnStart: $('setOpenAll').checked,
    startMaximized: $('setMaximized').checked,
    hardwareAcceleration: $('setHardware').checked,
    performanceMode: $('setPerformanceMode').value,
    qualityMode: $('setQualityMode').value,
    memoryMode: $('setMemoryMode').value,
    unloadDelaySec: parseInt($('setUnloadDelay').value, 10),
    muteInactive: $('setMuteInactive').checked,
    rendererProcessLimit: parseInt($('setProcessLimit').value, 10) || 0,
    jsHeapMb: parseInt($('setJsHeap').value, 10) || 0,
    language: $('setLanguage') ? $('setLanguage').value : ((state.settings && state.settings.language) || 'de'),
    remoteEnabled: $('setRemoteEnabled').checked,
    remotePort: parseInt($('setRemotePort').value, 10) || 8787,
    remoteBind: $('setRemoteBind').value,
    remoteToken: $('setRemoteToken').value.trim(),
    autoProxyWatchdog: $('setAutoWatchdog').checked,
    autoProxyCheckMinutes: parseInt($('setAutoCheckMinutes').value, 10) || 0,
    autoIncludeGlobal: $('setAutoFetchGlobal').checked,
    autoDownloadProxies: $('setAutoDownloadProxies').checked,
    autoSupplyProfiles: $('setAutoSupplyProfiles').checked,
    autoProxyPoolRefreshHours: parseInt($('setAutoPoolRefreshHours').value, 10) || 6,
    closeToTray: $('setCloseToTray').checked,
    autoRetryTabs: $('setAutoRetryTabs').checked,
  };
  try {
    state = await window.api.saveSettings(payload);
    renderAll();
    const notes = [];
    if (old.language !== payload.language) notes.push(tr('Sprache gespeichert'));
    if (old.hardwareAcceleration !== payload.hardwareAcceleration) notes.push(tr('Hardwarebeschleunigung: Neustart nötig.'));
    if (old.autoProxyWatchdog !== payload.autoProxyWatchdog || old.autoProxyCheckMinutes !== payload.autoProxyCheckMinutes || old.autoIncludeGlobal !== payload.autoIncludeGlobal || old.autoDownloadProxies !== payload.autoDownloadProxies || old.autoProxyPoolRefreshHours !== payload.autoProxyPoolRefreshHours || old.autoSupplyProfiles !== payload.autoSupplyProfiles) notes.push(tr('Auto-Proxy/Pool-Einstellungen gelten sofort – der Pool läuft im Hintergrund weiter.'));
    if (old.remoteEnabled !== payload.remoteEnabled || old.remotePort !== payload.remotePort || old.remoteBind !== payload.remoteBind || old.remoteToken !== payload.remoteToken) notes.push(tr('Fernsteuerung wird (neu) gestartet – Adresse/Token siehe Fernsteuerungs-Box oben.'));
    if (old.rendererProcessLimit !== payload.rendererProcessLimit || old.jsHeapMb !== payload.jsHeapMb) notes.push(tr('Prozess-Limit/JS-Speicher: Neustart nötig.'));
    if (old.performanceMode !== payload.performanceMode) notes.push(tr('Leistungsmodus gewechselt: Hintergrund-Last gilt sofort, Prozess-Limit/JS-Speicher/Hardwarebeschleunigung nach Neustart.'));
    if (old.qualityMode !== payload.qualityMode) notes.push(tr('Qualität wird auf geöffnete Streams angewendet.'));
    if (old.memoryMode !== payload.memoryMode || old.unloadDelaySec !== payload.unloadDelaySec) notes.push(tr('RAM-Modus gilt sofort – spielende Streams bleiben offen und laufen weiter.'));
    if (old.openAllOnStart !== payload.openAllOnStart) notes.push(tr('„Alle beim Start öffnen“ gilt ab dem nächsten Start.'));
    $('settingsHint').textContent = notes.join(' ');
    toast(tr('Einstellungen gespeichert'), 'success');
  } catch (err) {
    showError(err);
  }
});

// ESC schließt offene Dialoge
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if (!$('confirmModal').hidden) closeConfirm(false);
  else if (!$('profileModal').hidden) closeModal('profileModal');
  else if (!$('proxyModal').hidden) closeModal('proxyModal');
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
if (window.api && window.api.onRemoteStatusChanged) {
  window.api.onRemoteStatusChanged(() => { refresh(); });
}
if (window.api && window.api.onStateChanged) {
  window.api.onStateChanged((data) => {
    if (data) { state = data; syncLanguageFromSettings(); renderAll(); }
  });
}
if (window.api && window.api.onTabsChanged) {
  window.api.onTabsChanged((data) => {
    state.tabs = data;
    renderTabs();
    renderProfiles(); // Status (offen/geschlossen) aktuell halten
  });
}
refresh().then(sendLayout);
