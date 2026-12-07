# Talkless XMD — PouCode's NxBaileys build

This package runs the TALKLESS command pack on **PouCode's NxBaileys**
(`github.com/NazCodexID/NxBaileys`), vendored in `vendor/nxbaileys`. The old Baileys builds
(6.7.x, 7.0 rc, `wolfsocket`) have been removed.

- `@whiskeysockets/baileys` is `file:vendor/nxbaileys` (so every `require('@whiskeysockets/baileys')`
  keeps working), `jimp` is `^1.6.1`.
- Requires Node 20.19+; run `npm install`, then `npm start`.

```
npm run baileys:info         # should print "@poucode/baileys 2.0.1 — PouCode's NxBaileys"
npm run baileys:install      # reinstall from vendor/nxbaileys
```

See `BAILEYS.md` for features and limits.
