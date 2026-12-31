'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Eingebauter Web-Server fuer die Fernsteuerung (ohne externe Abhaengigkeiten).
 * Alle /api- und /stream-Routen brauchen einen gueltigen Token.
 * deps werden vom Main-Prozess bereitgestellt (siehe syncRemoteServer in main.js).
 */
const STATIC_FILES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/remote.js': 'remote.js',
  '/remote.css': 'remote.css',
  '/i18n.js': '../shared/i18n.js',
};
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function createRemoteServer(deps) {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      try { sendJson(req, res, 500, { error: (err && err.message) || String(err) }); } catch (_) { /* ignorieren */ }
    });
  });
  server.on('clientError', (_err, socket) => {
    try { socket.destroy(); } catch (_) { /* ignorieren */ }
  });

  function logAccess(req, status) {
    if (deps.onAccess && req) {
      try {
        deps.onAccess({
          time: new Date().toISOString(),
          method: req.method || '',
          path: String(req.url || '').split('?')[0],
          status,
          from: (req.socket && req.socket.remoteAddress) || '',
        });
      } catch (_) { /* ignorieren */ }
    }
  }

  function sendJson(req, res, status, obj) {
    logAccess(req, status);
    if (res.writableEnded) return;
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  function tokenOk(req, url) {
    const expected = String(deps.getToken() || '');
    if (!expected) return false;
    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const given = bearer || String(url.searchParams.get('token') || '');
    if (!given || given.length !== expected.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    } catch (_) {
      return false;
    }
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (chunk) => {
        data += chunk;
        if (data.length > 1024 * 1024) reject(new Error('Anfrage zu gross'));
      });
      req.on('end', () => {
        if (!data) return resolve({});
        try { resolve(JSON.parse(data)); } catch (_) { reject(new Error('Ungueltiges JSON')); }
      });
      req.on('error', reject);
    });
  }

  function serveStatic(req, res, fileName) {
    const filePath = path.join(deps.remoteDir, fileName);
    let content;
    try {
      content = fs.readFileSync(filePath);
    } catch (_) {
      return sendJson(req, res, 404, { error: 'Datei nicht gefunden' });
    }
    logAccess(req, 200);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(fileName)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  }

  async function streamTab(req, res, id) {
    try {
      await deps.ensureTabLoaded(id);
    } catch (e) {
      return sendJson(req, res, 404, { error: (e && e.message) || 'Tab nicht gefunden' });
    }
    logAccess(req, 200);
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
      'Cache-Control': 'no-cache, no-store',
      'Connection': 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
    });
    let closed = false;
    req.on('close', () => { closed = true; });
    res.on('close', () => { closed = true; });
    const frameIntervalMs = deps.getStreamIntervalMs ? Math.max(100, Number(deps.getStreamIntervalMs()) || 200) : 200;
    while (!closed) {
      const frameStartedAt = Date.now();
      try {
        const buf = await deps.captureTabJpeg(id);
        if (!closed && buf && buf.length) {
          const header = '--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + buf.length + '\r\n\r\n';
          let canContinue = res.write(header);
          if (canContinue !== false) canContinue = res.write(buf);
          if (canContinue !== false) res.write('\r\n');
          if (canContinue === false && typeof res.once === 'function' && !closed) {
            await new Promise((resolve) => {
              const drainTimer = setTimeout(resolve, 1000);
              res.once('drain', () => { clearTimeout(drainTimer); resolve(); });
            });
          }
        }
      } catch (e) {
        if (e && e.message === 'TAB_NOT_FOUND') break;
        // sonst kurz warten und weiter versuchen (z. B. Tab wird gerade geladen)
      }
      await new Promise((r) => setTimeout(r, Math.max(50, frameIntervalMs - (Date.now() - frameStartedAt)))); // Ziel-Framerate einhalten (Server: ~2 fps statt ~5 fps)
    }
    try { res.end(); } catch (_) { /* ignorieren */ }
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (pathname === '/health') {
      return sendJson(req, res, 200, { ok: true, app: 'twitch-multi-browser-remote', v: 2 });
    }
    if (STATIC_FILES[pathname]) {
      if (method !== 'GET') return sendJson(req, res, 405, { error: 'Nur GET' });
      return serveStatic(req, res, STATIC_FILES[pathname]);
    }
    if (!pathname.startsWith('/api/') && !pathname.startsWith('/stream/')) {
      return sendJson(req, res, 404, { error: 'Nicht gefunden' });
    }
    if (!tokenOk(req, url)) {
      return sendJson(req, res, 401, { error: 'Ungueltiger oder fehlender Token' });
    }

    const streamMatch = pathname.match(/^\/stream\/([^/]+)$/);
    if (streamMatch && method === 'GET') {
      return streamTab(req, res, decodeURIComponent(streamMatch[1]));
    }

    // --- API ---
    if (pathname === '/api/state' && method === 'GET') {
      return sendJson(req, res, 200, deps.getRemoteState());
    }

    if (pathname === '/api/tabs/open-all' && method === 'POST') {
      await deps.openAllTabs();
      return sendJson(req, res, 200, deps.getRemoteState());
    }
    if (pathname === '/api/tabs/close-all' && method === 'POST') {
      await deps.closeAllTabs();
      return sendJson(req, res, 200, deps.getRemoteState());
    }

    let m;
    if ((m = pathname.match(/^\/api\/tabs\/([^/]+)\/navigate$/)) && method === 'POST') {
      const body = await readJson(req);
      await deps.navigateTab(decodeURIComponent(m[1]), body.action, body.arg);
      return sendJson(req, res, 200, deps.getRemoteState());
    }
    if ((m = pathname.match(/^\/api\/tabs\/([^/]+)\/input$/)) && method === 'POST') {
      const body = await readJson(req);
      await deps.forwardInput(decodeURIComponent(m[1]), body || {});
      return sendJson(req, res, 200, { ok: true });
    }
    if ((m = pathname.match(/^\/api\/tabs\/([^/]+)\/screenshot$/)) && method === 'GET') {
      const buf = await deps.captureTabJpeg(decodeURIComponent(m[1]));
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(buf);
    }

    if (pathname === '/api/profiles' && method === 'POST') {
      const body = await readJson(req);
      await deps.saveProfile(body);
      return sendJson(req, res, 200, deps.getRemoteState());
    }
    if ((m = pathname.match(/^\/api\/profiles\/([^/]+)$/)) && method === 'DELETE') {
      await deps.deleteProfile(decodeURIComponent(m[1]));
      return sendJson(req, res, 200, deps.getRemoteState());
    }
    if ((m = pathname.match(/^\/api\/profiles\/([^/]+)\/(open|close|activate|test-ip)$/)) && method === 'POST') {
      const id = decodeURIComponent(m[1]);
      const action = m[2];
      if (action === 'open') { await deps.openTab(id); return sendJson(req, res, 200, deps.getRemoteState()); }
      if (action === 'close') { await deps.closeTab(id); return sendJson(req, res, 200, deps.getRemoteState()); }
      if (action === 'activate') { await deps.activateTab(id); return sendJson(req, res, 200, deps.getRemoteState()); }
      const info = await deps.testProfileIp(id);
      return sendJson(req, res, 200, info);
    }

    if (pathname === '/api/proxies/auto-de' && method === 'POST') {
      const body = await readJson(req);
      const status = await deps.startAutoTest(body || {});
      return sendJson(req, res, 200, status);
    }
    if (pathname === '/api/proxies/auto-de/status' && method === 'GET') {
      return sendJson(req, res, 200, deps.getAutoTestStatus());
    }
    if (pathname === '/api/proxies/refresh' && method === 'POST') {
      const body = await readJson(req);
      const status = await deps.startProxyRefresh(body || {});
      return sendJson(req, res, 200, status);
    }
    if (pathname === '/api/proxies' && method === 'POST') {
      const body = await readJson(req);
      await deps.saveProxy(body);
      return sendJson(req, res, 200, deps.getRemoteState());
    }
    if ((m = pathname.match(/^\/api\/proxies\/([^/]+)\/test$/)) && method === 'POST') {
      const info = await deps.testProxy(decodeURIComponent(m[1]));
      return sendJson(req, res, 200, info);
    }
    if ((m = pathname.match(/^\/api\/proxies\/([^/]+)$/)) && method === 'DELETE') {
      await deps.deleteProxy(decodeURIComponent(m[1]));
      return sendJson(req, res, 200, deps.getRemoteState());
    }

    if (pathname === '/api/settings' && method === 'POST') {
      const body = await readJson(req);
      // Nur harmlose Einstellungen remote aenderbar (kein Port/Token/Bindung!)
      const allowed = ['startUrl', 'proxyBypass', 'openAllOnStart', 'startMaximized', 'memoryMode', 'unloadDelaySec', 'muteInactive', 'qualityMode', 'autoProxyWatchdog', 'autoProxyCheckMinutes', 'autoIncludeGlobal', 'autoDownloadProxies', 'autoProxyPoolRefreshHours', 'autoSupplyProfiles', 'performanceMode', 'language'];
      const payload = {};
      for (const key of allowed) if (key in body) payload[key] = body[key];
      await deps.saveSettings(payload);
      return sendJson(req, res, 200, deps.getRemoteState());
    }

    return sendJson(req, res, 404, { error: 'Route nicht gefunden: ' + method + ' ' + pathname });
  }

  return server;
}

module.exports = { createRemoteServer };
