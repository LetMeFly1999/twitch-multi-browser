'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { app, BrowserWindow, WebContentsView, Menu, Tray, nativeImage, session, ipcMain, net, safeStorage, dialog } = require('electron');
const { parseProxy, electronProxyRules, maskProxy, proxyToRaw } = require('./proxy');
const { createRemoteServer } = require('./remote-server');

// ---------------------------------------------------------------------------
// Speicher (Profiles / Proxys / Settings) in userData, Passwoerter verschluesselt
// ---------------------------------------------------------------------------
const COLORS = ['#9146ff', '#00a8fc', '#e91e63', '#ff9800', '#4caf50', '#009688', '#795548', '#607d8b', '#f44336', '#3f51b5'];
const DATA_FILE = path.join(app.getPath('userData'), 'profiles-data.json');

const DEFAULT_SETTINGS = {
  startUrl: 'https://www.twitch.tv',
  proxyBypass: '<local>',
  openAllOnStart: false,
  startMaximized: true,
  performanceMode: 'server', // 'server' = maximal sparsam (VPS), 'balanced' = mehr Komfort
  hardwareAcceleration: false, // Server-Standard: keine virtuelle GPU auf dem VPS belasten
  // RAM-Sparmodus: 'smart' = spielende Streams laufen weiter (nie pausieren/entladen),
  // nur pausierte inaktive Tabs werden entladen. 'throttle' = drosseln/stumm (kann pausieren),
  // 'keep' = nie entladen. 'unload' (Altname) wird wie 'smart' behandelt.
  memoryMode: 'smart',
  unloadDelaySec: 15, // pausierte inaktive Tabs nach X Sekunden entladen (-1 = nie)
  muteInactive: false, // Standard: Hintergrund-Streams bleiben hoerbar (nicht pausieren/stumm)
  // Stream-Qualitaet: 'lowest' | '360' | '480' | '720' | 'off'
  qualityMode: 'lowest',
  // Chromium-Startschalter (wirken ab Neustart)
  rendererProcessLimit: 3, // 0 = Standard
  jsHeapMb: 384, // 0 = Standard
  // Auto-Proxy: zuweisen + bei Ausfall automatisch ersetzen
  autoProxyWatchdog: true,
  autoProxyCheckMinutes: 10,
  autoIncludeGlobal: false,
  closeToTray: false, // Fenster schließen -> in Tray legen statt beenden (Streams laufen weiter)
  autoRetryTabs: true, // Tabs bei Ladefehlern/Absturz bis zu 3x automatisch neu laden
  autoDownloadProxies: true, // Proxy-Pool automatisch laufen lassen (laden/pflegen/ersetzen, DE/GB/US)
  autoProxyPoolRefreshHours: 6, // Automatische Pool-Pflege spaetestens alle X Stunden
  autoSupplyProfiles: true, // Alle Profile automatisch aus dem Pool versorgen (ausser bewusst gewaehltes Direkt)
  lastAutoDownloadAt: '', // ISO-Zeit des letzten automatischen Listen-Downloads
  // Fernsteuerung (Web-Panel)
  remoteEnabled: false,
  remotePort: 8787,
  remoteBind: '0.0.0.0', // '0.0.0.0' (LAN/VPN) | '127.0.0.1' (nur lokal)
  remoteToken: '',
  language: 'de', // Oberflaechen-Sprache: 'de' | 'en' | 'es' | 'tr' | 'fr' | 'ru'
};

function encryptSecret(plain) {
  if (!plain) return '';
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(String(plain)).toString('base64');
    }
  } catch (_) { /* Fallback unten */ }
  return 'plain:' + String(plain);
}

function decryptSecret(stored) {
  if (!stored) return '';
  const s = String(stored);
  if (s.startsWith('plain:')) return s.slice(6);
  if (s.startsWith('enc:')) {
    try {
      return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64'));
    } catch (_) {
      return '';
    }
  }
  return s; // Altformat / Klartext
}

function loadStoreSync() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const store = {
      profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
      proxies: Array.isArray(parsed.proxies) ? parsed.proxies : [],
      settings: Object.assign({}, DEFAULT_SETTINGS, parsed.settings || {}),
    };
    // Einmalige Server-Optimierung fuer bestehende Installationen (noch kein Leistungsmodus gespeichert)
    if (!parsed.settings || parsed.settings.performanceMode === undefined) {
      store.settings.performanceMode = 'server';
      store.settings.hardwareAcceleration = false;
      const pl0 = Number(store.settings.rendererProcessLimit);
      store.settings.rendererProcessLimit = Number.isFinite(pl0) && pl0 > 0 ? Math.min(pl0, 3) : 3;
      const heap0 = Number(store.settings.jsHeapMb);
      store.settings.jsHeapMb = Number.isFinite(heap0) && heap0 > 0 ? Math.min(heap0, 384) : 384;
      const delay0 = Number(store.settings.unloadDelaySec);
      store.settings.unloadDelaySec = Number.isFinite(delay0) && delay0 >= 0 ? Math.min(delay0, 15) : 15;
      if (Number(store.settings.autoProxyCheckMinutes) === 5) store.settings.autoProxyCheckMinutes = 10;
    }
    // Passwoerter im Speicher entschluesseln
    for (const p of store.proxies) if (p.proxy) p.proxy.password = decryptSecret(p.proxy.password);
    for (const p of store.profiles) if (p.proxy) p.proxy.password = decryptSecret(p.proxy.password);
    return store;
  } catch (_) {
    return { profiles: [], proxies: [], settings: Object.assign({}, DEFAULT_SETTINGS) };
  }
}

let store = loadStoreSync();

/** Server-Modus ist Standard: Hintergrund-Tabs klein/gedrosselt, weniger Prozesse, ruhigere Tests/Streams. */
function isServerPerformanceMode() {
  return !store.settings || store.settings.performanceMode !== 'balanced';
}

function saveStore() {
  const clone = JSON.parse(JSON.stringify(store));
  for (const p of clone.proxies) if (p.proxy) p.proxy.password = encryptSecret(p.proxy.password);
  for (const p of clone.profiles) if (p.proxy) p.proxy.password = encryptSecret(p.proxy.password);
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(clone, null, 2), 'utf8');
}

// Startschalter muessen vor app.ready gesetzt werden
const serverPerfAtBoot = !store.settings.performanceMode || store.settings.performanceMode !== 'balanced';
if (serverPerfAtBoot || store.settings.hardwareAcceleration === false) {
  try { app.disableHardwareAcceleration(); } catch (_) { /* nicht kritisch */ }
}
try {
  const s0 = store.settings;
  const processLimit = serverPerfAtBoot
    ? Math.min(Number(s0.rendererProcessLimit) > 0 ? Number(s0.rendererProcessLimit) : 3, 3)
    : Number(s0.rendererProcessLimit) || 0;
  if (processLimit > 0) {
    app.commandLine.appendSwitch('renderer-process-limit', String(processLimit));
  }
  const heapMb = serverPerfAtBoot
    ? Math.min(Number(s0.jsHeapMb) > 0 ? Number(s0.jsHeapMb) : 384, 384)
    : Number(s0.jsHeapMb) || 0;
  if (heapMb > 0) {
    app.commandLine.appendSwitch('js-flags', '--max-old-space-size=' + heapMb + ' --max-semi-space-size=' + (serverPerfAtBoot ? '8' : '16'));
  }
  // Cache aggressiver verwerfen -> weniger RAM-Druck unter vielen Tabs
  app.commandLine.appendSwitch('aggressive-cache-discard');
  app.commandLine.appendSwitch('disk-cache-size', serverPerfAtBoot ? '8388608' : '33554432');
  app.commandLine.appendSwitch(
    'disable-features',
    'Translate,MediaRouter,OptimizationHints,SpareRendererForSitePerProcess' +
      (serverPerfAtBoot ? ',CalculateNativeWinOcclusion' : '')
  );
  if (serverPerfAtBoot) {
    app.commandLine.appendSwitch('force-device-scale-factor', '1');
  }
  app.commandLine.appendSwitch('enable-features', 'IntensiveWakeUpThrottling');
} catch (_) { /* ignorieren */ }

// ---------------------------------------------------------------------------
// Hilfsfunktionen: Profile / Proxys
// ---------------------------------------------------------------------------
function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
}

function findProfile(id) {
  return store.profiles.find((p) => p.id === id) || null;
}

function findProxy(id) {
  return store.proxies.find((p) => p.id === id) || null;
}

/** Effektiven Proxy eines Profils aufloesen (direkt / eigener / aus Pool). */
function resolveProxy(profile) {
  if (!profile) return null;
  if (profile.proxyMode === 'auto') {
    const assigned = profile.autoProxyId ? findProxy(profile.autoProxyId) : null;
    return assigned ? assigned.proxy : null;
  }
  if (profile.proxyMode === 'pool') {
    const pool = findProxy(profile.proxyId);
    return pool ? pool.proxy : null;
  }
  if (profile.proxyMode === 'custom') return profile.proxy || null;
  return null;
}

function profileProxyLabel(profile) {
  if (profile.proxyMode === 'auto') {
    const assigned = profile.autoProxyId ? findProxy(profile.autoProxyId) : null;
    return assigned
      ? '\u{1F916} Auto \u00B7 ' + maskProxy(assigned.proxy) + ' \u00B7 ' + assigned.name
      : '\u{1F916} Auto \u00B7 kein Proxy zugewiesen';
  }
  const px = resolveProxy(profile);
  if (!px) return 'Direkt (eigene IP)';
  if (profile.proxyMode === 'pool') {
    const pool = findProxy(profile.proxyId);
    return maskProxy(px) + (pool ? ' · Pool: ' + pool.name : '');
  }
  return maskProxy(px);
}

// ---------------------------------------------------------------------------
// Sessions: je Profil eine persistente Partition -> eigener Twitch-Login bleibt
// ---------------------------------------------------------------------------
const sessionLoginRegistered = new Set();
const sessionProxyGetters = new Map(); // Session -> aktuelle Getter-Funktion (fuer gepoolte Test-Sessions)

async function applyProxyToSession(ses, proxy) {
  const bypass = store.settings.proxyBypass || '<local>';
  if (!proxy) {
    await ses.setProxy({ mode: 'direct' });
    return;
  }
  await ses.setProxy({ mode: 'fixed_servers', proxyRules: electronProxyRules(proxy), proxyBypassRules: bypass });
}

function registerProxyLogin(ses, getProxy) {
  const alreadyRegistered = sessionProxyGetters.has(ses);
  sessionProxyGetters.set(ses, getProxy); // bei gepoolten Sessions den aktuellen Getter uebernehmen
  if (alreadyRegistered) return;
  sessionLoginRegistered.add(ses);
  ses.on('login', (event, _webContents, _request, authInfo, callback) => {
    if (!authInfo || !authInfo.isProxy) return; // nur Proxy-Login behandeln
    const getter = sessionProxyGetters.get(ses);
    const proxy = getter ? getter() : null;
    if (proxy && proxy.username) {
      callback(proxy.username, proxy.password || '');
    }
  });
}

function getProfileSession(profile) {
  const ses = session.fromPartition('persist:twitch-profile-' + profile.id);
  registerProxyLogin(ses, () => resolveProxy(findProfile(profile.id)));
  return ses;
}

// ---------------------------------------------------------------------------
// Stream-Qualitaet: kleinste verfuegbare Aufloesung erzwingen
// 1) localStorage 'video-quality' wird VOR dem Laden des Players gesetzt
//    (Page.addScriptToEvaluateOnNewDocument) -> Player startet direkt klein.
// 2) Fallback: Menue-Automatik (Einstellungen -> Qualitaet -> Zieloption),
//    Sichtbarkeit des Menues wird dabei kurz ausgeblendet (Ghost).
// ---------------------------------------------------------------------------
const QUALITY_IDS = { lowest: '160p30', '360': '360p30', '480': '480p30', '720': '720p30' };
const QUALITY_CAPS = { lowest: 0, '360': 360, '480': 480, '720': 720, off: 0 };

function qualityInfo() {
  const mode = store.settings.qualityMode || 'lowest';
  return { mode, qid: QUALITY_IDS[mode] || '', cap: QUALITY_CAPS[mode] || 0 };
}

/**
 * Haelt Streams am Laufen: Dem Player wird dauerhaft "sichtbar/fokussiert"
 * gemeldet (sonst drosselt/pausiert Twitch/Chromium Hintergrund-Tabs) und
 * der Wiedergabezustand wird getrackt, damit der RAM-Sparmodus nur
 * pausierte Tabs entlaedt.
 */
function buildKeepPlayingBootstrap() {
  return `
(() => {
  try { Object.defineProperty(document, 'hidden', { get: function () { return false; }, configurable: true }); } catch (e) {}
  try { Object.defineProperty(document, 'visibilityState', { get: function () { return 'visible'; }, configurable: true }); } catch (e) {}
  try { Object.defineProperty(document, 'webkitHidden', { get: function () { return false; }, configurable: true }); } catch (e) {}
  try { document.hasFocus = function () { return true; }; } catch (e) {}
  try { document.dispatchEvent(new Event('visibilitychange')); } catch (e) {}
  if (!window.__tmbPlayback) {
    var st = { playing: false };
    window.__tmbPlayback = st;
    var upd = function () {
      try {
        var v = document.querySelector('video');
        st.playing = !!(v && !v.paused && v.readyState >= 2 && v.currentTime > 0);
      } catch (e) { st.playing = false; }
    };
    document.addEventListener('play', upd, true);
    document.addEventListener('pause', upd, true);
    document.addEventListener('playing', upd, true);
    document.addEventListener('emptied', upd, true);
    setInterval(upd, 3000);
    upd();
  }
})();
`;
}

