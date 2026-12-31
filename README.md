# Twitch Multi Browser

A Windows desktop app for managing **unlimited separate Twitch profiles** â€” each profile keeps its own persistent login in its own tab and can use its own proxy (HTTP / HTTPS / SOCKS5). Streams open in the smallest available resolution by default, playing streams are never paused, and an automatic DE/GB/US proxy pool keeps profiles supplied without manual clicking.

> Die OberflÃ¤che ist mehrsprachig (Deutsch, English, EspaÃ±ol, TÃ¼rkÃ§e, FranÃ§ais, Ð ÑƒÑÑÐºÐ¸Ð¹) und kann in den Einstellungen umgeschaltet werden.

## Features

- **Unlimited profiles** with persistent, separated Twitch logins (one tab per profile)
- **Per-profile proxy modes:** Automatic (DE/GB/US pool), from pool, custom proxy, or direct
- **Fully automatic proxy pool:** loads DE/GB/US lists (incl. an extra Jetkai SOCKS5 source), tests proxies, deletes dead pool entries and supplies all profiles automatically â€” no manual pool buttons needed
- **Auto replacement:** if a proxy fails, open auto profiles automatically get a new working proxy
- **Low-RAM server mode:** small background views, process/JS-memory limits, calm gallery/remote refresh rates â€” playing streams stay loaded and keep playing
- **Smallest stream quality by default** (no 1080p surprise)
- **Live gallery**, per-tab mute, pinning, screenshots, cache clearing, profile copy/import/export, tray mode, auto-retry on load errors
- **Token-protected web remote panel:** control the running app from a laptop/PC browser (LAN/VPN only)
- **6 UI languages:** Deutsch, English, EspaÃ±ol, TÃ¼rkÃ§e, FranÃ§ais, Ð ÑƒÑÑÐºÐ¸Ð¹

## Download

Grab the portable Windows build from the [Releases](../../releases) page (`Twitch-Multi-Browser-portable.exe`) â€” no installation required. Because the build is not code-signed, Windows SmartScreen may show a warning; choose â€œMore info â†’ Run anywayâ€ if you trust the source.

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

Thank you! ðŸ’

## Disclaimer

Unofficial fan tool; not affiliated with or endorsed by Twitch. Use it only for your own accounts and legitimate purposes â€” Twitchâ€™s Terms of Service apply. No tool can guarantee that accounts wonâ€™t be detected; stable, profile-matching proxies (residential/sticky is best) and separate logins are the real lever.

![Twitch Multi Browser](Interface.png)

## License

MIT â€” see [LICENSE](LICENSE).
