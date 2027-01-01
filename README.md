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

## 可以用它做什么

| 场景 | 可以这样问 AI 助手 |
| --- | --- |
| 排查故障 | “查看 MyProject 测试环境最近一小时的错误日志，按出现次数归类。” |
| 远程部署 | “把这次构建的文件上传到测试机，校验文件哈希，再汇报部署结果。” |
| SampleManager LIMS | “检查目标实例的表结构，列出与预期定义不一致的字段。” |
| 知识检索 | “查找这个功能在 21.1 和 21.3 版手册中的差异，附上原文出处。” |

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
