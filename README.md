<div align="center">

# Relay MCP

**让 AI 编程助手安全地操作远程服务器、Windows 主机与 SampleManager LIMS 的自托管中继。**

[![Release](https://img.shields.io/github/v/release/tengfei1994/Relay-MCP?color=2563eb)](https://github.com/tengfei1994/Relay-MCP/releases)
[![Last commit](https://img.shields.io/github/last-commit/tengfei1994/Relay-MCP)](https://github.com/tengfei1994/Relay-MCP/commits)
[![License](https://img.shields.io/badge/license-MIT-64748b)](#license)

[![Node.js](https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-6d28d9)](https://modelcontextprotocol.io/)
[![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003b57?logo=sqlite&logoColor=white)](https://sqlite.org/)
[![Agent](https://img.shields.io/badge/Agent-Windows%20.NET%20WPF-0078d4?logo=windows&logoColor=white)](https://github.com/tengfei1994/Relay-MCP/releases)

[部署 Relay](docs/relay-setup.md) · [接入 MCP 客户端](docs/relay-setup.md#接入-mcp-客户端) · [下载 Windows Agent](https://github.com/tengfei1994/Relay-MCP/releases/latest) · [工具清单](docs/mcp-tools.md)

</div>

## Relay MCP 是什么

Relay MCP 让 Codex、Claude、Cursor 等 AI 编程助手访问团队已有的服务器和知识库。你在自己的网络中部署 Relay，在 Web 控制台管理连接和权限。助手通过[模型上下文协议（MCP）](https://modelcontextprotocol.io/)调用工具，无需持有目标机的 SSH 私钥或 Windows Agent 凭证。

一个项目可以有多个环境。例如，`MyProject` 的 `test` 指向测试机，`production` 指向生产机。每个环境都可以绑定远程目录和 SampleManager 实例。给助手签发只允许访问测试机的只读令牌后，它可以读取测试日志，但无法重启测试服务，也无法访问生产机。

## 核心功能

| 你要完成的工作 | Relay 提供的能力 |
| --- | --- |
| 排查故障 | 查看远程文件、服务状态和日志，按时间范围或部署记录定位异常。 |
| 传输文件与部署 | 在本地、项目工作区和目标机之间传输文件，校验 SHA-256，跟踪长任务的进度与结果。 |
| 开发 SampleManager LIMS | 识别同一台服务器上的不同实例，检查表结构和工作流，编译 .NET 项目，备份并部署程序集。 |
| 验证 Web 应用 | 通过 Windows Agent 运行 Playwright 测试套件，查看运行状态并取回测试产物。 |
| 查阅资料与交接项目 | 检索带出处的产品文档，通过 Wiki 比较版本差异，让新会话查到团队已确认的项目决策。 |

## 一次远程调用如何完成

> 帮我查看 MyProject 的 test 环境中 `app.log` 的最后 100 行，归纳重复出现的错误。只读，不重启服务。

```mermaid
flowchart TD
    C["AI 助手"] <-->|"Streamable HTTP · /mcp"| R["Relay MCP · 校验权限与选择目标"]
    R <-->|"SSH / SFTP"| S["SSH 目标机"]
    R <-->|"提交任务 · 读取结果"| Q["Agent 任务队列"]
    A["Windows Agent"] -->|"主动轮询 · 回传结果"| W["Relay Web API"]
    W <-->|"领取任务 · 写入结果"| Q
```

1. **确认目标。** 助手用 `project_server_links_list` 查看 `test` 关联的服务器和远程目录。确认日志文件的完整路径后，再调用 `fetch_logs`，传入项目、环境、`logPath` 和 `lines: 100`。
2. **校验权限。** Relay 对每次请求验证令牌，记录工具名和脱敏后的参数，并检查操作和目标是否在授权范围内。只读令牌可以调用 `fetch_logs`，不能执行任意 Shell 命令。
3. **读取日志。** 对 SSH 主机，Relay 直接连接目标机。对无法开放入站端口的 Windows 主机，Relay 将任务放入队列，由目标机上的 Agent 主动向 Web API 领取任务并回传结果。
4. **返回结果。** Relay 返回日志片段，并用 `truncated` 标明输出是否被截断。助手据此汇总错误，必要时缩小查询范围，继续排查。

**长任务如何跟踪？** 以[异步编译并部署 SampleManager 程序集](src/mcp/tools/samplemanager/build.ts)为例。使用读写令牌启动任务后，助手可以用 `jobId` 查询执行进度，用 `deploymentId` 查看部署阶段、文件哈希和备份记录。即使客户端等待超时，也可以先查状态，避免重复部署。

## 实现路径

Relay 的服务端使用 Node.js 和 TypeScript。[React 控制台](frontend/src/App.tsx)通过 [Fastify Web API](src/server/index.ts) 管理项目、服务器和令牌。AI 助手通过独立的 Express 服务调用 MCP 工具。上面的日志查询涉及三个环节。

| 环节 | 实现入口 |
| --- | --- |
| 接收请求 | [MCP 入口](src/mcp/index.ts) 处理 HTTP 请求、令牌校验和审计。[工具目录](src/shared/tool-catalog.ts) 标注各工具的读写权限。 |
| 解析目标 | [日志工具](src/mcp/tools/deployment-logs.ts) 解析行数和时间范围，调用 [`getRunner`](src/mcp/register-tools.ts) 根据项目关联选择执行方式。 |
| 远程执行 | [SSH 执行器](src/shared/remote-runner.ts) 直连主机。[Agent 执行器](src/shared/agent-remote-runner.ts) 提交任务，[Web API](src/server/routes/agents.ts) 和 [Windows 服务](agent/windows/RelayAgent.Service/RelayAgentService.cs) 负责领取与回传。 |

知识检索走另一条路径。[知识工具](src/mcp/tools/knowledge.ts) 按授权范围查询[产品文档](src/knowledge/product-search-v2.ts)和[项目记忆](src/knowledge/memory-v2.ts)，无需在目标服务器上执行命令。

## 第一次接入

**已有 Relay 服务？** 直接从第 3 步开始。你需要一个有项目访问权限的账号。

1. **部署服务。** 按[部署指南](docs/relay-setup.md#快速部署)启动 Web 控制台和 MCP 服务。在可信网络内完成首次注册，首个用户会成为管理员。
2. **连接目标。** 在 **Servers → Add server** 添加 SSH 主机，或用 [Windows Agent](agent/windows/README.md) 配对。将服务器关联到项目和环境，例如 `MyProject` 的 `test` 环境。Windows Agent 只需出站连接。
3. **签发令牌。** 在 **MCP Access Tokens** 创建只读令牌，限定项目和允许访问的服务器。部署、写入文件或执行任意命令等操作需要读写权限。
4. **配置客户端。** 选择 Streamable HTTP，填写管理员提供的 MCP 地址，通过请求头发送令牌。参见 [Codex 配置示例](docs/relay-setup.md#接入-mcp-客户端)。

```text
https://relay.example.com/mcp
Authorization: Bearer <MCP_TOKEN>
```

请使用 MCP Access Token，勿使用 Windows Agent 凭证。不要把令牌写进 URL 或聊天消息。

用下面的只读查询验证连接，把 `MyProject` 换成你的项目名。

> 调用 `list_projects` 列出我能访问的项目。如果包含 MyProject，再用 `project_server_links_list` 查看它关联的环境和服务器。

确认返回的项目和目标符合预期后，再执行远程操作。异步任务的进度和日志可在 **Activity → Jobs** 查看。

## 深入了解

| 主题 | 文档 |
| --- | --- |
| 权限与配置 | [工具权限](docs/mcp-tools.md) · [环境变量](docs/relay-setup.md#环境变量) · [安全边界](docs/relay-setup.md#安全边界) |
| 运维与部署 | [远程部署规范](docs/deployment-command-guide.md) · [SampleManager 部署流程](docs/samplemanager-knowledge-enabled-deployment-flow.md) |
| 知识库 | [访问权限](docs/knowledge-access.md) · [Wiki 生成与归档](docs/wiki-operations.md) · [项目记忆](docs/project-memory-agent.md) |
| 开发 | [架构与工作机制](docs/relay-architecture.md) · [本地开发与测试](docs/development.md) |

## License

MIT