function buildQualityBootstrap() {
  const q = qualityInfo();
  const code = `
(() => {
  var CFG = { mode: '__MODE__', qid: '__QID__', cap: __CAP__ };
  try {
    if (CFG.mode !== 'off' && CFG.qid) {
      window.localStorage.setItem('video-quality', JSON.stringify({ default: CFG.qid }));
    }
  } catch (e) {}
  if (window.__tmbQuality) { window.__tmbQuality.cfg = CFG; window.__tmbQuality.start(); return; }
  var api = {
    cfg: CFG, timer: null, delayTimer: null, attempts: 0, busy: false, lastTarget: 0,
    start: function () {
      var self = this;
      if (self.timer) { clearInterval(self.timer); self.timer = null; }
      if (self.delayTimer) { clearTimeout(self.delayTimer); self.delayTimer = null; }
      self.attempts = 0; self.lastTarget = 0; self.busy = false;
      if (!self.cfg || self.cfg.mode === 'off') return;
      var tick = function () { self.step(); };
      self.delayTimer = setTimeout(tick, 1800);
      self.timer = setInterval(tick, 3000);
    },
    stop: function () {
      if (this.timer) { clearInterval(this.timer); this.timer = null; }
      if (this.delayTimer) { clearTimeout(this.delayTimer); this.delayTimer = null; }
    },
    sleep: function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); },
    step: async function () {
      var self = this; var cfg = self.cfg;
      if (!cfg || cfg.mode === 'off') { self.stop(); return; }
      if (self.busy) return;
      if (++self.attempts > 24) { self.stop(); return; }
      var video = document.querySelector('video');
      if (!video || video.readyState < 1) return;
      if (cfg.cap && video.videoHeight && video.videoHeight <= cfg.cap) { self.stop(); return; }
      if (self.lastTarget && video.videoHeight && Math.abs(video.videoHeight - self.lastTarget) <= 2) { self.stop(); return; }
      var settingsBtn = document.querySelector('[data-a-target="player-settings-button"]')
        || document.querySelector('button[aria-label="Settings"]')
        || document.querySelector('button[aria-label="Einstellungen"]');
      if (!settingsBtn) return;
      self.busy = true;
      var ghost = document.getElementById('tmb-ghost-style');
      try {
        if (!ghost) {
          ghost = document.createElement('style');
          ghost.id = 'tmb-ghost-style';
          ghost.textContent = '[data-a-target="player-settings-menu"],[data-a-target="player-settings-submenu"]{opacity:0 !important;visibility:hidden !important;}';
          document.head.appendChild(ghost);
        }
        settingsBtn.click();
        await self.sleep(500);
        var qItem = document.querySelector('[data-a-target="player-settings-menu-item-quality"]');
        if (!qItem) {
          var btns = document.querySelectorAll('button');
          for (var i = 0; i < btns.length; i++) {
            if (/qualit/i.test(btns[i].textContent || '')) { qItem = btns[i]; break; }
          }
        }
        if (qItem) { qItem.click(); await self.sleep(500); }
        var optEls = Array.prototype.slice.call(
          document.querySelectorAll('[data-a-target="player-settings-submenu-quality-option"], [role="menuitemradio"]')
        );
        var visible = optEls.filter(function (el) { return el.getClientRects().length > 0; });
        if (!visible.length) {
          visible = optEls.filter(function (el) {
            var sub = el.closest('[data-a-target="player-settings-submenu"], [role="menu"]');
            return !sub || window.getComputedStyle(sub).display !== 'none';
          });
        }
        var parsed = [];
        visible.forEach(function (el) {
          var m = (el.textContent || '').match(/(\\d{3,4})\\s*p/i);
          if (m && el.getAttribute('aria-disabled') !== 'true') parsed.push({ el: el, h: parseInt(m[1], 10) });
        });
        if (!parsed.length) return;
        var chosen = null;
        if (cfg.cap) {
          var under = parsed.filter(function (o) { return o.h <= cfg.cap; });
          chosen = under.length
            ? under.reduce(function (a, b) { return a.h > b.h ? a : b; })
            : parsed.reduce(function (a, b) { return a.h < b.h ? a : b; });
        } else {
          chosen = parsed.reduce(function (a, b) { return a.h < b.h ? a : b; });
        }
        var checked = chosen.el.getAttribute('aria-checked') === 'true'
          || chosen.el.getAttribute('aria-selected') === 'true'
          || !!chosen.el.querySelector('[data-a-target="tw-core-svg"]');
        self.lastTarget = chosen.h;
        if (!checked) { chosen.el.click(); await self.sleep(700); }
      } catch (e) {
      } finally {
        try {
          var menu = document.querySelector('[data-a-target="player-settings-menu"]');
          var menuShown = false;
          if (menu && menu.getClientRects().length > 0) {
            menuShown = window.getComputedStyle(menu).display !== 'none';
          }
          if (menuShown) settingsBtn.click();
        } catch (e) {}
        try { if (ghost && ghost.parentNode) ghost.remove(); } catch (e) {}
        self.busy = false;
      }
    }
  };
  window.__tmbQuality = api;
  api.start();
})();
`;
  const replaced = code
    .split('__MODE__').join(q.mode)
    .split('__QID__').join(q.qid)
    .split('__CAP__').join(String(q.cap));
  return buildKeepPlayingBootstrap() + '\n' + replaced;
}

/** Quality-Skript per CDP vor jedem Dokumentstart registrieren/entfernen. */
async function setupQualityScript(entry) {
  const wc = entry.view.webContents;
  const mode = store.settings.qualityMode || 'lowest';
  try {
    if (mode !== 'off' && !entry.debuggerAttached) {
      wc.debugger.attach('1.3');
      entry.debuggerAttached = true;
    }
    if (entry.debuggerAttached) {
      for (const id of entry.qualityScriptIds || []) {
        try { await wc.debugger.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier: id }); } catch (_) { /* ignorieren */ }
      }
      entry.qualityScriptIds = [];
      if (mode !== 'off') {
        const res = await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: buildQualityBootstrap() });
        if (res && res.identifier) entry.qualityScriptIds.push(res.identifier);
      }
    }
  } catch (_) { /* Fallback: executeJavaScript beim Laden (siehe runQualityBootstrap) */ }
}

function runQualityBootstrap(entry) {
  try {
    if (entry.view.webContents.isDestroyed()) return;
    entry.view.webContents.executeJavaScript(buildQualityBootstrap()).catch(() => {});
  } catch (_) { /* ignorieren */ }
}

// ---------------------------------------------------------------------------
// Tabs (WebContentsView je Profil) inkl. RAM-Sparmodus
// - views: geladene Tabs (haben einen echten WebContents)
// - openedOrder/sleeping: geoeffnete, aber entladene Tabs (💤) oder noch nicht
//   geladene Tabs – sie laden beim Aktivieren automatisch mit der letzten URL.
// ---------------------------------------------------------------------------
let mainWindow = null;
let tray = null;
let isQuitting = false;
let topOffset = 112;
let activeTabId = 'manager';
const views = new Map(); // profileId -> { view, error, debuggerAttached, qualityScriptIds }
const openedOrder = []; // alle offenen Profile (geladen + schlafend), in Reihenfolge
const savedUrls = new Map(); // profileId -> letzte URL (zum Wiederladen)
const tabErrors = new Map(); // profileId -> Fehlermeldung
const closedTabs = []; // {id,url} zuletzt geschlossene Tabs (fuer "Wieder oeffnen")
const unloadTimers = new Map(); // profileId -> Timeout

/** Electron < 32: Navigation direkt auf webContents; ab 32: wc.navigationHistory */
function navOf(wc) {
  return wc.navigationHistory || wc;
}

function markOpened(id) {
  if (!openedOrder.includes(id)) openedOrder.push(id);
}

function tabsPayload() {
  return {
    activeTabId,
    closedCount: closedTabs.length,
    openTabs: openedOrder
      .slice()
      .sort((a, b) => {
        const pa = findProfile(a);
        const pb = findProfile(b);
        const pinA = pa && pa.pinned ? 0 : 1;
        const pinB = pb && pb.pinned ? 0 : 1;
        return pinA - pinB;
      })
      .map((id) => {
      const profile = findProfile(id);
      const entry = views.get(id);
      if (!entry) {
        return {
          id,
          title: profile ? profile.name : 'Twitch',
          url: savedUrls.get(id) || (profile && profile.homepage) || store.settings.startUrl || 'https://www.twitch.tv',
          loading: false,
          canGoBack: false,
          canGoForward: false,
          sleeping: true,
          muted: false,
          pinned: !!(profile && profile.pinned),
          error: tabErrors.get(id) || '',
        };
      }
      const wc = entry.view.webContents;
      let title = 'Twitch';
      let url = '';
      let canGoBack = false;
      let canGoForward = false;
      let loading = false;
      try {
        title = wc.getTitle() || 'Twitch';
        url = wc.getURL() || '';
        if (!wc.isDestroyed()) {
          loading = wc.isLoading();
          const nav = navOf(wc);
          canGoBack = nav.canGoBack();
          canGoForward = nav.canGoForward();
        }
      } catch (_) { /* ignorieren */ }
      return {
        id,
        title,
        url,
        loading,
        canGoBack,
        canGoForward,
        sleeping: false,
        muted: !!entry.manualMuted,
        pinned: !!(profile && profile.pinned),
        error: entry.error || '',
      };
    }),
  };
}

let lastTabsChangedAt = 0;
let tabsChangedTimer = null;

function sendTabsChangedNow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tabs:changed', tabsPayload());
  }
}

/** Im Server-Modus UI-Updates buendeln (max. alle 250 ms) statt bei jeder Kleinigkeit neu zu rendern. */
function sendTabsChanged() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!isServerPerformanceMode()) {
    lastTabsChangedAt = Date.now();
    sendTabsChangedNow();
    return;
  }
  const now = Date.now();
  const elapsed = now - lastTabsChangedAt;
  if (elapsed >= 250) {
    lastTabsChangedAt = now;
    sendTabsChangedNow();
    return;
  }
  if (!tabsChangedTimer) {
    tabsChangedTimer = setTimeout(() => {
      tabsChangedTimer = null;
      lastTabsChangedAt = Date.now();
      sendTabsChangedNow();
    }, 250 - elapsed);
    if (tabsChangedTimer && typeof tabsChangedTimer.unref === 'function') tabsChangedTimer.unref();
  }
}

function layoutActiveView() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // Alle Views entfernen, nur die aktive wieder einsetzen (günstig & zuverlässig)
  // Hintergrund-Ansichten klein halten: deutlich weniger Zeichen-/Speicherlast auf dem Server.
  const inactiveBounds = isServerPerformanceMode()
    ? { x: 0, y: 0, width: 640, height: 360 }
    : { x: 0, y: 0, width: 854, height: 480 };
  for (const [viewId, entry] of views.entries()) {
    try { mainWindow.contentView.removeChildView(entry.view); } catch (_) { /* schon entfernt */ }
    if (viewId !== activeTabId && !entry._smallBounds) {
      try { entry.view.setBounds(inactiveBounds); entry._smallBounds = true; } catch (_) { /* ignorieren */ }
    }
  }
  if (activeTabId !== 'manager' && views.has(activeTabId)) {
    const entry = views.get(activeTabId);
    const [w, h] = mainWindow.getContentSize();
    entry.view.setBounds({ x: 0, y: topOffset, width: w, height: Math.max(0, h - topOffset) });
    entry._smallBounds = false;
    mainWindow.contentView.addChildView(entry.view);
    try { entry.view.webContents.focus(); } catch (_) { /* ignorieren */ }
  }
}

// --- RAM-Sparmodus ---------------------------------------------------------
function applyViewActivity(id) {
  const entry = views.get(id);
  if (!entry) return;
  const wc = entry.view.webContents;
  const isActive = id === activeTabId;
  const mode = store.settings.memoryMode || 'smart';
  try {
    if (entry.manualMuted && typeof wc.setAudioMuted === 'function') {
      wc.setAudioMuted(true);
      if (typeof wc.setBackgroundThrottling === 'function') wc.setBackgroundThrottling(mode === 'throttle' || (isServerPerformanceMode() && !isActive));
      return;
    }
    if (mode === 'throttle') {
      // Nur auf ausdruecklichen Wunsch: drosseln (kann Hintergrund-Streams verlangsamen)
      if (typeof wc.setBackgroundThrottling === 'function') wc.setBackgroundThrottling(true);
      if (isActive) {
        if (typeof wc.setAudioMuted === 'function') wc.setAudioMuted(false);
      } else if (store.settings.muteInactive) {
        if (typeof wc.setAudioMuted === 'function') wc.setAudioMuted(true);
      }
    } else {
      // 'smart' (Standard) & 'keep': Streams laufen weiter - nicht drosseln, nicht stumm,
      // nicht pausieren. Stummschalten nur, wenn der Nutzer es explizit aktiviert.
      // Server-Modus: inaktive Tabs duerfen von Chromium gedrosselt werden (Video laeuft weiter, Timer/Animationen sparen CPU)
      if (typeof wc.setBackgroundThrottling === 'function') wc.setBackgroundThrottling(isServerPerformanceMode() && !isActive);
      if (!isActive && store.settings.muteInactive) {
        if (typeof wc.setAudioMuted === 'function') wc.setAudioMuted(true);
      } else if (typeof wc.setAudioMuted === 'function') {
        wc.setAudioMuted(false);
      }
    }
  } catch (_) { /* ignorieren */ }
}

function clearUnloadTimer(id) {
  const t = unloadTimers.get(id);
  if (t) {
    clearTimeout(t);
    unloadTimers.delete(id);
  }
}

