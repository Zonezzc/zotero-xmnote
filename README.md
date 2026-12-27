# Zotero XMnote 插件 (`v2.0.0`)

[![Zotero 8-11](https://img.shields.io/badge/Zotero-8--11-CC2936?style=flat-square&logo=zotero&logoColor=white)](https://www.zotero.org/)
[![CI](https://github.com/Zonezzc/zotero-xmnote/actions/workflows/ci.yml/badge.svg)](https://github.com/Zonezzc/zotero-xmnote/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/Zonezzc/zotero-xmnote?style=flat-square)](LICENSE)

面向 **Zotero 8–11**（构建基线 `firefox140`，兼容 Zotero 11 / Gecko 153 ESR）与 **纸间书摘 Web API v1** 的全面重构正式版，支持双端点主备转移、Gecko 单域名代理绕过、SQLite 零 WebDAV 扫描、PDF/EPUB 全类型标注、`image`/`ink` 事务化附图与跨端幂等去重。

**语言**：[简体中文](README.md) | [English](README-en.md)

## 破坏性变更与从 v1.x 升级指南

- **最低宿主版本为 Zotero 8.0 – 11.x**：不再支持 Zotero 7；已彻底移除 `zotero-plugin-toolkit` 依赖（解决 Issue #11）。
- **迁移至 XMNote Web API v1**：已移除旧版 App `/send` 导入接口，改用纸间书摘 **Web API v1** 与 `X-XMNote-Access-Code` 鉴权。
- **独立配置命名空间与首次设置**：保留 `addonID: "zotero-xmnote"` 支持原地升级，但启用独立偏好前缀 `extensions.zotero.xmnote.v2.*`。从 `v1.7.0` 升级后，请打开 **Zotero 设置 → XMnote** 填写纸间 Base URL（主/备端点）、Access Code、默认分组与默认来源。插件为**零删除**设计，不会删除或修改既有纸间数据，也不会静默读取、覆盖或记录旧版 `extensions.zotero.zonezzc.*` 偏好（首次检测到旧配置时仅弹出一次性非破坏性迁移提示）。
- **仍需 Zotero 7 或旧版 `/send` 的用户**：请固定停留在 **`v1.7.0`**（长期归档于分支 **`legacy/v1`**）。

## 核心特性

- **Zotero 8–11 原生架构**：彻底移除 `zotero-plugin-toolkit` 依赖，严格区分 App-level（`Zotero.MenuManager`、`Zotero.PreferencePanes`、Gecko 代理过滤器、配置观察器）与 Window-level（`Map<Window, WindowController>`）生命周期，消除重复菜单与全局 `ZoteroPane` 耦合。
- **双端点主备转移与代理绕过**：
  - 支持配置 `primaryBaseUrl`、`fallbackBaseUrl` 与密码型 `Access Code`（校验 `/^[a-z0-9]{8,32}$/`，全链路日志脱敏为 `***`），设置页支持一键主备互换。
  - 通过 XPCOM `nsIProtocolProxyService.registerFilter` 仅对命中配置端点 `host:port` 的请求直连，不干扰 Zotero 官方同步与坚果云 WebDAV；若宿主受限则提示 `network.proxy.no_proxies_on` 兜底。
  - 仅在传输层故障（`status === 0` 且非 `AbortError`）切备用；对 HTTP `4xx/5xx`（含 `401`/`403`/`404`/`500`）与业务码（`code !== 200`，含 `40002`/`40005`/`40007`）严禁切备用。
  - 写请求发出后断连先在备用端对账确认未落库，禁止盲目重放写操作。
- **SQLite 零 WebDAV 扫描与 `image`/`ink` 事务化上传**：
  - 常规与批量扫描 100% 走 SQLite（PDF 与 EPUB），严禁调用 `getFilePathAsync()` 或任何 WebDAV 下载接口。
  - 支持 `highlight`、`underline`、`note`、`text`、`image`、`ink`，EPUB `epubcfi` 隔离存入去重指纹。
  - 附图 3 级获取：本地缓存 → 纯本地附件串行渲染 → 占位文字书摘（标记「待本机缓存附图」）；批量模式永久禁用按需下载，单书手动同步提供默认关闭的按需下载选项。
  - 严格按 `upload-tickets` 预占 → 上传 → 绑定提交 → `finally` 释放未消费/失败票据执行，并支持对插件自建占位书摘执行原地 `PUT` 附图回填（保留用户手工编辑的想法、标签与章节）；遇到 `40007` 立即熔断当前批次图片上传并降级为占位书摘。
- **3 层匹配、种草池转正、实体藏书保护与 3 层去重**：
  - 以纸间服务端为唯一真源，仅对命中的非歧义目标书籍拉取远端书摘。
  - 书级 3 层匹配：ISBN-10/13 精配 → 归一化书名 + 作者精配 → 多候选/模糊匹配熔断待人工确认。
  - 兼容服务端 `groups[]` 数组与标量 `groupId`：种草池自动转正仅补齐空字段、单向晋升阅读状态（绝不降级已读/弃读/搁置）；当手机端 XMNote 服务端对种草池移入阅读分组返回 `50001` 时，按非致命警告优雅降级并保留元数据转正与全部书摘同步（不调用 `batch-move-out` 或 `PATCH groupId`）。
  - 受保护实体藏书分组在多分组情况下严格优先，保持原分组、`type=0` 与原来源不动。
  - 书摘级 3 层零正文污染去重（精确归一化、2000ms 时间窗 + 同页/相似度、实体书 OCR 二元组防撞）。
- **零删除安全、Dry-Run 预览与离线重试队列**：
  - 编译期零删除客户端（不含任何 `DELETE` 或 `batch-delete` 方法）。
  - 写入前弹出原子化 Dry-Run 演练预览确认框；弹窗打开前干净关闭规划期 `ProgressWindow`，确认后再开启新进度窗口。
  - 双端均离线时 `<= 8s` 快速失败，并仅将 `itemKey` 等元数据写入 `<DataDir>/zotero-xmnote/retry-queue.json`（零密钥落盘），支持从工具菜单重试离线队列。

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
- `npm run build`：构建 `.scaffold/build/zotero-xmnote-plugin.xpi` 与更新清单、执行双配置 TypeScript 检查并运行 `scripts/verify-package.mjs` 静态卫生校验。
- `npm run test:integration`：运行 `test/integration/` 中的 Zotero 宿主集成测试（供真机验收）。

## 许可证

本项目采用 [AGPL-3.0-or-later](LICENSE) 许可证。
