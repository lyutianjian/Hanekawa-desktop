# 06 — 到 Hanekawa 现有代码的逐文件改动蓝图（`hanekawa-computer/5`）

本蓝图将 `01`～`05` 规格逐项收敛到本仓库具体文件、类型签名、IPC 协议升级点与回归测试矩阵，严格遵守 `AGENTS.md` 分层约束（`runtime/protocol/` 零 Electron 依赖、渲染层纯模型在 `renderer/model/`、DOM 在 `renderer/dom/`、所有 lane 销毁走 `ShellHost.detachLane`）。

---

## 1. 协议升级总览：`hanekawa-computer/4` → `hanekawa-computer/5`

`native/computer/ComputerBridge.swift` 与 `src/desktop/computer/nativeSchema.ts` 同步将协议字面量升级为 **`"hanekawa-computer/5"`**（旧构建二进制在握手阶段被严格拒绝并提示 `npm run build:desktop`）。

### TS ↔ Swift 私有 JSONL 协议增量对照表

| 方向 / 方法 | `v4` 现状 | `v5` 改动点 |
| :--- | :--- | :--- |
| `status` 响应 | `{ protocol, accessibility, screenRecording, screenshotSupported }` | 新增 `postEvent: Bool`, `listenEvent: Bool` |
| `list_apps` 请求/响应 | `{}` → `[{ bundleId, name, processId }]` | 请求支持 `{ includeLaunchable?: Bool }`；响应项新增 `isRunning: Bool`, `appPath?: String` |
| `launch`（新增） | 无 | 入参 `{ app: String, activate?: Bool, waitMs?: Int }` → 校验标准应用目录，用 `NSWorkspace.OpenConfiguration` 拉起并绑定，返回与 `bind` 相同的 `helloSchema` |
| `observe` 响应 | `depth <= 24`, `nodes <= 1000`, 外部 PID 置 `truncated: true` | `depth <= 36`, `nodes <= 1500`；支持自动异步唤醒 Electron `AXManualAccessibility`（2.5s 预算）；放行 `AXSheet` 内嵌 `openAndSavePanelService` 子树（节点可选字段 `hostedBy?: "open_save_panel"`）；采用 `AXUIElementCopyMultipleAttributeValues` 批量采样 |
| 动作通用参数 | 每次 `act()` 无条件 `defer { invalidate() }` | 新增可选 `keepSnapshot?: Bool`（供宿主 `batch` 中间步使用，保留 `elements` 并校验静态身份）。键盘动作支持 `foreground?: Bool` 与 `backgroundOnly?: Bool` |
| 新增原生动作 | 无 `drag`、`paste`；`click_at`/`press_key` 无 `durationMs`/`holdKey`；`select_text` 无 `selectionType` | 新增 `drag`、`paste`；`click_at` 支持 `button: "middle"`, `holdKey`, `durationMs`；`press_key` 支持 `durationMs` 与扩展键名；`type_text` / 单键 `press_key` 支持非 Web 窗口后台 `postToPid` 快径；`select_text` 支持 `selectionType: "text" \| "cursor_before" \| "cursor_after"`；`set_value` 支持 `confirm?: Bool` |
| 错误码枚举 (`errorSchema`) | `PERMISSION_REQUIRED \| TARGET_CHANGED \| STALE_SNAPSHOT \| UNSUPPORTED \| INVALID_INPUT \| NATIVE_ERROR` | 新增 **`USER_TAKEOVER`**；`delivery` 枚举允许 `'not_delivered' \| 'unknown' \| 'delivered_unverified'` |

---

## 2. 逐层、逐文件改动清单与精确签名

### 2.1 纯协议契约层：`src/runtime/protocol/computerHost.ts`（零 Electron 依赖）

1. 扩展 `ComputerTextSelection`：
   ```ts
   export type ComputerSelectionType = 'text' | 'cursor_before' | 'cursor_after'
   export type ComputerTextSelection =
     | { start: number; length: number }
     | { text: string; prefix?: string; suffix?: string; selectionType?: ComputerSelectionType }
   ```
