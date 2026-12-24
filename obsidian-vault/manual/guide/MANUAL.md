# Obsidian 知识库插件编排手册

插件通过本机 Markdown 索引直接读写已登记的 Obsidian 知识库，无需启动 Obsidian。同账号其他电脑上的知识库，用 `ghost_call` 带 `device` 调用那台电脑上的本插件，见第 2 节第 5 条。

## 1. 工具选用速查表（一件事一个首选入口）

| 任务意图 | 首选工具 | 说明与边界 |
| :--- | :--- | :--- |
| 摸底知识库、查写入规则/收件箱/日记配置 | `vault_status` | 首次进库先调用，返回 `writePolicy`、统计摘要与近期修改笔记；其他电脑在线时还返回 `otherComputers` |
| 按文件夹浏览目录树或非 `.md` 文件 | `list_files` | 仅扫目录元数据，支持 `folder`/`depth`/`extension` |
| 按关键词、目录、标签或属性检索笔记 | `search_notes` | 返回相关性排序、游标 `nextCursor` 及正文命中行列 |
| 统计全库所有标签与使用频次 | `list_tags` | 覆盖 Frontmatter 与正文 `#标签`，支持 `prefix` 前缀过滤 |
| 读取单篇笔记、指定章节或 `^块ID` | `read_note` | 同时返回 `frontmatter`、`tags`、`headings[].path`、直接出链与反链 |
| 新建、整篇覆盖、追加/前置、整节/整块改写、改非标签属性 | `write_note` | 覆盖已有笔记需用户点确认卡片；**不用于删除或修改已有笔记标签** |
| 在已有正文、章节或块中精确字面替换片段 | `replace_in_note` | 保留 Frontmatter，默认唯一命中，支持 `dryRun` 与 `expectedMtimeMs` |
| 将已有笔记移入知识库回收站（`.trash`） | `delete_note` | 安全移入 `.trash`，用户点确认卡片后才执行 |
| 查看、添加或移除单篇笔记的 Frontmatter 标签 | `manage_tags` | 完整标签名大小写不敏感匹配，不误删子标签，保留正文与其他属性 |
| 读写或向每日日记追加时间戳记录/待办 | `daily_note` | 自动遵循 `.obsidian/daily-notes.json` 或插件设置的目录、日期格式与模板 |
| 查未连接提及、二跳关联、全库核心枢纽或孤立笔记 | `graph_links` | 仅 `note` / `hubs` / `orphans` 三种纯图谱模式 |
| 列出、读取、新建、合并或替换 `.canvas` 白板 | `canvas_ops` | 仅 `list` / `read` / `create` / `upsert` / `overwrite`；`overwrite` 需用户点确认卡片 |
| 为另一台电脑上待确认的操作放出卡片 | `show_remote_confirmation` | 仅用于跨电脑调用，见第 2 节第 5 条 |
| 在桌面端 Obsidian 应用打开文件或知识库 | `open_in_obsidian` | 库已在 Obsidian 中打开且官方 CLI 可用时用 CLI，否则精确路径 `obsidian://` URI |
| 在 Cindy 内打开可视化交互工作台 | `open_workbench` | 用于让用户图形化浏览、保存笔记、记录日记或调整写入规则 |

内部专用工具：`complete_notes`、`pick_vault_dir`、`write_receipt`、`set_vault_write_policy`、`read_note_changes`、`list_unseen_changes`、`mark_changes_seen` 仅供宿主 `@` 补全与工作台页面调用（`visibility: ["app"]`），模型日常任务无需也不应调用。

## 2. 安全边界与数据无损原则

0. **官方 CLI 只用于查询**：Obsidian 正在运行、已开启命令行界面且该库已打开时，`graph_links` 的反向链接与链接解析、`list_tags` 的计数、`daily_note` 的今日路径改由 Obsidian 回答，结果分别带 `linkSource` / `tagSource` / `pathSource`（`obsidian-cli` 或本地来源）；CLI 不可用时自动退回本地索引并在 `cliFallbackReason` 说明原因。所有写入都直接写文件，不经过 CLI（CLI 会把正文中的 `\n`、`\t` 改成换行和制表符）。`vault_status.obsidianCli.activeVaultQueries` 显示当前库能否使用 CLI。

