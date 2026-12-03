# Excalidraw for Dopame OS

把开源手绘白板 Excalidraw 及其协作转发服务 excalidraw-room 迁移到 Dopame OS。应用在本地端到端加密运行，不依赖 Firebase 或外部云存储，支持双窗口实时协作、本地图片加密同步、只读分享链接持久化、系统 Agent 语义与动作调用，并新增四个白板工作流工具。

## 安装与构建

需要 Bun 1.4.5 和 acdev 1.2.3。克隆仓库时同步拉取两个子模块：

```bash
git clone --recurse-submodules --shallow-submodules https://github.com/0x00-Migration/app-excalidraw-ByKite.git
cd app-excalidraw-ByKite
bun install --frozen-lockfile
acdev check --platform linux
acdev build
```

`bun install` 会自动执行 `postinstall` 脚本（`scripts/prepare-excalidraw.ts`），把 `upstream/` 复制到临时目录 `.work/excalidraw/`，打入 Dopame 适配补丁并构建静态资源到 `.dopame-build/public/`。日常开发与测试命令：

```bash
acdev dev                                   # 启动本地开发窗口
bun test ./tests/backend-and-crypto.test.ts # 加密兼容层、本地存储与 Socket.IO 转发单测
acdev test e2e/excalidraw.e2e.ts            # 全流程端到端测试（双窗口协作与指针、图片同步、冷重启、只读分享、双轮运行）
```

## 原项目

- 前端白板：<https://github.com/excalidraw/excalidraw>（`@excalidraw/excalidraw` `0.18.0`，`upstream/` 子模块固定在 commit `548eff0c3dedbee7a1839f66940098e65d9446a2`）
- 协作转发参考：<https://github.com/excalidraw/excalidraw-room>（`upstream-room/` 子模块固定在 commit `03ff435860b508d7cd9e005cfc90f7977ae2a593`）
- 许可证：MIT（根目录 [LICENSE](LICENSE) 原样保留）

## 改了什么

所有上游源码补丁集中在 `scripts/prepare-excalidraw.ts`，`upstream/` 与 `upstream-room/` 两个子模块保持只读未改动。核心改动如下：

1. 明文 HTTP 下的端到端加密兼容层（`src/crypto.ts`）
   - 原项目使用浏览器 `crypto.subtle` 做 AES-128-GCM 房间加解密和 SHA-1 图片哈希，在 Dopame OS 本地明文 `http://acde.local` 下因非安全上下文不可用。
   - 基于 `@noble/ciphers`（AES-128-GCM）和 `@noble/hashes`（SHA-1）实现纯 JS 加密模块，密钥格式保持与 Excalidraw 原版 22 位 base64url JWK `k` 参数兼容，同时保留 `window.crypto.subtle` 可用时的优先路径。
2. 本地加密存储与内置 Socket.IO 房间转发（`src/app.ts`、`src/server.ts`、`src/storage.ts`）
   - 将原项目 `excalidraw-app/data/firebase.ts` 和 `excalidraw-app/data/index.ts` 对外网 Firebase Firestore/Storage 与 `json.excalidraw.com` 的请求，替换为同源 `/api/v2/rooms/`、`/api/v2/files/` 和 `/api/v2/post/` 接口。
   - 所有房间密文、图片密文、只读分享包、本地快照与链接历史通过原子写盘保存在 `ACDE_APP_DATA`，服务端按 `sceneVersion` 单调递增保护防止旧包覆盖，并对文件路径做穿越校验。
   - 在同一个 Express 后端中内置兼容 `excalidraw-room` 协议的 Socket.IO 转发器（支持 `join-room`、`server-broadcast`、`server-volatile-broadcast`、用户上下线广播与房主状态维护），无需单独部署协作进程。
   - 客户端将房间落盘节流缩短为 500ms，并在 `pagehide`/`beforeunload` 时通过 `keepalive` 补发一次保存，降低关闭窗口丢数据风险。