2. 扩展 `ComputerOperation` 联合类型（新增 `launch`、`drag`、`paste`、`batch`，扩充现有操作可选字段）：
   ```ts
   export type ComputerBatchStep = Exclude<
     ComputerOperation,
     { operation: 'status' | 'list_apps' | 'bind' | 'launch' | 'release' | 'batch' }
   >

   // 新增分支：
   | { operation: 'list_apps'; includeLaunchable?: boolean }
   | { operation: 'bind'; app: string; windowId?: string; launchIfNeeded?: boolean }
   | { operation: 'launch'; app: string; windowId?: string; waitMs?: number; activate?: boolean }
   | { operation: 'set_value'; appId: string; ref: string; value: string; confirm?: boolean }
   | { operation: 'click_at'; appId: string; snapshotId: string; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number; holdKey?: string; durationMs?: number }
   | { operation: 'drag'; appId: string; snapshotId: string; fromX: number; fromY: number; toX: number; toY: number; durationMs?: number; holdKey?: string }
   | { operation: 'press_key'; appId: string; snapshotId: string; key: string; ref?: string; durationMs?: number; foreground?: boolean; backgroundOnly?: boolean }
   | { operation: 'type_text'; appId: string; snapshotId: string; text: string; ref?: string; foreground?: boolean; backgroundOnly?: boolean }
   | { operation: 'paste'; appId: string; snapshotId: string; text: string; ref?: string; format?: 'text' | 'md' | 'html' }
   | { operation: 'scroll'; appId: string; snapshotId: string; direction: 'up' | 'down' | 'left' | 'right'; amount?: number; pages?: number; ref?: string; x?: number; y?: number }
   | { operation: 'batch'; appId: string; windowId?: string; snapshotId?: string; steps: ComputerBatchStep[] }
   ```
3. `ComputerRequest` 增加可选 `turnId?: string`（对齐 `BrowserCaller`，驱动回合级接管封锁生命周期）。

### 2.2 工具入口层：`src/tools/ComputerTool/` 与 `src/tools/inputAliases.ts`

| 文件 | 具体改动 |
| :--- | :--- |
| `src/tools/ComputerTool/schema.ts` | 1. 按 `01` 规格升级 `computerInputUnion`；<br>2. 新增 `BATCH_MAX_STEPS = 8` 及 `validateComputerInput(raw)`（对齐 `BrowserTool/validate.ts`，输出定位到 `steps[i].<field>` 的可行动报错，校验 `pages` 与 `amount` 互斥、`batch` 内无嵌套且同一 `appId`）；<br>3. 用 `BrowserTool/schema.ts` 同款 `mergeField` 生成扁平 `computerApiInputSchema`（处理跨分支同名字段描述合并） |
| `src/tools/ComputerTool/ComputerTool.ts` | 1. `classifyRisk`：对 `launch` 判 `'normal'`（仍走首次会话应用审批卡片）；对 `drag`/`paste` 判 `'risky'`；对 `batch` 取 `steps` 的 `maxTier`；<br>2. `execute` 透传 `turnId: context.currentTurnId`；对 `launch` / `bind(launchIfNeeded:true)` 同样注入 `approveApp`；<br>3. `failed()` 注册 `USER_TAKEOVER -> 'precondition_failed'` 与批次中断结构化摘要；<br>4. `getToolUseSummary` 对 `batch` 返回 `` `${steps.length} steps` ``，绝不泄露输入文本内容 |
| `src/tools/ComputerTool/prompt.ts` | 按 `01` 第 4 节更新：增补 `batch`、`launch`、`drag`、`paste`、`scroll.pages`、`select_text.selectionType`、Electron `set_value` 优先建议及 `USER_TAKEOVER` 停手守则 |
| `src/tools/inputAliases.ts` | 在 `SPECS` 注册 `Computer: { ...COMPUTER_SPEC, nested: { key: 'steps', spec: COMPUTER_SPEC } }` |

### 2.3 桌面宿主协调层：`src/desktop/computer/`

| 文件 | 具体改动 |
| :--- | :--- |
| `src/desktop/computer/ownership.ts`（**新增**） | 纯状态机类 `ComputerOwnership`（零 Electron 依赖）：维护 `observeTurn(sessionId, turnId)`、`turnEnded(sessionId)`、`markTakenOver(sessionId)`、`releaseTakeover(sessionId)`、`assertAllowed(sessionId, revision)`，语义与 `src/desktop/browser/ownership.ts` 对齐 |
| `src/desktop/computer/nativeSchema.ts` | `protocolSchema` 升至 `'hanekawa-computer/5'`；`nodeSchema` 支持 `index.max(1499)`、`depth.max(36)`、`hostedBy: z.literal('open_save_panel').optional()`；`statusSchema` 增加 `postEvent`/`listenEvent`；`errorSchema`（`client.ts`）增加 `'USER_TAKEOVER'` 与 `'delivered_unverified'` |
| `src/desktop/computer/wait.ts` | 1. `checkCondition`：当 `condition.state === 'present'` 时允许在 `truncated: true` 样本中匹配已出现的目标节点（`state === 'absent'` 仍严格要求 `!truncated`）；<br>2. `stableObservation`：识别 `AXBusyIndicator`/`AXProgressIndicator`，存在活跃加载指示器时将收敛预算由 `1000ms` 动态延展至上限 `2500ms` |
| `src/desktop/computer/host.ts` | 1. 集成 `ComputerOwnership`，暴露 `turnEnded(sessionId: string): void`、`listActiveBindings(): WireComputerBindingInfo[]`、`releaseByUser(appId: string): Promise<void>`、`onStateChange(listener: () => void): () => void`（供聊天区状态胶囊订阅）；<br>2. 实现 `executeBatch()`：中间步骤向原生传 `keepSnapshot: true`，跳过中间 UI Settle，任一步报错立即停止并组装 `completedSteps`/`skippedSteps` 回执，仅末尾统一执行一次 `stableObservation` 并发布新快照；<br>3. 实现 `launch`：先调原生受控解析应用元数据 → 弹 `approveApp` 会话审批卡片 → 批准后调原生拉起并执行初始 `observe` |