function scheduleUnload(id, delayOverride) {
  clearUnloadTimer(id);
  if (id === activeTabId || !views.has(id)) return;
  const pinProfile = findProfile(id);
  if (pinProfile && pinProfile.pinned) return; // Angeheftete Tabs schlafen nie
  const mode = store.settings.memoryMode || 'smart';
  if (mode !== 'smart' && mode !== 'unload') return; // 'unload' = Altname fuer 'smart'
  const delay = delayOverride !== undefined ? Number(delayOverride) : Number(store.settings.unloadDelaySec);
  if (!Number.isFinite(delay) || delay < 0) return;
  const timer = setTimeout(() => {
    unloadTimers.delete(id);
    checkAndUnloadTab(id);
  }, delay * 1000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  unloadTimers.set(id, timer);
}

/**
 * Vor dem Entladen pruefen: Laeuft in dem Tab ein Stream, wird er NICHT
 * entladen (und damit nicht pausiert) - stattdessen in 30 s erneut pruefen.
 * Nur pausierte / nicht spielende Tabs werden schlafend gelegt.
 */
async function checkAndUnloadTab(id) {
  if (id === activeTabId || !views.has(id)) return;
  const checkProfile = findProfile(id);
  if (checkProfile && checkProfile.pinned) return; // Angeheftete Tabs schlafen nie
  const entry = views.get(id);
  const wc = entry.view.webContents;
  let playing = false;
  let checked = false;
  try {
    if (!wc.isDestroyed()) {
      playing = await wc.executeJavaScript(
        "(function(){var v=document.querySelector('video'); if(window.__tmbPlayback) return !!window.__tmbPlayback.playing; return !!(v && !v.paused && v.readyState>=2);})()",
        true
      );
      checked = true;
    }
  } catch (_) { /* Pruefung nicht moeglich -> vorerst nicht entladen */ }
  if (!checked) {
    scheduleUnload(id, 30);
    return;
  }
  if (playing) {
    scheduleUnload(id, 30); // weiterlaufen lassen, spaeter erneut pruefen
    return;
  }
  unloadTab(id);
}

function applySettingsEffects(opts) {
  const options = opts || {};
  for (const [id, entry] of views.entries()) {
    applyViewActivity(id);
    // Quality-Skript nur neu registrieren, wenn sich die Qualitaet wirklich geaendert hat (spart CDP-/JS-Last)
    if (options.qualityChanged !== false) {
      setupQualityScript(entry)
        .then(() => runQualityBootstrap(entry))
        .catch(() => runQualityBootstrap(entry));
    }
    const mm = store.settings.memoryMode || 'smart';
    if (mm === 'smart' || mm === 'unload') scheduleUnload(id);
    else clearUnloadTimer(id);
  }
  layoutActiveView(); // z. B. beim Wechsel in den Server-Modus Hintergrund-Views sofort verkleinern
  sendTabsChanged();
}

// --- View-Lebenszyklus -----------------------------------------------------
function destroyLoadedView(id, saveUrl) {
  const entry = views.get(id);
  if (!entry) return;
  clearUnloadTimer(id);
  if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
  const wc = entry.view.webContents;
  if (saveUrl) {
    try {
      const url = wc.getURL();
      if (url && /^https?:\/\//i.test(url)) savedUrls.set(id, url);
    } catch (_) { /* ignorieren */ }
  }
  if (mainWindow) {
    try { mainWindow.contentView.removeChildView(entry.view); } catch (_) { /* ignorieren */ }
  }
  try { if (entry.debuggerAttached && wc.debugger) wc.debugger.detach(); } catch (_) { /* ignorieren */ }
  try { wc.close(true); } catch (_) { /* ignorieren */ }
  views.delete(id);
}

/** Tab entladen (RAM freigeben), bleibt als schlafender Tab in der Leiste. */
function unloadTab(id) {
  if (id === activeTabId || !views.has(id)) return;
  destroyLoadedView(id, true);
  layoutActiveView();
  sendTabsChanged();
}

function closeTab(id) {
  const idx = openedOrder.indexOf(id);
  if (idx >= 0) openedOrder.splice(idx, 1);
  if (idx >= 0) {
    const closingEntry = views.get(id);
    let closingUrl = savedUrls.get(id) || '';
    try {
      if (closingEntry && !closingEntry.view.webContents.isDestroyed()) {
        closingUrl = closingEntry.view.webContents.getURL() || closingUrl;
      }
    } catch (_) { /* ignorieren */ }
    closedTabs.unshift({ id, url: closingUrl || '' });
    if (closedTabs.length > 10) closedTabs.length = 10;
  }
  destroyLoadedView(id, false);
  savedUrls.delete(id);
  tabErrors.delete(id);
  if (activeTabId === id) activeTabId = 'manager';
  layoutActiveView();
  sendTabsChanged();
}

function setActiveTab(id) {
  const prev = activeTabId;
  activeTabId = id;
  if (id !== 'manager') clearUnloadTimer(id);
  for (const pid of views.keys()) applyViewActivity(pid);
  if (id === 'manager') {
    for (const pid of views.keys()) scheduleUnload(pid);
  } else if (prev !== id && prev !== 'manager') {
    scheduleUnload(prev);
  }
  layoutActiveView();
  sendTabsChanged();
}

function scheduleTabRetry(id) {
  const entry = views.get(id);
  if (!entry) return;
  if (store.settings.autoRetryTabs === false) return;
  entry.retryCount = (entry.retryCount || 0) + 1;
  if (entry.retryCount > 3) return;
  if (entry.retryTimer) clearTimeout(entry.retryTimer);
  const delays = [3000, 10000, 30000];
  const delay = delays[Math.min(entry.retryCount - 1, delays.length - 1)];
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null;
    const current = views.get(id);
    if (!current) return;
    try {
      const wc = current.view.webContents;
      if (wc.isDestroyed()) return;
      const url = wc.getURL();
      if (url && url.indexOf('http') === 0) {
        wc.loadURL(url).catch(() => {});
      } else {
        const saved = savedUrls.get(id);
        if (saved) wc.loadURL(saved).catch(() => {});
      }
    } catch (_) { /* naechster Versuch/did-fail-load meldet es */ }
  }, delay);
  if (entry.retryTimer && typeof entry.retryTimer.unref === 'function') entry.retryTimer.unref();
}

async function applyAndReloadProfileTab(profile) {
  const entry = views.get(profile.id);
  if (!entry) return false;
  const wc = entry.view.webContents;
  const px = resolveProxy(profile);
  if (profile.proxyMode !== 'direct' && !px) {
    const msg = 'Kein Proxy verfügbar – die Seite wird zum Schutz nicht direkt geladen. Der automatische Proxy-Pool stellt gleich einen neuen Proxy bereit.';
    entry.error = msg;
    tabErrors.set(profile.id, msg);
    try { await applyProxyToSession(getProfileSession(profile), null); } catch (_) { /* ignorieren */ }
    try { wc.loadURL('about:blank').catch(() => {}); } catch (_) { /* ignorieren */ }
    sendTabsChanged();
    return false;
  }
  try {
    await applyProxyToSession(getProfileSession(profile), px);
  } catch (e) {
    entry.error = 'Proxy-Fehler: ' + ((e && e.message) || e);
    tabErrors.set(profile.id, entry.error);
    sendTabsChanged();
    return false;
  }
  entry.error = '';
  tabErrors.delete(profile.id);
  const url = savedUrls.get(profile.id) || (profile.homepage || '').trim() || store.settings.startUrl || 'https://www.twitch.tv';
  try { wc.loadURL(url).catch(() => {}); } catch (_) { /* ignorieren */ }
  sendTabsChanged();
  return true;
}

async function createProfileView(profile, initialUrl) {
  const existing = views.get(profile.id);
  if (existing) return existing;

  if (profileNeedsAutoSupply(profile)) {
    await ensureProfileSupplied(profile, { fetchIfNeeded: true }).catch(() => null);
  } else if (profile.proxyMode === 'auto') {
    await ensureAutoProxy(profile, { fetchIfNeeded: true, verifyAssigned: true }).catch(() => null);
  }

  const ses = getProfileSession(profile);
  // Proxy anwenden, bevor geladen wird (kein Fallback auf die eigene IP)
  const effectiveProxy = resolveProxy(profile);
  const proxyMissing = profile.proxyMode !== 'direct' && !effectiveProxy;
  let proxySetError = '';
  try { await applyProxyToSession(ses, effectiveProxy); } catch (e) { proxySetError = (e && e.message) || String(e); }

  const view = new WebContentsView({
    webPreferences: {
      partition: 'persist:twitch-profile-' + profile.id,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: !isServerPerformanceMode(),
      backgroundThrottling: true,
    },
  });

  if (profile.userAgent) {
    try { view.webContents.setUserAgent(profile.userAgent); } catch (_) { /* ignorieren */ }
  }

  const entry = { view, error: '', debuggerAttached: false, qualityScriptIds: [] };
  if (proxyMissing) {
    entry.error = 'Kein Proxy verfügbar – die Seite wird zum Schutz nicht direkt geladen. Der automatische Proxy-Pool stellt gleich einen neuen Proxy bereit.';
    tabErrors.set(profile.id, entry.error);
  } else if (proxySetError) {
    entry.error = 'Proxy-Fehler: ' + proxySetError;
    tabErrors.set(profile.id, entry.error);
  }
  views.set(profile.id, entry);

  const wc = view.webContents;
  const notify = () => sendTabsChanged();
  wc.on('did-navigate', (_e, url) => {
    if (url && /^https?:\/\//i.test(url)) savedUrls.set(profile.id, url);
    notify();
  });
  wc.on('did-navigate-in-page', (_e, url) => {
    if (url && /^https?:\/\//i.test(url)) savedUrls.set(profile.id, url);
    runQualityBootstrap(entry); // SPA-Wechsel: Qualitaet fuer neuen Player erneut setzen
    notify();
  });
  wc.on('did-finish-load', () => {
    const loadedUrl = wc.getURL();
    if (loadedUrl && loadedUrl.indexOf('http') === 0) {
      entry.error = '';
      tabErrors.delete(profile.id);
      entry.retryCount = 0;
      if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
    }
    runQualityBootstrap(entry);
    applyViewActivity(profile.id);
    notify();
  });
  wc.on('did-start-loading', notify);
  wc.on('did-stop-loading', notify);
  wc.on('page-title-updated', notify);
  wc.on('did-fail-load', (_e, errorCode, errorDescription, _url, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) { // -3 = Abbruch durch neuen Load, kein Fehler
      const msg = 'Ladefehler (' + errorCode + '): ' + errorDescription +
        ' – Proxy pruefen oder erneut laden.';
      entry.error = msg;
      tabErrors.set(profile.id, msg);
      if (profile.proxyMode === 'auto') {
        const lastAttempt = lastReplaceAttempt.get(profile.id) || 0;
        if (Date.now() - lastAttempt > 90000) {
          replaceAutoProxy(profile, 'Ladefehler ' + errorCode).catch(() => {});
        }
      }
      scheduleTabRetry(profile.id);
      notify();
    }
  });
  wc.on('render-process-gone', () => {
    entry.error = 'Anzeige abgestürzt – wird automatisch neu geladen …';
    tabErrors.set(profile.id, entry.error);
    scheduleTabRetry(profile.id);
    notify();
  });

  // Popups (z. B. Login/OAuth-Fenster) in eigenem Fenster mit derselben Session
  wc.setWindowOpenHandler(({ url }) => {
    if (url && /^https?:\/\//i.test(url)) {
      const popup = new BrowserWindow({
        width: 540,
        height: 700,
        parent: mainWindow || undefined,
        autoHideMenuBar: true,
        title: 'Login',
        webPreferences: {
          partition: 'persist:twitch-profile-' + profile.id,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      popup.loadURL(url).catch(() => {});
      popup.on('closed', () => {
        if (!wc.isDestroyed()) wc.reload();
      });
    }
    return { action: 'deny' };
  });

  // Quality-Bootstrap vor dem Laden registrieren (localStorage vor Player-Init)
  await setupQualityScript(entry);

  const startUrl = initialUrl || (profile.homepage || '').trim() || store.settings.startUrl || 'https://www.twitch.tv';
  if (proxyMissing) {
    wc.loadURL('about:blank').catch(() => {});
  } else {
    wc.loadURL(startUrl).catch(() => { /* did-fail-load meldet den Fehler */ });
  }
  return entry;
}

async function openTab(profileId) {
  const profile = findProfile(profileId);
  if (!profile) throw new Error('Profil nicht gefunden');
  markOpened(profileId);
  if (!views.has(profileId)) {
    await createProfileView(profile, savedUrls.get(profileId));
  }
  setActiveTab(profileId);
}

async function openAllTabsInternal() {
  for (const p of store.profiles) markOpened(p.id);
  if (!store.profiles.length) return;
  const target = (activeTabId !== 'manager' && openedOrder.includes(activeTabId))
    ? activeTabId
    : store.profiles[0].id;
  if (!views.has(target)) {
    const profile = findProfile(target);
    if (profile) await createProfileView(profile, savedUrls.get(target));
  }
  // Nur der aktive Tab wird geladen – alle anderen starten schlafend (RAM!).
  setActiveTab(target);
}

// ---------------------------------------------------------------------------
// IP-/Proxy-Test über eine Session (läuft über den Proxy des Profils)
// ---------------------------------------------------------------------------
function requestTextViaSession(ses, url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = net.request({ session: ses, url });
    let data = '';
    const timer = setTimeout(() => {
      try { req.destroy(); } catch (_) { /* ignorieren */ }
      reject(new Error('Zeitueberschreitung nach ' + Math.round(timeoutMs / 1000) + ' Sekunden'));
    }, timeoutMs || 12000);
    req.on('response', (res) => {
      res.on('data', (chunk) => { data += chunk.toString('utf8'); });
      res.on('end', () => {
        clearTimeout(timer);
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
        else reject(new Error('HTTP ' + res.statusCode));
      });
    });
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.end();
  });
}

async function fetchIpInfo(ses) {
  const ipText = await requestTextViaSession(ses, 'https://api.ipify.org?format=json', 12000);
  const ip = (JSON.parse(ipText) || {}).ip || '';
  if (!ip) throw new Error('Keine IP erhalten');
  let info = { ip };
  try {
    const geoText = await requestTextViaSession(
      ses, 'http://ip-api.com/json/' + encodeURIComponent(ip) + '?fields=status,country,city,isp,proxy,hosting', 12000
    );
    const geo = JSON.parse(geoText);
    if (geo && geo.status === 'success') {
      info = {
        ip: geo.query || ip,
        country: geo.country || '',
        city: geo.city || '',
        isp: geo.isp || '',
        proxy: !!geo.proxy,
        hosting: !!geo.hosting,
      };
    }
  } catch (_) { /* Geo-Info optional */ }
  return info;
}

// ---------------------------------------------------------------------------
// Auto-Proxy-Test: DE-Listen laden, testen, nur lebende DE-Proxys in den Pool
// ---------------------------------------------------------------------------
const autoTestState = { running: false, phase: 'idle', total: 0, done: 0, alive: 0, de: 0, added: 0, removed: 0, error: '' };
let remoteServer = null;
let remoteSignature = '';
let remoteError = '';
const remoteAccessLog = [];
let lastRemoteLogNotify = 0;

function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

function localAddresses() {
  const out = [];
  try {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const n of ifaces[name] || []) {
        if (n.family === 'IPv4' && !n.internal) out.push(n.address);
      }
    }
  } catch (_) { /* ignorieren */ }
  return out;
}

function remotePublicInfo() {
  return {
    enabled: !!store.settings.remoteEnabled,
    running: !!remoteServer,
    error: remoteError,
    port: store.settings.remotePort || 8787,
    bind: store.settings.remoteBind || '0.0.0.0',
    addresses: localAddresses(),
    log: remoteAccessLog.slice(),
  };
}

function emitAutoProgress() {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('proxies:autoProgress', Object.assign({}, autoTestState));
    }
  } catch (_) { /* ignorieren */ }
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Generische Text-Anfrage ueber net (ohne oder mit Session), inkl. POST-Body. */
function netRequestText(opts) {
  return new Promise((resolve, reject) => {
    const req = opts.session
      ? net.request({ session: opts.session, url: opts.url, method: opts.method || 'GET' })
      : net.request({ url: opts.url, method: opts.method || 'GET' });
    let data = '';
    const timer = setTimeout(() => {
      try { req.destroy(); } catch (_) { /* ignorieren */ }
      reject(new Error('Zeitueberschreitung: ' + opts.url));
    }, opts.timeoutMs || 20000);
    req.on('response', (res) => {
      res.on('data', (chunk) => { data += chunk.toString('utf8'); });
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, headers: res.headers || {}, text: data });
      });
    });
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    if (opts.body && typeof req.write === 'function') {
      try { req.write(opts.body); } catch (_) { /* ignorieren */ }
    }
    req.end();
  });
}

