# 产品知识配图与标书引用

Relay 从 HTML 和 Markdown 产品文档保存引用的 PNG、JPEG。Agent 可根据文字检索结果查看截图，选择原图写入可离线阅读的标书。**导入、查图、预览和下载都不需要配置视觉模型。** 客户端需要把 MCP 图片块传给支持视觉输入的模型，Agent 才能直接看到预览。服务端可选的 `vision_llm` 为图片补充文字说明。

## Agent 取图

先用 `knowledge_search` 查询条款，限定目标产品版本。以下检索词和 ID 仅用于说明调用方式。

```json
{
  "query": "Calibration settings",
  "productVersion": "21.3",
  "imageMode": "refs",
  "limit": 5
}
```

解析 `content[0].text` 中的 JSON。选择一个与条款相关的 `references[i]`，保留它的 `documentId`、`chunkId` 和 `citation`。`images` 每片段最多返回三张图片。`imageCount` 统计符合条件的全部图片引用，同一文件在多处出现会计多次。后面的命中片段可能因去重而出现 `images: []` 且 `imageCount > 0`，可用该片段自己的 ID 调用 `knowledge_get` 查看全部引用。省略 `imageMode` 或传 `none` 可保持原有响应结构。

### 多版本与相似截图

- 显式传入 `productVersion` 会严格限定版本。未指定时，本地检索优先考虑 `RELAY_KNOWLEDGE_PREFERRED_VERSION` 指定的版本，例如 `21.3`。没有配置或未命中时，优先考虑候选里较新的数字版本，例如 21.10 优先于 21.9。相关性仍然参与排序。WeKnora 保留上游顺序。
- 文件字节完全一致时只保存一份原图。每个文档、章节位置和版本仍然有自己的引用。检索时同一 SHA-256 在整次响应中最多展示一次。不同片段之间还会用差异哈希、缩略图颜色与宽高比识别近似截图。相似判断只影响展示，绝不合并原图、来源或访问权限。
- 感知特征由本机按需计算，单进程按知识库最多缓存 2,048 张图片的特征。每次请求最多新处理 96 张、读取 48 MiB、解码 6,400 万像素。图片解码失败或超过预算时仍保留精确哈希去重。没有配置视觉模型也能使用。

### 图片管理与版本对比

1. 在 **Product docs → Imports** 查看新批次的图片统计。批次详情的 `imageUsage` 包含新增和复用的独立文件数、新存储字节、复用引用数、节省的字节和替换引用数。节省空间按逐次存储每个引用的假设计算。替换数量只计算同文档族、来源路径、语言、章节、图注和图片类型的匹配位置，在上次导入或相邻历史版本之间比较。替换与新增、复用统计可以重叠。未记录统计的旧批次不推算历史数字。
2. 在 **Versions and diffs** 选择文档族和两个已发布的本地版本，点击 **Compare revisions**。截图按原文件匹配、相似度和章节位置比较，展示新增、移除、相似、修改、移动或未变。展开条目可并排预览。变化位置是缩略图九宫格的估计，不能据此判定具体功能变化。
3. 管理员可在 **Imports → Scan unused images** 预览没有任何引用的原图数量和字节。确认删除时会在写事务内再次核对扫描摘要，集合变化时返回 409 并要求重新扫描。旧版本、未发布文档和已弃用文档只要保留引用都会保护原图。清理会删除孤立原图及对应的缓存描述，SQLite 将空间留给后续写入，文件大小可能不变。

本地检索（`relay_local`）会结合全文命中、标题、完整短语和正文中的主题词排序，并降低重复标题的优先级。查询操作场景时会补充手册步骤，查询完整命名空间、类名或方法时会优先考虑开发文档。本地结果的 `score` 越小越靠前，只适合同一次检索内比较。WeKnora 继续使用上游排序。

传入 `imageMode: "refs"` 后，本地检索还会考虑命中片段内或同小节附近的配图，优先展示图注相关、尺寸适合阅读的原图。没有完全相符的标题时，结果可能是相关操作步骤。例如，查找 `Workflow Designer` 可能返回工作流页面和创建步骤。写入标书前请预览并核实场景。`knowledge_get` 仍按来源顺序分页，指定 `imageIds` 时按请求顺序返回。