### 2.4 原生 Swift 驱动层：`native/computer/` 与构建脚本

`scripts/copy-computer-assets.mjs` 编译参数列表同步加入新增的两个 Swift 源文件：

| 文件 | 具体改动 |
| :--- | :--- |
| `native/computer/ElementIdentity.swift` | 拆分 `structuralKey`（`[Role, Subrole, Identifier, DOMIdentifier]`，无 ID 按钮含 `Title`，不含 `AXValue`）与 `contentFingerprint`（含 `AXValue`）；`identify()` 按 `structuralKey` 匹配，使控件值变化渲染为 `~` 而非 `- / +` |
| `native/computer/Observation.swift` | 1. `observe()` 改为 `async throws`，首步调用 `ensureAccessibilityAwakeIfNeeded`（检测空壳窗口写 `AXManualAccessibility = true`，`50ms` 轮询最长 `2.5s`）；<br>2. 使用 `AXUIElementCopyMultipleAttributeValues` 单次批量取属性（实测 `4.02x` 提速）；<br>3. 深度上限 `36`、节点上限 `1500`、长列表容器（`AXTable`/`AXOutline`/`AXList`）概览软配额 `60` 行（指定 `rootRef` 时放开）；<br>4. 白名单桥接当前窗口 `AXSheet` 下的 `com.apple.appkit.xpc.openAndSavePanelService` 节点，其他外部 PID 仅跳过子树而不污染整窗 `truncated` |
| `native/computer/KeyboardInput.swift` | 1. 支持 `CGEventSource(stateID: .privateState)` + `agentEventNonce` 标记；<br>2. 扩展 `parseKey` 支持 `F1..F20`、`KP_0..KP_9`、X11 键名别名及 `durationMs` 按住时长；<br>3. 实现后台 `postToPid` 资格判定（非 `AXWebArea` 窗口 + `CFEqual(appFocusedWindow, selectedWindow)` + `CFEqual(appFocusedElement, target)`），每对事件间隔 `20ms` |
| `native/computer/TakeoverMonitor.swift`（**新增**） | 1. `InputHoldLedger` 追踪按下的鼠标键与修饰键，注册 `SIGTERM` `DispatchSource` 同步释放兜底；<br>2. `TakeoverMonitor`：封装 `.listenOnly` `CGEvent.tapCreate`（无 `listenEvent` 权限时自动降级 `NSEvent` 全局监听 + `NSWorkspace` 激活监听），按 Tier 1/2 vs Tier 3 分级规则原子触发 `USER_TAKEOVER` |
| `native/computer/PasteboardGuard.swift`（**新增**） | 实现 `pasteWithRestore`：保存 `NSPasteboard.general` 全量 `NSPasteboardItem` 多 UTI 快照 → 写 `text`/`md`/`html` + `TransientType` → 记录 `writtenChangeCount` → 前台触发 `Cmd+V` → `120ms` 后仅当 `changeCount == writtenChangeCount` 时恢复原剪贴板，并在 `--self-test` 中用 `NSPasteboard.withUniqueName()` 执行无副作用自检 |
| `native/computer/ComputerBridge.swift` | 升至 `hanekawa-computer/5`；接入 `launch`、`drag`、`paste`、`click_at(middle/holdKey/durationMs)`、`scroll(pages)`、`keepSnapshot` 批次模式与 `TakeoverMonitor` |

### 2.5 桌面 Shell 与渲染层：受控应用状态胶囊 + 权限引导卡片

严格对齐现有 `#merge-bar` 与 `settings.ts` 权限页架构：