1. **仅限已登记 Vault 访问**：工具只访问 `obsidian.json` 中已注册或用户在工作台「添加知识库」亲选的目录，拦截 `.obsidian`/`.git`/`.trash` 与符号链接。用户明确指定另一库时，传其 ID 或精确路径。
2. **尊重按库写入规则**：`vault_status` 返回当前库的 `writePolicy`。`readOnly: true` 禁止所有写入与移入回收站；`writeFolders: null` 表示全库可写，空数组表示全库禁写，目录数组只允许对应目录及子目录。遇到 `VAULT_READ_ONLY` 或 `WRITE_OUTSIDE_ALLOWED_FOLDERS` 时如实向用户报告，不要绕过。
3. **伙伴专属文件夹**：在伙伴的主对话中，`vault_status` 返回 `summary.companion` 与 `summary.defaultFolder`，两者只适用于当前电脑上的知识库。`write_note` 的 `create` 若只给文件名或路径在收件箱下，会自动放进该伙伴的文件夹，结果带 `redirectedFrom`；明确写了其他目录时保持原路径。其他写入模式不改路径。伙伴文件夹由用户在工作台「伙伴专属文件夹」中设置，模型无需也不能自行传入。
4. **非破坏性编辑与确认卡片**：
   - `write_note` 的追加、前置与章节编辑自动识别 ``` 与 ~~~ 代码围栏，绝不误切代码块内的 `#` 注释，并在未传 `frontmatter` 时逐字节保留原 YAML Frontmatter；
   - `write_note(mode="overwrite")`、`delete_note` 以及 `canvas_ops(action="overwrite")` 对已有文件**不会当场执行**：工具核验目标后在对话里放出确认卡片，返回 `status: "awaiting_confirmation"`、`committed: false` 和 `confirmationId`。此时要如实告诉用户“尚未执行，请在你正在用的设备上点卡片”，不要说已经完成，不要重复调用同一操作，也不要用任何方式替用户点击。用户说点过了，或后续步骤依赖结果时，调用 `confirmation_status({ confirmationId })`：只有 `state: "done"` 表示已执行；`pending` 表示还没点；`cancelled` 要尊重取消；`expired`（10 分钟）和 `failed`（例如确认期间文件被改过）没有做任何修改，需要时先征得用户同意再重新发起；`unconfirmed` 要先核对目标文件。有多个待确认操作时逐个说明。
5. **跨电脑调用**（`ghost_call` 带 `device`，需要 Cindy 0.1.204 或更新版本）：
   - 找知识库：先看当前电脑的 `vault_status`。里面没有用户要的库，而 `otherComputers.online` 大于 0 时，用 `ghost_list` 查看 `remote_ghosts` 中哪些电脑启用了本插件，再带 `device` 调用那里的 `vault_status`。多台电脑有同名库、用户又没有指明时，列出来请用户选，不要自行决定写到哪里；
   - Cindy 只允许用户本人发消息的那一轮跨电脑调用插件。定时任务、其他任务转来的消息，以及工作台「问伙伴」发来的消息，都会得到 `PERMISSION_DENIED`。如实告诉用户，请他在对话里直接说一句，不要改用其他途径；
   - 伙伴署名：在伙伴的主对话中，当前电脑的 `vault_status` 会返回 `otherComputers.callerTicket`，30 分钟内有效。带 `device` 调用 `write_note`、`replace_in_note`、`manage_tags`、`daily_note` 时原样传入，新笔记按第 3 条存进伙伴在那台电脑上的文件夹，修改记录署伙伴的名字。普通对话没有这个值，不用传，署名是 Cindy；
   - 返回 `CALLER_TICKET_INVALID` 表示没有写入。重新调用当前电脑的 `vault_status` 换一个再试一次；仍然失败时告诉用户。不带 `callerTicket` 写入会失去伙伴文件夹和署名，要先征得用户同意；
   - 写入结果的 `changedBy` 是修改记录中的署名。没有这一项，说明那台电脑的插件早于 1.5.0，请告诉用户这次没有留下署名，更新那台电脑后才会有；
   - 设为「仅本机可用」的知识库及与它重叠的目录不会列出，也不能读写，返回 `VAULT_LOCAL_ONLY`。那台电脑的默认库是私有库时，须用 `vault` 指定其他库。如实告诉用户，不要改用其他途径读取；
   - 移入回收站、整篇覆盖和整板替换返回 `awaiting_confirmation` 且 `cardShown: false` 时，卡片还没有出现。立即在当前电脑上调用 `show_remote_confirmation({ device, confirmationId })`，这次 `ghost_call` 不带 `device`，工具参数里的 `device` 填原调用的设备 ID。用户点击后由那台电脑执行；
   - 之后查询 `confirmation_status` 时，`ghost_call` 仍带原来的 `device`；
   - 当前电脑没有 `show_remote_confirmation` 时，请用户在两台电脑上都启用同一来源的插件 1.4.7 或更新版本，或到知识库所在电脑上操作。

