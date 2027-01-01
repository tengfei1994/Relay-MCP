# Relay 的架构与工作机制

[← 返回 Relay MCP](../README.md)

客户端通过 HTTP MCP 调用 Relay。Relay 校验令牌的操作权限和目标范围，再通过 SSH 或 Windows Agent 访问目标服务器。

## 组件

| 组件 | 端口 / 进程 | 职责 |
|---|---|---|
| Web API + UI | `:3000`，PM2 `remote-ops-web` | 管理界面与 REST API：用户、Server、Project、Token、LIMS Instance、文件上传/下载、Agent 协议端点、Knowledge 页面 |
| MCP endpoint | `:3001/mcp`，PM2 `remote-ops-mcp` | 无状态 HTTP MCP：认证、审计、注册工具、按 Token 范围校验并执行 |
| `app.db` | `DB_PATH`，SQLite | 用户、Server、Project、Link、Token、LIMS Instance 等运营数据 |
| `knowledge.db` | `KNOWLEDGE_DB_PATH`，SQLite | Knowledge Plane 独立数据库，启动时强制与 `app.db` 隔离 |
| Workspace / State | `WORKSPACE_ROOT` / `RELAY_STATE_ROOT` | Project 工作区，以及 job、audit、staging、context 状态 |
| Knowledge 引擎 | PM2 `remote-ops-knowledge-engine`（`KNOWLEDGE_ENGINE_ENABLED=false` 时不启动） | 托管 Knowledge 引擎进程，详见 [运维指南](managed-knowledge-engine-operations.md) |
| Relay Agent | Windows 服务 | 出站轮询 Relay，执行命令与 Playwright，回传结果和 artifact |
| SSH 目标 | — | 通过 SSH / SFTP 直连的机器 |

## 对象模型

| 对象 | 含义 |
|---|---|
| **Server** | 一台物理机或虚拟机，连接方式为 SSH 或 Agent |
| **Project** | Relay 工作区和权限边界，可关联多个 Server |
| **Project Server Link** | Project、Server、environment、remote path 与 LIMS Instance 的映射 |
| **LIMS Instance** | 某台 Server 上独立的 SampleManager 实例，保存版本、路径、数据库、服务和构建配置 |
| **MCP Token** | 授权 MCP 客户端访问哪些 Project 和 Server，并控制操作权限（`read_only` 只读 / `read_write` 读写） |
| **Agent Token** | 仅用于一个 Relay Agent 注册、轮询 job 和回传结果，不授予 MCP 客户端权限 |

```text
MCP Token ──授权──▶ Project ──Link（environment + remote path）──▶ Server（SSH 或 Agent）
                                                │
                                                └──可绑定──▶ LIMS Instance
```

一个 Project 可以同时关联多台 Server，例如：

| Environment | Server | 用途 |
|---|---|---|
| `analysis` | `A-SERVER` | 只读分析、日志和配置核对 |
| `development` | `B-SERVER` | 编译、部署和测试 |
| `production` | `PROD-SERVER` | 受控生产操作 |

## 一次调用的生命周期

```mermaid
sequenceDiagram
    autonumber
    participant C as MCP 客户端
    participant M as Relay MCP :3001
    participant Q as Agent 作业队列
    participant W as Relay Web :3000
    participant T as 目标服务器
    C->>M: tools/call + Bearer MCP Token
    M->>M: 校验 JWT 与 Token 状态，写入审计
    M->>M: 为本次请求注册工具，校验 Project / Server / Link
    alt SSH Server
        M->>T: SSH / SFTP 执行
        T-->>M: stdout / stderr / 文件
    else Agent Server
        M->>Q: 派发 job
        T->>W: 轮询 GET jobs/next
        W->>Q: 领取 job
        W-->>T: job payload
        T->>W: POST events / result
        W->>Q: 写入结果
        Q-->>M: job 完成
    end
    M-->>C: 紧凑结果，或异步 jobId
```

1. **认证**：从 `Authorization: Bearer` 解出 JWT，并核对该 MCP Token 在库中仍处于启用状态。
2. **审计**：记录工具名、分类和脱敏后的参数。
3. **注册**：每个请求创建独立的 MCP Server 并注册工具，工具内部按 Token 范围校验。
4. **目标校验**：见下表。
5. **执行**：SSH Server 走 SSH/SFTP；Agent Server 派发 job，由 Agent 领取执行。
6. **返回**：输出按 `MCP_OUTPUT_LIMIT` 压缩；长任务用 `async: true`，立即返回 `jobId`。

目标校验项（远程工具支持 Project 和 environment 选择，一个 Project 有多个 link 时先调用 `project_server_links_list` 获取准确的 environment、server ID/name 和 remote path，不要猜 UI 显示名）：

- Project 是否在当前 MCP Token 的允许范围内。
- Server 是否在 MCP Token 的 **Allowed Servers** 中。
- Project link 是否存在。
- Agent 是否在线，或 SSH 是否可连接。
- SampleManager 操作是否绑定到明确的 LIMS instance。

## 连接方式：SSH 与 Relay Agent

