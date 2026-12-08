---
name: verify
description: Boots the unlinkd Vite dev server, checks the app shell and the signed connector feed are served, and drives the vault flow in Chromium with the Playwright smoke spec.
---

# Verify unlinkd

Everything runs in the browser; there is no backend and no credentials are needed.

## Install

```bash
npm ci
```

## Boot and probe

```bash
npm run dev -- --port 3150 --strictPort &
curl -s localhost:3150/ | grep -o '<title>.*</title>'
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' localhost:3150/connectors/catalog.v1.json
```

Expected:

```
<title>unlinkd — get removed, and keep the proof</title>
200 application/json
```

## Exercise the app

The smoke spec creates a vault, updates the connector catalog, exports an agent job and an encrypted backup. It serves `dist/` with `vite preview` on 127.0.0.1:4173, so build first.

```bash
npm run build
npx playwright test e2e/smoke.spec.ts
```

Expected: `2 passed`. If Playwright's own Chromium is not installed, point at a system one: `PLAYWRIGHT_CHROMIUM_PATH=/usr/bin/chromium npx playwright test e2e/smoke.spec.ts`.

## Stop

`kill %1` (or Ctrl-C in the terminal running `npm run dev`). Playwright stops its own preview server.