/** Geo-Lookup per ip-api Batch (max. 100 IPs pro Call, 429-Retry). */
async function geoBatch(ips, fields) {
  const map = new Map();
  const unique = Array.from(new Set((ips || []).filter(Boolean)));
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    let doneBatch = false;
    for (let attempt = 0; attempt < 4 && !doneBatch; attempt++) {
      try {
        const resp = await netRequestText({
          url: 'http://ip-api.com/batch?fields=' + encodeURIComponent(fields),
          method: 'POST',
          body: JSON.stringify(chunk),
          timeoutMs: 30000,
        });
        if (resp.status === 429) {
          const ttl = parseInt(resp.headers['x-ttl'] || resp.headers['X-Ttl'] || '20', 10);
          await sleepMs(Math.min(Number.isFinite(ttl) ? ttl : 20, 65) * 1000 + 1000);
          continue;
        }
        const rows = JSON.parse(resp.text);
        const arr = Array.isArray(rows) ? rows : [rows];
        for (const row of arr) {
          if (row && row.status === 'success' && row.query) map.set(row.query, row);
        }
        doneBatch = true;
      } catch (_) {
        await sleepMs(3000);
      }
    }
  }
  return map;
}

const AUTO_COUNTRIES = ['DE', 'GB', 'US']; // Reihenfolge = Praeferenz bei der Auto-Zuweisung (DE zuerst)
const AUTO_SOURCES = [];
for (const cc of AUTO_COUNTRIES) {
  AUTO_SOURCES.push({ url: 'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/' + cc + '/data.txt' });
  for (const proto of ['http', 'https', 'socks4', 'socks5']) {
    AUTO_SOURCES.push({ url: 'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&proxy_format=protocolipport&format=text&country=' + cc + '&proxy_type=' + proto });
  }
  for (const type of ['http', 'https', 'socks4', 'socks5']) {
    AUTO_SOURCES.push({ url: 'https://www.proxy-list.download/api/v1/get?type=' + type + '&country=' + cc, scheme: type });
  }
}

function isAllowedCountry(code) {
  return AUTO_COUNTRIES.includes(String(code || '').toUpperCase());
}

function autoProxyPoolRefreshMs() {
  const h = Number(store.settings.autoProxyPoolRefreshHours);
  return ([1, 3, 6, 12, 24].includes(h) ? h : 6) * 60 * 60 * 1000;
}

function proxyDownloadAgeMs() {
  const last = Date.parse(store.settings.lastAutoDownloadAt || '');
  return Number.isFinite(last) ? Date.now() - last : Infinity;
}

function proxyListStale() {
  return proxyDownloadAgeMs() > autoProxyPoolRefreshMs();
}

function touchProxyDownload() {
  try {
    store.settings.lastAutoDownloadAt = new Date().toISOString();
    saveStore();
  } catch (_) { /* ignorieren */ }
}
const AUTO_GLOBAL_URL = 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt';
// Zusaetzliche weltweite SOCKS5-Quelle (Jetkai) - wird immer auf DE/GB/US gefiltert
const AUTO_EXTRA_SOURCES = [
  { url: 'https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-socks5.txt', scheme: 'socks5' },
];

function parseCandidateLine(line, defaultScheme) {
  const raw = String(line || '').trim();
  if (!raw || raw.startsWith('#')) return null;
  try {
    const needsScheme = defaultScheme && !/^\w+:\/\//.test(raw);
    return parseProxy(needsScheme ? defaultScheme + '://' + raw : raw);
  } catch (_) {
    return null;
  }
}

function candidateKey(p) {
  return p.protocol + '|' + p.host + '|' + p.port;
}

/** Im Server-Modus nicht tausende Kandidaten auf einmal pruefen (gleichmaessig gestreut, max. 700). */
function limitCandidatesForPerformance(candidates) {
  if (!isServerPerformanceMode() || !candidates || candidates.length <= 700) return candidates;
  const limit = 700;
  const step = candidates.length / limit;
  const picked = [];
  for (let i = 0; i < limit; i++) picked.push(candidates[Math.floor(i * step)]);
  return picked;
}

// Wiederverwendbarer Pool fuer Proxy-Test-Sessions (verhindert Session-Leaks bei jedem Testlauf)
const proxyTestSessionPool = [];
let proxyTestSessionCounter = 0;
function acquireProxyTestSession() {
  const pooled = proxyTestSessionPool.pop();
  if (pooled) return pooled;
  proxyTestSessionCounter++;
  return session.fromPartition('proxy-autotest-pool-' + proxyTestSessionCounter);
}
function releaseProxyTestSession(ses) {
  if (ses && !proxyTestSessionPool.includes(ses)) proxyTestSessionPool.push(ses);
}

async function fetchAutoCandidates(includeGlobal) {
  const map = new Map();
  const add = (proxyObj) => {
    if (!proxyObj) return;
    const key = candidateKey(proxyObj);
    if (!map.has(key)) map.set(key, proxyObj);
  };
  await Promise.all(AUTO_SOURCES.map(async (src) => {
    try {
      const resp = await netRequestText({ url: src.url, timeoutMs: 20000 });
      if (resp.status >= 200 && resp.status < 300) {
        for (const line of resp.text.split(/\r?\n/)) add(parseCandidateLine(line, src.scheme));
      }
    } catch (_) { /* einzelne Quelle darf fehlen */ }
  }));
  // Weitere Quelle immer mitlesen und auf DE/GB/US filtern (Jetkai-SOCKS5)
  for (const src of AUTO_EXTRA_SOURCES) {
    try {
      autoTestState.phase = 'geo';
      emitAutoProgress();
      const resp = await netRequestText({ url: src.url, timeoutMs: 20000 });
      if (resp.status >= 200 && resp.status < 300) {
        const parsed = [];
        const ips = new Set();
        for (const line of resp.text.split(/\r?\n/)) {
          const p = parseCandidateLine(line, src.scheme);
          if (p) { parsed.push(p); ips.add(p.host); }
        }
        const geo = await geoBatch(Array.from(ips), 'status,countryCode,city,isp,query');
        for (const p of parsed) {
          const row = geo.get(p.host);
          if (row && isAllowedCountry(row.countryCode)) add(p);
        }
      }
    } catch (_) { /* Zusatzquelle optional */ }
  }
  if (includeGlobal) {
    try {
      autoTestState.phase = 'geo';
      emitAutoProgress();
      const resp = await netRequestText({ url: AUTO_GLOBAL_URL, timeoutMs: 20000 });
      if (resp.status >= 200 && resp.status < 300) {
        const parsed = [];
        const ips = new Set();
        for (const line of resp.text.split(/\r?\n/)) {
          const p = parseCandidateLine(line, 'http');
          if (p) { parsed.push(p); ips.add(p.host); }
        }
        const geo = await geoBatch(Array.from(ips), 'status,countryCode,city,isp,query');
        for (const p of parsed) {
          const row = geo.get(p.host);
          if (row && isAllowedCountry(row.countryCode)) add(p);
        }
      }
    } catch (_) { /* globale Liste optional */ }
  }
  return Array.from(map.values());
}

async function testAutoCandidates(candidates, opts) {
  const testOpts = opts || {};
  const timeoutMs = Math.min(testOpts.timeoutMs || 6000, isServerPerformanceMode() ? 4500 : 6000);
  const updateGlobal = testOpts.updateGlobal !== false;
  const useCache = testOpts.useCache !== false;
  const results = [];
  const workerSessions = [];
  const toTest = [];
  let done = 0;
  for (const c of candidates) {
    const hit = useCache ? proxyHealthCache.get(candidateKey(c)) : null;
    const hitTtl = hit && hit.ok ? 120000 : 600000; // lebende 2 Min, tote 10 Min merken (spart erneute Wartezeit)
    if (hit && Date.now() - hit.at < hitTtl) {
      if (hit.ok) results.push({ proxyObj: c, exitIp: hit.exitIp, ms: 0 });
      done++;
      continue;
    }
    toTest.push(c);
  }
  let pointer = 0;
  const requestedConcurrency = Number(testOpts.concurrency) || 8;
  const workerCount = Math.max(1, Math.min(requestedConcurrency, isServerPerformanceMode() ? 3 : 8));
  const workers = [];
  for (let i = 0; i < workerCount; i++) {
    const w = { currentProxy: null, ses: acquireProxyTestSession() };
    registerProxyLogin(w.ses, () => w.currentProxy);
    workerSessions.push(w.ses);
    workers.push((async () => {
      while (true) {
        const my = pointer++;
        if (my >= toTest.length) break;
        const proxyObj = toTest[my];
        w.currentProxy = proxyObj;
        const startedAt = Date.now();
        try {
          await applyProxyToSession(w.ses, proxyObj);
          const txt = await requestTextViaSession(w.ses, 'https://api.ipify.org?format=json', timeoutMs);
          const ip = (JSON.parse(txt) || {}).ip;
          if (ip) {
            results.push({ proxyObj, exitIp: ip, ms: Date.now() - startedAt });
            proxyHealthCache.set(candidateKey(proxyObj), { ok: true, exitIp: ip, at: Date.now() });
          } else {
            proxyHealthCache.set(candidateKey(proxyObj), { ok: false, at: Date.now() });
          }
        } catch (_) {
          proxyHealthCache.set(candidateKey(proxyObj), { ok: false, at: Date.now() });
        }
        w.currentProxy = null;
        done++;
        if (isServerPerformanceMode()) await sleepMs(15); // Last kurz verteilen statt Stoßweise
        if (updateGlobal) {
          autoTestState.done = done;
          autoTestState.alive = results.length;
          emitAutoProgress();
        }
      }
    })());
  }
  await Promise.all(workers);
  for (const ses of workerSessions) {
    try { if (ses.clearStorageData) await ses.clearStorageData(); } catch (_) { /* ignorieren */ }
    releaseProxyTestSession(ses);
  }
  return results;
}

const proxyHealthCache = new Map();
const proxyEvents = [];
const replaceInProgress = new Set();
const lastReplaceAttempt = new Map();
let autoAssignChain = Promise.resolve();
let watchdogRunning = false;
let lastWatchdogAt = 0;
let watchdogTimer = null;
let proxyPoolTimer = null;
let proxyPoolMaintenanceRunning = false;
let lastProxyPoolMaintenanceAt = 0;
let lastProxyPoolMaintenanceReason = '';

function notifyStateChanged() {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('state:changed', publicState());
    }
  } catch (_) { /* ignorieren */ }
}

function addProxyEvent(profile, message) {
  proxyEvents.unshift({ time: new Date().toISOString(), profileId: profile.id, profileName: profile.name || '', message });
  if (proxyEvents.length > 30) proxyEvents.length = 30;
  notifyStateChanged();
}

function withAutoAssignLock(fn) {
  const run = autoAssignChain.then(fn, fn);
  autoAssignChain = run.catch(() => {});
  return run;
}

async function waitAutoTestDone(maxMs) {
  const start = Date.now();
  const limit = maxMs || 300000;
  while (autoTestState.running && Date.now() - start < limit) {
    await sleepMs(1000);
  }
}

async function pickAutoProxy(profile, excludeId) {
  const poolEntries = store.proxies.filter((p) => p && p.proxy);
  if (!poolEntries.length) return null;
  const usedIds = new Set(
    store.profiles
      .filter((p) => p.id !== profile.id && p.proxyMode === 'auto' && p.autoProxyId)
      .map((p) => p.autoProxyId)
  );
  const ordered = [
    ...poolEntries.filter((p) => p.id !== excludeId && !usedIds.has(p.id)),
    ...poolEntries.filter((p) => p.id !== excludeId && usedIds.has(p.id)),
  ];
  if (!ordered.length) return null;
  // Frisch als lebend bekannte Proxys zuerst testen, dann unbekannte, frisch tote zuletzt.
  // Frisch tote Kandidaten werden uebersprungen (Health-Cache), alle anderen live getestet.
  const rankOf = (entry) => {
    const h = proxyHealthCache.get(candidateKey(entry.proxy));
    if (!h) return 1;
    if (h.ok && Date.now() - h.at < 120000) return 0;
    if (!h.ok && Date.now() - h.at < 600000) return 3;
    return 2;
  };
  ordered.sort((a, b) => rankOf(a) - rankOf(b));
  const freshDead = (entry) => {
    const h = proxyHealthCache.get(candidateKey(entry.proxy));
    return !!(h && !h.ok && Date.now() - h.at < 600000);
  };
  // In Bloecken weiter testen, bis ein lebender Proxy gefunden ist – nicht nur die
  // ersten 16: Alte tote Pool-Eintraege am Anfang duerfen die Auswahl nicht blockieren.
  let alive = [];
  for (let i = 0; i < ordered.length && !alive.length; i += 16) {
    const chunk = ordered.slice(i, i + 16).filter((entry) => !freshDead(entry));
    if (!chunk.length) continue;
    alive = await testAutoCandidates(chunk.map((p) => p.proxy), { timeoutMs: 5000, updateGlobal: false, useCache: false });
  }
  if (!alive.length) return null;
  alive.sort((a, b) => (a.ms || 0) - (b.ms || 0));
  let chosen = alive[0];
  try {
    const geo = await geoBatch(alive.map((a) => a.exitIp), 'status,countryCode,city,isp,query');
    // Praeferenz: DE zuerst, dann GB, dann US (innerhalb der Stufe der schnellste)
    for (const cc of AUTO_COUNTRIES) {
      const hit = alive.find((a) => { const r = geo.get(a.exitIp); return r && String(r.countryCode || '').toUpperCase() === cc; });
      if (hit) { chosen = hit; break; }
    }
  } catch (_) { /* Fallback: schnellster lebender Proxy */ }
  const entry = poolEntries.find((p) => candidateKey(p.proxy) === candidateKey(chosen.proxyObj));
  return entry ? entry.id : null;
}

async function ensureAutoProxy(profile, opts) {
  const options = opts || {};
  if (!profile || profile.proxyMode !== 'auto') return resolveProxy(profile);
  return withAutoAssignLock(async () => {
    const excludeId = options.excludeId || '';
    let assigned = profile.autoProxyId ? findProxy(profile.autoProxyId) : null;
    let deadId = '';
    if (assigned && options.verifyAssigned) {
      const alive = await testAutoCandidates([assigned.proxy], { timeoutMs: 5000, updateGlobal: false, useCache: false });
      if (!alive.length) { deadId = assigned.id; assigned = null; }
    }
    if (assigned) return assigned.proxy;
    let newId = await pickAutoProxy(profile, excludeId || deadId);
    if (!newId) {
      if (autoTestState.running && autoTestState.phase !== 'assign') {
        await waitAutoTestDone();
      } else if (options.fetchIfNeeded !== false) {
        await runAutoTestDe({ includeGlobal: !!store.settings.autoIncludeGlobal });
      }
      newId = await pickAutoProxy(profile, excludeId || deadId);
    }
    // Der gewaehlte Eintrag kann waehrend der Pruefung geloescht worden sein -> erneut waehlen
    for (let tries = 0; tries < 3 && newId && !findProxy(newId); tries++) {
      newId = await pickAutoProxy(profile, excludeId || deadId);
    }
    if (newId && findProxy(newId)) {
      profile.autoProxyId = newId;
      saveStore();
      const entry = findProxy(newId);
      addProxyEvent(profile, 'Proxy zugewiesen: ' + (entry ? entry.name + ' (' + maskProxy(entry.proxy) + ')' : newId));
      return entry ? entry.proxy : null;
    }
    return deadId ? (findProxy(deadId) || {}).proxy || null : null;
  });
}

