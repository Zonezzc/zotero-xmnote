# Zotero XMnote 插件 (`v2.0.0-beta.1`)

[![Zotero 8-11](https://img.shields.io/badge/Zotero-8--11-CC2936?style=flat-square&logo=zotero&logoColor=white)](https://www.zotero.org/)
[![CI](https://github.com/Zonezzc/zotero-xmnote/actions/workflows/ci.yml/badge.svg)](https://github.com/Zonezzc/zotero-xmnote/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/Zonezzc/zotero-xmnote?style=flat-square)](LICENSE)

面向 **Zotero 8–11**（构建基线 `firefox140`，兼容 Zotero 11 / Gecko 153 ESR）与 **纸间书摘 Web API v1** 的彻底重构版本，支持双端点主备转移、Gecko 单域名代理绕过、坚果云 WebDAV 零触发 SQLite 扫描、PDF/EPUB 全类型标注、`image`/`ink` 事务化附图与跨端幂等去重。

> **旧版用户提示**：`v2.0.0-beta.1` 已移除 Zotero 7 兼容层与旧版 `/send` 导入接口。仍依赖 Zotero 7 或旧版 `/send` 接口的用户，请固定使用 **tag `v1.7.0`**（归档分支 **`legacy/v1`**）。

**语言**：[简体中文](README.md) | [English](README-en.md)

## 核心特性

- **Zotero 8–11 原生架构**：彻底移除 `zotero-plugin-toolkit` 依赖，严格区分 App-level（`Zotero.MenuManager`、`Zotero.PreferencePanes`、Gecko 代理过滤器、配置观察器）与 Window-level（`Map<Window, WindowController>`）生命周期，消除重复菜单与全局 `ZoteroPane` 耦合。
- **双端点主备转移与代理绕过**：
  - 支持配置 `primaryBaseUrl`、`fallbackBaseUrl` 与密码型 `Access Code`（校验 `/^[a-z0-9]{8,32}$/`，全链路日志脱敏为 `***`），设置页支持一键主备互换。
  - 通过 XPCOM `nsIProtocolProxyService.registerFilter` 仅对命中配置端点 `host:port` 的请求直连，不干扰 Zotero 官方同步与坚果云 WebDAV；若宿主受限则提示 `network.proxy.no_proxies_on` 兜底。
  - 仅在传输层故障（`status === 0` 且非 `AbortError`）切备用；对 HTTP `4xx/5xx`（含 `401`/`403`/`404`/`500`）与业务码（`code !== 200`，含 `40002`/`40007`）严禁切备用。
  - 写请求发出后断连先在备用端对账确认未落库，禁止盲目重放写操作；双端均离线时 `<= 8s` 快速失败并仅将 `itemKey` 写入 `<DataDir>/zotero-xmnote/retry-queue.json`。
- **防 WebDAV 限流与 `image`/`ink` 事务化上传**：
  - 常规与批量扫描 100% 走 SQLite，严禁调用 `getFilePathAsync()` 或任何 WebDAV 下载接口。
  - 支持 PDF 与 EPUB 的 `highlight`、`underline`、`note`、`text`、`image`、`ink`，EPUB `epubcfi` 隔离存入去重指纹。
  - 附图 3 级获取：本地缓存 → 纯本地附件串行渲染 → 占位文字书摘（标记「待本机缓存附图」）；批量模式永久禁用按需下载。
  - 严格按 `upload-tickets` 预占 → 上传 → 绑定提交 → `finally` 释放未消费/失败票据执行；遇到 `40007` 立即熔断当前批次图片上传并降级为占位书摘。
- **跨端幂等去重与实体书保护**：
  - 以纸间服务端为唯一真源，仅对命中的目标书籍拉取远端书摘。
  - 书级 3 层匹配：ISBN-10/13 精配 → 归一化书名 + 作者精配 → 多候选/模糊匹配熔断待人工确认。
  - 种草池自动转正（仅补齐空字段、单向晋升阅读状态，绝不降级已读/弃读/搁置）；受保护实体藏书分组保持原分组、`type=0` 与原来源不动。
  - 书摘级 3 层零正文污染去重（精确归一化、2000ms 时间窗 + 同页/相似度、实体书 OCR 二元组防撞）。
  - 编译期零删除客户端（不含任何 `DELETE` 或 `batch-delete` 方法），批量写入前提供 Dry-Run 演练预览确认。

## 偏好命名空间与迁移

- 保留 `addonID: "zotero-xmnote"` 支持原地升级，启用独立命名空间 `extensions.zotero.xmnote.v2.*`。
- 检测到旧版 `extensions.zotero.zonezzc.*` 偏好时仅弹出一次性迁移提示，不会静默读取、覆盖或记录旧值。

## 开发与验证

需要 **Node.js 22 LTS**。

```sh
npm install
npm run lint:check
npm run typecheck
npm test
npm run build
```

- `npm test`：运行 `test/unit/*.test.ts` 纯 Node 单元测试（无需启动 Zotero GUI）。
- `npm run build`：构建 `.scaffold/build/*.xpi`、执行双配置 TypeScript 检查并运行 `scripts/verify-package.mjs` 静态卫生校验。
- `npm run test:integration`：运行 `test/integration/` 中的 Zotero 宿主集成测试（供真机验收）。

## 许可证

本项目采用 [AGPL-3.0-or-later](LICENSE) 许可证。
