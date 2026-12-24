# Cindy × Obsidian

在 [Cindy](https://github.com/makecindy/cindy) 中读写本机和同账号其他电脑上的 Obsidian 笔记，不打开 Obsidian 也能用。

[插件介绍](obsidian-vault/README.zh-CN.md) · [English](obsidian-vault/README.md) · [下载](https://github.com/RuisongZhou/cindy-obsidian/releases) · [反馈](https://github.com/RuisongZhou/cindy-obsidian/issues)

## 功能

- 从 1.4.0 起，侧栏可直接选择其他电脑上的知识库。两端需要在线并启用同来源的新版插件。已登记的库默认对同账号受信任设备开放，可单独设为「仅本机可用」，侧栏和其他电脑上的对话都不能访问。从 1.5.0 起，伙伴写到其他电脑的笔记会存进它在那里的专属文件夹并署名，侧栏里也能看到谁改了什么。详见[跨设备访问说明](obsidian-vault/README.zh-CN.md#在侧栏打开另一台电脑的知识库)。
- 输入 `@` 引用笔记，让 Cindy 结合笔记内容回答。
- 一键保存 AI 回复，伙伴对话存入各自的专属文件夹。
- 在侧栏按文件夹层级浏览笔记。点开就是实时预览的编辑器（像 Obsidian），改动自动保存，伙伴或其他程序改了笔记几秒内自动同步到面板里，新增的内容会标出底色，被删掉的内容留成一行划线原文，并标明是谁改的；你不在时被改过的笔记，目录里会有小圆点，打开后仍能看到改了什么。选中一段文字就能向伙伴提问。
- 搜索和修改笔记、管理标签、梳理双链、编辑 Canvas 白板。
- 读取和记录今日日记。
- 覆盖整篇笔记、替换整块白板或删除笔记前需要确认；知识库可设为只读或限定写入目录。

## 安装

需要 Cindy 0.1.146 或更新版本；与 Obsidian 桌面端联动需要 Obsidian 1.15.1 或更新版本。

1. 从 [Releases](https://github.com/RuisongZhou/cindy-obsidian/releases) 下载 `.cindy` 安装包，在 Cindy 的「插件」页导入。
2. 打开 Cindy 左侧栏的 **Obsidian 知识库**（侧栏放不下时在「更多」里）。它直接读写本机文件，打开最快。在对话里让 Cindy 打开工作台时，会在对话中显示同一个工作台。如果没有看到你的知识库，点击 **添加知识库** 选择笔记文件夹。首次使用建议先用测试库。

从源码安装：克隆本仓库后，让 Cindy 把 `obsidian-vault/` 打包并安装为本地开发插件。

## 开发

```text
obsidian-vault/
├── ghost.json        插件清单：工具与权限
├── main.js           调度工具调用和确认卡片
├── node/             工作进程，零外部依赖
│   ├── worker.cjs    入口，分发请求
│   ├── tools/        工具实现
│   ├── lib/          底层模块：路径安全、读写、解析、索引等
│   └── *.cjs         写入回执、改动日志、确认记录、Obsidian 命令行适配
├── ui/               工作台页面（内联了基于 CodeMirror 6 / @lezer/markdown 的笔记编辑器与预览渲染器）
├── THIRD_PARTY_NOTICES.md  内联的第三方组件及许可
├── settings.html     设置页
├── skills/           斜杠指令
├── manual/           供 Cindy 查阅的使用手册
└── locales/          多语言文案
tests/                单元测试
scripts/
├── editor/           笔记编辑器与预览渲染器（CodeMirror 6 / @lezer/markdown / Temml）的构建，产物内联进 ui/page.html
└── build-local-workbench.mjs  从 ui/page.html 生成本机工作台
```

依赖方向为 `tools/` → `lib/`。收件箱与伙伴文件夹规则只在 `node/lib/companion.cjs` 实现。

运行测试（在仓库根目录执行）：

```bash
npm --prefix scripts/editor ci --ignore-scripts && npm --prefix scripts/editor run check
node --test tests/worker.test.cjs tests/workbench-page.test.cjs
```

改动编辑器（`scripts/editor/src`）后重新生成页面里的编辑器与 `ui/mermaid-vendor.js`：

```bash
npm --prefix scripts/editor ci --ignore-scripts && npm --prefix scripts/editor run build
```

修改 `ui/page.html` 后运行 `node scripts/build-local-workbench.mjs`，或用 `npm --prefix scripts/editor run check`（`node scripts/editor/build.mjs --check`）核对所有生成产物一致。

打包：在 Cindy 中调用 `ghost_forge_pack({ dir: "<绝对路径>/obsidian-vault" })`。

## 参与贡献

欢迎提交 Issue 和 PR。提交需要按[贡献说明](CONTRIBUTING.md)做 DCO 签署（`git commit -s`）。反馈问题时请附上插件版本、Cindy 版本和复现步骤，不要附上笔记中的隐私内容。

相关文档：[发布说明](RELEASING.md) · [验收记录](ACCEPTANCE.md)