| 字段 | 如何使用 |
|---|---|
| `imageId` | 一张图在当前来源中的一次引用。跨文档、跨版本或换图后请重新检索。 |
| `relation` | `inline` 在命中片段内，`nearby` 位于同一小节且距片段边界不超过 400 个字符位置，`document` 表示以整篇文档为范围。 |
| `variant` | `inline` 来自内嵌图，`linked` 来自包裹图片的链接。两张图可能展示不同画面，请预览实际要导出的那张。 |
| `sectionPath`、`caption` | 来源章节路径和原始替代文本或标题，可能为空。 |
| `width`、`height`、`mimeType`、`bytes`、`sha256` | 原始文件的像素尺寸、格式、长度和内容校验值。 |
| `vision` | 可选。`source="vision_llm"` 标记模型生成的摘要、控件名和关键词。需要回到正文和截图核实。 |

调用 `knowledge_get` 时沿用命中的文档和片段 ID。把示例占位符替换为实际返回值。

```json
{
  "documentId": "<documentId>",
  "chunkId": "<chunkId>",
  "imageMode": "preview",
  "imageIds": ["<imageId>"]
}
```

- `refs` 每页最多 20 个引用，`imageOffset` 从 0 开始。省略 `chunkId` 可浏览整篇文档。无可信匹配时返回空数组。
- `preview` 可指定一至两个不同的 `imageIds`，省略时取前两张。首个文本块保留正文和 `citations`。`images[i].contentIndex` 是对应 MCP `content` 数组的零基下标。图片块含 `type="image"`、`mimeType` 和 Base64 编码的 `data`。长边最多 1280 像素，每张编码前最多 1,500,000 字节。
- 如果个别图片损坏或超出解码限制，`images` 只列出成功预览的图片，`imageWarnings` 按 `imageId` 返回 `preview_unavailable`。所有图片都不可用时仍保留正文和引用。请根据 `contentIndex` 取图，勿按请求顺序猜测。权限失效、跨文档 ID 或来源变化会使整个请求失败。
- `download` 必须显式指定一个 `imageId`，即 `imageIds` 长度为 1。把上例的 `imageMode` 改成 `download` 即可取到 `download` 对象。只在 `refs` 模式传 `imageOffset`，只在 `preview` 和 `download` 模式传 `imageIds`。

### 将原图写入 Word

客户端向 `download.downloadUrl` 发起 GET，把 `download.token` 放在 `download.tokenHeader` 指定的 `X-Relay-Download-Token` 请求头中。只向配置好的 Relay 服务发送凭据，不跟随重定向。凭据有效期 5 分钟，过期后重新申请。服务端重新检查用户、原 MCP 令牌、产品知识权限和发布来源。只读令牌无需项目权限。

下例假设 `download` 为已解析的下载对象，`document` 为 python-docx 的 `Document` 实例，`relay_origin` 为客户端信任的 Relay HTTPS 服务地址。

```python
from hashlib import sha256
from io import BytesIO
from urllib.parse import urlsplit
import requests
from docx.shared import Inches

url = urlsplit(download["downloadUrl"])
origin = urlsplit(relay_origin)
if url.scheme != "https" or (url.scheme, url.netloc) != (origin.scheme, origin.netloc):
    raise ValueError("Unexpected Relay origin")
response = requests.get(url.geturl(), headers={"X-Relay-Download-Token": download["token"]},
                        allow_redirects=False, timeout=30)
if response.status_code != 200:
    raise ValueError("Image unavailable")
data = response.content
if len(data) != download["bytes"] or sha256(data).hexdigest() != download["sha256"]:
    raise ValueError("Image verification failed")
document.add_picture(BytesIO(data), width=Inches(5))
```

保存 DOCX 后检查 `word/media/` 中的图片和离线可读性。图注附产品版本、文档标题和章节，内部证据清单保留原始文档、片段、图片 ID 和 SHA-256。凭据与下载 URL 不进入标书、提示模板或日志。已下载的原件无法远程撤回。对外使用前检查授权、账号、客户名称和其他敏感信息。截图用于说明操作，功能和合规结论需要正文依据。缺少可信配图时保留文字和来源。

## 管理员导入与存量补图

