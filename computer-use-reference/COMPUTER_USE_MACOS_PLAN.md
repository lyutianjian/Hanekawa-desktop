# Hanekawa macOS Computer Use 实施路线图

定位：**自用 + 开源分发**（不走 App Store 上架，不依赖付费 Apple Developer ID 证书与公证，不依赖本机安装第三方闭源桌面端）。目标是在纯 Apple 公开 API 之上，对齐桌面一流水准的 Computer Use 日常使用体验：**后台操作尽量不抢前台焦点、单回合连续动作快、复杂桌面应用（含 Electron）可用、用户随时可见并可丝滑接管**。

---

## 0. 净室工程规格与实测证据索引（`clean-room-spec/`）

所有待实施的协议升级（`hanekawa-computer/5`）、状态机、公开 API 边界及本机双窗口隔离实测数据已全部补齐于 [`clean-room-spec/`](clean-room-spec/)，可直接照单编码：

| 规格文档 | 解决的核心问题与关键实测结论 |
| :--- | :--- |
| [01 — 模型接口、批量执行与提示词规格](clean-room-spec/01-model-api-and-prompt-spec.md) | 梳理全量动作参数、单位换算（局部点、`scroll.pages`、`durationMs`、`selectionType`）与别名容错；论证放弃任意 JS REPL、采用对齐 `BrowserTool` 的有界 `batch`（`1..8` 步）+ 同快照 `keepSnapshot` 引用保持方案及中断回执契约 |
| [02 — AX 观察树、稳定身份与 UI Settle 规格](clean-room-spec/02-ax-tree-identity-and-diff-spec.md) | 实测 `AXUIElementCopyMultipleAttributeValues` 批量读取提速 **`4.02x`**（250 节点 `48.7ms → 12.1ms`）；修复 `NSOpenPanel`（`openAndSavePanelService` 跨 PID）误触发整窗 `truncated` 导致 `wait_for`/差分瘫痪的缺陷；分离 `structuralKey` 与 `contentFingerprint` 使值更新渲染为 `~` |
| [03 — 后台无感输入与双应用隔离实测矩阵](clean-room-spec/03-background-input-and-focus-matrix.md) | 双应用并发输入实测：`AXPress`、`AXValue`、`AXFocused`、`AXSelectedTextRange` 在 AppKit 与 Electron 上均 **100% 后台命中、零焦点抢占、零漏字符**；`postToPid` Unicode 在 AppKit 顶层窗口后台 100% 命中，但在非活跃 Electron `RenderWidgetHostViewCocoa` 下为 `0%`；公开 `postToPid` 鼠标点击/拖拽/滚轮到达目标进程时 `NSEvent.window == nil`（`0%`），确立严格的 Tier 1 / Tier 2 / Tier 3 执行分级 |
| [04 — Electron / Chromium 无障碍唤醒规格](clean-room-spec/04-electron-and-chromium-ax-spec.md) | Electron 45.2.1 实测：未唤醒仅 `12` 个空壳节点（无 `AXWebArea`）；写 `AXManualAccessibility = true` 返回 `.success (0)` 且不置位 `AXEnhancedUserInterface`（避免破坏窗口平铺工具），冷启动完整树就绪耗时 **`2.05s`**（`192` 节点，含 `<iframe>`，`<input type="password">` 自动暴露 `AXSecureTextField`），轮询预算须设为 **`2.5s`** 而非 `300~500ms` |
| [05 — 用户主动接管检测与异常释放规格](clean-room-spec/05-user-takeover-and-lifecycle-spec.md) | 实测 `.cghidEventTap` 100%（`200/200`）保留 `eventSourceUserData` 动态 Nonce，而 `postToPid` 完全绕过全局 Event Tap（`0/2`）；设计区分后台并行打字与前台抢夺的分级接管状态机、`InputHoldLedger` + `SIGTERM` 逆序按键/鼠标释放兜底及回合级 `USER_TAKEOVER` 封锁契约 |
| [06 — 到 Hanekawa 现有代码的逐文件改动蓝图](clean-room-spec/06-hanekawa-implementation-delta.md) | `hanekawa-computer/5` 协议升级点，逐文件映射到 `computerHost.ts`、`ComputerTool/*`、`src/desktop/computer/*`、`native/computer/*.swift`、`shellProtocol.ts` 与渲染层胶囊/设置卡片，附完整验收用例矩阵 |

---

## 1. 升级前基线（协议 `hanekawa-computer/4`）

- **构建与打包**：`native/computer/*.swift` 由 `scripts/copy-computer-assets.mjs` 编译并通过 `--self-test` 后放入 ASAR 外 `Resources/computer/native/hanekawa-computer`，`electron-builder.yml` 采用 `identity: '-'` 临时签名直接可打独立安装包。
- **发现、审批与持久绑定**：`status` 返回 `ready` 与系统设置链接；`list_apps` 枚举运行中 `.regular` 应用；`bind` 锁定目标进程后先弹会话级首次「应用访问」审批卡片（等待期间暂停原生超时）。
- **观察、差分与后台截图**：窗口级 / 应用级（含菜单栏、sheet、Finder 独立重命名编辑框）AX 树遍历，安全字段脱敏，`full`/`diff` 基线，`wait_for` 条件轮询，`ScreenCaptureKit` 单窗口无阴影后台截图及像素-窗口点映射。
- **语义动作与生命周期**：`click`（`AXPress`）、`set_value`（`AXValue`）、`focus`、`select_text`、`perform_action` 后台执行；全局串行队列、应用租约、会话切换/面板关闭回收、锁屏/休眠失效均已接入，升级前的 **272 项** Computer / 权限 / 风险分类回归测试全部通过。
- **历史实测存档**：[自有 AppKit 闭环记录](CU-NATIVE-CLOSURE-2026-11-04.md)、[计算器/文本编辑/访达实测记录](CU-REAL-APPS-2026-11-04.md)、[本地参考资料索引](README.md)。

