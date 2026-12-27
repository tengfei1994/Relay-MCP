# Knowledge、Memory 与 MCP 使用说明

本文描述当前访问规则和迁移要求。运行时 `tools/list` 是工具参数和注解的权威来源。

## 访问范围

| 内容 | Web 用户 | MCP 令牌 |
|---|---|---|
| 已发布的产品和解决方案文档及 Chunk | 用户必须拥有“产品知识和通用 Memory”权限；不依赖 Project | 同用户权限；可以没有任何 Project 或 Server 范围 |
| 项目 Memory | 必须能访问该 Project；不依赖产品知识开关 | 用户和令牌均须能访问该 Project |
| 通用 Memory | 用户必须拥有“产品知识和通用 Memory”权限；不要求 Project | 同用户权限；可以没有 Project 范围 |
| Wiki | 公共页面遵循产品权限；项目页面及其项目来源遵循 Project 权限 | 不提供 Wiki MCP 工具或 Knowledge MCP Resource |

管理员身份用于管理和审核；它不会自动授予产品文档、通用 Memory 或整个 Project 的读取权。已有用户开关值保留；管理员创建和自行注册的新用户默认关闭，管理员可在用户管理中为自己或其他用户开启。权限和令牌范围变更会在后续请求中重新检查。

没有 Project 范围的令牌不能访问项目工具或项目 Memory。`projectId` 可传允许范围内的 Project ID 或名称；传入无权访问的 Project 会失败。带 `both` 的 Memory 搜索如果缺少通用权限，只返回有权访问的项目记录，并报告 `generalAccess: "denied"`；单独请求通用 Memory 会被拒绝。

Web 会话、MCP Access Token 与 Relay Agent Token 分别用于对应入口，不能互相替代。MCP Access Token 还支持 `read_only`（只读）与 `read_write`（读写）权限控制：只读 Token 可在授权范围内调用 `knowledge_search`、`knowledge_get`、`memory_search` 和 `knowledge_confirmed_memory_get`，但会被服务端拒绝调用写入类工具（如 `memory_capture`）。受 MCP Token 管辖的临时文件传输会在读取或上传时重新检查账户状态、项目权限、原 Token 范围及写权限（降级为只读后待上传链接立即失效）。升级前生成且没有来源信息的短期传输链接会失效，需要重新创建；存量 MCP Access Token 在升级迁移时默认保留 `read_write` 以兼容现有客户端。

## 五个 Knowledge 工具

| 工具 | 用途 |
|---|---|
| `knowledge_search` | `query` 必填，可选 `productVersion`、`solution`、`module`、`language`、`limit`。返回已发布产品文档的片段、来源及引用。传 `imageMode="refs"` 可获取每个片段的候选图片。 |
| `knowledge_get` | 用 `documentId` 读取文档，传 `chunkId` 可限定片段。用 `imageMode` 选择 `refs`、`preview` 或 `download`，配合 `imageIds` 获取选定的预览或原图。 |
| `memory_search` | 搜索管理员确认的 Memory；`query` 可为空。`scope` 为 `project`、`general` 或 `both`，支持 `projectId`、`type`、`module`、`version`、`environment`、`limit`、`offset`。有默认 Project 时默认搜索该项目和通用 Memory，否则默认通用。 |
| `knowledge_confirmed_memory_get` | 按 `memoryId` 读取一条有权访问的已确认 Memory。 |
| `memory_capture` | 用 `submit` 提交候选、`status` 查状态、`reuse` 登记已实际采用的经验。该工具需要写权限，不能审核或发布。 |

旧 Knowledge MCP 工具、`context_record_fact`、`context_search` 和 `knowledge://` Resource 均已移除，没有兼容模式。客户端应重新获取工具列表并迁移，不要继续调用旧名称。旧 Work Session、Candidate、Wiki、Evidence 和运维数据仍保留，相关操作使用网页或受控后台接口。

## 产品文档配图

省略 `imageMode` 或传 `none` 保持原有文本结果。配图跟随已发布产品文档的读取权限，支持没有 Project 范围的只读 MCP 令牌。接入时先查候选图，再用相同的文档和片段 ID 预览并下载。管理员可以单独启用识图说明。详见[产品知识配图与标书引用](knowledge-images.md)。

## 本地 Agent 提交项目记忆