## 3. 常见多工具协作流程

### A. 检索与回答知识库问题
1. 首次了解目录或文件类型时调用 `list_files`（`depth: 1` 列直接子项，`extension` 只过滤文件不隐藏子目录；`truncated` 表示未列全）。
2. 用 `search_notes` 检索 1–3 个核心词；需要翻页时原样传回 `nextCursor` 并保持查询与分页参数一致，遇到 `STALE_CURSOR` 从第一页重搜。`matches` 的 `line`/`column` 为去掉 YAML Frontmatter 后正文的 1 基位置，`start`/`end` 为 UTF-16 零基偏移。
3. 对高相关结果传精确 `path` 调用 `read_note`（长文可传 `heading` / `headingPath` / `blockId`）。
4. 若需梳理脉络、找未连接提及或二跳关联，再调用 `graph_links`；需要了解全库标签体系时调用 `list_tags`。
5. 回复中清晰标注引用的笔记路径或 `[[笔记名]]`。

### B. 精准编辑章节、块、局部文本与标签
- **重名标题**：先看 `read_note` 返回的 `headings[].path`，读写重名章节时将其传给 `headingPath`；`heading` 适用于唯一标题或不存在时自动新建二级标题的场景。
- **块读写**：读块传 `path` + `blockId`（或用 `title: "[[笔记#^块ID]]"`）；写块用 `write_note` 的 `append-block` / `prepend-block` / `replace-block`，保留原块 ID，拒绝重复 ID、代码围栏伪 ID 或会破坏块边界的写入。
- **字面替换**：优先用 `replace_in_note`（`heading`/`headingPath`/`blockId` 最多指定一项，Frontmatter 不参与）。建议先 `dryRun: true` 核对 `matchCount` 与 `mtimeMs`，写入时传入 `expectedMtimeMs`；确需批量替换时显式传 `replaceAll: true` 与 `expectedCount`。
- **标签管理**：新建或整篇覆盖笔记时可在 `write_note` 的 `frontmatter.tags` 初始化标签；对已有笔记查看、添加或移除 Frontmatter 标签一律使用 `manage_tags({ path, operation, tags })`（忽略大小写与 Unicode 规范形式，区分父子标签，复杂或带注释的标签属性会安全拒绝）。

### C. 构建或更新思维白板（`.canvas`）
1. 先用 `search_notes` 确认要引用的库内笔记精确路径；
2. 新建白板用 `canvas_ops({ action: "create", path, nodes, edges })`；向已有白板增删改节点或不确定是否存在时用 `action: "upsert"`（按 `id` 无损合并，保留既有 `group`、`subpath`、`fromEnd`/`toEnd` 等扩展字段）；仅在需要整板重写时使用 `overwrite`（会弹确认框）；
3. 可选调用 `open_in_obsidian` 在桌面端直接打开查看。