---

## 2. `hanekawa-computer/5` 生产实现与验收

### P0：产品内权限状态卡片与升级签名引导（参见 `06` §2.5）
- [x] 在 `shellProtocol.ts`、`shellHost.ts`、`renderer/model/settings.ts` 接入「macOS 桌面控制权限」卡片（展示「辅助功能」「屏幕录制」「输入监控」实时布尔状态与一键授权跳转）。
- [x] 针对原地更新 / `identity: '-'` 签名变更导致的 TCC 旧签名记录失效（`com.apple.TCC` `authReason=4/5`，仅拨开关不刷新 `csreq`），在卡片内提示用户通过系统设置 **`−` 移除旧项后再 `+` 重新添加**（或使用本地钥匙串自签证书固定签名锚点）。

### P1：协议升 `v5`、AX 批量采样、文件面板桥接与 Electron 唤醒（参见 `02`、`04`、`06`）
- [x] `ElementIdentity.swift` 拆分 `structuralKey` 与 `contentFingerprint`；`Observation.swift` 切换为 `AXUIElementCopyMultipleAttributeValues`，深度扩至 `36`、节点扩至 `1500`、长列表概览配额 `60` 行，并白名单放行 `AXSheet` 下的 `com.apple.appkit.xpc.openAndSavePanelService` 远端子树。
- [x] `Observation.swift` 合入 `ensureAccessibilityAwakeIfNeeded`：对已批准的懒加载窗口按需设置 `AXManualAccessibility = true`（严禁设 `AXEnhancedUserInterface`），以 `50ms` 间隔、**`2.5s` 软预算**等待 `AXWebArea` 树稳定。
- [x] 合入 Tier 1 / Tier 2 / Tier 3 后台与前台输入分级（`KeyboardInput.swift`、`ComputerBridge.swift`）：为满足四项焦点不变量的非 Web 原生窗口开放 `postToPid` 后台 Unicode / 单键输入；对 Electron 窗口引导优先走 `AXPress` / `AXValue` / `AXSelectedTextRange` 100% 后台路径，坐标点击/拖拽/滚轮与富文本输入显式走 Tier 3 前台守卫路径。`backgroundOnly: true` 可要求键盘输入只走后台。

### P2：有界确定性 `batch` 与高频桌面动作补齐（参见 `01`、`06`）
- [x] 合入 `batch`（`1..8` 步，`keepSnapshot` 同快照多步静态身份校验，末尾单次 UI Settle，中途失败返回 `completedSteps`/`skippedSteps` 与现场快照）。
- [x] 合入受控 `launch`（仅限三大标准 Applications 目录 `.app` 包，禁参数与环境变量，经会话审批后 `NSWorkspace.OpenConfiguration` 拉起）、`drag`（平滑插值拖拽）、`paste`（`NSPasteboard.changeCount` 并发安全恢复，支持 `text | md | html`）、`scroll.pages` 换算及 `select_text.selectionType`（`text | cursor_before | cursor_after`）。

### P3：受控应用状态胶囊与 `USER_TAKEOVER` 丝滑接管（参见 `05`、`06`）
- [x] 合入 `TakeoverMonitor.swift`（动态 63 位 `agentEventNonce` + `.listenOnly` Event Tap / 降级监听 + Tier 分级接管判定）与 `InputHoldLedger`（含 `SIGTERM` 同步逆序释放鼠标键与修饰键）。
- [x] 合入 `src/desktop/computer/ownership.ts` 回合级封锁与聊天区 `#computer-bar` 受控应用胶囊（一键「释放控制」）。

### P4：全量回归、隔离实窗与独立包验收

- [x] 本机 macOS 27.2.1、Electron 45.2.1 通过类型检查、桌面构建和 Swift 自检。全量测试 4,845 项通过，2 项 Windows 专用测试跳过。
- [x] AppKit 隔离夹具通过四步批次、拖拽、专用剪贴板粘贴、系统文件面板、取消和进程重启。每项动作通过生产驱动执行，并由夹具独立读取结果。
- [x] Electron 隔离夹具从冷启动唤醒 AX 树，验证语义点击、改值、UTF-16 选区和安全字段脱敏。仅后台键盘输入在不满足条件时返回 `UNSUPPORTED`，Electron 目标窗收到 0 次焦点事件。
- [x] 本机生成 macOS arm64 DMG 并校验镜像，应用通过签名完整性检查，ASAR 外的 arm64 helper 通过自检。
- [ ] 在另一台 Mac 安装并验证授权和原生驱动。

---

## 3. 代码职责边界（保持不变）

| 目录 / 文件 | 职责 |
| :--- | :--- |
| `src/runtime/protocol/computerHost.ts` | 纯类型契约（零 Electron 依赖），定义操作、回合身份、审批回调、状态与诊断 DTO |
| `src/tools/ComputerTool/` | Zod 严格入参校验、可行动错误指引、风险分级（含 `batch` 聚合）、会话级应用审批卡片、截图附件接入 |
| `src/desktop/computer/` | 全局串行队列、应用租约、`ComputerOwnership` 接管封锁、差分渲染、稳定轮询、helper 托管与休眠/锁屏回收 |
| `native/computer/*.swift` | macOS 公开 API 实现（`AXUIElement`、`ScreenCaptureKit`、`CGEvent`、`NSPasteboard`），私有 stdio JSONL 通信 |
| `scripts/copy-computer-assets.mjs` | 编译全部 Swift 源文件、执行无 GUI `--self-test` 并原子发布至 ASAR 外资源目录 |
