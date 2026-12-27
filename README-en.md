# Zotero XMnote Plugin (`v2.0.0`)

[![Zotero 8-11](https://img.shields.io/badge/Zotero-8--11-CC2936?style=flat-square&logo=zotero&logoColor=white)](https://www.zotero.org/)
[![CI](https://github.com/Zonezzc/zotero-xmnote/actions/workflows/ci.yml/badge.svg)](https://github.com/Zonezzc/zotero-xmnote/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/Zonezzc/zotero-xmnote?style=flat-square)](LICENSE)

A ground-up rewrite for **Zotero 8–11** (`firefox140` floor target, compatible with Zotero 11 / Gecko 153 ESR) and the **XMnote Web API v1**, featuring dual-endpoint failover, per-host Gecko proxy bypass, zero-WebDAV SQLite scanning, PDF/EPUB annotation sync, transactional `image`/`ink` uploads, and cross-device idempotent deduplication.

**Languages**: [简体中文](README.md) | [English](README-en.md)

## Breaking Changes & Upgrading from v1.x

- **Requires Zotero 8.0 – 11.x**: Zotero 7 is no longer supported, and `zotero-plugin-toolkit` has been completely removed (resolving Issue #11).
- **XMNote Web API v1 replaces `/send`**: The legacy App `/send` endpoint has been removed in favor of XMNote Web API v1 authenticated with `X-XMNote-Access-Code`.
- **Isolated settings namespace & post-upgrade setup**: Keeps `addonID: "zotero-xmnote"` for in-place upgrades while isolating preferences under `extensions.zotero.xmnote.v2.*`. After upgrading from `v1.7.0`, open **Zotero Settings → XMnote** to configure your XMNote Base URL(s), Access Code, default group, and default source. Zero deletion is enforced (existing XMNote data is preserved), and legacy `extensions.zotero.zonezzc.*` values are never read, copied, overwritten, or logged (only a one-time non-destructive migration notice is shown when detected).
- **Staying on Zotero 7 or legacy `/send`**: Remain pinned on **`v1.7.0`** (archived on branch **`legacy/v1`**).

## Highlights

- **Native Zotero 8–11 lifecycle**: Zero `zotero-plugin-toolkit` dependency. Strict app-level (`Zotero.MenuManager`, `Zotero.PreferencePanes`, Gecko proxy filter, prefs observer) vs window-level (`Map<Window, WindowController>`) separation eliminates duplicate menu registrations and stale global `ZoteroPane` state.
- **Dual-endpoint failover & proxy bypass**:
  - Configurable `primaryBaseUrl`, `fallbackBaseUrl`, and masked `Access Code` (`/^[a-z0-9]{8,32}$/`), redacted as `***` across logs and errors, with one-click primary/fallback swap in settings.
  - XPCOM `nsIProtocolProxyService.registerFilter` bypasses proxy only for exact configured `host:port` matches while leaving Zotero sync and Nutstore WebDAV untouched (with `network.proxy.no_proxies_on` fallback diagnostics).
  - Fails over strictly on transport errors (`status === 0`, non-`AbortError`). Never fails over on HTTP `4xx/5xx` or XMnote business errors (`code !== 200`, including `40002`, `40005`, and `40007`).
  - Write-after-send ambiguity guard reconciles on the fallback endpoint before replaying writes.
- **Zero-WebDAV SQLite scanning & transactional image pipeline**:
  - Default and batch scans read strictly from SQLite (PDF and EPUB) and never call `getFilePathAsync()` or WebDAV downloads.
  - Supports `highlight`, `underline`, `note`, `text`, `image`, and `ink` annotations (isolating raw `epubcfi` into dedup metadata).
  - 3-tier image resolution: local cache → pure local PDF serial render → placeholder text note (`待本机缓存附图`). Batch mode permanently disables on-demand downloads; single-book manual sync offers a default-OFF opt-in checkbox.
  - 4-step upload transaction (`upload-tickets` → upload → commit → `finally` release) with in-place `PUT` backfill for plugin-owned placeholders (preserving user-edited ideas, tags, and chapters) and immediate batch circuit-break on business code `40007`.
- **3-tier matching, wishlist promotion, physical library protection & 3-layer dedup**:
  - Server-as-source-of-truth snapshot; fetches remote notes only for matched non-ambiguous books.
  - 3-tier book matcher: ISBN-10/13 → normalized title + author → ambiguity halt for fuzzy/multi-candidate matches.
  - Normalizes both server `groups[]` arrays and scalar `groupId`: wishlist promotion fills only empty fields and promotes `readStatus` monotonically without downgrading `3`/`4`/`5`. If the Android XMNote server returns `50001` when moving a book from a wishlist group to the reading group, it degrades gracefully with a non-fatal warning while preserving metadata promotion and syncing all notes (without calling `batch-move-out` or `PATCH groupId`).
  - Protected physical library groups take strict precedence in multi-group books, preserving group, `type=0`, and source.
  - Zero-watermark 3-layer note dedup (exact compact text, `2000ms` window + page/similarity, physical-book OCR bigram guard).
- **Zero-delete safety, Dry-Run preview & offline retry queue**:
  - Compile-time zero-delete client (no `DELETE` or `batch-delete` methods).
  - Atomic Dry-Run confirmation modal closes the planning `ProgressWindow` before opening the dialog and opens a fresh progress window upon confirmation.
  - When both endpoints are offline, fails fast (`<= 8s`) and persists only `itemKey` metadata (zero secrets) to `<DataDir>/zotero-xmnote/retry-queue.json` for later retry from the Tools menu.

## Development & Verification

Requires **Node.js 22 LTS**.

```sh
npm install
npm run lint:check
npm run typecheck
npm test
npm run build
```

- `npm test`: runs pure Node unit tests in `test/unit/*.test.ts` (no Zotero GUI required).
- `npm run build`: builds `.scaffold/build/zotero-xmnote-plugin.xpi` and update manifest, runs both TypeScript checks, and executes `scripts/verify-package.mjs` package & bundle hygiene assertions.
- `npm run test:integration`: runs Zotero-embedded tests in `test/integration/`.

## License

Licensed under [AGPL-3.0-or-later](LICENSE).
