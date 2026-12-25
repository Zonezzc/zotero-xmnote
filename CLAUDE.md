# CLAUDE.md

Guidance for coding agents working in `Zonezzc/zotero-xmnote` (`v2.0.0-beta.1`).

## Version & Legacy Isolation

- Target runtime: **Zotero 8.0–11.\*** (`esbuild` floor `firefox140` for Zotero 8–10, compatible with Zotero 11 / Gecko 153 ESR; Node.js `22` LTS).
- Legacy Zotero 7 / `/send` snapshots live permanently on tag `v1.7.0` / branch `legacy/v1`. Do NOT reintroduce `/send`, Zotero 7 shims, or `zotero-plugin-toolkit`.
- Never run `git push`, `npm run release`, or create git tags without explicit user instruction.
- Never send live HTTP requests to `100.64.0.20:8090` or `192.168.4.20:8090` during local development or tests.

## Commands

- `npm run lint:check` — Prettier check + ESLint
- `npm run lint:fix` — Prettier write + ESLint fix
- `npm run typecheck` — `tsc --noEmit && tsc -p tsconfig.test.json --noEmit`
- `npm test` — Pure Node deterministic unit test suite (`tsx --test test/unit/*.test.ts`)
- `npm run build` — `zotero-plugin build && npm run typecheck && node scripts/verify-package.mjs`
- `npm run test:integration` — Zotero-embedded integration tests (`test/integration/`)

## Architecture

Layered design with strict Zotero/Gecko isolation in `src/domain/`:

- `src/domain/` — Pure models, errors, ISBN-10/13 normalization, text normalization, 3-tier book matcher, wishlist/physical promotion policy, 3-tier image policy, 3-layer zero-pollution note dedup. ZERO Zotero/Gecko imports.
- `src/infra/` — Redacted logger, Gecko `nsIProtocolProxyService` bypass filter, `Zotero.HTTP.request` transport, dual-endpoint failover controller with write-after-send reconciliation, zero-delete XMNote Web API v1 client, transactional 4-step image uploader (`40007` circuit-break), `retry-queue.json` store.
- `src/zotero/` — Isolated `extensions.zotero.xmnote.v2.*` prefs store (boolean-only legacy detection), `WindowRegistry` (`Map<Window, WindowController>`), pure SQLite reader (zero WebDAV calls), 3-tier local annotation cache probes + offscreen canvas downscaler.
- `src/application/` — Dry-Run `sync-planner`, targeted placeholder `image-backfill`, `sync-executor`.
- `src/ui/` — Native `Zotero.MenuManager` registration (single `main/library/item` point), atomic `Services.prompt` preview dialog, `Zotero.ProgressWindow` notifier, preferences pane bound 1:1 to `addon/content/preferences.xhtml`.
- `scripts/verify-package.mjs` — Validates `.xpi` contents, `manifest.json`, `prefs.js` prefix, XHTML hygiene, and banned legacy/delete patterns in the built bundle.

## Hard Safety Rules

- Zero delete endpoints/methods in `XMNoteClient`.
- Zero `getFilePathAsync()` calls or silent WebDAV downloads in default/batch scans.
- Never log `accessCode`, `X-XMNote-Access-Code`, or `Authorization` values.
- Never downgrade `readStatus` `3`/`4`/`5` when promoting wishlist books.
- Never modify protected physical library books' group, `type`, or `sourceId`.
- Never use inline `onload` handlers in `addon/content/preferences.xhtml`.