async function replaceAutoProxy(profile, reason, opts) {
  const options = opts || {};
  if (!profile || profile.proxyMode !== 'auto') return false;
  if (replaceInProgress.has(profile.id)) return false;
  replaceInProgress.add(profile.id);
  lastReplaceAttempt.set(profile.id, Date.now());
  try {
    const oldId = profile.autoProxyId || '';
    const oldProxy = oldId ? findProxy(oldId) : null;
    if (oldProxy && options.verify !== false) {
      const alive = await testAutoCandidates([oldProxy.proxy], { timeoutMs: 6000, updateGlobal: false, useCache: false });
      if (alive.length) {
        addProxyEvent(profile, 'Proxy-Pruefung ok (' + reason + ') - bleibt: ' + oldProxy.name);
        return false;
      }
    }
    profile.autoProxyId = '';
    const newProxy = await ensureAutoProxy(profile, { fetchIfNeeded: true, verifyAssigned: false, excludeId: oldId });
    if (!newProxy || !profile.autoProxyId || profile.autoProxyId === oldId) {
      if (oldId && !profile.autoProxyId) profile.autoProxyId = oldId;
      addProxyEvent(profile, 'Kein Ersatz-Proxy gefunden (' + reason + ')');
      return false;
    }
    saveStore();
    const entry = findProxy(profile.autoProxyId);
    addProxyEvent(profile, 'Proxy ersetzt (' + reason + '): neu ' + (entry ? entry.name + ' (' + maskProxy(entry.proxy) + ')' : ''));
    if (views.get(profile.id)) {
      await applyAndReloadProfileTab(profile).catch(() => {});
    }
    sendTabsChanged();
    return true;
  } catch (_) {
    return false;
  } finally {
    replaceInProgress.delete(profile.id);
  }
}

async function watchdogTick() {
  if (!store.settings.autoProxyWatchdog || watchdogRunning || proxyPoolMaintenanceRunning || autoTestState.running) return;
  const mins = Number(store.settings.autoProxyCheckMinutes);
  if (!Number.isFinite(mins) || mins <= 0) return;
  const now = Date.now();
  if (now - lastWatchdogAt < mins * 60000) return;
  lastWatchdogAt = now;
  watchdogRunning = true;
  try {
    // Automatisch frische Liste laden + tote alte entfernen (Refresh nach Pool-Intervall)
    if (store.settings.autoDownloadProxies !== false && proxyListStale()) {
      await refreshProxyList({ includeGlobal: !!store.settings.autoIncludeGlobal }).catch(() => null);
    }
    const autoProfiles = store.profiles.filter((p) => p.proxyMode === 'auto');
    if (!autoProfiles.length) return;
    for (const p of autoProfiles) {
      await ensureAutoProxy(p, { fetchIfNeeded: false, verifyAssigned: false });
    }
    // Immer noch ohne Proxy? Neue Liste laden und erneut zuweisen
    const missing = autoProfiles.filter((p) => !p.autoProxyId);
    if (missing.length && store.settings.autoDownloadProxies !== false) {
      await runAutoTestDe({ includeGlobal: !!store.settings.autoIncludeGlobal }).catch(() => null);
      for (const p of missing) {
        await ensureAutoProxy(p, { fetchIfNeeded: false, verifyAssigned: false }).catch(() => null);
      }
    }
    const seen = new Set();
    const assignedEntries = [];
    for (const p of autoProfiles) {
      const e = p.autoProxyId ? findProxy(p.autoProxyId) : null;
      if (e && !seen.has(e.id)) { seen.add(e.id); assignedEntries.push(e); }
    }
    if (!assignedEntries.length) return;
    const alive = await testAutoCandidates(assignedEntries.map((e) => e.proxy), { timeoutMs: 5000, updateGlobal: false, useCache: false });
    const aliveKeys = new Set(alive.map((a) => candidateKey(a.proxyObj)));
    for (const p of autoProfiles) {
      if (!views.has(p.id)) continue;
      const e = p.autoProxyId ? findProxy(p.autoProxyId) : null;
      if (e && !aliveKeys.has(candidateKey(e.proxy))) {
        await replaceAutoProxy(p, 'Watchdog: Proxy antwortet nicht mehr', { verify: false });
      }
    }
  } catch (_) { /* naechster Tick versucht es erneut */ }
  finally { watchdogRunning = false; }
}

function profileNeedsAutoSupply(p) {
  if (!p || store.settings.autoSupplyProfiles === false) return false;
  const mode = p.proxyMode || 'auto';
  if (mode === 'auto') return !p.autoProxyId || !findProxy(p.autoProxyId);
  if (mode === 'pool') {
    const entry = p.proxyId ? findProxy(p.proxyId) : null;
    if (!entry) return true;
    const h = entry.proxy ? proxyHealthCache.get(candidateKey(entry.proxy)) : null;
    return !!(h && !h.ok && Date.now() - h.at < 600000); // als tot getesteter Pool-Proxy -> Ersatz holen
  }
  if (mode === 'custom') return !p.proxy;
  if (mode === 'direct') return !p.directExplicit; // aeltere Direkt-Profile uebernehmen, bewusstes Direkt bleibt
  return true;
}

/** Ein einzelnes Profil bei Bedarf automatisch aus dem Pool versorgen (Fallback: alte Einstellung wiederherstellen). */
async function ensureProfileSupplied(profile, opts) {
  const options = opts || {};
  if (!profile || store.settings.autoSupplyProfiles === false) return resolveProxy(profile);
  if (!profileNeedsAutoSupply(profile)) {
    if (profile.proxyMode === 'auto') {
      return ensureAutoProxy(profile, { fetchIfNeeded: options.fetchIfNeeded !== false, verifyAssigned: !!options.verifyAssigned });
    }
    return resolveProxy(profile);
  }
  const beforeMode = profile.proxyMode || 'auto';
  const beforeAuto = profile.autoProxyId || '';
  const backup = {
    proxyMode: profile.proxyMode,
    proxyId: profile.proxyId || '',
    autoProxyId: profile.autoProxyId || '',
    proxy: profile.proxy || null,
    directExplicit: !!profile.directExplicit,
  };
  if (beforeMode !== 'auto') {
    profile.proxyMode = 'auto';
    profile.proxyId = '';
    profile.proxy = null;
    profile.directExplicit = false;
  }
  await ensureAutoProxy(profile, { fetchIfNeeded: options.fetchIfNeeded !== false, verifyAssigned: false }).catch(() => null);
  if (profile.proxyMode === 'auto' && profile.autoProxyId && findProxy(profile.autoProxyId)) {
    saveStore();
    if (views.has(profile.id) && (beforeMode !== profile.proxyMode || beforeAuto !== (profile.autoProxyId || ''))) {
      await applyAndReloadProfileTab(profile).catch(() => false);
    }
    return resolveProxy(profile);
  }
  if (beforeMode !== 'auto') {
    Object.assign(profile, backup); // kein lebender Proxy gefunden -> bisherige Einstellung unveraendert lassen
    saveStore();
  }
  return resolveProxy(profile);
}

/** Alle Profile automatisch versorgen. Gibt die Zahl der neu versorgten Profile zurueck. */
async function ensureAllProfilesSupplied(opts) {
  if (store.settings.autoSupplyProfiles === false) return 0;
  let supplied = 0;
  for (const p of store.profiles.slice()) {
    if (!profileNeedsAutoSupply(p)) continue;
    await ensureProfileSupplied(p, opts || {}).catch(() => null);
    if (!profileNeedsAutoSupply(p)) supplied++;
  }
  return supplied;
}

function desiredProxyPoolSize() {
  const relevant = store.profiles.filter((p) => p.proxyMode === 'auto' || p.proxyMode === 'pool' || profileNeedsAutoSupply(p)).length;
  return Math.min(100, Math.max(10, relevant * 2));
}

function proxyPoolHealthBad() {
  if (!store.proxies.length) return true;
  let dead = 0;
  for (const entry of store.proxies) {
    if (!entry || !entry.proxy) continue;
    const h = proxyHealthCache.get(candidateKey(entry.proxy));
    if (h && !h.ok && Date.now() - h.at < 600000) dead++;
  }
  return dead >= Math.max(3, Math.ceil(store.proxies.length / 2));
}

/** Liefert einen Grund fuer eine automatische Pool-Pflege oder '' (nichts zu tun). */
function proxyPoolMaintenanceReason(ignoreRunning) {
  if (store.settings.autoDownloadProxies === false) return '';
  if (!ignoreRunning && (proxyPoolMaintenanceRunning || autoTestState.running)) return '';
  if (store.profiles.some((p) => profileNeedsAutoSupply(p))) return 'Profil ohne Proxy';
  if (!store.proxies.length) return 'Pool leer';
  if (proxyPoolHealthBad()) return 'Viele Pool-Proxys tot';
  if (proxyListStale()) return 'Liste aelter als ' + Math.round(autoProxyPoolRefreshMs() / 3600000) + ' Std';
  if (store.proxies.length < desiredProxyPoolSize() && proxyDownloadAgeMs() > 60 * 60 * 1000) return 'Pool klein'; // frischen kleinen Pool nicht staendig neu aufrollen
  return '';
}

/** Ein Lauf der automatischen Pool-Pflege: tote entfernen, frische laden/testen, Auto-Profile versorgen. */
async function maintainProxyPool(reason) {
  if (store.settings.autoDownloadProxies === false || proxyPoolMaintenanceRunning || autoTestState.running) {
    return Object.assign({}, autoTestState);
  }
  proxyPoolMaintenanceRunning = true;
  lastProxyPoolMaintenanceAt = Date.now();
  lastProxyPoolMaintenanceReason = reason || 'timer';
  try {
    // Erst aus dem vorhandenen Pool versorgen (günstig). Reicht das und ist sonst alles frisch, kein voller Refresh nötig.
    const suppliedBefore = await ensureAllProfilesSupplied({ fetchIfNeeded: false }).catch(() => 0);
    const stillReason = proxyPoolMaintenanceReason(true);
    if (!stillReason) {
      if (suppliedBefore > 0) {
        addProxyEvent(
          { id: '', name: 'Proxy-Pool' },
          'Automatische Pool-Pflege (' + (reason || lastProxyPoolMaintenanceReason || 'timer') + '): ' + suppliedBefore + ' Profile automatisch versorgt'
        );
      }
      return Object.assign({}, autoTestState);
    }
    if (store.proxies.length > 0) {
      await refreshProxyList({ includeGlobal: !!store.settings.autoIncludeGlobal }).catch(() => null);
    } else {
      await runAutoTestDe({ includeGlobal: !!store.settings.autoIncludeGlobal }).catch(() => null);
    }
    const suppliedAfter = await ensureAllProfilesSupplied({ fetchIfNeeded: false }).catch(() => 0);
    addProxyEvent(
      { id: '', name: 'Proxy-Pool' },
      'Automatische Pool-Pflege (' + (reason || lastProxyPoolMaintenanceReason || 'timer') + '): ' +
        Number(autoTestState.removed || 0) + ' tote entfernt, ' + Number(autoTestState.added || 0) + ' neue importiert' +
        (suppliedAfter ? ' · ' + suppliedAfter + ' Profile versorgt' : '')
    );
  } catch (e) {
    addProxyEvent({ id: '', name: 'Proxy-Pool' }, 'Automatische Pool-Pflege fehlgeschlagen: ' + ((e && e.message) || String(e)));
  } finally {
    proxyPoolMaintenanceRunning = false;
    sendTabsChanged();
  }
  return Object.assign({}, autoTestState);
}

async function proxyPoolAutoTick(source) {
  const reason = proxyPoolMaintenanceReason();
  if (!reason) return null;
  const urgent = reason === 'Profil ohne Proxy' || reason === 'Pool leer';
  const cooldownMs = urgent ? 5 * 60 * 1000 : (String(reason).startsWith('Liste aelter als') ? 0 : 15 * 60 * 1000); // Zeitstempel schuetzt hier schon
  if (Date.now() - lastProxyPoolMaintenanceAt < cooldownMs) return null;
  return maintainProxyPool(reason);
}

function scheduleInitialProxyDownload() {
  if (store.settings.autoDownloadProxies === false) return;
  const timer = setTimeout(() => {
    proxyPoolAutoTick('start').catch(() => {});
  }, isServerPerformanceMode() ? 30000 : 4000); // Server: erst nach 30 s, damit der Start nicht ruckelt
  if (timer && typeof timer.unref === 'function') timer.unref();
}

/** Dauerhafter Hintergrund-Dienst: prueft jede Minute, ob der Pool gepflegt werden muss. Kein Klick noetig. */
function startProxyPoolAutoMaintenance() {
  scheduleInitialProxyDownload();
  if (proxyPoolTimer) return;
  proxyPoolTimer = setInterval(() => {
    proxyPoolAutoTick('timer').catch(() => {});
  }, 60000);
  if (proxyPoolTimer && typeof proxyPoolTimer.unref === 'function') proxyPoolTimer.unref();
}

function startAutoProxyWatchdog() {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => { watchdogTick().catch(() => {}); }, 60000);
  if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref();
}

async function runAutoTestDe(opts) {
  if (autoTestState.running) return Object.assign({}, autoTestState);
  Object.assign(autoTestState, { running: true, phase: 'listen', total: 0, done: 0, alive: 0, de: 0, added: 0, removed: 0, error: '' });
  touchProxyDownload();
  emitAutoProgress();
  try {
    const candidates = limitCandidatesForPerformance(await fetchAutoCandidates(!!(opts && opts.includeGlobal)));
    autoTestState.phase = 'testen';
    autoTestState.total = candidates.length;
    autoTestState.done = 0;
    emitAutoProgress();
    const alive = await testAutoCandidates(candidates);
    autoTestState.phase = 'geo';
    emitAutoProgress();
    const geo = await geoBatch(alive.map((a) => a.exitIp), 'status,countryCode,city,isp,query');
    const deAlive = alive.filter((a) => {
      const row = geo.get(a.exitIp);
      return row && isAllowedCountry(row.countryCode);
    });
    autoTestState.de = deAlive.length;
    autoTestState.phase = 'import';
    emitAutoProgress();
    const existing = new Set(store.proxies.map((p) => candidateKey(p.proxy)));
    let added = 0;
    for (const a of deAlive) {
      const p = a.proxyObj;
      const key = candidateKey(p);
      if (existing.has(key)) continue;
      const row = geo.get(a.exitIp);
      const city = row && row.city ? row.city : '';
      const cc = (row && row.countryCode) ? String(row.countryCode).toUpperCase() : 'DE';
      store.proxies.push({ id: newId(), name: ('Auto-' + cc + ' ' + city + ' ' + p.host).trim(), proxy: p });
      existing.add(key);
      added++;
    }
    if (added > 0) saveStore();
    autoTestState.added = added;
    autoTestState.phase = 'done';
  } catch (e) {
    autoTestState.phase = 'error';
    autoTestState.error = (e && e.message) || String(e);
  } finally {
    autoTestState.running = false;
    autoTestState.finishedAt = new Date().toISOString();
    emitAutoProgress();
    sendTabsChanged();
  }
  return Object.assign({}, autoTestState);
}

