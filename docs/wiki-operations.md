# 知识库与 Wiki 运维

[← 返回 Relay MCP](../README.md)

Knowledge Plane 是 Relay 内独立的知识层（独立 `knowledge.db`），把运维过程和产品文档沉淀为可检索、可审核的知识。Product Document 是唯一的产品文档领域对象：

| 层 | 职责 |
|---|---|
| **Product Document** | 保存规范化正文、Solution、Module、Topic、版本、语言、来源和 ACL |
| **Engine projection** | 保存外部文档 ID、Chunk、解析/验证/失败状态、模型 provenance 和索引状态 |
| **Wiki** | 将同一主题的多个文档组和版本编成一篇文章，按章节保存引用和原图位置 |

## 项目记忆与访问权限

**项目记忆**按业务主题保留用户目标、设计决定、适用条件、下一步和未决问题。管理员可在 **Knowledge → Memory → Settings** 为选定项目启用归纳。Agent 经 `memory_capture` 提交，管理员在 **Review** 对照并确认修改，新会话即可经 `memory_search` 接手。详见[项目记忆试点和 Agent 约定](project-memory-agent.md)。

Knowledge 对外提供五个 MCP 工具。产品资料和通用 Memory 使用用户级授权；项目 Memory 使用用户和令牌的 Project 授权。管理员创建用户及注册用户默认不获得产品访问权，管理员可在用户管理页面授权，包括为自己授权。允许创建不含 Project 或 Server 的令牌。候选经验由本地 Agent 主动提交，并经管理员确认后才可检索。详见 [Knowledge 权限与迁移](knowledge-access.md)。

## 目录与版本

Wiki 目录保留来源路径供追溯，阅读时折叠单一分支，直接展示只有一篇文章的主题。旧页可以按主题连续阅读。生成器在同一权限范围、产品、语言和模块内，根据资料所在区域及归一化后的标题或 API 所属对象合并资料。例如同一区域中的 `Reports overview`、`Creating a report` 和 `Report Settings` 可合写为一篇。RAG 仍保留原始文档及分块。

文章按内容需要区分通用说明、版本说明与版本差异。

```text
Topic Wiki
├── Common       ← 所有版本都成立，引用每个代表版本
├── Version 21.1 ← 仅引用 21.1 的文档/Chunk
├── Version 21.3 ← 仅引用 21.3 的文档/Chunk
└── Differences  ← 只描述版本差异，至少引用两个版本
```

## 生成与更新

**首次更新现有资料库**　管理员进入 **Operations → Wiki generation → Preview topics**，先对一个主题点 **Generate** 或 **Update**，在 Wiki 中检查草稿。**Generate new and changed topics** 会排队新增、需要合并、内容变化或上次失败的主题。也可调用 `POST /api/knowledge/wiki/generation`，通过 `topicGroupIds` 指定预览列表中的主题，通过 `retryFailed` 控制重试。升级后不会自动整库重写。

**增量生成**　产品导入会自动排队相关主题。生成器比较来源、分块、原图和可用的图片描述，跳过未变化的文章。后台任务只更新未经人工编辑的自动草稿。人工页、已编辑页、已发布页和已弃用页受保护。合并后，已被新文完整覆盖的旧自动草稿从阅读列表收起，清理前仍可访问原链接和历史。长文会先分批提取带出处的要点，超出预算或缺少文档组引用时保留旧页并记录失败。

**原图排版**　生成器向 Wiki 模型提供已批准产品文档中与分块对应的截图编号、图注和已有视觉描述。模型返回插图对应的分块、图注及段落或步骤序号。每段最多两张，每节最多四张，全文最多八张。读者可放大原图或回到来源。阅读时重新核对版本、引用、原图摘要及权限。缺失或失效的图片会被略过。没有排版记录的旧页可在节末显示对应分块的原图。

## 清理与归档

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

## 相关文档

Job 和 Deployment 仅通过失败隔离的 domain-event outbox 通知 Knowledge Plane：知识库不可用时，不会影响远程执行、部署、审计或回滚主路径。

实现与运维细节见 [Knowledge base architecture](knowledge-base-architecture.md)、[Managed Knowledge engine operations](managed-knowledge-engine-operations.md) 和 [质量基线](knowledge-quality-baseline.md)。

[导入产品文档](product-import-operations.md) · [知识治理](knowledge-governance.md) · [知识引擎变更](managed-knowledge-engine-release-notes.md) · [内容模板](templates/) · [验证报告](verification/managed-engine-progress.md)