| 文件 | 具体改动 |
| :--- | :--- |
| `src/desktop/shellProtocol.ts` | 1. 新增 DTO：<br>`export interface WireComputerBinding { appId: string; lane: string; appName: string; bundleId: string; takenOver?: boolean; active?: boolean }`<br>`export interface WireMacOSPermissions { accessibility: boolean; screenRecording: boolean; listenEvent: boolean }`<br>2. `ShellCommand` 新增：`{ type: 'computer-release'; id: string; appId: string }`、`{ type: 'computer-open-permission'; id: string; target: 'accessibility' \| 'screenRecording' \| 'inputMonitoring'; prompt?: boolean }`、`{ type: 'computer-permissions'; id: string }`；<br>3. `ShellEvent` 新增：`{ type: 'computer-state'; bindings: WireComputerBinding[] }` |
| `src/desktop/main.ts` & `src/desktop/shellHost.ts` | 1. `main.ts` `turn-end` 监听器增调 `computerHost.turnEnded(session.id)`；<br>2. `computerHost.onStateChange` 通过 `shellHost` 广播 `computer-state`；<br>3. 处理 `computer-open-permission`：当 `target === 'accessibility' && prompt` 时调用 `systemPreferences.isTrustedAccessibilityClient(true)` 使应用出现在系统列表中，再调 `shell.openExternal('x-apple.systempreferences:...')`（不轮询弹窗） |
| `src/desktop/renderer/model/computerBar.ts`（**新增**） & `dom/computerBarView.ts`（**新增**） | 纯模型 `computerBarView(lane, bindings, pending)` 计算当前会话受控应用胶囊状态（显示「正在控制：访达」或「已暂停控制（用户接管）」及一键「释放控制」按钮），挂载于 `index.html` `#merge-bar` 上方邻位 `#computer-bar`，失败走 `app.ts` `reportError` |
| `src/desktop/renderer/model/settings.ts` | 在 `permissionCards()`（`macOS` 平台且 `personal` 作用域下）顶部渲染「macOS 桌面控制权限」只读状态卡片：实时显示「辅助功能」「屏幕录制」「输入监控（可选，用于物理接管检测）」布尔徽标、「授权 / 打开系统设置」按钮，以及覆盖升级后签名变更（`ready: false`）时「在系统设置中先 `−` 移除再 `+` 重新添加」的一句话排障提示 |

---

## 3. 验收回归用例清单（不得破坏现有 272 项测试）

| 测试文件 | 新增必测回归用例 |
| :--- | :--- |
| `test/computerTool.test.ts` | 1. `batch` 静态校验（`1..8` 步、禁嵌套、禁跨 `appId`、`pages` 与 `amount` 互斥）与 `maxTier` 风险聚合（纯语义 `normal` vs 含物理输入 `risky`）；<br>2. `inputAliases` 对 `element_index`、`get_app_state`、`perform_secondary_action`、`from_x/to_x`、`duration_ms` 的归一化；<br>3. `USER_TAKEOVER` 错误翻译为 `precondition_failed`、`retry: 'unsafe'` 且指示停止本回合调用 |
| `test/computerHost.test.ts` | 1. `batch` 4 步同快照连续点击仅末尾触发 1 次 `stableObservation`；第 3 步失败立即中止第 4 步并返回 `completedSteps: 2, skippedSteps: 1, delivery: 'delivered_unverified'`；<br>2. `ComputerOwnership`：同 `turnId` 触发 `USER_TAKEOVER` 后后续调用瞬时拒绝，新 `turnId` 或 `turnEnded` 自动解封；<br>3. `launch` 先经 `approveApp` 审批再拉起进程，拒绝含参数或非标准目录路径 |
| `test/computerObservation.test.ts` & `test/computerWait.test.ts` | 1. 控件 `AXValue` 改变但 `structuralKey` 不变时输出 `~` 修改行而非 `- / +`；<br>2. `wait_for` 在 `truncated: true` 树上命中浅层 `state: 'present'` 返回 `'matched'`，而 `state: 'absent'` 仍返回 `'unsupported'`；<br>3. `open_save_panel` 桥接节点不触发整窗截断失效 |
| `native/computer` `--self-test` | 1. `NSPasteboard.withUniqueName()` 并发写入 `changeCount` 恢复与跳过恢复双向断言；<br>2. `InputHoldLedger` 逆序清空测试；<br>3. `select_text` `cursor_before` / `cursor_after` UTF-16 边界自检 |
| 隔离真窗集成脚本 | 1. `npm run test:computer:native`：覆盖 `batch`、`drag`、`paste`、`NSOpenPanel` sheet 遍历；<br>2. `scripts/test-computer-electron.mjs`（新增，仅在非沙箱手动验收运行）：冷启动 Electron 测试窗 → `AXManualAccessibility` 唤醒 → 后台 `click`/`set_value`/`select_text` 零抢焦点闭环 |
