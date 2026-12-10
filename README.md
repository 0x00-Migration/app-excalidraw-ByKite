# Excalidraw for Dopame OS

将开源手绘白板 Excalidraw 及协作转发服务 excalidraw-room 迁移到 Dopame OS。应用完全在本地端到端加密运行，不依赖 Firebase 或外部云存储，支持双窗口实时协作、本地加密图片同步、只读分享链接持久化、系统 Agent 语义与 13 个动作调用，并在右侧面板新增四个白板工作流工具。

## 安装与构建

需要 Bun 1.4.5 和 acdev 1.2.3-ces.11。克隆仓库时同步拉取两个子模块：

```bash
git clone --recurse-submodules --shallow-submodules https://github.com/0x00-Migration/app-excalidraw-ByKite.git
cd app-excalidraw-ByKite
bun install --frozen-lockfile
acdev check --platform linux
acdev build
```

`bun install` 会自动执行 `postinstall` 脚本（`scripts/prepare-excalidraw.ts`），把 `upstream/` 复制到临时目录 `.work/excalidraw/`，打入 Dopame 适配补丁并构建静态资源到 `.dopame-build/public/`。常用开发与验证命令：

```bash
acdev dev                                    # 启动本地开发窗口
bun test ./tests/backend-and-crypto.test.ts  # 加密兼容层、本地存储与 Socket.IO 转发单元测试
acdev test e2e/excalidraw.e2e.ts             # 端到端测试（双窗口协作与指针、图片同步、冷重启、只读分享、双轮运行）
```

## 原项目

- 前端白板：<https://github.com/excalidraw/excalidraw>（`@excalidraw/excalidraw` `0.18.0`，`upstream/` 子模块固定在 commit `548eff0c3dedbee7a1839f66940098e65d9446a2`）
- 协作转发参考：<https://github.com/excalidraw/excalidraw-room>（`upstream-room/` 子模块固定在 commit `03ff435860b508d7cd9e005cfc90f7977ae2a593`）
- 许可证：MIT（根目录 [LICENSE](LICENSE) 原样保留）

## 改了什么

所有上游源码补丁集中在 `scripts/prepare-excalidraw.ts`，`upstream/` 与 `upstream-room/` 两个子模块保持只读。主要改动包括：

1. 明文 HTTP 下的端到端加密兼容层（`src/crypto.ts`）
   - 原项目依赖浏览器 `crypto.subtle` 做 AES-128-GCM 房间加解密和 SHA-1 图片哈希，在 Dopame OS 本地明文 `http://acde.local` 非安全上下文下不可用。
   - 基于 `@noble/ciphers`（AES-128-GCM）和 `@noble/hashes`（SHA-1）实现纯 JS 加密模块，密钥格式与 Excalidraw 原版 22 位 base64url JWK `k` 参数兼容，同时在 `window.crypto.subtle` 可用时保留优先路径。
2. 本地加密存储与内置 Socket.IO 房间转发（`src/app.ts`、`src/server.ts`、`src/storage.ts`）
   - 将 `excalidraw-app/data/firebase.ts` 和 `excalidraw-app/data/index.ts` 对外部 Firebase Firestore/Storage 与 `json.excalidraw.com` 的请求，替换为同源 `/api/v2/rooms/`、`/api/v2/files/` 和 `/api/v2/post/` 接口。
   - 房间密文、图片密文、只读分享包、本地快照与链接历史均通过原子写盘存放在 `ACDE_APP_DATA`，服务端按 `sceneVersion` 单调递增防旧包覆盖，并对路径参数做穿越校验。
   - 在同一 Express 进程中内置兼容 `excalidraw-room` 协议的 Socket.IO 转发器（支持 `join-room`、`server-broadcast`、`server-volatile-broadcast`、用户上下线广播与房主状态维护），并在多后端进程共存时经由共享存储目录实时同步。
   - 客户端将房间落盘节流缩短为 500ms，并在 `pagehide`/`beforeunload` 时通过 `keepalive` 补发一次保存，降低关闭窗口丢数据风险。
3. 桌面多窗口、应用内确认弹窗与离线适配
   - 将 `Collab.stopCollaboration()` 和外链覆盖等 `window.confirm()` / `window.alert()` 替换为应用内无障碍对话框（`role="alertdialog"`）。
   - 移除 `vite-plugin-pwa` Service Worker、Excalidraw+ 推广入口和 Google Fonts 远程字体请求，保证离线零报错。
   - 在右上角挂载 `src/client-extensions/DopameStudio.tsx`，提供「Open Link」「New Window」（调用 `acde:open` 配合 `join-board` 请求在新窗口打开当前房间或画布）与「Studio」侧栏，并注册全部 13 个 `acde:actions`（`src/client-extensions/dopameActions.ts`）。

### 已知限制