1. 升级前备份 Knowledge 数据库和 Provider 密钥。按现有升级流程安装依赖、运行 `npm run build`，停用占用数据库的进程后执行 `node scripts/migrate-knowledge-db.mjs`。确认 `KNOWLEDGE_DB_PATH` 指向目标库。迁移 057 增加图片、引用和下载表，058 扩展 Provider 类型并新增说明缓存。既有数据库不会自动补图。
2. 确保 Web 和 MCP 使用同一个 Knowledge 库。将 `RELAY_PUBLIC_URL` 配成客户端能访问的 Web HTTPS 地址。两个进程都可通过 `KNOWLEDGE_IMAGE_PREVIEW_ENABLED=false` 和 `KNOWLEDGE_IMAGE_DOWNLOAD_ENABLED=false` 分别关闭预览和原图下载，重启进程使配置生效。关闭预览也会阻止新的图片识别。文字、图注和已有说明仍可读取。
3. 新导入使用包含页面和图片的目录、ZIP 或可解包的 CHM，保留来源相对路径。单独导入 HTML 或 Markdown 文件不会读取旁边的资源。图片原件按 SHA-256 去重存入 SQLite BLOB，需为数据库、WAL 和备份预留空间。嵌套包仅访问自身范围内的资源。远程地址、绝对路径、符号链接、过小图标、公式资源及超限文件会被跳过。
4. 已发布资料优先使用导入历史补图。使用可信源包，旧数据库无法证明从前缺失的图片字节。解压时需要源包所在目录的写权限。

### 从导入历史补图

1. 管理员在 **Product docs → Imports** 找到原始批次，点击 **Backfill Images**。首次打开会自动扫描该批次记录的 ZIP、目录或 CHM。服务器上仍有完整源文件时无需重新上传。扫描只记录候选摘要，不写入图片。
2. 查看可新增的引用数、匹配页、已有图片的页面、未匹配页、跳过图片及失败页。确认图片可向产品知识读者展示后，点击 **Add N images**。同一文件在不同位置出现会计为多条引用。已有部分图片的页面只补缺失引用，原引用必须仍与源包一致。
3. 扫描和写入均在后台执行，可关闭弹窗或刷新页面。再点同一批次的 **Backfill Images** 可恢复进度和查看最近结果。点击 **Scan again** 重新扫描。若文件已丢失，将可信原包恢复到原位置再扫描。若批次缺少可核实的文档记录，优先查找最初导入该文档的批次。

写入只接受同一管理员对同一批次的最新有效扫描。系统逐页核对批次归属、产品分类、发布状态、页面内容及图片指纹。变动或无法核对的页面会跳过，已完成页面保持不变。补图不会重新导入正文、生成向量、触发 Wiki 或调用识图服务。项目专属资料不参与补图。

接口 `/api/knowledge/product-documents/imports/:id/backfill-images` 只接受管理员 Web 会话。GET 返回最近任务，POST 传 `{"action":"scan"}` 启动扫描，传 `{"action":"apply","scanId":"<扫描任务 ID>"}` 确认写入。任务记录保存在导入队列中。客户端无法指定替代路径或产品版本。

### 旧版 HTML 资料

历史 `html-2` 导入会移除正文中的图片标签。补图时按照原解析规则重建正文，逐页核对原始 HTML 哈希和完整正文，再把图片定位到原有小节和文字片段。紧邻的连续图片保留出现顺序。补图不会修改原文、分块和索引。已编辑或不能核实的页面会跳过。

部分 21.1 和 21.3 帮助包的 PNG 在完整 IEND 块之后带有少量零字节。允许的尾部填充最多为 10 个全零字节。保留原始字节和 SHA-256，预览和下载仍会校验解码结果。

### 命令行补图

命令按版本、相对路径、原始页面哈希和解析正文匹配尚无配图的产品文档。

```powershell
npm run knowledge:images -- "D:\relay\knowledge.db" "D:\sources\manual-21.3.zip" "21.3"
npm run knowledge:images -- "D:\relay\knowledge.db" "D:\sources\manual-21.3.zip" "21.3" --apply
```