项目记忆以业务目标、决定、工具限制和后续计划为主。可在没有 Job 和 Work Session 的情况下提交。项目归纳默认关闭，管理员在 **Memory → Settings** 逐个项目测试并启用。启用后，同一主题的连续提交由后台归纳，管理员在 **Review** 核对并确认。在 **Project memory** 阅读已确认的主题，展开后查看历史。详见[项目记忆试点和 Agent 约定](project-memory-agent.md)。

投标和 URS 可使用 MCP 提示模板 `samplemanager-bid-urs`。客户端只支持工具时按[版本核对、截图和经验复用流程](samplemanager-bid-urs.md)操作。检索、提交和查看状态都不依赖记忆提炼模型。

## 供应商与模型绑定

管理员在 **Knowledge → Control plane** 中依次完成三步。

| 页面 | 操作 |
| --- | --- |
| **Providers** | 点击 **Add provider**，输入名称、OpenAI 兼容的 Base URL 和 API token，点击 **Connect**。每个供应商只需录入一次密钥。 |
| **Models** | 点击 **Add models**，选择供应商，搜索并勾选所需的模型，再点击 **Add selected**。每次可添加最多 250 个。**Refresh catalog** 只更新目录，不会更改已选清单或引擎绑定。 |
| **Engine assignments** | 分别为 Embedding、Wiki generation、Rerank、Memory consolidation 和 Image descriptions (Vision) 选择模型，点击 **Save changes**。 |

绑定框支持搜索供应商名、模型名或完整选项。例如，搜索 `qwen3.7` 可以同时看到 `botcf-qwen3.7` 和 `test-Qwen3.7`。选择一整项即可。调用按连接 ID 和原始模型 ID 定位，保留大小写及连字符。同一个模型可以供多个引擎共用，在 **Models** 中只列一次，**Assigned to** 显示它的全部用途。

首次分配某项用途时，Relay 会先使用合成数据测试，可能产生少量费用。本次选择的各项测试都通过后才开始更新绑定。切换向量模型或供应商可能需要重新索引。Wiki 和 Rerank 选 **Off** 后重启仍保持关闭。Wiki 不会在故障时自动切换到另一家同名模型。知识引擎未安装时，仍可设置 Memory 和 Vision。

升级时，Relay 为每条拥有独立托管密钥的旧配置保留单独连接，沿用原配置 ID、索引版本和绑定。相同地址的连接不会自动合并。旧连接最初仅包含已知模型，可在 **Models → Add models** 中刷新目录。外部管理的凭据继续使用原有配置渠道。

在 **Providers → Edit** 中保存密钥时，Relay 只请求 `GET /models`，检查目录是否仍列出已启用的模型，不发送推理请求。目录请求失败或新密钥缺少已启用的模型时，原密钥保持不变。再次输入相同密钥只刷新目录，不撤销已有授权。只需更新目录时，可直接用 **Models → Add models → Refresh catalog**。

真正更换密钥后，已有模型、索引和知识引擎绑定保留，旧的模型测试结果失效。可通过 **Models → Manage → Test** 验证新密钥能否完成推理。Memory 和 Vision 需要在 **Engine assignments** 重新确认，保存时会测试尚未验证的用途。修改 Base URL 前需移除该连接的模型，并输入新密钥。修改名称不影响绑定。

在 **Models → Manage** 中可重新测试或移除模型。移除前需切换相关引擎并完成待处理的重建索引任务。移除会清理该模型的用途配置和缓存的图片说明，保留供应商密钥。移除全部模型后可在 **Providers** 中删除连接和密钥。

## 旧版 Job 提取与历史补录

以下开关只控制旧版事件提取。启用项目归纳无需开启自动提取。