- Excalidraw+ 云端导出、账号同步与在线素材商店已移除，房间、分享链接和快照仅保存在本机 `ACDE_APP_DATA`。
- 实时协作服务运行在本机后端内，默认供本机多窗口协同使用；如需跨设备协作，需要外部网络暴露协作端口。
- 远程 Google Fonts 已禁用，离线使用内置手绘字体与系统字体。
- 右上角「New Window」按钮依赖可选的 `open` 能力；单窗口独立模式下会提示当前环境不支持打开新窗口。

## 服务

- 应用内置后端：`src/server.ts`（Express + Socket.IO 房间转发 + 本地密文与快照存储，监听端口 `3000`，由 Dopame OS 代理到 `http://acde.local`，生命周期 `app`）。
- 额外后台服务：`acde.config.jsonc` 中 `services` 为空，不依赖 Firebase、Redis 或其他独立进程。

## 核心功能怎么验

1. 双窗口加入同一协作房间，图形与鼠标指针实时同步
   - 点击右上角「New Window」（授权 `open` 能力）打开第二窗口。
   - 在窗口 1 点击「Share」->「Start session」创建房间，复制房间链接。
   - 在窗口 2 点击「Open Link」粘贴房间链接加入。
   - 在窗口 1 绘制矩形并移动鼠标。
   - 预期：窗口 2 无需刷新即出现矩形，并实时显示窗口 1 的远端指针。
2. 协作房间插入本地图片并同步
   - 协作状态下向窗口 1 拖拽、粘贴或通过菜单插入一张本地图片（如 PNG）。
   - 预期：图片在客户端加密上传至本地 `/api/v2/files/` 后，窗口 2 自动拉取并解密显示该图片。
3. 冷重启后用同一房间链接恢复内容（含图片）
   - 复制当前房间链接，完全退出应用（关闭所有窗口与后端），重新启动应用。
   - 点击「Open Link」粘贴之前的房间链接重新加入。
   - 预期：图形与图片完整恢复；深色模式等用户偏好设置同样保留。
4. 只读分享链接往返恢复（含图片）
   - 在含图形和图片的画布上通过「Share」导出只读链接（生成 `#json=...`），记下链接后清空画布。
   - 点击「Open Link」粘贴该链接并打开。
   - 预期：原图形与图片完整还原，且不进入实时协作状态。
5. 停止协作保留本地画面且不再同步
   - 在协作中的窗口 1 点击「Share」->「Stop session」，先点应用内确认框的「Cancel」验证仍保持协作，再次点击「Stop session」并点「Confirm stop session」。
   - 在窗口 1 新画一个图形（如椭圆）。
   - 预期：窗口 1 保留退出前全部图形和图片，新画图形只留在窗口 1，窗口 2 不再收到更新。

## 新功能

以下四个功能集中在右侧「Dopame Studio」面板内（实现见 `src/client-extensions/DopameStudio.tsx`、`diagramBuilder.ts`、`canvasOutline.ts`），打开侧栏时自动让出右上角空间，窄屏折叠为图标按钮：

1. 房间与分享链接中心（Links & Rooms Hub）
   - 作用：桌面容器缺少地址栏，粘贴 `#room=...` / `#json=...` 链接或找回历史房间不便。该面板提供统一打开入口与本地持久化链接历史，支持复制、当前窗口打开或新窗口打开。
   - 怎么验：创建房间或只读分享链接后点击「Studio」进入「Links」，确认历史列表记录了该链接；点击「Open」或「New Win」跳转，或在顶部输入框粘贴链接打开。
2. 本地白板快照与版本回滚（Local Board Snapshots）
   - 作用：将当前画布连同背景色、网格配置和嵌入图片存为命名快照（附备注）落盘保存，随时一键恢复；协作模式下恢复后自动同步给房间内其他窗口。
   - 怎么验：切到「Snapshots」填名称（如 `Milestone Alpha`）和备注，点「Save Snapshot」；清空画布后点该快照旁的「Restore」，原图形与嵌入图片完整恢复。
3. 文本大纲一键生成流程图 / 思维导图（Quick Diagram Builder）
   - 作用：支持 `A -> B -> C` 连线语法、形状前缀（`(椭圆)`、`[矩形]`、`{菱形}`）以及缩进层级大纲，直接生成自动排版、带绑定文本和箭头的图形，提供水平流、垂直流、思维导图三种布局与三套模板。
   - 怎么验：切到「Diagram」输入 `(Client) -> [Gateway] -> [Local Store]` 或点模板按钮，选布局后点击「Insert Diagram on Canvas」，画布插入完整连线图并自动居中。
4. 画布结构审查与 Markdown 大纲导出（Canvas Structure Inspector & Outline）
   - 作用：按类型统计画布元素并支持点击列表定位聚焦，自动提示未标文本的形状或孤立节点，同时把节点与箭头连接关系导出为 Markdown 大纲（可复制或下载 `.md`）。
   - 怎么验：在含连线图形的画布切到「Outline」，点击任意节点确认画布选中并聚焦该元素，点击「Copy Markdown」或「Download .md」导出。

