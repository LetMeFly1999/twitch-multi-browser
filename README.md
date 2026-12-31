# Twitch Multi Browser

![Twitch Multi Browser](Interface.png)

![Twitch Multi Browser](Interface.png)

A Windows desktop app for managing **unlimited separate Twitch profiles** - each profile keeps its own persistent login in its own tab and can use its own proxy (HTTP / HTTPS / SOCKS5). Streams open in the smallest available resolution by default, playing streams are never paused, and an automatic DE/GB/US proxy pool keeps profiles supplied without manual clicking.

> The interface is multilingual (German, English, Spanish, Turkish, French, Russian) and can be changed in the settings.

## Features

- **Unlimited profiles** with persistent, separated Twitch logins (one tab per profile)
- **Per-profile proxy modes:** Automatic (DE/GB/US pool), from pool, custom proxy, or direct
- **Fully automatic proxy pool:** loads DE/GB/US lists (incl. an extra Jetkai SOCKS5 source), tests proxies, deletes dead pool entries and supplies all profiles automatically - no manual pool buttons needed
- **Auto replacement:** if a proxy fails, open auto profiles automatically get a new working proxy
- **Low-RAM server mode:** small background views, process/JS-memory limits, calm gallery/remote refresh rates - playing streams stay loaded and keep playing
- **Smallest stream quality by default** (no 1080p surprise)
- **Live gallery**, per-tab mute, pinning, screenshots, cache clearing, profile copy/import/export, tray mode, auto-retry on load errors
- **Token-protected web remote panel:** control the running app from a laptop/PC browser (LAN/VPN only)
- **6 UI languages:** German, English, Spanish, Turkish, French, Russian

## Download

Grab the portable Windows build from the [Releases](../../releases) page (`Twitch-Multi-Browser-portable.exe`) - no installation required. Because the build is not code-signed, Windows SmartScreen may show a warning; choose "More info -> Run anyway" if you trust the source.

## Build from source

Requirements: Node.js 20+ and npm.

```powershell
npm install
npm start          # run in dev mode
npm run build:win  # build the portable Windows EXE into release/
```

## Remote panel safety

The web panel is protected by a token, but the connection itself has **no HTTPS**. Only use it inside your own LAN or over a VPN/tunnel, keep the token secret, and do not expose the panel to the open internet. Port, token and bind address can only be changed in the desktop app.

## Donate (ETH, optional)

If this tool is useful to you, you can optionally send a donation:

```
0x80337f643969b20a916f34e3fcd9d0271700b666
```

Thank you!

## Disclaimer

Unofficial fan tool; not affiliated with or endorsed by Twitch. Use it only for your own accounts and legitimate purposes - Twitch's Terms of Service apply. No tool can guarantee that accounts won't be detected; stable, profile-matching proxies (residential/sticky is best) and separate logins are the real lever.

## License

MIT - see [LICENSE](LICENSE).

