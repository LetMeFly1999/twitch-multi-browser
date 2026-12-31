'use strict';

/**
 * Proxy-Parser fuer die gaengigsten Schreibweisen, die Proxy-Anbieter liefern:
 *   socks5://user:pass@host:1080
 *   http://user:pass@host:8080
 *   user:pass@host:8080            (ohne Schema -> http)
 *   host:port
 *   host:port:user:pass            (klassisches Anbieter-Format)
 *   https://host:3128
 */

const SCHEME_PORTS = { http: 80, https: 443, socks: 1080, socks5: 1080, socks4: 1080 };

function cleanHost(host) {
  let h = String(host || '').trim();
  // IPv6 in Klammern: [::1] -> ::1
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h;
}

function parsePort(value, protocol) {
  const fallback = SCHEME_PORTS[protocol] || 8080;
  if (value === undefined || value === null || value === '') return fallback;
  const port = Number.parseInt(String(value), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Ungueltiger Port: "' + value + '" (erlaubt: 1-65535)');
  }
  return port;
}

function normalizeProtocol(scheme) {
  let p = String(scheme || 'http').toLowerCase();
  if (p === 'socks') p = 'socks5';
  if (!['http', 'https', 'socks5', 'socks4'].includes(p)) {
    throw new Error('Nicht unterstuetztes Proxy-Protokoll: ' + scheme + ' (erlaubt: http, https, socks5)');
  }
  return p;
}

function parseProxy(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) throw new Error('Bitte einen Proxy eintragen, z. B. socks5://user:pass@host:1080 oder host:port:user:pass');

  // 1) Mit Schema -> URL-Parser
  if (raw.includes('://')) {
    let url;
    try {
      url = new URL(raw);
    } catch (e) {
      throw new Error('Proxy konnte nicht gelesen werden: ' + e.message);
    }
    const protocol = normalizeProtocol(url.protocol.replace(':', ''));
    const host = cleanHost(url.hostname);
    if (!host) throw new Error('Im Proxy fehlt der Host (z. B. 192.168.0.10 oder proxy.example.com)');
    return {
      protocol,
      host,
      port: parsePort(url.port, protocol),
      username: url.username ? decodeURIComponent(url.username) : '',
      password: url.password ? decodeURIComponent(url.password) : '',
    };
  }

  // 2) Ohne Schema
  let rest = raw;
  let username = '';
  let password = '';

  // user:pass@host:port
  const at = rest.lastIndexOf('@');
  if (at > 0) {
    const auth = rest.slice(0, at);
    const colon = auth.indexOf(':');
    username = colon >= 0 ? auth.slice(0, colon) : auth;
    password = colon >= 0 ? auth.slice(colon + 1) : '';
    rest = rest.slice(at + 1);
  }

  const parts = rest.split(':');
  let host;
  let port;
  if (parts.length === 2) {
    // host:port
    host = parts[0];
    port = parsePort(parts[1], 'http');
  } else if (parts.length === 4 && !username) {
    // host:port:user:pass
    host = parts[0];
    port = parsePort(parts[1], 'http');
    username = parts[2];
    password = parts[3];
  } else if (parts.length === 1) {
    throw new Error('Port fehlt. Format: host:port oder socks5://host:port');
  } else {
    throw new Error(
      'Proxy-Format nicht erkannt. Bitte z. B. so eintragen:\n' +
      'socks5://user:pass@host:1080  oder  host:port:user:pass'
    );
  }

  host = cleanHost(host);
  if (!host) throw new Error('Im Proxy fehlt der Host (z. B. 192.168.0.10 oder proxy.example.com)');
  return { protocol: 'http', host, port, username: username || '', password: password || '' };
}

/** Regel-String fuer Electron session.setProxy(): z. B. "http=host:8080;https=host:8080" */
function electronProxyRules(proxy) {
  const host = proxy.host.includes(':') && !proxy.host.startsWith('[') ? '[' + proxy.host + ']' : proxy.host;
  const hp = host + ':' + proxy.port;
  if (proxy.protocol === 'socks5' || proxy.protocol === 'socks4') {
    // Wichtig: Das Bare-Format "socks5://host:port" gilt fuer alle Schemas (http/https).
    // "socks5=host:port" wuerde Chromium nur fuer SOCKS-Anfragen nutzen – HTTPS-Seiten
    // (z. B. Twitch) liefen dann direkt ueber die eigene IP, der Proxy wuerde ignoriert.
    return proxy.protocol + '://' + hp;
  }
  // http(s)-Proxy: beide Schemas darueber routen
  return 'http=' + hp + ';https=' + hp;
}

/** Anzeige ohne Passwort: socks5://host:1080 (mit Schloss, wenn Login vorhanden) */
function maskProxy(proxy) {
  if (!proxy) return 'Direkt';
  const host = proxy.host.includes(':') && !proxy.host.startsWith('[') ? '[' + proxy.host + ']' : proxy.host;
  return proxy.protocol + '://' + host + ':' + proxy.port + (proxy.username ? ' 🔒' : '');
}

/** Rohstring fuer Formulare (inkl. Login, falls vorhanden) */
function proxyToRaw(proxy) {
  if (!proxy) return '';
  const host = proxy.host.includes(':') && !proxy.host.startsWith('[') ? '[' + proxy.host + ']' : proxy.host;
  const auth = proxy.username
    ? encodeURIComponent(proxy.username) + (proxy.password ? ':' + encodeURIComponent(proxy.password) : '') + '@'
    : '';
  return proxy.protocol + '://' + auth + host + ':' + proxy.port;
}

module.exports = { parseProxy, electronProxyRules, maskProxy, proxyToRaw };
