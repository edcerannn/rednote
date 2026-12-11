# Rednote for Flare

Unofficial Xiaohongshu / Rednote plugin for Flare, using **Flare Plugin Host API v2**.

## Install from GitHub (recommended)

In Flare:

1. Settings → Plugins → Add
2. Paste this repository URL:

```text
https://github.com/edcerannn/rednote
```

3. Review the source/permissions and confirm.
4. Add an account for `www.xiaohongshu.com` and choose **Paste a Cookie** (`web_session`, `a1`, `webId` from a desktop browser session).

Flare reads the latest stable repository tag (`v0.2.10`). This repository root is the plugin directory, as required by Flare's GitHub plugin format.

## Local `.fpp` fallback

[Download Rednote-0.2.10.fpp](https://github.com/edcerannn/rednote/releases/download/v0.2.10/Rednote-0.2.10.fpp), then install it from **Settings → Plugins → Add → Install from file**.

## Scope

Implemented:

- Guest SSR explore feed, channels, note detail, profile header
- Account Cookie import + account PWA SSR
- Note interaction counts, author redId, `entityToken`
- Profile IP location / gender fields
- User profile deep link
- Detail/profile short cache (10/30 min)
- Settings: hide video notes, keyword filter

Not implemented:

- Comments, search, user note lists, likes/bookmarks/follows, notifications

Those require Xiaohongshu page JavaScript or signed API. This plugin deliberately does **not** self-compute `x-s`; doing so previously triggered `300011` account risk controls. See [`docs/Flare-Browser-API-Plan.md`](docs/Flare-Browser-API-Plan.md) for the Host API proposal that would make them possible safely.

## Requirements

- Flare with Plugin Host API **v2** (self-use 1.8.1+ or newer beta/master).
- Xiaohongshu account session from a desktop browser; mobile web login is not usable.

## Repository layout

```text
manifest.json
plugin.js
assets/icon.png
locales/
settings/
README.md
docs/
test/
```

Only the runtime files above are read by Flare; `test/` and `docs/` are development files.

## Test

```sh
node --test test/plugin.test.mjs
```

## Disclaimer

Unofficial personal project, not affiliated with Xiaohongshu or Flare. Use your own account and follow the platforms' terms. No credentials or cookies are stored in this repository.
