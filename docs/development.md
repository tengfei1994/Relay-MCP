# 开发与验证

[← 返回 Relay MCP](../README.md)

```bash
npm ci
npm ci --prefix frontend
npm run typecheck
npm run check:architecture
npm test
npm run build
```

常用开发命令：`npm run dev:server`、`npm run dev:mcp`。技术栈：Node.js、TypeScript、Fastify、Express、MCP SDK、SQLite/Drizzle、React、Vite、Tailwind CSS、PM2、node-ssh，以及 Windows WPF/.NET Agent。

[架构检查说明](architecture-checks.md) · [Windows 客户端构建](../agent/windows/README.md)

## 代码布局

| 路径 | 内容 |
|---|---|
| `src/mcp/` | MCP 入口（HTTP Transport、认证、审计、依赖组装）、`register-tools.ts`，以及 `tools/` 下按域划分的工具 registrar |
| `src/server/` | Fastify Web API：`routes/`、`db/`、迁移和 Knowledge 引擎启动 |
| `src/shared/` | Job/Deployment store、SSH 与 Agent runner、工具目录 `tool-catalog.ts` 等共享逻辑 |
| `src/knowledge/` | Knowledge Plane：store、迁移、Work Session、Capture/Ingest Worker |
| `frontend/` | React + Vite + Tailwind 管理界面 |
| `agent/windows/` | Windows Relay Agent |
| `scripts/`、`tests/`、`docs/` | 脚本、测试、文档 |

## MCP 组合根约束

`src/mcp/index.ts` 只处理 HTTP Transport、认证、依赖组装和审计入口；工具注册位于 `src/mcp/register-tools.ts` 和 `src/mcp/tools/`。新增工具必须放入相应的域 registrar，并登记到 `src/shared/tool-catalog.ts`，不能直接追加到入口文件。

`npm test` 和 `npm run build` 会自动运行 `npm run check:mcp-boundary`：限制 `src/mcp/index.ts` 不超过 350 行，禁止在其中直接注册工具，并校验 registrar 工具名与 `TOOL_CATALOG` 完全一致。`tests/fixtures/mcp-tools-baseline.json` 冻结运行时 `tools/list` 的 schema、描述、注解、别名与能力元数据；只有在评审过有意的契约变更后才重新生成：

```bash
npm run generate:mcp-baseline
```

快照会记录来源 Git commit、MCP SDK 版本、生成命令、时间，以及生成时工作区是否有未提交改动。

## 前端

Web UI 使用顶部主导航与 Knowledge 二级导航；项目级页面通过顶部项目范围选择器共享持久化的 `knowledge.projectId`。记录详情、Provider 配置与审核操作使用可键盘操作的 Drawer/Dialog。设计令牌与实现约束见 [前端重设计规格](frontend-redesign-spec.md)，视觉参考见 [Knowledge Overview 参考页](design/knowledge-overview-reference.html)。字体通过 `frontend` 的本地 `@fontsource` 依赖加载，不依赖 Google Fonts。

Project workspace 文件预览保持在授权 API 内：文本以受限代码面板显示，图片通过 Blob URL 显示，ZIP 只读列出条目。预览不会执行文件内容；ZIP 预览受条目数、压缩大小和展开大小限制。

```bash
npm --prefix frontend run build
npm --prefix frontend run typecheck
```
