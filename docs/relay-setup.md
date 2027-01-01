# 部署与接入

[← 返回 Relay MCP](../README.md)

[快速部署](#快速部署) · [初始配置](#初始配置) · [连接目标服务器](#连接目标服务器) · [接入 MCP 客户端](#接入-mcp-客户端) · [环境变量](#环境变量) · [安全边界](#安全边界)

## 快速部署

准备一台 Linux 主机，安装 Node.js（推荐 22 LTS）、npm、PM2、Git 和 curl。启用托管知识引擎时还需安装 Python 3。

```bash
git clone https://github.com/tengfei1994/Relay-MCP.git ~/Relay-MCP
cd ~/Relay-MCP
npm ci
npm ci --prefix frontend
cp .env.example .env
chmod 600 .env
```

启动前编辑刚刚复制的 `.env`，可对照[配置示例](../.env.example)检查以下设置。

- 为 `JWT_SECRET` 和 `MCP_SECRET` 分别生成随机密钥，替换示例值。
- 将 `RELAY_PUBLIC_URL` 设为 MCP 客户端和 Windows Agent 均可访问的 Web 服务根地址，例如 `https://relay.example.com`。文件上传和下载链接使用这个地址，请勿在末尾添加 `/mcp`。
- 确保服务账号能写入工作区和数据库目录。默认工作区为 `/workspace`。如需更改，请同步检查 `RELAY_STATE_ROOT`、`KNOWLEDGE_DB_PATH` 和 `SSH_KEYS_DIR`。
- 默认启用托管知识引擎。如果仅使用远程操作功能，可在首次启动前设置 `KNOWLEDGE_ENGINE_ENABLED=false` 并跳过下面的引擎安装命令。

启用引擎时，先按[引擎运维指南](managed-knowledge-engine-operations.md)构建并验证引擎包。然后在当前仓库根目录以运行 Relay 的账号执行以下命令，将示例路径替换为引擎包的实际绝对路径。此方式无需再运行 `deploy.sh`。

```bash
node --env-file=.env scripts/knowledge-engine.mjs install --bundle /absolute/path/to/bundle
```

如果 Web 服务的 `PORT` 不是默认的 `3000`，请在上面的安装命令末尾加上 `--gateway-url http://127.0.0.1:<port>/internal/knowledge-engine/v1`，将 `<port>` 替换为实际 Web 端口。安装器的 `--port` 仅设置引擎自身的端口。

构建并启动 Relay。

```bash
npm run build
mkdir -p logs
pm2 start ecosystem.config.cjs
```

启用托管知识引擎时，先等待引擎就绪。仅在设置了 `KNOWLEDGE_ENGINE_ENABLED=false` 时跳过此命令。

```bash
node --env-file=.env scripts/knowledge-engine.mjs wait
```

再检查 Web 和 MCP 是否就绪。若修改了 `PORT` 或 `MCP_PORT`，请替换以下默认端口。

```bash
curl -fsS http://127.0.0.1:3000/api/health &&
curl -fsS http://127.0.0.1:3001/mcp/health/ready
```

所有已启用服务的检查都成功后再执行 `pm2 save`。若就绪检查返回 HTTP 503，请等待初始化完成或检查服务日志，暂缓开放访问。

## 更新已有部署

以下步骤适用于已有 PM2 部署、允许短暂停机且无需迁移数据库或更新引擎的情况。先备份配置、数据库和构建产物，安排维护窗口，停止接收新任务并等待已有任务结束。

在仓库目录中执行以下命令。`npm ci` 会替换依赖目录，因此先停止 Web 和 MCP 进程。任何步骤失败都应先排查或恢复旧版本，再启动服务。

```bash
(
  set -e
  pm2 stop remote-ops-web remote-ops-mcp
  git pull --ff-only
  npm ci --include=dev
  npm ci --prefix frontend --include=dev
  npm run build
  pm2 restart remote-ops-web remote-ops-mcp --update-env
)
```

重新运行[快速部署](#快速部署)中的健康检查。确认 Web、MCP 及已启用的托管知识引擎均就绪后，再执行 `pm2 save` 并恢复接收任务。

## 初始配置

打开 `http://<relay-host>:3000`。第一个注册用户自动成为管理员；请在可信网络中完成初始化后再开放注册。之后的注册均为待审核申请，管理员在 **Users** 中批准或拒绝，批准不会自动授予产品知识权限。已有账号的授权值保持不变。

用户可在公开首页进入登录和注册申请，在控制台的 **Account** 修改自己的密码。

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

## 连接目标服务器

**SSH**：Relay 保存连接信息和私钥，Project link 保存 environment 与 remote path。

**Relay Agent**（Windows）：

1. 更新 Relay Web 服务，使用支持配对的 Windows 客户端（v1.1.0 起，见 [客户端构建和使用说明](../agent/windows/README.md)）。已连接的旧客户端可以继续使用。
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

## 接入 MCP 客户端

以下示例假设 HTTPS 反向代理将 `/mcp` 转发至 Relay 的 `3001` 端口。请替换为实际地址。

```text
https://relay.example.com/mcp
Authorization: Bearer <MCP_TOKEN>
```

**Codex**：在 `C:\Users\<you>\.codex\config.toml` 中配置：

```toml
[mcp_servers.relay_mcp]
url = "https://relay.example.com/mcp"
bearer_token_env_var = "RELAY_MCP_TOKEN"
startup_timeout_sec = 20
tool_timeout_sec = 120
enabled = true
default_tools_approval_mode = "prompt"
```

在运行 Codex 的用户环境中设置 `RELAY_MCP_TOKEN`，值为签发的 MCP Access Token。完整重启 Codex 后，让它调用 `list_projects`，核对返回的项目范围。

**其他客户端**可选择 Streamable HTTP，使用相同的地址和 Bearer 请求头。仅支持 stdio 的客户端需通过支持传递认证头的适配器接入。

默认禁用 `?token=`。令牌出现在 URL 中会被浏览器、代理或监控系统记录。仅在兼容旧客户端时才考虑 `RELAY_MCP_ALLOW_QUERY_TOKEN=true`。

## 环境变量

<details>
<summary><strong>常用环境变量</strong></summary>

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

端口转发场景中，`RELAY_PUBLIC_URL` 必须填写客户端实际可访问的 Web 地址。例如 HTTPS 代理在公网 `7230` 端口接收请求，转发到内网 `3000` 端口。

```dotenv
RELAY_PUBLIC_URL=https://relay.example.com:7230
```

MCP 客户端则使用代理配置的 MCP 地址，例如 `https://relay.example.com/mcp`。

</details>

## 安全边界

- MCP Token 与 Agent Token 分离，均可在后台撤销；MCP Token 额外支持 `read_only` / `read_write` 操作权限控制，不影响 Windows Agent Token 用途。
- MCP Token 的操作权限、Project 范围与 Allowed Servers 均由服务端按实时库记录统一强制校验；对未显式归类为只读或可执行任意命令/SQL 的工具，默认按写操作处理（fail-closed）。
- Agent 只主动访问 Relay，不需要开放入站 SSH 或 WinRM。
- Agent Client 使用 DPAPI 加密 Relay URL 和 Agent Token。
- 请求审计会脱敏 Authorization、token、password、secret、API key 和 connection string。
- 大型文件使用短期 session；URL/token 过期后不可继续访问。
- SQL 默认只读；mutation、目录树删除、部署和回滚需要显式调用。
- 生产环境应使用 HTTPS、强 `JWT_SECRET`、最小权限账号和受限网络入口。