3. 桌面多窗口、应用内确认弹窗与离线体验适配
   - 将 `Collab.stopCollaboration()` 和外链覆盖等原版 `window.confirm()` / `window.alert()` 替换为应用内可访问对话框（`role="alertdialog"`）和状态提示，避免被桌面容器拦截或破坏焦点。
   - 移除 `vite-plugin-pwa` Service Worker、Excalidraw+ 商业推广入口以及 Google Fonts 远程字体请求，保证离线环境下零报错。
   - 在右上角工具栏挂载 `src/client-extensions/DopameStudio.tsx`，提供「Open Link」「New Window」（调用 `acde:open` 配合 `join-board` 请求在新窗口打开当前房间或画布）与「Studio」侧栏；同时通过 `acde:actions` 注册 13 个动作处理器（`src/client-extensions/dopameActions.ts`）。

### 已知限制

- Excalidraw+ 云端导出、登录同步与在线素材库商店已移除，所有房间、分享链接和快照仅保存在本机 `ACDE_APP_DATA`。
- 实时协作服务运行在本机 Dopame 后端内，默认供本机多窗口协同使用；如需跨设备协作，需要外部网络把协作主机端口暴露出来。
- 远程 Google Fonts 字体源已禁用，离线使用内置 Excalidraw 手绘字体与系统字体，不触发外网字体请求。
- 右上角「New Window」按钮依赖可选的 `open` 能力；在支持多窗口的 Dopame 桌面环境可直接拉起第二窗口，单窗口独立模式下会提示当前环境不支持打开新窗口。

## 服务

- 应用内置后端：`src/server.ts`（Express + Socket.IO 房间转发 + 本地密文与快照存储，监听端口 `3000`，由 Dopame OS 代理到 `http://acde.local`，生命周期 `app`）。
- 额外后台服务：`acde.config.jsonc` 中 `services` 为空，不依赖 Firebase、Redis 或其他独立进程。

## 核心功能怎么验

1. 双窗口加入同一协作房间，图形与鼠标指针实时同步
   - 点击右上角「New Window」（首次授权 `open` 能力）打开第二个窗口。
   - 在窗口 1 点击右上角「Share」按钮，选择「Start session」创建房间，复制弹窗中的房间链接。
   - 在窗口 2 点击右上角「Open Link」，粘贴房间链接并点击「Open Link」加入。
   - 在窗口 1 绘制矩形并移动鼠标。
   - 预期：窗口 2 无需刷新即出现同一矩形，并实时显示窗口 1 的远端协作者指针。
2. 协作房间插入本地图片并同步
   - 在协作状态下，通过拖拽、粘贴或菜单向窗口 1 插入一张本地图片（如 PNG）。
   - 预期：图片在客户端加密上传到本地 `/api/v2/files/` 后，窗口 2 自动拉取并解密显示同一张图片。
3. 关掉所有窗口冷重启后，用同一房间链接恢复内容（含图片）
   - 复制当前房间链接，完全退出应用（关闭所有窗口与后端），重新启动应用。
   - 点击右上角「Open Link」粘贴之前的房间链接重新加入。
   - 预期：之前绘制的图形与插入的图片完整恢复；切换深色模式等用户偏好设置也在重启后保留。
4. 只读分享链接往返恢复（含图片）
   - 在包含图形和图片的画布上打开「Share」导出只读链接（或在 Studio / 动作中生成 `#json=...` 链接），记下链接后清空画布。
   - 点击右上角「Open Link」粘贴该只读链接并打开。
   - 预期：原画布图形与图片完整还原，不进入实时协作状态。
5. 停止协作保留本地画面且不再同步
   - 在协作中的窗口 1 打开「Share」并点击「Stop session」，在应用内确认框中先点「Cancel」验证仍保持协作，再次点击「Stop session」后点「Confirm stop session」。
   - 在窗口 1 新增一个图形（如椭圆）。
   - 预期：窗口 1 保留退出前的全部图形和图片，新画的图形只出现在窗口 1，窗口 2 不再收到更新。

## 新功能

以下四个功能集中在右侧「Dopame Studio」面板内（实现见 `src/client-extensions/DopameStudio.tsx`、`diagramBuilder.ts`、`canvasOutline.ts`），打开侧栏时自动让出右上角空间，窄屏自动折叠为图标按钮：

