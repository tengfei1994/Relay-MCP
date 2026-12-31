<div align="center">

# Relay MCP

**让 AI 编程助手安全地操作远程服务器、Windows 主机与 SampleManager LIMS 的自托管中继。**

[![Release](https://img.shields.io/github/v/release/tengfei1994/Relay-MCP?color=2563eb)](https://github.com/tengfei1994/Relay-MCP/releases)
[![Last commit](https://img.shields.io/github/last-commit/tengfei1994/Relay-MCP)](https://github.com/tengfei1994/Relay-MCP/commits)
[![License](https://img.shields.io/badge/license-MIT-64748b)](#license)

[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-6d28d9)](https://modelcontextprotocol.io/)
[![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003b57?logo=sqlite&logoColor=white)](https://sqlite.org/)
[![Agent](https://img.shields.io/badge/Agent-Windows%20.NET%20WPF-0078d4?logo=windows&logoColor=white)](https://github.com/tengfei1994/Relay-MCP/releases)

[项目简介](#项目简介) · [架构总览](#架构总览) · [使用流程](#使用流程) · [工作机制](#工作机制) · [部署与配置](#部署与配置) · [MCP 工具](docs/mcp-tools.md) · [安全边界](#安全边界) · [开发与验证](#开发与验证) · [文档索引](#文档索引)

</div>

> [!IMPORTANT]
> MCP 默认使用 `Authorization: Bearer <token>`。自 v0.6.3 起，`?token=` query 认证默认关闭，因为 query 中的 token 会进入 URL、代理日志、浏览器历史和监控系统。仅当客户端无法发送请求头时，才显式设置 `RELAY_MCP_ALLOW_QUERY_TOKEN=true`。

---

## 项目简介

Relay MCP 是一台自托管的中继服务，位于 MCP 客户端（Codex、Claude、Cursor 等）与目标服务器之间：

- **对上**：暴露标准的 HTTP MCP endpoint，把远程运维、文件传输、部署和 SampleManager 开发能力封装成一组受控工具。
- **对下**：通过 SSH/SFTP，或只需出站 HTTP 的 Windows Relay Agent 操作真实服务器。
- **中间**：用 Project、Server、environment 和 Token 划定权限边界，每次调用都经过范围校验并写入审计。

### 它解决什么问题

| 痛点 | Relay MCP 的做法 |
|---|---|
| AI 助手要操作远程机器，但不能把私钥或管理员账号直接交给它 | 凭据只保存在 Relay；客户端只持有可撤销的 MCP Token，且限定 Project 与 Server 范围 |
| Windows 服务器不开放 SSH / WinRM，只能出站访问 | 部署 Relay Agent，主动轮询 Relay 领取任务并回传结果，无需入站端口 |
| 一个项目对应多台机器（分析 / 开发 / 生产） | Project Server Link 把 environment、Server、远程路径和 LIMS 实例映射起来，调用时只需说 environment |
| SampleManager 多实例、多版本，部署流程长且难回滚 | LIMS Instance 记录路径、数据库、服务和构建工具链；部署通过 `deploymentId` 关联哈希、备份、日志和回滚 |
| 大文件塞进 MCP JSON 又慢又不可靠 | MCP 只创建短期 session；字节流走 HTTP，并校验字节数与 SHA-256 |
| 排查与复盘依赖人的记忆 | 请求审计、Job 记录，以及 Knowledge Plane（Work Session、Wiki、Memory） |

### 适用场景

- 让 Codex / Claude 在受控范围内执行远程命令、读写配置、查日志、重启服务。
- 为 SampleManager LIMS 做诊断、SQL、构建、部署与回滚。
- 在无法开放入站端口的 Windows 服务器上做远程运维。
- 沉淀产品文档、项目事实和运维经验，供 AI 检索（Knowledge Plane）。

---

## 架构总览

<!-- TODO: 在此处插入我方架构流程图（建议放在 docs/assets/architecture.png，插入后删除下方占位块） -->

<div align="center">

> **架构流程图（占位）**
>
> 此处预留给 Relay MCP 我方架构流程图。建议覆盖：MCP 客户端 → Relay MCP → SSH / Relay Agent → 目标服务器，以及 Web UI、`app.db`、`knowledge.db` 和 Workspace。

</div>

### 组件

| 组件 | 端口 / 进程 | 职责 |
|---|---|---|
| Web API + UI | `:3000`，PM2 `remote-ops-web` | 管理界面与 REST API：用户、Server、Project、Token、LIMS Instance、文件上传/下载、Agent 协议端点、Knowledge 页面 |
| MCP endpoint | `:3001/mcp`，PM2 `remote-ops-mcp` | 无状态 HTTP MCP：认证、审计、注册工具、按 Token 范围校验并执行 |
| `app.db` | `DB_PATH`，SQLite | 用户、Server、Project、Link、Token、LIMS Instance 等运营数据 |
| `knowledge.db` | `KNOWLEDGE_DB_PATH`，SQLite | Knowledge Plane 独立数据库，启动时强制与 `app.db` 隔离 |
| Workspace / State | `WORKSPACE_ROOT` / `RELAY_STATE_ROOT` | Project 工作区，以及 job、audit、staging、context 状态 |
| Knowledge 引擎 | PM2 `remote-ops-knowledge-engine`（`KNOWLEDGE_ENGINE_ENABLED=false` 时不启动） | 托管 Knowledge 引擎进程，详见 [运维指南](docs/managed-knowledge-engine-operations.md) |
| Relay Agent | Windows 服务 | 出站轮询 Relay，执行命令与 Playwright，回传结果和 artifact |
| SSH 目标 | — | 通过 SSH / SFTP 直连的机器 |

---

## 使用流程

从零到第一次调用，共 6 步：

| 步骤 | 角色 | 做什么 | 详见 |
|---|---|---|---|
| 1 | 管理员 | 部署 Relay（Web `:3000` + MCP `:3001`），配置 `.env` | [快速部署](#快速部署) |
| 2 | 管理员 | 登记 Server；创建 Project，并按 environment 关联 Server | [初始配置](#初始配置) |
| 3 | 管理员 | Windows 目标机安装 Relay Agent（SSH 目标跳过此步） | [连接目标服务器](#连接目标服务器) |
| 4 | 管理员 | 签发 MCP Token，限定 Project 与 Allowed Servers | [初始配置](#初始配置) |
| 5 | 使用者 | 在 Codex / Claude / Cursor 中配置 endpoint 与 Bearer Token | [接入 MCP 客户端](#接入-mcp-客户端) |
| 6 | AI 助手 | 在对话中调用 MCP 工具；每次调用都经范围校验并写入审计 | [工作机制](#工作机制) |

一个典型对话：

> 「看一下 MyProject 的 analysis 环境最近一小时有什么错误日志。」

AI 助手通常会先调用 `project_server_links_list` 确认 environment 与目标 Server，再调用 `fetch_logs` 读取日志并汇总。

---

## 工作机制

### 对象模型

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

### 一次调用的生命周期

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

### 连接方式：SSH 与 Relay Agent

| | SSH | Relay Agent |
|---|---|---|
| 适用 | Linux、已有 SSH 管理权限、低延迟交互、通用 SFTP | Windows 服务器无法开放 SSH/WinRM，只能向 Relay 发起出站 HTTP |
| 凭据 | Relay 保存连接信息和私钥 | 独立 Agent Token，Agent 端用 DPAPI 加密保存 |
| 方向 | Relay → 目标 | 目标 → Relay（轮询） |
| 执行 | SSH exec / SFTP | Agent job：`exec`、`powershell`、`playwright`、`artifact-upload` |

Agent 使用 Agent Token 访问 `/api/agents/*`：`POST /api/agents/heartbeat` 上报在线；`GET /api/agents/:agentId/jobs/next` 领取下一个 job（无任务返回 204）；`POST /api/agents/:agentId/jobs/:jobId/events` 回传过程事件；`POST /api/agents/:agentId/jobs/:jobId/result` 回传 stdout、stderr 和 exitCode。

### 异步 Job

长时间命令应设置 `async: true`，工具立即返回 `jobId`，随后使用：

- `job_status`：查看 queued/running/completed/failed、结果、错误和近期日志。
- `job_wait`：有界等待终态或阶段变化，到期返回最新快照。
- `job_list`：列出当前用户的近期 job。
- `job_cancel`：请求取消仍在运行的 SSH job。

同步调用超时时，优先查询 job 状态，避免重复执行表转换、DLL 部署、清缓存或服务重启等有副作用的操作。通用远程部署的目标锁定、预检、上传、异步等待、幂等和日志规范见 [`docs/deployment-command-guide.md`](docs/deployment-command-guide.md)。

### 文件传输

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

### SampleManager 多实例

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

### Knowledge Plane

**项目记忆**按业务主题保留用户目标、设计决定、适用条件、下一步和未决问题。管理员可在 **Knowledge → Memory → Settings** 为选定项目启用归纳。Agent 经 `memory_capture` 提交，管理员在 **Review** 对照并确认修改，新会话即可经 `memory_search` 接手。详见[项目记忆试点和 Agent 约定](docs/project-memory-agent.md)。

Knowledge Plane 是 Relay 内独立的知识层（独立 `knowledge.db`），把运维过程和产品文档沉淀为可检索、可审核的知识。Product Document 是唯一的产品文档领域对象：

| 层 | 职责 |
|---|---|
| **Product Document** | 保存规范化正文、Solution、Module、Topic、版本、语言、来源和 ACL |
| **Engine projection** | 保存外部文档 ID、Chunk、解析/验证/失败状态、模型 provenance 和索引状态 |
| **Wiki** | 将同一主题的多个文档组和版本编成一篇文章，按章节保存引用和原图位置 |

Wiki 目录保留来源路径供追溯，阅读时折叠单一分支，直接展示只有一篇文章的主题。旧页可以按主题连续阅读。生成器在同一权限范围、产品、语言和模块内，根据资料所在区域及归一化后的标题或 API 所属对象合并资料。例如同一区域中的 `Reports overview`、`Creating a report` 和 `Report Settings` 可合写为一篇。RAG 仍保留原始文档及分块。

文章按内容需要区分通用说明、版本说明与版本差异。

```text
Topic Wiki
├── Common       ← 所有版本都成立，引用每个代表版本
├── Version 21.1 ← 仅引用 21.1 的文档/Chunk
├── Version 21.3 ← 仅引用 21.3 的文档/Chunk
└── Differences  ← 只描述版本差异，至少引用两个版本
```

**首次更新现有资料库**　管理员进入 **Operations → Wiki generation → Preview topics**，先对一个主题点 **Generate** 或 **Update**，在 Wiki 中检查草稿。**Generate new and changed topics** 会排队新增、需要合并、内容变化或上次失败的主题。也可调用 `POST /api/knowledge/wiki/generation`，通过 `topicGroupIds` 指定预览列表中的主题，通过 `retryFailed` 控制重试。升级后不会自动整库重写。

**增量生成**　产品导入会自动排队相关主题。生成器比较来源、分块、原图和可用的图片描述，跳过未变化的文章。后台任务只更新未经人工编辑的自动草稿。人工页、已编辑页、已发布页和已弃用页受保护。合并后，已被新文完整覆盖的旧自动草稿从阅读列表收起，清理前仍可访问原链接和历史。长文会先分批提取带出处的要点，超出预算或缺少文档组引用时保留旧页并记录失败。

**自动清理**　升级后默认关闭。管理员在 **Operations → Wiki generation → Automatic cleanup** 核对当前范围，调整期限后点 **Preview cleanup**。预览只显示数量，不执行删除。确认后选择 **Enable daily cleanup**。全局 Wiki 和各项目、环境独立设置。可以随时点 **Turn off cleanup** 停止后续批次。

| 清理对象 | 默认规则 |
| --- | --- |
| 合并后的旧机器草稿 | 新文覆盖全部来源、引用仍有效并且原读者有权阅读时，从两篇文章最后更新时间中较晚的时间算起保留 30 天。保留仍有 Wiki 正文或修订链接指向的旧页。外部书签无法检测，清理后原链接可能失效。 |
| 自动修订 | 每篇未人工编辑的机器草稿保留最近 3 版，包含当前版。人工修订、已发布、已弃用和外部引擎页面不参与清理。 |
| Wiki 生成任务 | 仅移除成功结束超过 30 天的任务记录。失败、暂停、排队和执行中任务均保留。 |

Web 服务每分钟检查到期策略，启用后首次检查即可处理已到期数据。独立低优先级进程每批最多处理 100 项，有积压或导入、生成正在进行时 15 分钟后再检查，否则次日检查。首次清理旧稿前，后台分批检查全库 Wiki 页面和历史修订中的链接，索引只保存页面标识和链接目标摘要。每次最多扫描约 15 秒，未完成时下一分钟继续，内容变更后只重新检查受影响的页面。清理不调用模型，也不删除 RAG 原文、切片、向量和原图。

如果首次预览检查链接的时间超过 15 秒，界面会提供 **Prepare link index and retry**。管理员可以单独建立链接索引，随时暂停并续建。完成后会自动重试只读预览，建索引不会启用清理或删除内容。

每批先把待移除的数据库记录写入知识库文件旁的 `<数据库文件名>.wiki-archives/<随机标识>.json.gz`，逐块读回校验并同步到磁盘。备份失败或并发写入使快照失效时，本批不会删除数据。成功记录在 `wiki.retention.run` 审计事件中。备份含文章和任务元数据，按知识库同级权限保护，并纳入独立备份轮换。程序不会自动删除归档。需要恢复时，先停用策略，使用支持连续 gzip 分段的工具解压对应归档，在隔离副本按 `rows` 中的表名和主键核对冲突，先恢复页面和修订再恢复章节、引用及其余关联记录。SQLite 会复用释放的空间，数据库文件不一定立即缩小。

如果工作进程异常退出，后续批次会检查超过 24 小时的临时文件和提交标记。数据库恢复也可能使审计记录缺失，因此无法确认的临时文件或标记会加上 `.unconfirmed` 后缀，留给管理员核查，已写好的归档仍保留。

**原图排版**　生成器向 Wiki 模型提供已批准产品文档中与分块对应的截图编号、图注和已有视觉描述。模型返回插图对应的分块、图注及段落或步骤序号。每段最多两张，每节最多四张，全文最多八张。读者可放大原图或回到来源。阅读时重新核对版本、引用、原图摘要及权限。缺失或失效的图片会被略过。没有排版记录的旧页可在节末显示对应分块的原图。

Job 和 Deployment 仅通过失败隔离的 domain-event outbox 通知 Knowledge Plane：知识库不可用时，不会影响远程执行、部署、审计或回滚主路径。

实现与运维细节见 [Knowledge base architecture](docs/knowledge-base-architecture.md)、[Managed Knowledge engine operations](docs/managed-knowledge-engine-operations.md) 和 [质量基线](docs/knowledge-quality-baseline.md)。

---

## 部署与配置

### 快速部署

要求：Linux Relay 主机、Node.js 20+、npm 和 PM2。

```bash
git clone https://github.com/tengfei1994/Relay-MCP.git ~/Relay-MCP
cd ~/Relay-MCP
npm install
npm --prefix frontend install
cp .env.example .env
npm run build
mkdir -p logs
pm2 start ecosystem.config.cjs
pm2 save
```

至少修改 `.env` 中的 `JWT_SECRET` 和 `RELAY_PUBLIC_URL`。默认 Web 端口是 `3000`，MCP 端口是 `3001`。

```bash
curl http://127.0.0.1:3000/api/health
curl http://127.0.0.1:3001/mcp/health
```

更新已有部署：

```bash
cd ~/Relay-MCP
git pull --ff-only
npm install
npm --prefix frontend install
npm run build
pm2 restart remote-ops-web remote-ops-mcp --update-env
pm2 save
```

### 初始配置

打开 `http://<relay-host>:3000`。第一个注册用户自动成为管理员；请在可信网络中完成初始化后再开放注册。之后的注册均为待审核申请，管理员在 **Users** 中批准或拒绝，批准不会自动授予产品知识权限。已有账号的授权值保持不变。

用户可在公开首页进入登录和注册申请，在控制台的 **Account** 修改自己的密码。产品网站的信息架构及尚待确认的品牌、联系方式和账号细节见 [产品网站设计](docs/product-website-design.md)。

然后按以下顺序配置：

1. 从 **Servers → Add server** 开始。Windows 用户可以在同一窗口完成配对、实例扫描和项目关联。添加 SSH 主机时选择 **Use SSH**。
2. 已有项目可从 **Projects → Servers → Link server** 选择服务器，或点击 **Add server** 配对新设备。当前项目会自动填入。同一项目的环境名忽略大小写，每个环境只能关联一个服务器目标。SSH 主机需先通过连接测试。
3. 在 **Servers** 展开服务器，可管理连接、扫描或编辑实例、查看已关联的项目和环境。
4. **MCP Access Tokens**：为 Codex 等客户端创建 token，配置操作权限（**Read-write** 读写或 **Read-only** 只读）、Project 范围、Allowed Servers 和可选默认目标。可以不选择 Project；无项目范围的 token 不能调用项目工具或创建项目。只读 token 仅允许在授权范围内执行查询和读取类工具，不能开启项目创建权限。
5. **Relay Agent Tokens** 仅用于检查或撤销 Agent 凭证。配对时由系统完成签发和绑定，无需单独创建。

新建 MCP Access Token 时，如果所选项目与服务器只匹配一个环境，表单会自动带入该环境。匹配到多个环境时，请核对默认的 `production` 并按需修改。已有 Token 保留原来的设置。

**Activity** 默认打开 **Jobs**，可查看每次任务的状态、耗时和日志。切换到 **Sessions** 可查看工作会话的目标、步骤和验收结果。在 **Projects** 的文件工具栏选择 **Recent files** 可查看最近修改的文件。

Web 登录会话、MCP Access Token 和 Relay Agent Token 不能互相替代。编辑 MCP Access Token 的权限（如在只读与读写之间切换）或范围后，变更会立即对后续请求生效，无需重新签发 Token；降级为只读后，由该 Token 预先创建的待上传传输会话也会被拒绝。点击 **Delete** 后，凭证的后续请求立即失效；已在处理中的请求可能完成。账号被停用时，现有会话和 Token 的下一次请求会被拒绝。升级前生成的短期上传和下载链接需要重新创建，避免保留来源不明的访问权限。

> [!NOTE]
> **已有 MCP Access Token 的兼容迁移策略**：升级数据库时，系统会通过增量迁移为 `mcp_tokens` 自动添加 `permission` 列，并将存量 Token 默认迁移为 `read_write`（读写），以确保已接入的 MCP 客户端不会在升级后突然中断；未显式传入 `permission` 的旧版创建 API 调用同样默认 `read_write`（编辑接口若未传 `permission` 则保持原权限不变，不会隐式提权）。升级后如需收敛既有客户端权限，可在 **MCP Access Tokens** 页面直接将其编辑切换为 **Read-only**，变更对后续请求立即生效。

### 连接目标服务器

**SSH**：Relay 保存连接信息和私钥，Project link 保存 environment 与 remote path。

**Relay Agent**（Windows）：

1. 更新 Relay Web 服务，使用支持配对的 Windows 客户端（v1.1.0 起，见 [客户端构建和使用说明](agent/windows/README.md)）。已连接的旧客户端可以继续使用。
2. 在目标机的固定目录以管理员身份运行 `RelayAgent.Client.exe`，在 **Connection** 输入可信的 Relay 根地址，例如 `https://relay.example.com`，点击 **Get pairing code**。保持客户端打开。
3. 登录 Web，在 **Servers → Add server** 输入 8 位一次性配对码，点击 **Review server**。配对码 10 分钟内有效，务必保密。核对机器名，选择新建或复用已有服务器，点击 **Approve & scan**。如无需自动扫描，取消勾选扫描后点击 **Approve & connect**。批准后该账号可通过 Agent 运行任务。
4. Windows 客户端自动领取凭证并加密保存，安装或启动服务。首次收到新凭证的心跳后，Relay 按上一步的选择执行只读扫描。核对目录、版本和数据库信息，选择 **Import & continue** 导入，或通过 **Use instance** 复用已导入的实例。选择 **Skip instance** 可只关联服务器。
5. 选择已有项目或新建项目，确认环境（默认为 `test`，可以自定义）和可选远程路径，点击 **Link project** 或 **Create & link**。关联本身不会部署文件。

在等待上线、选择实例或关联项目时，可通过 **Finish later** 暂停。用同一浏览器和账号回到 **Servers**，点击 **Continue setup** 继续。配对码失效时重新取码并复用原记录。通过 **Manage connection → Replace credentials** 换凭证时，未完成的配对会立即作废，旧的有效凭证在新凭证首次心跳后停用。

旧客户端可选择 **Servers → Add server → Manual setup**，一次生成服务器记录、Agent ID 和 Token。在客户端手动填入三项连接信息，保存后安装并启动服务。下载的连接信息包含明文密钥，请妥善保管并及时清理。

Relay URL 和 Agent Token 使用 Windows DPAPI `LocalMachine` 范围加密。安装为服务后，界面程序可以关闭，Windows Service 会继续运行。Agent 配置、日志和审计文件位于：

```text
%ProgramData%\RelayMcpAgent\
```

### 接入 MCP 客户端

```text
http://<relay-host>:3001/mcp
Authorization: Bearer <MCP_TOKEN>
```

**Codex**：在 `C:\Users\<you>\.codex\config.toml` 中配置：

```toml
[mcp_servers.relay_mcp]
url = "http://<relay-host>:3001/mcp"
bearer_token_env_var = "RELAY_MCP_TOKEN"
startup_timeout_sec = 20
tool_timeout_sec = 120
enabled = true
default_tools_approval_mode = "prompt"
```

设置用户环境变量后完整重启 Codex：

```powershell
[Environment]::SetEnvironmentVariable("RELAY_MCP_TOKEN", "<MCP_TOKEN>", "User")
```

**其他客户端**：原生支持 HTTP MCP 的客户端直接使用 endpoint 和 Bearer token。只支持 stdio 的客户端可以使用 `mcp-remote`：

```json
{
  "mcpServers": {
    "relay-mcp": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://<relay-host>:3001/mcp?token=<MCP_TOKEN>",
        "--allow-http"
      ]
    }
  }
}
```

该示例使用的 `?token=` 属于 legacy 传输，默认已禁用，需要显式设置 `RELAY_MCP_ALLOW_QUERY_TOKEN=true` 才可用。生产环境应使用 HTTPS，优先使用 `Authorization: Bearer`，并通过反向代理限制 Web 与 MCP 入口。

### 环境变量

<details>
<summary><strong>完整环境变量表</strong></summary>

| 变量 | 默认值 | 用途 |
|---|---|---|
| `PORT` | `3000` | Web API/UI 端口。 |
| `MCP_PORT` | `3001` | MCP HTTP endpoint 端口。 |
| `JWT_SECRET` | 必填 | Web JWT 与 token 签名密钥。非 `development`/`test` 环境下未设置会拒绝启动。 |
| `RELAY_MCP_ALLOW_QUERY_TOKEN` | `false` | 是否允许 `/mcp?token=` legacy query 认证（仅无法设置请求头的客户端）。 |
| `MCP_SECRET` | 可选 | MCP 相关独立 secret。 |
| `MCP_OUTPUT_LIMIT` | `12000` | 工具紧凑输出字符上限。 |
| `RELAY_MCP_VERSION` | `0.6.3` | MCP server 与 `/mcp/health` 使用的协议元数据版本。 |
| `DB_PATH` | `./data/app.db` | SQLite 数据库路径。 |
| `KNOWLEDGE_DB_PATH` | `${RELAY_STATE_ROOT}/knowledge.db` | 独立 Knowledge SQLite 路径；不能与 `DB_PATH` 指向同一规范化文件。 |
| `KNOWLEDGE_CAPTURE_INTERVAL_MS` | `1000` | Knowledge Capture Worker 轮询间隔（250–60000）。 |
| `KNOWLEDGE_OUTBOX_PRUNE_INTERVAL_MS` | `3600000` | Knowledge outbox retention 清理间隔（60000–86400000）。 |
| `KNOWLEDGE_OUTBOX_RETENTION_MS` | `2592000000` | Knowledge outbox 保留时长（至少 1 小时）。非法值回退到 30 天。 |
| `KNOWLEDGE_CONSUMER_HEARTBEAT_MS` | `604800000` | Knowledge consumer 活跃租约时长（默认 7 天）；超过租约未 heartbeat 的 consumer 不会永久阻塞 outbox retention。 |
| `RELAY_MCP_SHUTDOWN_GRACE_MS` | `10000` | MCP 收到 SIGTERM/SIGINT 后等待 HTTP 连接关闭的最长毫秒数（250–60000）；超时后会关闭连接并退出。 |
| `WORKSPACE_ROOT` | `/workspace` | Project workspace 根目录。 |
| `RELAY_STATE_ROOT` | `/workspace/.relay-mcp` | job、audit、staging 和 context 状态目录。 |
| `SSH_KEYS_DIR` | `/workspace/.ssh-keys` | Relay SSH key 目录。 |
| `RELAY_PUBLIC_URL` | `http://localhost:<PORT>` | 上传/下载 session 返回的公网 Web API base URL。 |
| `RELAY_UPLOAD_TTL_MS` | `900000` | 上传 session 有效期。 |
| `RELAY_UPLOAD_MAX_BYTES` | `4294967296` | 流式上传最大字节数。 |
| `RELAY_ARTIFACT_MAX_BYTES` | `4294967296` | Agent artifact 最大字节数。 |
| `RELAY_DOWNLOAD_TTL_MS` | `900000` | 下载 session 有效期。 |
| `RELAY_VERSION` | `0.6.3` | `/api/health` 返回的版本。 |
| `RELAY_BUILD_COMMIT` | `development` | 部署 commit fingerprint。 |
| `RELAY_BUILD_TIME` | `unknown` | 构建时间 fingerprint。 |

新建 Project 使用 `WORKSPACE_ROOT/.relay-projects` 下的独立目录，避免用户名、项目名及大小写产生目录碰撞。已有 Project 继续使用数据库中记录的原路径，无需迁移；新生成的 SSH key 按用户 ID 隔离，已有 key 路径保持不变。请将这些目录纳入部署备份。

端口转发场景中，`RELAY_PUBLIC_URL` 必须填写客户端实际可访问的 Web 地址。例如公网 `7230` 转发到内网 `3000` 时：

```dotenv
RELAY_PUBLIC_URL=http://relay.example.com:7230
```

MCP 客户端则连接公网 MCP 端口，例如 `http://relay.example.com:7231/mcp`。

</details>

---

## MCP 工具

Relay MCP 暴露的工具分为 8 类：Project、Remote execution、Remote files、Workspace、Jobs、Playwright、Knowledge、SampleManager。各分类的职责、典型工具和选用思路见 **[docs/mcp-tools.md](docs/mcp-tools.md)**。权威清单是 `src/shared/tool-catalog.ts` 和运行时的 `tools/list`。

Knowledge 对外提供五个 MCP 工具。产品资料和通用 Memory 使用用户级授权；项目 Memory 使用用户和令牌的 Project 授权。管理员创建用户及注册用户默认不获得产品访问权，管理员可在用户管理页面授权，包括为自己授权。允许创建不含 Project 或 Server 的令牌。候选经验由本地 Agent 主动提交，并经管理员确认后才可检索。详见 [Knowledge 权限与迁移](docs/knowledge-access.md)。

---

## 安全边界

- MCP Token 与 Agent Token 分离，均可在后台撤销；MCP Token 额外支持 `read_only` / `read_write` 操作权限控制，不影响 Windows Agent Token 用途。
- MCP Token 的操作权限、Project 范围与 Allowed Servers 均由服务端按实时库记录统一强制校验；对未显式归类为只读或可执行任意命令/SQL 的工具，默认按写操作处理（fail-closed）。
- Agent 只主动访问 Relay，不需要开放入站 SSH 或 WinRM。
- Agent Client 使用 DPAPI 加密 Relay URL 和 Agent Token。
- 请求审计会脱敏 Authorization、token、password、secret、API key 和 connection string。
- 大型文件使用短期 session；URL/token 过期后不可继续访问。
- SQL 默认只读；mutation、目录树删除、部署和回滚需要显式调用。
- 生产环境应使用 HTTPS、强 `JWT_SECRET`、最小权限账号和受限网络入口。

---

## 开发与验证

```bash
npm install
npm --prefix frontend install
npm test
npm run build
```

常用开发命令：`npm run dev:server`、`npm run dev:mcp`。技术栈：Node.js、TypeScript、Fastify、Express、MCP SDK、SQLite/Drizzle、React、Vite、Tailwind CSS、PM2、node-ssh，以及 Windows WPF/.NET Agent。

### 代码布局

| 路径 | 内容 |
|---|---|
| `src/mcp/` | MCP 入口（HTTP Transport、认证、审计、依赖组装）、`register-tools.ts`，以及 `tools/` 下按域划分的工具 registrar |
| `src/server/` | Fastify Web API：`routes/`、`db/`、迁移和 Knowledge 引擎启动 |
| `src/shared/` | Job/Deployment store、SSH 与 Agent runner、工具目录 `tool-catalog.ts` 等共享逻辑 |
| `src/knowledge/` | Knowledge Plane：store、迁移、Work Session、Capture/Ingest Worker |
| `frontend/` | React + Vite + Tailwind 管理界面 |
| `agent/windows/` | Windows Relay Agent |
| `scripts/`、`tests/`、`docs/` | 脚本、测试、文档 |

### MCP 组合根约束

`src/mcp/index.ts` 只处理 HTTP Transport、认证、依赖组装和审计入口；工具注册位于 `src/mcp/register-tools.ts` 和 `src/mcp/tools/`。新增工具必须放入相应的域 registrar，并登记到 `src/shared/tool-catalog.ts`，不能直接追加到入口文件。

`npm test` 和 `npm run build` 会自动运行 `npm run check:mcp-boundary`：限制 `src/mcp/index.ts` 不超过 350 行，禁止在其中直接注册工具，并校验 registrar 工具名与 `TOOL_CATALOG` 完全一致。`tests/fixtures/mcp-tools-baseline.json` 冻结运行时 `tools/list` 的 schema、描述、注解、别名与能力元数据；只有在评审过有意的契约变更后才重新生成：

```bash
npm run generate:mcp-baseline
```

快照会记录来源 Git commit、MCP SDK 版本、生成命令、时间，以及生成时工作区是否有未提交改动。

### 前端

Web UI 使用顶部主导航与 Knowledge 二级导航；项目级页面通过顶部项目范围选择器共享持久化的 `knowledge.projectId`。记录详情、Provider 配置与审核操作使用可键盘操作的 Drawer/Dialog。设计令牌与实现约束见 [前端重设计规格](docs/frontend-redesign-spec.md)，视觉参考见 [Knowledge Overview 参考页](docs/design/knowledge-overview-reference.html)。字体通过 `frontend` 的本地 `@fontsource` 依赖加载，不依赖 Google Fonts。

Project workspace 文件预览保持在授权 API 内：文本以受限代码面板显示，图片通过 Blob URL 显示，ZIP 只读列出条目。预览不会执行文件内容；ZIP 预览受条目数、压缩大小和展开大小限制。

```bash
npm --prefix frontend run build
cd frontend && npx tsc --noEmit --jsx react-jsx --module ESNext --moduleResolution bundler --target ES2022 --strict --skipLibCheck src/main.tsx
```

---

## 文档索引

| 主题 | 文档 |
|---|---|
| MCP 工具分类 | [docs/mcp-tools.md](docs/mcp-tools.md) |
| 通用远程部署规范 | [docs/deployment-command-guide.md](docs/deployment-command-guide.md) |
| SampleManager 部署流程 | [docs/samplemanager-knowledge-enabled-deployment-flow.md](docs/samplemanager-knowledge-enabled-deployment-flow.md) |
| Knowledge 架构 | [docs/knowledge-base-architecture.md](docs/knowledge-base-architecture.md) |
| Managed Knowledge 引擎运维 | [docs/managed-knowledge-engine-operations.md](docs/managed-knowledge-engine-operations.md) |
| Managed Knowledge 变更说明 | [docs/managed-knowledge-engine-release-notes.md](docs/managed-knowledge-engine-release-notes.md) |
| Knowledge 治理（审核、晋级、Evidence、Skill diff） | [docs/knowledge-governance.md](docs/knowledge-governance.md) |
| Knowledge 检索质量基线 | [docs/knowledge-quality-baseline.md](docs/knowledge-quality-baseline.md) |
| Product 导入运维 | [docs/product-import-operations.md](docs/product-import-operations.md) |
| Case / Pattern / Playbook 模板 | [docs/templates/](docs/templates/) |
| 验证报告 | [docs/verification/managed-engine-progress.md](docs/verification/managed-engine-progress.md) |
| 前端设计规格 | [docs/frontend-redesign-spec.md](docs/frontend-redesign-spec.md) |

---

## 更新要点

<details>
<summary><strong>v0.6.3</strong></summary>

- Product Document 成为唯一的产品文档领域对象，索引引擎字段作为同一对象的 projection。
- 同主题的多个文档组与版本合并为一篇 Wiki 文章，正文可按步骤插入带来源的截图。
- Product import 自动排队后台 `wiki_generation`，生成带章节级来源引用的 draft Wiki。
- Wiki 前端提供 Solution → Module → Topic 目录、版本筛选、稳定 TOC 和生成状态。
- Agent 通过 `artifact-upload` job 将远程文件流式上传到 Relay，不再把大型二进制塞进 Base64/JSON。
- 下载接口支持 HTTP Range，本地下载器使用 `.part` 文件断点续传。
- 文件传输返回并校验字节数和 SHA-256。
- `/api/health` 返回版本、Git commit 和构建时间，便于确认实际运行版本。
- 提供单文件 WPF Windows Agent Client，包含服务控制、数据库权限、请求审计、日志和更新管理。
- 兼容性变更：`?token=` query 认证默认关闭。

[Release 与 Windows Agent 下载](https://github.com/tengfei1994/Relay-MCP/releases/tag/v0.6.3)

</details>

## License

MIT