1. 在 **Engine assignments → Memory consolidation** 选择供应商与模型的组合，点击 **Save changes**。若选 **No consolidation model**，旧版提取可按本地规则整理证据摘要供审核，项目主题归纳暂停。Wiki 和向量连接不会自动用于记忆提炼。
2. **Automatically extract job drafts across all projects (legacy)** 默认关闭。开启后，仅处理启用时间之后的新记录。选择模型时应先确认允许将各项目摘要和经过过滤的证据节选发送给它。每分钟最多新增 5 个提炼任务。修改模型、地址、凭据或停用连接会撤销原绑定，已排队任务不会改投新连接。
3. Relay 优先关联已完成且允许采集的工作会话。没有会话时，按操作者、项目、环境、版本和任务链关联故障与重试，为它们建会话。单次失败等待 15 分钟，留出重试时间。跳过例行成功、无有效证据、重复和无权访问的记录。输入先按上述范围隔离，同范围按规范化文字和三字符片段相似度去重。源记录保留。缺少操作者的历史资料只允许管理员手动处理。
4. 在 **Memory → Processing & records → Process a batch** 选择工作观察、历史草稿或产品截图。可以限定项目或产品版本。建议先用 1 条验证质量，再逐批增加到 25 条。预览只读，确认后进入后台队列。来源或绑定变化时必须重新预览。绑定模型后，服务端会发送摘要、项目标识、部分环境信息以及经过敏感信息过滤的文本证据节选。自动过滤不能保证消除客户隐私。模型返回无效时保留本地待审稿，任务执行失败时可勾选 **Retry failed only**，重新核对并确认。
5. 在 **Memory → Individual review** 核对单独提交，在 **Processing & records → Historical review** 查看提炼候选和历史草稿。旧草稿提炼后只保留一个审核入口。提炼候选须先确认，再晋升为项目记忆。Case 要核对根因和验证事实。在项目记忆详情中用 **Propose a general lesson** 重写并脱敏，另行送审。原始项目记忆及证据不会复制到公开内容。
6. **Processing activity** 显示采集量、任务状态、待审来源、已确认范围和 MCP 使用量。检索命中表示该页有结果，实际复用只统计 Agent 主动上报的 `{"action":"reuse","id":"<已确认记忆 ID>","idempotencyKey":"<本次使用的稳定标识>"}`。相同用户和标识重试只记一次。未上报的复用无法统计。

批处理使用管理员接口 `/api/knowledge/operations/intake`。GET 返回统计和默认用途，PUT 保存确认后的用途设置。先向 `/preview` POST `{"selection":{"source":"observations","projectId":"1","limit":5}}`，再向 `/queue` POST 同一份 `selection`、预览返回的 `token` 和 `confirm: true`。可选来源为 `observations`、`legacy`、`images`。图片批次可指定 `version`，失败重试使用 `retryFailed: true`。

## 提交示例

Agent 应先完成必要的调查和调试、与用户沟通，并自行判断经验是否值得复用。只提交整理后的内容；不要提交隐藏推理、无关对话、凭据或每次工具调用的原始记录。

以下是请求参数示例，其中 `projectId`、`evidenceRefs`、`sourceRefs`（Agent 提供的来源说明）和 `workSessionId` 按实际情况提供。`sourceRefs` 不是独立核验证据：

```json
{
  "action": "submit",
  "idempotencyKey": "experience-2026-001",
  "requestedScope": "project",
  "projectId": "42",
  "title": "连接重置后的恢复步骤",
  "memoryType": "Case",
  "statement": "重置连接后重新建立客户端会话，并检查连接状态。",
  "objective": "恢复实验室客户端连接",
  "outcome": "连接恢复",
  "applicability": "已验证的部署环境",
  "unknowns": ["其他产品版本是否适用"]
}
```

项目候选必须关联可访问的 Project；也可建议通用范围并保留来源 Project。没有外部证据也能提交，审核页面会明确标注，Agent 的陈述不等于独立验证。相同提交重试应复用同一个幂等标识；内容改变时必须使用新标识。提交返回候选 ID 和状态；`status` 使用该 ID，只允许提交者或管理员查看。要求补充后，使用新幂等标识提交修订内容。

未启用项目归纳时，管理员在 **Memory → Individual review** 审核单独提交，可编辑、确认范围并填写原因，也可拒绝或要求补充。历史全局／组织 Memory 先进入范围复核，不会因迁移自动扩大可见范围。来源于项目的通用 Memory 应删除项目私有内容；其来源和 Evidence 仍按来源项目权限控制。服务器保留运行审计和必要观察记录。项目归纳只处理主动提交的项目记忆。

## 文档分类与 Wiki

产品文档必须同时处于已发布状态并分类为 `product` 才能进入公共产品搜索或按 ID 读取。历史项目关联资料（包括仅记录了来源 Project 的资料）进入分类队列；未分类时不公开。管理员导入时必须选择产品／解决方案资料或项目专属资料；来源 Project 可用于追溯，不改变已确认公共产品资料的授权规则。Wiki 的来源不能扩大原文档的访问范围。