1. 房间与分享链接中心（Links & Rooms Hub）
   - 作用：原版 Excalidraw 在桌面容器里缺少地址栏，粘贴 `#room=...` 或 `#json=...` 链接、回找历史房间都很不便。本功能提供统一链接打开入口、历史房间与分享链接列表（持久化在 `ACDE_APP_DATA`），支持一键复制、当前窗口打开或新窗口打开。
   - 怎么验：创建一个协作房间或只读分享链接后，点击右上角「Studio」进入「Links」标签，确认历史列表已记录该链接；点击「Open」或「New Win」可重新打开，或直接在上方输入框粘贴链接跳转。
2. 本地白板快照与版本回滚（Local Board Snapshots）
   - 作用：原版只保留一份浏览器本地画布，清空或改坏后很难回退，且图片附件容易脱离场景。本功能可将当前画布连同背景色、网格设置与全部嵌入图片一起存为命名快照（附备注），持久化在本地磁盘并随时一键恢复，在协作模式下恢复后会自动同步给房间内其他窗口。
   - 怎么验：切到「Snapshots」标签，填写名称（如 `Milestone Alpha`）和备注，点击「Save Snapshot」；清空画布后点击该快照旁的「Restore」，原图形和嵌入图片完整恢复。
3. 文本大纲一键生成流程图 / 思维导图（Quick Diagram Builder）
   - 作用：手动拖框连线画架构图和流程图耗时较长。本功能支持用 `A -> B -> C` 连线语法、形状前缀（`(椭圆)`、`[矩形]`、`{菱形}`）以及缩进层级大纲直接生成自动排版、带绑定标签和连接箭头的 Excalidraw 图形，提供水平流、垂直流和思维导图三种布局以及三套内置模板。
   - 怎么验：切到「Diagram」标签，输入 `(Client) -> [Gateway] -> [Local Store]` 或点击模板按钮，选择布局后点击「Insert Diagram on Canvas」，画布插入带箭头绑定的完整图形并自动居中视口。
4. 画布结构审查与 Markdown 大纲导出（Canvas Structure Inspector & Outline）
   - 作用：复杂白板里容易出现漏标文本、空框或零散节点，且图形内容难以直接放进文档。本功能按类型统计画布元素并支持点击列表项快速选中定位，自动提示缺少标签的形状或孤立节点，同时将画布里的节点和箭头连接关系导出为结构化 Markdown 文档（支持复制与 `.md` 下载）。
   - 怎么验：在已有连线图形的画布上切到「Outline」标签，查看元素统计与节点列表，点击任意节点验证画布自动选中并聚焦该元素，点击「Copy Markdown」或「Download .md」获取大纲内容。

## 总管

### 界面语义与可访问性

在 `scripts/prepare-excalidraw.ts` 与 `DopameStudio.tsx` 中补齐了上游缺失的语义标签，已通过 `acdev inspect` 验证整页无无名图标按钮：

- 为上游主菜单汉堡按钮补充 `aria-label="Main menu"`，为协作分享按钮补充 `aria-label="Share"`，为默认侧栏搜索与素材库图标标签补充 `aria-label="Search canvas"` 和 `aria-label="Library"`。
- 自定义弹窗（打开链接、停止协作确认）均挂载在 `.excalidraw` 容器内，自动继承明暗主题与字体，使用标准 `dialog` / `alertdialog`、`aria-modal="true"`、`tablist` / `tab` 和明确按钮名称。

### 声明的 `acde:actions`（共 13 个）

所有动作均在 `acde.config.jsonc` 声明，并在 `src/client-extensions/dopameActions.ts` 通过 `acde:actions` 的 `handle()` 注册：

- 只读查询：`get_canvas_summary`、`list_elements`、`list_local_snapshots`、`export_canvas_markdown_outline`
- 画布与图形编辑：`add_shapes`、`clear_canvas`、`generate_diagram_from_outline`
- 协作与链接控制：`start_or_join_room`、`stop_collaboration`、`create_share_link`、`open_link`
- 本地快照管理：`save_local_snapshot`、`restore_local_snapshot`

可通过 `acdev test e2e/excalidraw.e2e.ts` 或 `acdev action excalidraw <action_name>` 验证全部动作的调用与结果。

## AI 工具

本次迁移使用 Antigravity（基于 Gemini 模型）辅助完成上游源码分析、纯 JS 加密兼容层与本地持久化转发后端开发、无障碍语义与 `acde:actions` 接入、四个新功能实现、界面视觉自检以及端到端自动化测试排查。