| | SSH | Relay Agent |
|---|---|---|
| 适用 | Linux、已有 SSH 管理权限、低延迟交互、通用 SFTP | Windows 服务器无法开放 SSH/WinRM，只能向 Relay 发起出站 HTTP |
| 凭据 | Relay 保存连接信息和私钥 | 独立 Agent Token，Agent 端用 DPAPI 加密保存 |
| 方向 | Relay → 目标 | 目标 → Relay（轮询） |
| 执行 | SSH exec / SFTP | Agent job：`exec`、`powershell`、`playwright`、`artifact-upload` |

Agent 使用 Agent Token 访问 `/api/agents/*`：`POST /api/agents/heartbeat` 上报在线；`GET /api/agents/:agentId/jobs/next` 领取下一个 job（无任务返回 204）；`POST /api/agents/:agentId/jobs/:jobId/events` 回传过程事件；`POST /api/agents/:agentId/jobs/:jobId/result` 回传 stdout、stderr 和 exitCode。

## 异步 Job

长时间命令应设置 `async: true`，工具立即返回 `jobId`，随后使用：

- `job_status`：查看 queued/running/completed/failed、结果、错误和近期日志。
- `job_wait`：有界等待终态或阶段变化，到期返回最新快照。
- `job_list`：列出当前用户的近期 job。
- `job_cancel`：请求取消仍在运行的 SSH job。

同步调用超时时，优先查询 job 状态，避免重复执行表转换、DLL 部署、清缓存或服务重启等有副作用的操作。通用远程部署的目标锁定、预检、上传、异步等待、幂等和日志规范见 [`docs/deployment-command-guide.md`](deployment-command-guide.md)。

## 文件传输

大型二进制不经过 MCP JSON。MCP 只创建短期 session，并返回 URL、token、字节数和 SHA-256。

**本地到远端**

```text
local file
  -> create_workspace_upload
  -> HTTP streaming upload to Relay workspace
  -> upload_workspace_file
  -> target server
```

```bash
npm run relay-upload -- --url <url> --token <token> --file <local-file>
```

**远端到本地**

```text
target server
  -> SSH/SFTP staging or Agent artifact-upload
  -> Relay short-lived download
  -> local .part file
  -> byte count + SHA-256 verification
```

`download_remote_file` 在 SSH 模式使用 SFTP staging，在 Agent 模式派发 `artifact-upload` job。下载器支持 HTTP Range 和 `.part` 断点续传：

```bash
npm run relay-download -- --url <url> --token <token> \
  --file <local-file> --expected-bytes <bytes> --expected-sha256 <sha256>
```

短期 session 过期后需要重新调用 MCP 工具。不要把下载 token 写入源码、日志或长期脚本。

## SampleManager 多实例

同一 Server 可以管理多个 SampleManager 实例，包括不同版本、数据库、Windows Service 和构建工具链。

在 **Servers** 展开 Windows 服务器，选择 **Scan instances** 即可执行只读发现。首次配对时也可选择 **Approve & scan**，在 Agent 上线后自动检查以下内容。

- 实例目录、文件版本和 runtime 类型。
- 实例所属 Windows Service。
- connection string 候选及数据库证据。
- Visual Studio MSBuild、Framework MSBuild 和 .NET SDK。
- 本地 SQL Server 中符合 SampleManager 核心表特征的业务数据库。

扫描会保留 LocalDB、`EntityContext-*` 和 OData 元数据库作为诊断候选，但不会优先识别为 LIMS 业务库。候选必须经用户审核并导入，之后才能绑定到 Project link。绑定后，SampleManager 工具使用该实例的：

- `Exe`、`Server`、`SolutionAssemblies` 等路径。
- 数据库 host/name/auth 配置。
- Windows Service 与进程范围。
- .NET Framework MSBuild 或现代 `dotnet build` profile。

SQL 查询默认只读。mutation 要求显式参数，并支持 dry run、备份和 before/after 证据。部署操作可通过 `deploymentId` 关联构建、哈希、备份、SQL、日志、重启和回滚状态。

<details>
<summary><strong>构建参数与敏感值规则</strong></summary>

构建工具支持 `preflightOnly`、`msbuildProperties` 和仅限非敏感值的 `environmentVariables`。两类设置的名称只要包含 `TOKEN`、`SECRET`、`PASSWORD`、`PWD`、`PASS`、`KEY`（含 `APIKEY` / `API_KEY`）、`CREDENTIAL`、`AUTH`、`PAT`、`BEARER`、`COOKIE` 或 connection string 等敏感标记就会被拒绝，必须预先配置到目标服务账号。审计、Job 和 deployment metadata 只记录设置键名，不保存值。

绑定实例时自动注入 `SAMPLEMANAGER_EXE` 和 `<INSTANCE>_EXE`；后者把实例名转为大写 ASCII，非字母数字字符替换为 `_`，首字符不是字母或 `_` 时前置 `_`，因此始终是合法的 MSBuild 属性名。

</details>

## 相关文档

[部署与接入](relay-setup.md) · [工具与权限](mcp-tools.md) · [知识库与 Wiki](wiki-operations.md)