async function refreshProxyList(opts) {
  const options = opts || {};
  if (autoTestState.running) return Object.assign({}, autoTestState);
  const includeGlobal = options.includeGlobal !== undefined ? !!options.includeGlobal : !!store.settings.autoIncludeGlobal;
  Object.assign(autoTestState, { running: true, phase: 'clean', total: 0, done: 0, alive: 0, de: 0, added: 0, removed: 0, error: '' });
  touchProxyDownload();
  emitAutoProgress();
  const affectedIds = new Set();
  try {
    // 1) Alte Pool-Proxys testen und tote entfernen
    const oldEntries = store.proxies.slice();
    if (oldEntries.length) {
      autoTestState.total = oldEntries.length;
      autoTestState.done = 0;
      emitAutoProgress();
      const aliveOld = await testAutoCandidates(oldEntries.map((p) => p.proxy), { timeoutMs: 5000, updateGlobal: true, useCache: false });
      const aliveKeys = new Set(aliveOld.map((a) => candidateKey(a.proxyObj)));
      const deadIds = new Set(oldEntries.filter((p) => !aliveKeys.has(candidateKey(p.proxy))).map((p) => p.id));
      autoTestState.removed = deadIds.size;
      if (deadIds.size) {
        store.proxies = store.proxies.filter((p) => !deadIds.has(p.id));
        for (const p of store.profiles) {
          if (p.proxyMode === 'auto' && deadIds.has(p.autoProxyId)) {
            p.autoProxyId = '';
            affectedIds.add(p.id);
          } else if (p.proxyMode === 'pool' && deadIds.has(p.proxyId)) {
            // Statt auf die eigene IP zurueckzufallen: automatisch neuen Proxy zuweisen lassen
            p.proxyMode = 'auto';
            p.proxyId = '';
            p.autoProxyId = '';
            affectedIds.add(p.id);
            addProxyEvent(p, 'Bisheriger Pool-Proxy war tot und wurde entfernt – Auto-Modus aktiviert');
          }
        }
        saveStore();
      }
    }
    // 2) Neue Liste laden, testen und DE-Proxys importieren
    autoTestState.phase = 'listen';
    emitAutoProgress();
    const candidates = limitCandidatesForPerformance(await fetchAutoCandidates(includeGlobal));
    autoTestState.phase = 'testen';
    autoTestState.total = candidates.length;
    autoTestState.done = 0;
    autoTestState.alive = 0;
    emitAutoProgress();
    const alive = await testAutoCandidates(candidates, { timeoutMs: 6000, updateGlobal: true, useCache: true });
    autoTestState.phase = 'geo';
    emitAutoProgress();
    const geo = await geoBatch(alive.map((a) => a.exitIp), 'status,countryCode,city,isp,query');
    const deAlive = alive.filter((a) => {
      const row = geo.get(a.exitIp);
      return row && isAllowedCountry(row.countryCode);
    });
    autoTestState.de = deAlive.length;
    autoTestState.phase = 'import';
    emitAutoProgress();
    const existing = new Set(store.proxies.map((p) => candidateKey(p.proxy)));
    let added = 0;
    for (const a of deAlive) {
      const p = a.proxyObj;
      const key = candidateKey(p);
      if (existing.has(key)) continue;
      const row = geo.get(a.exitIp);
      const city = row && row.city ? row.city : '';
      const cc = (row && row.countryCode) ? String(row.countryCode).toUpperCase() : 'DE';
      store.proxies.push({ id: newId(), name: ('Auto-' + cc + ' ' + city + ' ' + p.host).trim(), proxy: p });
      existing.add(key);
      added++;
    }
    if (added > 0) saveStore();
    autoTestState.added = added;
    // 3) Betroffene Auto-Profile neu zuweisen und offene Tabs neu laden
    // (Phase 'assign': ensureAutoProxy wartet hier bewusst nicht auf den Refresh.)
    autoTestState.phase = 'assign';
    emitAutoProgress();
    for (const p of store.profiles) {
      if (p.proxyMode !== 'auto') continue;
      const before = p.autoProxyId || '';
      await ensureAutoProxy(p, { fetchIfNeeded: false, verifyAssigned: false }).catch(() => null);
      saveStore();
      if (views.has(p.id) && (affectedIds.has(p.id) || p.autoProxyId !== before)) {
        await applyAndReloadProfileTab(p).catch(() => {});
      }
    }
    await ensureAllProfilesSupplied({ fetchIfNeeded: false }).catch(() => 0);
    addProxyEvent({ id: '', name: 'Proxy-Pool' }, 'Proxyliste aktualisiert: ' + autoTestState.removed + ' alte tote entfernt, ' + added + ' neue hinzugefügt');
    autoTestState.phase = 'done';
  } catch (e) {
    autoTestState.phase = 'error';
    autoTestState.error = (e && e.message) || String(e);
  } finally {
    autoTestState.running = false;
    autoTestState.finishedAt = new Date().toISOString();
    emitAutoProgress();
    sendTabsChanged();
  }
  return Object.assign({}, autoTestState);
}

function registerExtraIpc() {
  handle('proxies:autoTestDe', async (_e, opts) => {
    runAutoTestDe(opts || {}).catch(() => {});
    return Object.assign({}, autoTestState);
  });
  handle('proxies:refresh', async (_e, opts) => {
    refreshProxyList(opts || {}).catch(() => {});
    return Object.assign({}, autoTestState);
  });
  handle('remote:test', async () => remoteTestCore());
}

// --- Fernsteuerung: Tab laden, Screenshot, Eingaben weiterleiten ----------
async function ensureTabLoaded(id) {
  const profile = findProfile(id);
  if (!profile) throw new Error('TAB_NOT_FOUND');
  markOpened(id);
  if (!views.has(id)) {
    await createProfileView(profile, savedUrls.get(id));
  }
  return views.get(id);
}

async function ensureDebugger(entry) {
  if (entry.debuggerAttached) return true;
  try {
    entry.view.webContents.debugger.attach('1.3');
    entry.debuggerAttached = true;
    return true;
  } catch (_) {
    return false;
  }
}

const tabJpegCache = new Map(); // id -> { at, buf, promise } (Remote-Stream: Frames kurz teilen)
const thumbnailCache = new Map(); // id -> { at, url, thumb } (Live-Galerie)

async function captureTabJpegUncached(id) {
  const entry = await ensureTabLoaded(id);
  const wc = entry.view.webContents;
  const serverPerf = isServerPerformanceMode();
  const targetWidth = serverPerf ? 640 : 854;
  const jpegQuality = serverPerf ? 42 : 58;
  let width = 0;
  let height = 0;
  try {
    const size = typeof wc.getSize === 'function' ? wc.getSize() : null;
    width = Number(size && size.width) || 0;
    height = Number(size && size.height) || 0;
  } catch (_) { /* Fallback ohne Groesseninfo */ }
  if (await ensureDebugger(entry)) {
    try {
      const params = { format: 'jpeg', quality: jpegQuality, fromSurface: true };
      if (width > 0 && height > 0) {
        params.clip = { x: 0, y: 0, width, height, scale: width > targetWidth ? targetWidth / width : 1 };
      }
      const res = await wc.debugger.sendCommand('Page.captureScreenshot', params);
      if (res && res.data) return Buffer.from(res.data, 'base64');
    } catch (_) { /* Fallback unten */ }
  }
  const img = await wc.capturePage();
  try {
    if (img && typeof img.resize === 'function' && width > targetWidth) {
      const targetHeight = height > 0 ? Math.max(1, Math.round((height * targetWidth) / width)) : undefined;
      return img.resize({ width: targetWidth, height: targetHeight }).toJPEG(jpegQuality);
    }
  } catch (_) { /* Originalbild verwenden */ }
  return img.toJPEG(jpegQuality);
}

async function captureTabJpeg(id) {
  const ttl = isServerPerformanceMode() ? 450 : 150;
  const now = Date.now();
  const cached = tabJpegCache.get(id);
  if (cached && cached.promise) return cached.promise;
  if (cached && cached.buf && now - cached.at < ttl) return cached.buf;
  const promise = captureTabJpegUncached(id)
    .then((buf) => {
      tabJpegCache.set(id, { at: Date.now(), buf, promise: null });
      return buf;
    })
    .catch((e) => {
      tabJpegCache.delete(id);
      throw e;
    });
  tabJpegCache.set(id, { at: now, buf: null, promise });
  return promise;
}

async function forwardInput(id, payload) {
  const entry = await ensureTabLoaded(id);
  const wc = entry.view.webContents;
  if (wc.isDestroyed()) throw new Error('Tab nicht geladen');
  const size = typeof wc.getSize === 'function' ? wc.getSize() : { width: 1280, height: 720 };
  const W = size.width || 1280;
  const H = size.height || 720;
  const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
  let x = 0;
  let y = 0;
  if (payload.relX !== undefined) x = Math.round(clamp01(payload.relX) * W);
  else if (payload.x !== undefined) x = Math.round(Number(payload.x) || 0);
  if (payload.relY !== undefined) y = Math.round(clamp01(payload.relY) * H);
  else if (payload.y !== undefined) y = Math.round(Number(payload.y) || 0);

  if (payload.type === 'mouse') {
    const typeMap = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' };
    const cdpType = typeMap[payload.event] || 'mouseMoved';
    const btn = payload.event === 'move' ? 'none' : (payload.button || 'left');
    let sent = false;
    if (await ensureDebugger(entry)) {
      try {
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: cdpType, x, y, button: btn, clickCount: payload.clickCount || 1 });
        sent = true;
      } catch (_) { /* Fallback unten */ }
    }
    if (!sent) {
      const sm = { mouseMoved: 'mouseMove', mousePressed: 'mouseDown', mouseReleased: 'mouseUp' }[cdpType];
      wc.sendInputEvent({ type: sm, x, y, button: btn, clickCount: payload.clickCount || 1 });
    }
    return;
  }
  if (payload.type === 'wheel') {
    const dx = Number(payload.deltaX || 0);
    const dy = Number(payload.deltaY || 0);
    let sent = false;
    if (await ensureDebugger(entry)) {
      try {
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy });
        sent = true;
      } catch (_) { /* Fallback unten */ }
    }
    if (!sent) wc.sendInputEvent({ type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy });
    return;
  }
  if (payload.type === 'text' || payload.type === 'key') {
    const text = payload.type === 'text'
      ? String(payload.text || '')
      : (payload.key && String(payload.key).length === 1 ? String(payload.key) : '');
    const key = payload.type === 'key' ? String(payload.key || '') : text;
    let sent = false;
    if (await ensureDebugger(entry)) {
      try {
        if (text) {
          await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: text, text, unmodifiedText: text });
          await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: text });
        } else {
          await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key, code: payload.code || '' });
          await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key, code: payload.code || '' });
        }
        sent = true;
      } catch (_) { /* Fallback unten */ }
    }
    if (!sent) {
      wc.sendInputEvent({ type: 'keyDown', key, code: payload.code || '', text: text || undefined });
      wc.sendInputEvent({ type: 'keyUp', key, code: payload.code || '' });
    }
    return;
  }
  throw new Error('Unbekannte Eingabe');
}

function remoteStateSanitized() {
  const s = publicState();
  const settings = Object.assign({}, s.settings);
  settings.remoteToken = '';
  settings.hasRemoteToken = !!store.settings.remoteToken;
  s.settings = settings;
  return s;
}

function notifyRemoteStatus() {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('remote:statusChanged', remotePublicInfo());
    }
  } catch (_) { /* ignorieren */ }
}

async function remoteTestCore() {
  const steps = [];
  const port = store.settings.remotePort || 8787;
  const bind = store.settings.remoteBind || '0.0.0.0';
  if (!store.settings.remoteEnabled) {
    steps.push({ label: 'Fernsteuerung ist deaktiviert - aktivieren, Token setzen und Einstellungen speichern', ok: false });
    return { steps, log: remoteAccessLog.slice() };
  }
  steps.push({
    label: 'Web-Serverprozess laeuft: ' + (remoteServer ? 'ja' : 'nein') + (remoteError ? ' (Fehler: ' + remoteError + ')' : ''),
    ok: !!remoteServer && !remoteError,
  });
  async function probe(label, url) {
    try {
      const r = await netRequestText({ url, timeoutMs: 6000 });
      steps.push({ label, ok: r.status >= 200 && r.status < 300, detail: 'HTTP ' + r.status + ' ' + url });
    } catch (e) {
      steps.push({ label, ok: false, detail: url + ' - ' + ((e && e.message) || 'fehlgeschlagen') });
    }
  }
  await probe('Lokal (127.0.0.1) erreichbar', 'http://127.0.0.1:' + port + '/health');
  if (bind !== '127.0.0.1') {
    const addrs = localAddresses();
    if (addrs.length) {
      await probe('Ueber LAN-Adresse erreichbar', 'http://' + addrs[0] + ':' + port + '/health');
    } else {
      steps.push({ label: 'Keine LAN-Adresse gefunden', ok: false });
    }
    try {
      const pubResp = await netRequestText({ url: 'https://api.ipify.org?format=json', timeoutMs: 8000 });
      const pubIp = (JSON.parse(pubResp.text) || {}).ip;
      if (pubIp) {
        steps.push({ label: 'Oeffentliche IP dieses Servers: ' + pubIp, ok: true, detail: 'Von aussen genau diese IP mit deinem Port aufrufen (Portfreigabe im Panel/Router darauf zeigen)' });
        await probe('Ueber oeffentliche IP erreichbar (Hairpin-Test)', 'http://' + pubIp + ':' + port + '/health');
      }
    } catch (_) {
      steps.push({ label: 'Oeffentliche IP konnte nicht ermittelt werden (kein Internet?)', ok: false });
    }
  } else {
    steps.push({ label: 'Bindung ist 127.0.0.1 - extern/LAN antwortet absichtlich nicht (nur per Tunnel)', ok: false });
  }
  return { steps, log: remoteAccessLog.slice() };
}

async function closeRemoteServer() {
  if (!remoteServer) return;
  const srv = remoteServer;
  remoteServer = null;
  remoteSignature = '';
  try { if (srv.closeAllConnections) srv.closeAllConnections(); } catch (_) { /* ignorieren */ }
  await new Promise((resolve) => {
    let finished = false;
    const finish = () => { if (!finished) { finished = true; resolve(); } };
    try { srv.close(() => finish()); } catch (_) { finish(); }
    setTimeout(finish, 1500);
  });
}

