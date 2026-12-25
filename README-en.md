# Zotero XMnote Plugin (`v2.0.0-beta.1`)

[![Zotero 8-11](https://img.shields.io/badge/Zotero-8--11-CC2936?style=flat-square&logo=zotero&logoColor=white)](https://www.zotero.org/)
[![CI](https://github.com/Zonezzc/zotero-xmnote/actions/workflows/ci.yml/badge.svg)](https://github.com/Zonezzc/zotero-xmnote/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/Zonezzc/zotero-xmnote?style=flat-square)](LICENSE)

A ground-up rewrite targeting **Zotero 8–11** (`firefox140` floor target, compatible with Zotero 11 / Gecko 153 ESR) and the **XMnote Web API v1**, featuring dual-endpoint failover, per-host Gecko proxy bypass, zero-WebDAV SQLite scanning, transactional `image`/`ink` uploads, and cross-device idempotent deduplication.

> **Legacy users**: `v2.0.0-beta.1` drops Zotero 7 support and removes the legacy `/send` endpoint. If you rely on Zotero 7 or `/send`, stay on **tag `v1.7.0`** (archive branch **`legacy/v1`**).

**Languages**: [简体中文](README.md) | [English](README-en.md)

## Highlights

- **Native Zotero 8–11 lifecycle**: Zero `zotero-plugin-toolkit` dependency. Strict app-level (`Zotero.MenuManager`, `Zotero.PreferencePanes`, Gecko proxy filter, prefs observer) vs window-level (`Map<Window, WindowController>`) separation prevents duplicate menu registrations and stale global `ZoteroPane` state.
- **Dual-endpoint failover & proxy bypass**:
  - Configurable `primaryBaseUrl`, `fallbackBaseUrl`, and masked `Access Code` (`/^[a-z0-9]{8,32}$/`), redacted as `***` across logs and errors.
  - XPCOM `nsIProtocolProxyService.registerFilter` routes only exact configured `host:port` matches directly while leaving Zotero sync and Nutstore WebDAV untouched (with `network.proxy.no_proxies_on` fallback diagnostics).
  - Fails over strictly on transport errors (`status === 0`, non-`AbortError`). Never fails over on HTTP `4xx/5xx` or XMnote business errors (`code !== 200`, including `40002` and `40007`).
  - Write-after-send ambiguity guard reconciles on the fallback endpoint before replaying writes. When both endpoints are offline, fails fast (`<= 8s`) and persists only `itemKey` entries to `<DataDir>/zotero-xmnote/retry-queue.json`.
- **Anti-WebDAV SQLite scanning & transactional image pipeline**:
  - Default and batch scans read strictly from SQLite and never call `getFilePathAsync()` or WebDAV downloads.
  - Supports PDF and EPUB `highlight`, `underline`, `note`, `text`, `image`, and `ink` annotations (isolating raw `epubcfi` into dedup metadata).
  - 3-tier image resolution: local cache → pure local attachment serial render → placeholder text note (`待本机缓存附图`). Batch mode permanently disables on-demand downloads.
  - 4-step upload transaction (`upload-tickets` → upload → commit → `finally` release) with immediate batch circuit-break on business code `40007`.
- **Cross-device idempotent dedup & physical library protection**:
  - Server-as-source-of-truth snapshot; fetches remote notes only for matched non-ambiguous books.
  - 3-tier book matcher (ISBN-10/13, normalized title + author, ambiguity halt for fuzzy/multi-candidate matches).
  - Wishlist auto-promotion (fills only empty fields and promotes `readStatus` monotonically without downgrading `3`/`4`/`5`); protected physical library groups preserve group, `type=0`, and source.
  - Zero-watermark 3-layer note dedup (exact compact text, `2000ms` window + page/similarity, physical-book OCR bigram guard).
  - Compile-time zero-delete client and Dry-Run preview confirmation before batch writes.

## Preference Namespace & Migration

- Keeps `addonID: "zotero-xmnote"` for in-place upgrades while isolating settings under `extensions.zotero.xmnote.v2.*`.
- If legacy `extensions.zotero.zonezzc.*` preferences exist, displays a one-time non-destructive migration notice without reading, copying, or logging legacy values.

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
- `npm run build`: builds `.scaffold/build/*.xpi`, runs both TypeScript checks, and executes `scripts/verify-package.mjs` package & bundle hygiene assertions.
- `npm run test:integration`: runs Zotero-embedded tests in `test/integration/`.

## License

Licensed under [AGPL-3.0-or-later](LICENSE).
