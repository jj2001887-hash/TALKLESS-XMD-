# Baileys build — PouCode's NxBaileys

This bot now runs on **PouCode's NxBaileys** (`github.com/NazCodexID/NxBaileys`, published
internally as `@poucode/baileys`). The library's source is **vendored directly in this repo**
at `vendor/nxbaileys/`, so no `git`, no GitHub access, and no `github:` install spec are needed
on the host — a plain `npm install` is enough:

```json
{
  "dependencies": {
    "@whiskeysockets/baileys": "file:vendor/nxbaileys",
    "jimp": "^1.6.1"
  }
}
```

`npm install` copies that local folder into `node_modules/@whiskeysockets/baileys` (so every
`require('@whiskeysockets/baileys')` in the command pack keeps working unchanged) and pulls
NxBaileys's own dependencies from the npm registry as normal. NxBaileys's `libsignal` dependency, which upstream declares as a GitHub spec, is changed in `vendor/nxbaileys/package.json` to the npm registry release (`libsignal@^2.0.1`), so panels that block git installs (`EALLOWGIT`) work. If your host truly has no internet access for `npm install` at all, nothing will work
regardless of Baileys build — that's a separate requirement.

The old Baileys builds (6.7.x, 7.0 rc and `wolfsocket`) are no longer used or installed anywhere.
If `vendor/nxbaileys` is missing from a copy of this project, `ensure-baileys` reports it and the
bot will not start on a different build — re-copy the `vendor/` folder.

## Not available on NxBaileys
`.report` and `.channelstatus` need APIs NxBaileys does not ship (`reportContact…`,
`newsletterSendStatus`); they answer that they are unavailable. Group status, article cards,
tables and auto-like status keep working through `helper/baileysCompat.js` / `helper/statusLike.js`.

## Commands
```
npm run baileys:info      # print the installed build
npm run baileys:install   # reinstall from vendor/nxbaileys
```
`BAILEYS_SKIP_INSTALL=1` only warns instead of installing. Needs **Node 20.19+** (22 recommended).

## What's new in NxBaileys
- Updated WaProto.proto (supports all message types); field 117 protobuf fix
- Fix: messages not delivered in private chats (PV)
- GraphQL + Wamo, Privacy and Interop layers; MEX transport (`executeWMexQuery`)
- Message Builder (vCard / contacts), Raw Proto Message support
- USync: Business, Picture, Text Status, Sidelist, Feature (file-name fix for Linux)
- Sticker Pack & Sticker Metadata (needs ffmpeg)
- `useSqliteAuthState` (Node 22.5+), Store save/load to file
- `cstoken` for private 1:1 chats (disable with `{ cstoken: false }`)
- Passkey (registration & payment), blocklist (`blockContact`, `unblockContact`)
- New `sendRichMessage`, `isSecret` / `isProtected` options

## noSelfSync
Invalidates the message on the sender's own device so the sender is not hit by the bug:

```js
await client.sendMessage(m.chat, { text: "Hello" }, { noSelfSync: true });
```

Credits: @PouChInfo, @DasynCh — t.me/pouchinfo · t.me/pouskibudi

> Note: jimp is 1.x (`const { Jimp } = require('jimp')`, `getBuffer('image/jpeg', { quality })`).