async function syncRemoteServer() {
  const enabled = !!store.settings.remoteEnabled;
  if (!enabled) {
    await closeRemoteServer();
    remoteError = '';
    return;
  }
  if (!String(store.settings.remoteToken || '').trim()) {
    store.settings.remoteToken = generateToken();
    try { saveStore(); } catch (_) { /* ignorieren */ }
  }
  const port = store.settings.remotePort || 8787;
  const bind = store.settings.remoteBind || '0.0.0.0';
  const signature = port + '|' + bind + '|' + store.settings.remoteToken;
  if (remoteServer && remoteSignature === signature) return;
  await closeRemoteServer();
  const deps = {
    getToken: () => store.settings.remoteToken || '',
    onAccess: (entry) => {
      remoteAccessLog.unshift(entry);
      if (remoteAccessLog.length > 20) remoteAccessLog.length = 20;
      const now = Date.now();
      if (now - lastRemoteLogNotify > 3000) {
        lastRemoteLogNotify = now;
        notifyRemoteStatus();
      }
    },
    remoteDir: path.join(__dirname, '..', 'remote'),
    getRemoteState: () => remoteStateSanitized(),
    saveProfile: (p) => ipcHandlers['profiles:save'](null, p),
    deleteProfile: (id) => ipcHandlers['profiles:delete'](null, id),
    saveProxy: (p) => ipcHandlers['proxies:save'](null, p),
    deleteProxy: (id) => ipcHandlers['proxies:delete'](null, id),
    saveSettings: (p) => ipcHandlers['settings:save'](null, p),
    openTab: (id) => openTab(id),
    closeTab: (id) => closeTab(id),
    activateTab: (id) => ipcHandlers['tabs:activate'](null, id),
    openAllTabs: () => openAllTabsInternal(),
    closeAllTabs: () => ipcHandlers['tabs:closeAll'](null),
    testProfileIp: (id) => ipcHandlers['profiles:testIp'](null, id),
    testProxy: (id) => ipcHandlers['proxies:test'](null, id),
    navigateTab: async (id, action, arg) => {
      await ipcHandlers['tabs:activate'](null, id);
      return ipcHandlers['tabs:navigate'](null, action, arg);
    },
    forwardInput: (id, p) => forwardInput(id, p),
    captureTabJpeg: (id) => captureTabJpeg(id),
    getStreamIntervalMs: () => (isServerPerformanceMode() ? 500 : 200),
    ensureTabLoaded: (id) => ensureTabLoaded(id),
    startAutoTest: (opts) => {
      runAutoTestDe(opts || {}).catch(() => {});
      return Object.assign({}, autoTestState);
    },
    startProxyRefresh: (opts) => {
      refreshProxyList(opts || {}).catch(() => {});
      return Object.assign({}, autoTestState);
    },
    getAutoTestStatus: () => Object.assign({}, autoTestState),
  };
  try {
    const server = createRemoteServer(deps);
    server.on('error', (e) => {
      remoteError = (e && e.message) || String(e);
      if (remoteServer === server) { remoteServer = null; remoteSignature = ''; }
      notifyRemoteStatus();
    });
    server.listen(port, bind, () => { remoteError = ''; notifyRemoteStatus(); });
    remoteServer = server;
    remoteSignature = signature;
  } catch (e) {
    remoteError = (e && e.message) || String(e);
    remoteServer = null;
    remoteSignature = '';
  }
}

// ---------------------------------------------------------------------------
// State an die UI
// ---------------------------------------------------------------------------
function publicState() {
  return {
    profiles: store.profiles.map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color || COLORS[0],
      proxyMode: p.proxyMode || 'direct',
      proxyId: p.proxyId || '',
      autoProxyId: p.autoProxyId || '',
      pinned: !!p.pinned,
      directExplicit: !!p.directExplicit,
      proxy: p.proxy ? Object.assign({}, p.proxy) : null,
      proxyLabel: profileProxyLabel(p),
      proxyRaw: p.proxy ? proxyToRaw(p.proxy) : '',
      userAgent: p.userAgent || '',
      homepage: p.homepage || '',
      createdAt: p.createdAt || '',
    })),
    proxies: store.proxies.map((p) => ({
      id: p.id,
      name: p.name,
      proxy: p.proxy ? Object.assign({}, p.proxy) : null,
      proxyLabel: p.proxy ? maskProxy(p.proxy) : '–',
      proxyRaw: p.proxy ? proxyToRaw(p.proxy) : '',
      assignedProfiles: store.profiles.filter((pr) => pr.proxyMode === 'pool' && pr.proxyId === p.id).length,
    })),
    settings: Object.assign({}, store.settings),
    autoTest: Object.assign({}, autoTestState),
    proxyEvents: proxyEvents.slice(),
    remote: remotePublicInfo(),
    tabs: tabsPayload(),
  };
}

// ---------------------------------------------------------------------------
// IPC-Handler
// ---------------------------------------------------------------------------
const ipcHandlers = {};
function handle(channel, fn) {
  ipcHandlers[channel] = fn;
  ipcMain.handle(channel, fn);
}