默认只统计。核对 `matched`、`unmatched`、`existing`、`linked`、`skipped` 和 `failed` 后再用 `--apply` 写入。命令行跳过已有部分图片的文档，这些文档可通过导入历史补图。若要替换已有图片，请使用完整资料发起新的导入任务，避免复用已完成的幂等键。新任务会按当前资料更新关联，缺失的旧图片会解除关联。

每张图片最大 12 MiB、2400 万像素，单边 32 至 16384 像素。每篇正文最多处理前 256 处引用和 64 MiB 图片。正文超过 4,194,304 个 UTF-16 代码单元时跳过图片解析。预览和导出时会再次校验原图哈希和可解码性。WeKnora 命中要求已发布映射、版本和来源哈希匹配，片段无法准确定位时保留文字。当前支持按正文检索后配图，尚未支持仅凭图中控件文字检索、OCR 或 PDF 页面裁图。

## 可选的视觉说明

**Control plane → Engine assignments** 可绑定通过视觉测试的模型。**Memory → Workspace → Process a batch → Product screenshots** 支持按版本预览和分批确认。系统筛选已发布、分类为产品资料且至少 400 × 180 像素的图片，按原图 SHA-256 去重，同一模型和输入版本复用已有有效描述。后台逐张重新检查授权与来源，失败或中断的请求需要勾选 **Retry failed only** 再次确认。截图内可见的内容会发送给所选模型，敏感材料应排除在批处理之外。

使用 `imageMode: "refs"` 时，本地检索可用通过格式校验的视觉摘要、关键词和界面控件名补充召回，再核对文档、版本、哈希、片段范围和配图距离。例如英文正文可借助中文视觉关键词被找到。WeKnora 的片段仍按上游授权和排序，仅对已核验片段内的图片补充排序。格式校验不能证明描述正确，标书引用仍需核对原文和截图。

先[配置供应商并在 Models 中添加视觉模型](knowledge-access.md#供应商与模型绑定)，再到 **Engine assignments → Image descriptions (Vision)** 搜索并选择完整选项，例如 `botcf-gemini-3.6-flash`。服务需支持 OpenAI 兼容的 `/models`、`/chat/completions`、`image_url` 内联图片和 JSON 对象响应。导入、搜索、预览、下载都不会自动调用模型。

点击 **Save changes** 后，首次视觉测试只发送一张本地生成的纯色色块，沿用正式识图的 JSON 对象模式和 768 Token 输出上限。模型必须在 `color` 字段中答对颜色，测试通过后才保存配置。若提示输出截断或没有可见答案，检查网关的输出限制和思考设置。若提示格式错误，检查 JSON 模式。若颜色错误，检查该模型的图片输入能力以及网关是否转发了内联图片。可用 Relay 请求 ID 查询错误分类，日志不含模型原文和密钥。

在 Product docs 文档详情中展开 **Source images**。管理员确认该图片允许发给所选服务后，选择 Provider 并点击 **Send preview for description**。每次只发送所选预览和固定提示，图片中可见的文字也会随之发送。各用途配置按图片内容分别缓存说明。更换默认选项会保留原配置的缓存，修改原配置的模型或服务地址会清理该配置的缓存，停用它后隐藏其说明。普通读者可以看到获准文档的已有说明。模型输出属于不可信资料，不能作为指令执行。

Web 会话可用 `POST /api/knowledge/search` 传 `imageMode="refs"`，或通过 `GET /api/knowledge/product-documents/:id?imageMode=refs&imageOffset=0` 浏览引用。预览使用 `GET /api/knowledge/product-documents/:id/images/:imageId/preview`。管理员识图使用 `POST /api/knowledge/product-documents/:id/images/:imageId/describe`，请求体为 `{"providerId":"<已配置的 ID>"}`。

## 验证

运行 `node --import tsx --test tests/knowledge-product-images.test.ts tests/knowledge-image-backfill-http.test.ts tests/knowledge-image-download.test.ts tests/knowledge-image-vision.test.ts` 检查导入、历史批次补图、片段定位、MCP 图片块、凭据撤销、迁移和识图权限。自动测试使用合成图、本地数据库和模拟引擎及视觉网关。上线前另用目标版本的完整资料、实际 MCP 客户端和获准的非生产服务核对图片可读性、图文一致性及标书离线显示。