在分类队列中可分页预览待审核原文，预览会记入审计。此入口只用于该项分类审核，不授予整个来源 Project 的访问权。已分类文档不能通过该队列直接重新分类；托管引擎的原文必须能完成来源与内容校验才能预览。

分类队列中的 **View classification report** 展示待处理、产品和项目资料的数量，以及每项决定、原因、记录的审核人和时间；未记录审核人的历史项会明确标注。具备产品知识权限的管理员也可以分页读取 `/api/knowledge/product-classifications/report`，在受保护的位置保存各页作为发布记录。报告不包含服务器文件路径；报告反映当前状态，不能替代对真实资料的人工分类。

Wiki 新版本保存当时的来源范围并在查看、比较或回滚前重新核验。旧历史版本如缺少可核实的来源快照，将保留原始记录，但不会通过网页展示或回滚，直到其来源可被核实；当前页面仍按其现有来源权限访问。

本地后端从本地已发布 Chunk 检索；托管引擎以已发布、已核验的映射和 Chunk 为准，不在引擎不可用时静默回退到旧索引。无结果、权限错误和服务不可用应分别处理。

## 升级和回滚

1. 在非生产环境先备份应用数据库、Knowledge 数据库、Evidence、引擎数据及配置，包括现有 Provider 凭据加密密钥；确认备份可恢复。
2. 使用匹配版本启动服务，执行数据库迁移；保留用户授权值、Memory ID、历史审核和文档来源。重复启动不应重复迁移。旧 `context_*` 事实和旧候选不会自动成为已确认 Memory。
3. 在分类队列审核项目关联文档，在范围复核队列审核历史全局／组织 Memory。校验公共页面和项目页面的来源。
4. 使用不同用户及有／无项目范围的 MCP 令牌测试产品、通用 Memory、项目 Memory、Wiki、Evidence 和直接 ID；撤销权限后用已有登录和令牌再次验证。
5. 核对五个 Knowledge 工具、Agent 客户端、审核页面和运维监控，再按现有发布流程上线。回滚时恢复相互匹配的应用版本、数据库、Evidence、引擎数据和配置备份。

## 验证入口

在代码工作区运行 `npm test`。`tests/knowledge-access-v2.test.ts`、`tests/knowledge-access-http-mcp.test.ts` 覆盖新权限、审核规则和分类报告；`tests/knowledge-migration-rehearsal.test.ts` 使用合成数据演练 SQLite 备份、迁移、分类和恢复，Evidence、引擎和配置在此测试中是模拟文件。引擎自身的备份恢复由 `tests/knowledge-engine-runtime.test.ts` 单独覆盖。`scripts/knowledge-scope-contract-acceptance.ts` 与 `scripts/knowledge-mcp-fault-acceptance.ts` 使用隔离数据库和本机模拟服务验证 HTTP、MCP、过滤与故障恢复，不代表真实托管服务验收。

`tests/knowledge-v2-real-e2e.test.ts` 启动独立的本机 Web 与 MCP 服务，使用合成账号和资料验证普通调用、候选提交与幂等、管理员审核、检索、权限撤销及令牌删除。它不代表真实托管引擎或生产资料验收。

可在非生产环境运行 `node --import tsx scripts/knowledge-v2-smoke.ts --help` 查看只读冒烟检查的配置。提供非生产 MCP 地址、令牌文件和查询后，脚本检查五个工具、写操作注解、产品 Chunk 和 Memory 读取，只输出状态及数量；没有结果时会标明相应读取未被实际验证。分别使用无 Project 范围和有项目范围的令牌运行，并通过网页另行验证候选提交、审核与权限撤销。

历史的 `knowledge-engine-mcp-live.ts`、`knowledge-engine-e2e.ts`、`knowledge-mcp-real-acceptance.ts`、`knowledge-ops-real-acceptance.ts` 和 `knowledge-ops-summary-acceptance.mjs` 基于已移除的工具及旧搜索返回结构，现已阻止执行以避免误用；它们的历史报告仍作为当时版本的记录保留。上线前仍需在非生产环境使用新接口完成端到端验证，不能将历史报告当作本版本通过证明。

旧架构和场景文档中如与本文冲突，以本文和运行时行为为准。
