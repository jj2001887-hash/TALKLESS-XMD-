# TALKLESS XMD

A multi-session WhatsApp bot built by **TALKLESS TECH** — one process, many
WhatsApp accounts, each with its own sessions and settings.

Website: [talkless.co.ke](https://talkless.co.ke)

## What it is

TALKLESS XMD runs many WhatsApp sessions side by side from a single Node.js
process. Each session pairs its own number, keeps its own settings, and answers
with its own prefix. It is built on PouCode's NxBaileys (LID-aware Baileys 7
build, `@poucode/baileys` 2.0.1).

> The Baileys library build itself (`vendor/nxbaileys`) is **not stored in
> this repo** — it is a third-party vendored build. Before installing, place
> the library at `vendor/nxbaileys` (copy it from your deployed server) or
> install `@poucode/baileys` from GitHub and point `package.json` at it.
> `npm install` will not resolve the library on its own without that folder.

> Note: WhatsApp disabled button rendering (`buttonsMessage`,
> `templateMessage`, `interactiveMessage`) for linked-device Web sessions, so
> this bot's menu and prompts are plain text. That is a WhatsApp-side limit,
> not a bug in this code.

## Features

- **Multi-session** — pair many numbers; each session has its own settings,
  prefix, and owner.
- **Custom pairing codes** — pair from the phone with a short code, or via
  Telegram / the pairing website.
- **Status tools** — auto-view and auto-react to contacts' statuses, with
  per-session toggles (`.autoviewstatus`, `.autolikestatus`).
- **View-once tools** — `.vv` reveals a quoted view-once in your private chat,
  `.vv2` reveals it in the current chat. Originals are cached for 24 hours.
- **Channel tools** — auto-follow configured WhatsApp channels on every paired
  session and react to new posts with a random emoji.
- **Group tools** — antilink, antitag, antispam, anti-delete, welcome/goodbye,
  admin tools (kick, promote, mute), group locks, and more.
- **Owner & utility commands** — `.menu`, `.ping`, `.getpp`, `.owner`,
  media tools, downloaders, AI helpers, economy and games.
- **Private mode** — only the owner can use the bot unless it is opened up.
- **Session health** — credential-refused sessions back off exponentially and
  park quietly instead of reconnecting in a loop; nothing is deleted, the
  owner simply re-pairs.

## Requirements

- Node.js **20.19+**
- npm
- A host that can run Node — a VPS or a Pterodactyl panel server

## Setup

```bash
git clone https://github.com/jj2001887-hash/TALKLESS-XMD-.git
cd TALKLESS-XMD-
# Place the Baileys library build at vendor/nxbaileys first (see above)
npm install            # installs dependencies
cp .env.example .env   # fill in your own values
cp talkless/config.example.js talkless/config.js   # set your owner number
npm start
```

The start script runs `scripts/ensure-baileys.js` first, which checks that the
Baileys build at `vendor/nxbaileys` is healthy.

## Configuration

- `.env` — secrets and service keys. Never commit it (see `.gitignore`).
  Start from `.env.example`.
- `talkless/config.js` — owner number, bot name, prefix, default group
  settings. Start from `talkless/config.example.js`. Per-session settings
  (prefix, auto-view, auto-like, …) live in that session's database and are
  changed with commands, not by editing this file.
- `settings.js` — service configuration (Telegram, AI providers, payments).
  Every key reads from the environment first and defaults to empty.

## Commands

Default prefix is `.`. Try `.menu` for the full list, or `.ping` to check the
bot is alive. A few useful ones:

| Command | What it does |
| --- | --- |
| `.menu` | Show the command menu |
| `.ping` | Reply speed check |
| `.getpp @number` | Fetch someone's profile picture |
| `.vv` / `.vv2` | Reveal a quoted view-once |
| `.autoviewstatus on/off` | Toggle auto-viewing statuses |
| `.autolikestatus on/off` | Toggle auto-liking statuses |
| `.pair <number>` | Pair a new WhatsApp number |
| `.owner` | Show the bot owner |

## Deployment

The bot is designed for a Pterodactyl panel (Node.js egg, Node 20, `npm
start`), but it runs anywhere Node does. A sample egg definition is in
`pterodactyl/egg-clavohh-webdb.json`. Keep `.env`, `sessions/`, and the
database on the server — they are never in this repo.

Menu images and audio (`helper/menu.jpg`, `talkless/utils/menu*.jpg`,
`menu_audio.mp3`) are deployment assets and are intentionally not stored in
this repo; place your own in those paths on the server.

## Tests

```bash
npm test
```

## Credits

Built by **TALKLESS TECH** — [talkless.co.ke](https://talkless.co.ke)

Library: PouCode NxBaileys ([NazCodexID/NxBaileys](https://github.com/NazCodexID/NxBaileys)),
based on WhiskeySockets Baileys.

## License

MIT