function registerIpc() {
  registerExtraIpc();
  handle('state:get', () => publicState());

  handle('profiles:save', async (_e, payload) => {
    const name = String((payload && payload.name) || '').trim();
    if (!name) throw new Error('Bitte einen Profilnamen eintragen');

    let proxy = null;
    const mode = payload.proxyMode || (store.settings.autoSupplyProfiles === false ? 'direct' : 'auto');
    if (mode === 'custom') {
      const raw = String(payload.proxyRaw || '').trim();
      if (raw) proxy = parseProxy(raw); // wirft mit deutscher Fehlermeldung
    } else if (mode === 'pool') {
      if (!payload.proxyId || !findProxy(payload.proxyId)) {
        throw new Error('Bitte einen Proxy aus dem Pool auswaehlen oder auf „Automatisch“ stellen.');
      }
    }

    let profile = payload.id ? findProfile(payload.id) : null;
    if (!profile) {
      profile = {
        id: newId(),
        name,
        color: payload.color || COLORS[store.profiles.length % COLORS.length],
        proxyMode: mode,
        proxyId: mode === 'pool' ? payload.proxyId : '',
        autoProxyId: '',
        directExplicit: mode === 'direct',
        pinned: false,
        proxy,
        userAgent: String(payload.userAgent || '').trim(),
        homepage: String(payload.homepage || '').trim(),
        createdAt: new Date().toISOString(),
      };
      store.profiles.push(profile);
    } else {
      profile.name = name;
      if (payload.color) profile.color = payload.color;
      profile.proxyMode = mode;
      profile.proxyId = mode === 'pool' ? payload.proxyId : '';
      profile.proxy = proxy;
      profile.directExplicit = mode === 'direct';
      profile.userAgent = String(payload.userAgent || '').trim();
      profile.homepage = String(payload.homepage || '').trim();
    }
    saveStore();

    if (mode === 'auto') {
      await ensureAutoProxy(profile, { fetchIfNeeded: true, verifyAssigned: false }).catch(() => null);
      saveStore();
    }

    // Offenen (geladenen) Tab mit neuem Proxy/User-Agent neu laden
    const entry = views.get(profile.id);
    if (entry) {
      if (profile.userAgent) { try { entry.view.webContents.setUserAgent(profile.userAgent); } catch (_) { /* ignorieren */ } }
      applyAndReloadProfileTab(profile).catch(() => {});
    }
    return publicState();
  });

  handle('profiles:setPinned', (_e, id) => {
    const profile = findProfile(id);
    if (!profile) throw new Error('Profil nicht gefunden');
    profile.pinned = !profile.pinned;
    saveStore();
    sendTabsChanged();
    return publicState();
  });

  handle('profiles:clearCache', async (_e, id) => {
    const profile = findProfile(id);
    if (!profile) throw new Error('Profil nicht gefunden');
    const ses = getProfileSession(profile);
    try { await ses.clearCache(); } catch (_) { /* ignorieren */ }
    const entry = views.get(id);
    if (entry) {
      entry.error = '';
      tabErrors.delete(id);
      try { entry.view.webContents.reload(); } catch (_) { /* ignorieren */ }
    }
    return publicState();
  });

  handle('profiles:duplicate', (_e, id) => {
    const src = findProfile(id);
    if (!src) throw new Error('Profil nicht gefunden');
    const copy = {
      id: newId(),
      name: src.name + ' Kopie',
      color: src.color || COLORS[0],
      proxyMode: src.proxyMode || 'direct',
      proxyId: src.proxyMode === 'pool' ? (src.proxyId || '') : '',
      autoProxyId: '',
      directExplicit: !!src.directExplicit,
      pinned: !!src.pinned,
      proxy: src.proxy ? Object.assign({}, src.proxy) : null,
      userAgent: src.userAgent || '',
      homepage: src.homepage || '',
      createdAt: new Date().toISOString(),
    };
    if (copy.proxyMode === 'pool' && (!copy.proxyId || !findProxy(copy.proxyId))) copy.proxyMode = 'auto';
    if (copy.proxyMode === 'direct' && !copy.directExplicit) copy.proxyMode = 'auto';
    store.profiles.push(copy);
    saveStore();
    return publicState();
  });

  handle('profiles:delete', async (_e, id) => {
    const idx = store.profiles.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error('Profil nicht gefunden');
    closeTab(id);
    store.profiles.splice(idx, 1);
    saveStore();
    // Sitzungsdaten des Profils löschen (Login, Cookies, Cache)
    try {
      const ses = session.fromPartition('persist:twitch-profile-' + id);
      await ses.clearStorageData();
      await ses.clearCache();
      await ses.flushStorageData();
    } catch (_) { /* ignorieren */ }
    return publicState();
  });

  handle('profiles:clearData', async (_e, id) => {
    const profile = findProfile(id);
    if (!profile) throw new Error('Profil nicht gefunden');
    closeTab(id);
    const ses = getProfileSession(profile);
    await ses.clearStorageData();
    await ses.clearCache();
    await ses.flushStorageData();
    return publicState();
  });

  handle('profiles:testAllIps', async () => {
    const results = [];
    const queue = store.profiles.slice();
    let pointer = 0;
    const workers = [];
    for (let w = 0; w < 3; w++) {
      workers.push((async () => {
        while (true) {
          const item = queue[pointer++];
          if (!item) break;
          const profile = findProfile(item.id);
          if (!profile) continue;
          const started = Date.now();
          try {
            if (profile.proxyMode === 'auto') {
              await ensureAutoProxy(profile, { fetchIfNeeded: false, verifyAssigned: false }).catch(() => null);
            }
            if (profile.proxyMode !== 'direct' && !resolveProxy(profile)) {
              throw new Error('Kein Proxy aktiv');
            }
            const ses = getProfileSession(profile);
            await applyProxyToSession(ses, resolveProxy(profile));
            const info = await fetchIpInfo(ses);
            results.push({
              id: profile.id, name: profile.name, label: profileProxyLabel(profile),
              ok: true, ip: info.ip || '', country: info.country || '', city: info.city || '',
              isp: info.isp || '', ms: Date.now() - started,
            });
          } catch (e) {
            results.push({
              id: profile.id, name: profile.name, label: profileProxyLabel(profile),
              ok: false, error: (e && e.message) || String(e), ms: Date.now() - started,
            });
          }
        }
      })());
    }
    await Promise.all(workers);
    const order = new Map(store.profiles.map((p, i) => [p.id, i]));
    results.sort((a, b) => (order.get(a.id) || 0) - (order.get(b.id) || 0));
    return results;
  });

  handle('profiles:testIp', async (_e, id) => {
    const profile = findProfile(id);
    if (!profile) throw new Error('Profil nicht gefunden');
    if (profile.proxyMode === 'auto') {
      await ensureAutoProxy(profile, { fetchIfNeeded: true, verifyAssigned: true }).catch(() => null);
    }
    if (profile.proxyMode !== 'direct' && !resolveProxy(profile)) {
      throw new Error('Für dieses Profil ist noch kein Proxy aktiv – der automatische Proxy-Pool versorgt es gleich.');
    }
    const ses = getProfileSession(profile);
    await applyProxyToSession(ses, resolveProxy(profile));
    const startedAt = Date.now();
    const info = await fetchIpInfo(ses);
    return Object.assign({ label: profileProxyLabel(profile), ms: Date.now() - startedAt }, info);
  });

  handle('proxies:save', (_e, payload) => {
    const raw = String((payload && payload.proxyRaw) || '').trim();
    const proxy = parseProxy(raw);
    const name = String((payload && payload.name) || '').trim() || maskProxy(proxy);
    let entry = payload.id ? findProxy(payload.id) : null;
    if (!entry) {
      entry = { id: newId(), name, proxy };
      store.proxies.push(entry);
    } else {
      entry.name = name;
      entry.proxy = proxy;
    }
    saveStore();
    return publicState();
  });

  handle('proxies:delete', (_e, id) => {
    const idx = store.proxies.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error('Proxy nicht gefunden');
    store.proxies.splice(idx, 1);
    // Profile, die diesen Pool-Proxy nutzten, fallen auf "Direkt" zurueck
    for (const p of store.profiles) {
      if (p.proxyMode === 'auto' && p.autoProxyId === id) {
        p.autoProxyId = '';
        ensureAutoProxy(p, { fetchIfNeeded: true, verifyAssigned: false })
          .then(() => applyAndReloadProfileTab(p))
          .catch(() => {});
      } else if (p.proxyMode === 'pool' && p.proxyId === id) {
        p.proxyMode = 'direct';
        p.proxyId = '';
        const entry = views.get(p.id);
        if (entry) {
          applyProxyToSession(getProfileSession(p), null)
            .then(() => entry.view.webContents.reload())
            .catch(() => {});
        }
      }
    }
    saveStore();
    return publicState();
  });

  handle('proxies:test', async (_e, id) => {
    const entry = findProxy(id);
    if (!entry || !entry.proxy) throw new Error('Proxy nicht gefunden');
    const ses = session.fromPartition('proxy-test-' + newId());
    registerProxyLogin(ses, () => entry.proxy);
    await applyProxyToSession(ses, entry.proxy);
    const startedAt = Date.now();
    const info = await fetchIpInfo(ses);
    return Object.assign({ label: entry.name + ' · ' + maskProxy(entry.proxy), ms: Date.now() - startedAt }, info);
  });

  handle('settings:save', (_e, payload) => {
    const previousSettings = Object.assign({}, store.settings);
    const s = Object.assign({}, store.settings, payload || {});
    if (!String(s.startUrl || '').trim()) s.startUrl = DEFAULT_SETTINGS.startUrl;
    // Zahlenfelder sanitaeren
    const delay = Number(s.unloadDelaySec);
    s.unloadDelaySec = Number.isFinite(delay) ? delay : DEFAULT_SETTINGS.unloadDelaySec;
    const pl = Number(s.rendererProcessLimit);
    s.rendererProcessLimit = Number.isFinite(pl) && pl > 0 ? Math.round(pl) : 0;
    const heap = Number(s.jsHeapMb);
    s.jsHeapMb = Number.isFinite(heap) && heap > 0 ? Math.round(heap) : 0;
    s.remoteToken = String(s.remoteToken || '').trim();
    if (s.remoteEnabled && !s.remoteToken) s.remoteToken = generateToken();
    const rp = Number(s.remotePort);
    s.remotePort = Number.isFinite(rp) && rp >= 1024 && rp <= 65535 ? Math.round(rp) : 8787;
    if (s.remoteBind !== '0.0.0.0' && s.remoteBind !== '127.0.0.1') s.remoteBind = '0.0.0.0';
    s.autoProxyWatchdog = s.autoProxyWatchdog !== false;
    const acm = Number(s.autoProxyCheckMinutes);
   s.autoProxyCheckMinutes = [0, 2, 5, 10, 30].includes(acm) ? acm : 5;
    s.autoIncludeGlobal = !!s.autoIncludeGlobal;
    s.closeToTray = !!s.closeToTray;
    s.autoRetryTabs = s.autoRetryTabs !== false;
    s.autoDownloadProxies = s.autoDownloadProxies !== false;
    const aph = Number(s.autoProxyPoolRefreshHours);
    s.autoProxyPoolRefreshHours = [1, 3, 6, 12, 24].includes(aph) ? aph : 6;
    s.autoSupplyProfiles = s.autoSupplyProfiles !== false;
    const langCode = String(s.language || 'de').toLowerCase().slice(0, 2);
    s.language = ['de', 'en', 'es', 'tr', 'fr', 'ru'].includes(langCode) ? langCode : 'de';
    s.performanceMode = s.performanceMode === 'balanced' ? 'balanced' : 'server';
    if (s.performanceMode === 'server') {
      const spl = Number(s.rendererProcessLimit);
      s.rendererProcessLimit = Number.isFinite(spl) && spl > 0 ? Math.min(spl, 3) : 3;
      const sheap = Number(s.jsHeapMb);
      s.jsHeapMb = Number.isFinite(sheap) && sheap > 0 ? Math.min(sheap, 384) : 384;
      const sdelay = Number(s.unloadDelaySec);
      s.unloadDelaySec = Number.isFinite(sdelay) && sdelay >= 0 ? Math.min(sdelay, 15) : 15;
      s.hardwareAcceleration = false;
    }
    store.settings = s;
    saveStore();
    applySettingsEffects({ qualityChanged: previousSettings.qualityMode !== s.qualityMode });
    syncRemoteServer();
    try { refreshTrayMenu(); } catch (_) { /* Tray optional */ }
    return publicState();
  });

  handle('tabs:open', async (_e, id) => { await openTab(id); return tabsPayload(); });
  handle('tabs:openAll', async () => { await openAllTabsInternal(); return tabsPayload(); });
  handle('tabs:close', (_e, id) => { closeTab(id); return tabsPayload(); });
  handle('tabs:closeAll', () => {
    for (const id of Array.from(openedOrder)) closeTab(id);
    activeTabId = 'manager';
    layoutActiveView();
    sendTabsChanged();
    return tabsPayload();
  });
  handle('tabs:toggleMute', (_e, id) => {
    const entry = views.get(id);
    if (entry) {
      entry.manualMuted = !entry.manualMuted;
      try {
        if (typeof entry.view.webContents.setAudioMuted === 'function') {
          entry.view.webContents.setAudioMuted(entry.manualMuted);
        }
      } catch (_) { /* ignorieren */ }
    }
    sendTabsChanged();
    return tabsPayload();
  });
  handle('tabs:reopenClosed', async () => {
    while (closedTabs.length) {
      const item = closedTabs.shift();
      const profile = findProfile(item.id);
      if (!profile) continue; // Profil wurde geloescht -> naechsten versuchen
      if (item.url) savedUrls.set(item.id, item.url);
      await openTab(item.id);
      break;
    }
    return tabsPayload();
  });
  handle('tabs:reloadAll', async () => {
    for (const id of Array.from(views.keys())) {
      const profile = findProfile(id);
      if (profile) await applyAndReloadProfileTab(profile).catch(() => {});
    }
    return tabsPayload();
  });
  handle('tabs:unloadInactive', async () => {
    for (const id of Array.from(views.keys())) {
      if (id === activeTabId) continue;
      await checkAndUnloadTab(id).catch(() => {});
    }
    return tabsPayload();
  });
  handle('tabs:thumbnails', async (_e, force) => {
    const serverPerf = isServerPerformanceMode();
    const ttl = serverPerf ? 12000 : 4000;
    const thumbWidth = serverPerf ? 256 : 320;
    const thumbQuality = serverPerf ? 50 : 60;
    const forceCapture = force === true;
    const out = [];
    for (const id of openedOrder) {
      const entry = views.get(id);
      const profile = findProfile(id);
      const item = {
        id,
        name: profile ? profile.name : 'Twitch',
        title: '',
        url: savedUrls.get(id) || '',
        sleeping: !entry,
        error: (entry && entry.error) || tabErrors.get(id) || '',
        thumb: '',
      };
      if (entry) {
        const wc = entry.view.webContents;
        try {
          item.title = wc.getTitle() || '';
          item.url = wc.getURL() || item.url;
        } catch (_) { /* ignorieren */ }
        const cached = thumbnailCache.get(id);
        if (!forceCapture && cached && cached.thumb && cached.url === item.url && Date.now() - cached.at < ttl) {
          item.thumb = cached.thumb;
        } else {
          try {
            const shot = await wc.capturePage();
            const small = shot && typeof shot.resize === 'function' ? shot.resize({ width: thumbWidth }) : shot;
            const empty = small && typeof small.isEmpty === 'function' && small.isEmpty();
            item.thumb = small && !empty && typeof small.toDataURL === 'function' ? small.toDataURL('image/jpeg', thumbQuality) : '';
            if (item.thumb) thumbnailCache.set(id, { at: Date.now(), url: item.url, thumb: item.thumb });
            else thumbnailCache.delete(id);
          } catch (_) { /* Vorschau optional */ }
        }
      } else {
        thumbnailCache.delete(id);
      }
      out.push(item);
    }
    return out;
  });
  handle('ui:alwaysOnTop', (_e, on) => {
    const enable = !!on;
    if (mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setAlwaysOnTop === 'function') {
      try { mainWindow.setAlwaysOnTop(enable); } catch (_) { /* ignorieren */ }
    }
    return enable;
  });
  handle('tabs:saveScreenshot', async (_e, id) => {
    const entry = views.get(id);
    if (!entry) throw new Error('Tab ist nicht geladen (schläft oder geschlossen)');
    const profile = findProfile(id);
    const wc = entry.view.webContents;
    const shot = await wc.capturePage();
    const buf = shot.toJPEG(85);
    const safeName = ((profile && profile.name) || 'stream').replace(/[\\/:*?"<>|]+/g, '_');
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Screenshot speichern',
      defaultPath: safeName + '.jpg',
      filters: [{ name: 'JPEG-Bild', extensions: ['jpg'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    fs.writeFileSync(result.filePath, buf);
    return { canceled: false, path: result.filePath };
  });
  handle('tabs:activate', async (_e, id) => {
    if (id !== 'manager' && openedOrder.includes(id)) {
      if (!views.has(id)) {
        const profile = findProfile(id);
        if (profile) await createProfileView(profile, savedUrls.get(id));
      }
      setActiveTab(id);
    } else {
      setActiveTab('manager');
    }
    return tabsPayload();
  });
  handle('tabs:navigate', (_e, action, arg) => {
    const entry = views.get(activeTabId);
    if (!entry || entry.view.webContents.isDestroyed()) return tabsPayload();
    const wc = entry.view.webContents;
    const nav = navOf(wc);
    try {
      if (action === 'back') nav.goBack();
      else if (action === 'forward') nav.goForward();
      else if (action === 'reload') wc.reload();
      else if (action === 'stop') wc.stop();
      else if (action === 'home') {
        const profile = findProfile(activeTabId);
        const url = (profile && profile.homepage) || store.settings.startUrl || 'https://www.twitch.tv';
        wc.loadURL(url).catch(() => {});
      } else if (action === 'load' && arg) {
        let target = String(arg).trim();
        if (!/^https?:\/\//i.test(target)) {
          target = /^[^\s]+\.[^\s]+$/.test(target) ? 'https://' + target : 'https://www.twitch.tv/search?term=' + encodeURIComponent(target);
        }
        entry.error = '';
        tabErrors.delete(activeTabId);
        wc.loadURL(target).catch(() => {});
      }
    } catch (_) { /* ignorieren */ }
    return tabsPayload();
  });

  handle('ui:layout', (_e, layout) => {
    const top = layout && Number(layout.top);
    if (Number.isFinite(top) && top > 0 && top < 2000) {
      topOffset = Math.round(top);
      layoutActiveView();
    }
    return true;
  });

  handle('config:export', async () => {
    const win = mainWindow;
    const result = await dialog.showSaveDialog(win, {
      title: 'Konfiguration exportieren',
      defaultPath: 'twitch-multi-browser-config.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    const data = {
      app: 'twitch-multi-browser',
      version: 2,
      exportedAt: new Date().toISOString(),
      settings: store.settings,
      proxies: store.proxies,
      profiles: store.profiles,
    };
    fs.writeFileSync(result.filePath, JSON.stringify(data, null, 2), 'utf8');
    return { canceled: false, path: result.filePath };
  });

  handle('config:import', async () => {
    const win = mainWindow;
    const result = await dialog.showOpenDialog(win, {
      title: 'Konfiguration importieren (ersetzt aktuelle Profile & Proxys)',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const data = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf8'));
    if (!data || !Array.isArray(data.profiles) || !Array.isArray(data.proxies)) {
      throw new Error('Ungueltige Datei: profiles/proxies fehlen');
    }
    for (const id of Array.from(openedOrder)) closeTab(id);
    store.proxies = data.proxies.filter((p) => p && p.proxy).map((p) => ({
      id: p.id || newId(), name: String(p.name || 'Proxy'), proxy: p.proxy,
    }));
    const proxyIds = new Set(store.proxies.map((p) => p.id));
    store.profiles = data.profiles.filter((p) => p && p.name).map((p) => ({
      id: p.id || newId(),
      name: String(p.name),
      color: p.color || COLORS[0],
      proxyMode: p.proxyMode === 'auto' ? 'auto' : (p.proxyMode === 'pool' && proxyIds.has(p.proxyId) ? 'pool' : (p.proxy ? 'custom' : 'direct')),
      proxyId: p.proxyMode === 'pool' && proxyIds.has(p.proxyId) ? p.proxyId : '',
      autoProxyId: p.proxyMode === 'auto' && proxyIds.has(p.autoProxyId) ? p.autoProxyId : '',
      directExplicit: p.directExplicit === true,
      proxy: p.proxy || null,
      userAgent: p.userAgent || '',
      homepage: p.homepage || '',
      createdAt: p.createdAt || new Date().toISOString(),
    }));
    if (data.settings) store.settings = Object.assign({}, DEFAULT_SETTINGS, data.settings);
    saveStore();
    activeTabId = 'manager';
    layoutActiveView();
    sendTabsChanged();
    return { canceled: false, state: publicState() };
  });
}

// ---------------------------------------------------------------------------
// Fenster & App-Lifecycle
// ---------------------------------------------------------------------------
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

const TRAY_LABELS = {
  de: { show: 'Öffnen / einblenden', hide: 'Ausblenden', quit: 'Beenden' },
  en: { show: 'Show / open', hide: 'Hide', quit: 'Quit' },
  es: { show: 'Abrir / mostrar', hide: 'Ocultar', quit: 'Salir' },
  tr: { show: 'Aç / göster', hide: 'Gizle', quit: 'Çıkış yap' },
  fr: { show: 'Afficher / ouvrir', hide: 'Masquer', quit: 'Quitter' },
  ru: { show: 'Открыть / показать', hide: 'Скрыть', quit: 'Выйти' },
};
function refreshTrayMenu() {
  if (!tray || typeof Menu !== 'function') return;
  const lang = TRAY_LABELS[String((store.settings && store.settings.language) || 'de').toLowerCase().slice(0, 2)] ? String(store.settings.language).toLowerCase().slice(0, 2) : 'de';
  const L = TRAY_LABELS[lang];
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: L.show, click: () => showMainWindow() },
    { label: L.hide, click: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide(); } },
    { type: 'separator' },
    { label: L.quit, click: () => { isQuitting = true; app.quit(); } },
  ]));
}

function setupTray() {
  if (tray || typeof Tray !== 'function') return;
  try {
    const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
    let icon = null;
    try {
      if (nativeImage && typeof nativeImage.createFromPath === 'function') {
        icon = nativeImage.createFromPath(iconPath);
      }
    } catch (_) { /* Fallback unten */ }
    tray = icon && !(typeof icon.isEmpty === 'function' && icon.isEmpty())
      ? new Tray(icon)
      : new Tray(nativeImage.createEmpty());
    tray.setToolTip('Twitch Multi Browser');
    refreshTrayMenu();
    tray.on('click', () => showMainWindow());
  } catch (_) {
    tray = null; // Tray optional (z. B. in Testumgebungen)
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#0e0e10',
    title: 'Twitch Multi Browser',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: true,
    },
  });

  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.webContents.on('did-finish-load', () => {
    if (store.settings.startMaximized !== false) win.maximize();
    win.show();
    if (store.settings.openAllOnStart && store.profiles.length) {
      setTimeout(() => {
        openAllTabsInternal().catch(() => {});
      }, 600);
    }
  });

  win.on('resize', () => layoutActiveView());
  win.on('close', (event) => {
    if (!isQuitting && store.settings.closeToTray) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    mainWindow = null;
    for (const id of Array.from(views.keys())) destroyLoadedView(id, false);
    openedOrder.length = 0;
    savedUrls.clear();
    tabErrors.clear();
    for (const id of Array.from(unloadTimers.keys())) clearUnloadTimer(id);
    activeTabId = 'manager';
  });

  return win;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(() => {
    registerIpc();
    mainWindow = createWindow();
    setupTray();
    startProxyPoolAutoMaintenance();
    syncRemoteServer();
    startAutoProxyWatchdog();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
    });
  });

  app.on('before-quit', async () => {
    isQuitting = true;
    try { saveStore(); } catch (_) { /* ignorieren */ }
    for (const profile of store.profiles) {
      try { await session.fromPartition('persist:twitch-profile-' + profile.id).flushStorageData(); } catch (_) { /* ignorieren */ }
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

// Fuer Tests/Tools: Quality-Bootstrap separat abrufen koennen
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { buildQualityBootstrap, buildKeepPlayingBootstrap, qualityInfo };
}