## 总管

### 界面语义与可访问性

`scripts/prepare-excalidraw.ts` 与 `DopameStudio.tsx` 补齐了上游缺失的语义标签，经 `acdev inspect` 验证整页无无名图标按钮：

- 为主菜单汉堡按钮补充 `aria-label="Main menu"`，协作分享按钮补充 `aria-label="Share"`，侧栏搜索与素材库图标分别补充 `aria-label="Search canvas"` 和 `aria-label="Library"`。
- 应用内弹窗（打开链接、停止协作确认）均挂载于 `.excalidraw` 容器内，继承明暗主题与字体，使用标准 `dialog` / `alertdialog`、`aria-modal="true"`、`tablist` / `tab` 与清晰按钮名。

### 声明的 `acde:actions`（共 13 个）

所有动作均在 `acde.config.jsonc` 声明，由 `src/client-extensions/dopameActions.ts` 注册。各动作与核心任务、测试数据及预期结果对应如下：

| 动作名 | 对应核心任务 / 场景 | 测试数据（JSON） | 预期结果 | 风险级别 |
| :--- | :--- | :--- | :--- | :--- |
| `get_canvas_summary` | 读取画布元素统计、文本、图片、主题与房间状态（核心任务 1–5） | `{}` | 返回 `{ ok: true, output: { totalElements, countsByType, isCollaborating, roomLink, theme } }` | `readOnly` |
| `list_elements` | 按类型列出画布上的非删除元素（核心任务 1/5） | `{"type": "rectangle"}` | 返回匹配类型的元素列表（含 `id`、`type`、标签与几何坐标） | `readOnly` |
| `add_shapes` | 在白板新增图形或文本并广播给协作房间（核心任务 1） | `{"shapes": [{"type": "rectangle", "text": "Gateway", "x": 120, "y": 120, "width": 180, "height": 80}]}` | 画布插入带标签矩形并返回新增元素 ID，协作房间内其他窗口同步显示 | `risky` |
| `clear_canvas` | 清空当前画布所有元素（高风险，用于只读链接/快照恢复对比）（核心任务 4） | `{}` | 触发系统破坏性操作审批；确认后清空当前画布，元素计数归零 | `risky`（`destructive: true`） |
| `start_or_join_room` | 创建新加密协作房间或加入已有房间（核心任务 1/3） | `{}` | 创建房间并返回 `#room=<roomId>,<roomKey>` 链接；传入 `roomLink` 则直接加入该房间 | `risky` |
| `stop_collaboration` | 退出当前协作房间并保留本地画面（核心任务 5） | `{}` | 断开房间广播，本地已绘图形与图片保持不变，后续改动不再同步 | `risky` |
| `create_share_link` | 导出含图片的本地加密只读分享链接（核心任务 4） | `{}` | 将画布与图片密文写入本地存储，返回可反复打开的 `#json=<id>,<key>` 链接 | `risky` |
| `open_link` | 直接在当前窗口打开 `#room=...` 或 `#json=...` 链接（核心任务 1/3/4） | `{"link": "#room=<roomId>,<roomKey>"}` | 切换至目标协作房间或还原只读分享画布内容（含图片） | `risky` |
| `generate_diagram_from_outline` | 从连线或缩进大纲生成自动排版流程图/导图（新功能 3） | `{"outline": "(Client) -> [Gateway] -> [Local Store]", "layout": "horizontal"}` | 画布生成带绑定文本与连接箭头的图形，返回新增节点与连线数量 | `risky` |
| `save_local_snapshot` | 保存含嵌入图片的命名本地白板快照（新功能 2） | `{"name": "Milestone Alpha", "note": "Before refactor"}` | 持久化快照到 `ACDE_APP_DATA`，返回含 `snapshotId` 与元素/图片计数的记录 | `risky` |
| `list_local_snapshots` | 列出已保存的本地白板快照（新功能 2） | `{}` | 返回 `{ ok: true, output: { snapshots: [...] } }`，含名称、备注与创建时间 | `readOnly` |
| `restore_local_snapshot` | 恢复指定本地快照到画布（含图片）（新功能 2） | `{"snapshotId": "<save_local_snapshot 返回的 snapshotId>"}` | 完整恢复快照图形、样式与嵌入图片；协作中自动同步给房间成员 | `risky` |
| `export_canvas_markdown_outline` | 审查画布结构并导出 Markdown 大纲（新功能 4） | `{}` | 返回结构化 `markdown` 大纲、元素统计以及未标文本/孤立节点提示 | `readOnly` |

可通过 `acdev test e2e/excalidraw.e2e.ts` 或在运行期执行 `acdev action excalidraw <action_name> '<json>'` 验证全部动作。

## AI 工具

本次迁移的加密兼容方案、本地协作转发架构、新功能设计与真机测试验收由开发者本人主导，期间借助 Gemini 辅助进行上游源码梳理、部分样板与测试用例编写及文档整理。
