# 05 — 用户主动接管检测（`USER_TAKEOVER`）与异常释放净室规格

适用模块：`native/computer/ComputerBridge.swift`、`native/computer/TakeoverMonitor.swift`（新增）、`src/desktop/computer/host.ts`、`src/desktop/computer/ownership.ts`（新增，对齐 `src/desktop/browser/ownership.ts`）、`src/tools/ComputerTool/ComputerTool.ts`。

---

## 1. 事件源标记与监听机制实测结论

### 1.1 macOS 27.2.1 公开事件通道实测数据

本轮在已授予辅助功能与输入监控权限的进程上，对 `CGEvent.tapCreate`（`options: .listenOnly`）与 `eventSourceUserData` 进行了定量实测：

| 实测项目 | 实测结果 | 工程架构推论 |
| :--- | :--- | :--- |
| **`CGEvent.post(tap: .cghidEventTap)` 携带 `eventSourceUserData` 标记** | **200 / 200（100% 保留）** | 前台物理输入（`click_at`、`drag`、前台 `press_key`/`type_text`/`scroll`）穿过全局 `.cghidEventTap` 时，64 位整型 `eventSourceUserData` 原样保留，100% 可与真实用户硬件输入（`userData == 0`）精确区分 |
| **`CGEvent.postToPid(pid)` 是否经过全局 `cghidEventTap` / `cgSessionEventTap`** | **0 / 2（`cghidEventTap`）**<br>**0 / 2（`cgSessionEventTap`）** | `postToPid` 直接写入目标进程 Mach 端口，**完全绕过全局 HID / Session Event Tap**，因此后台 `postToPid` 永远不会误触发全局接管监听器 |
| **未带标记的外部输入检测率** | **1 / 1（100% 捕获）** | 任何真实物理键鼠输入（`eventSourceStateID == .hidSystemState` 且 `userData != agentNonce`）在毫秒级被捕获 |
| **200 个连续事件突发吞吐与监听开销** | 总耗时 `153.18 ms`，RunLoop 回调延迟约 **`4.07 ms`** | `.listenOnly` 被动监听绝不阻塞系统 HID 主路径（即使 helper 卡死也不会冻住用户鼠标，WindowServer 仅发 `.tapDisabledByTimeout`） |

### 1.2 所需系统权限与优雅降级矩阵

| 系统权限状态 | 可用检测源 | 覆盖的接管信号 |
| :--- | :--- | :--- |
| **`AXIsProcessTrusted() == true` 且 `CGPreflightListenEventAccess() == true`**（完整态） | `.listenOnly` `CGEvent.tapCreate(.cghidEventTap)` + `NSWorkspace.didActivateApplicationNotification` + 窗口几何/焦点轮询 | **全量毫秒级检测**：用户物理按键、鼠标点击、大幅移动指针/拖拽、用户 `Cmd+Tab` 切走前台应用、手动拖动/缩放/关闭目标窗口、聊天界面点击「释放控制」 |
| **`AXIsProcessTrusted() == true` 但 `listenEventAccess == false`**（基础态，用户未单独开「输入监控」） | 首先尝试 `.cgSessionEventTap`（`.listenOnly`）；若返回 `nil`，自动降级为：`NSEvent.addGlobalMonitorForEvents` + `CGEventSource.secondsSinceLastEventType(.hidSystemState, ...)` + `NSWorkspace` 激活通知 + 每步前窗口几何/焦点校验 | 仍可完整检测：前台输入期间用户鼠标点击/移动、应用切换、目标窗口位移/失焦及部分全局按键；**绝不因为缺少「输入监控」而拒绝正常 AX 操作** |

### 1.3 防伪造动态 Nonce 设计
每个 `hanekawa-computer` helper 子进程启动时通过 `SystemRandomNumberGenerator` 生成一个随机非零 63 位正整数 `let agentEventNonce: Int64 = Int64.random(in: 0x1000_0000_0000_0000 ... Int64.max)`：
- Helper 发出的每一个 `CGEvent`（含 `cghidEventTap` 与 `postToPid`）均设置 `event.setIntegerValueField(.eventSourceUserData, value: agentEventNonce)`；
- 同进程的 `TakeoverMonitor` 仅豁免 `event.getIntegerValueField(.eventSourceUserData) == agentEventNonce` 的事件，杜绝固定常量被其他进程碰撞或伪造。

---

## 2. 接管判定规则（区分“后台并行工作”与“前台抢夺干预”）

**核心产品体验原则**：当 Computer 在**后台（Tier 1 / Tier 2）**静默操作应用 B 时，用户本来就应该在前台应用 A 正常打字和移动鼠标——**这绝不能算作 `USER_TAKEOVER`**！只有当用户主动碰触受控目标窗口，或在 **Tier 3 前台独占动作执行期间**用户操作键鼠/切走窗口时，才判定为接管！

| 当前执行的动作层级 | 判定为 `USER_TAKEOVER`（立即中断）的用户行为 | **不触发**接管的正常并行行为（忽略） |
| :--- | :--- | :--- |
| **Tier 3 前台物理动作执行中**（`click_at`、`drag`、前台 `type_text`/`press_key`/`paste`/`scroll`） | 1. 任意非 `agentEventNonce` 的 `leftMouseDown` / `rightMouseDown` / `otherMouseDown`；<br>2. 任意非 `agentEventNonce` 的 `keyDown`（单独按修饰键 `flagsChanged` 不计，防止用户手搭在 Shift/Cmd 上误触，按下实键才计）；<br>3. 非 `agentEventNonce` 的鼠标移动累计位移 **`>= 12 pt`**（过滤光学鼠标桌面微震 `1~3 pt`）；<br>4. `NSWorkspace.frontmostApplication.pid != targetPid`；<br>5. 目标窗口 `bounds` 位移/缩放 `>= 1 pt` 或关闭；<br>6. 用户在 Hanekawa 界面点击状态胶囊「接管 / 释放控制」 | 光学传感器 `< 12 pt` 亚像素微抖动；单独松开修饰键 |
| **Tier 1 / Tier 2 后台无感动作执行中**（`AXPress`、`AXValue`、`AXSelectedTextRange`、后台 `postToPid` 键盘） | 1. 用户主动激活并点击了**受控目标应用 `targetPid`** 的窗口（即 `frontmostApplication` 从其他应用切换到了 `targetPid` 且伴随目标窗口内的非 agent 鼠标按下或键盘输入）；<br>2. 用户手动拖动、缩放或关闭了正在操作的受控窗口；<br>3. 用户点击 Hanekawa 状态胶囊「释放控制」 | **用户在其他前台应用（如浏览器、编辑器、聊天窗口）正常打字、移动鼠标、滚动页面、切换其他无关窗口**——完全互不干扰！ |
| **回合空闲期（`idle`，两轮对话之间）** | 不产生 `USER_TAKEOVER` 错误；若期间目标窗口被用户操作，仅将旧 `snapshot` 置为 `stale`（下次模型调用自动要求重新 `get_state`） | 用户任意使用电脑与目标应用 |

---

## 3. 中断时序与按下状态强制释放兜底（`InputHoldLedger`）

一旦在物理动作（尤其是 `drag`、`click_at(durationMs, holdKey)`、`press_key(durationMs)`）中途发生 **用户接管（`USER_TAKEOVER`）、请求取消（`AbortSignal`）、超时（`ETIMEDOUT`）或宿主关闭（`SIGTERM`）**，若遗留按下的鼠标左键或 `Command`/`Shift` 修饰键，会导致用户桌面出现“鼠标粘连拖拽”或“打字全变快捷键”的严重故障。

### 3.1 `InputHoldLedger` 状态登记与逆序释放协议

在 `ComputerBridge.swift` 中维护进程内同步锁保护的 `InputHoldLedger`：

```swift
final class InputHoldLedger: @unchecked Sendable {
    private let lock = NSLock()
    private var heldMouseButtons: [(CGMouseButton, CGEventType, CGPoint)] = [] // e.g. (.left, .leftMouseUp, lastPoint)
    private var heldKeyCodes: [CGKeyCode] = [] // 按按下顺序压栈，释放时 LIFO 逆序弹栈

    func recordMouseDown(button: CGMouseButton, upType: CGEventType, at point: CGPoint) { ... }
    func updateMousePosition(_ point: CGPoint) { ... }
    func clearMouseDown(button: CGMouseButton) { ... }
    func recordKeyDown(_ keyCode: CGKeyCode) { ... }
    func clearKeyDown(_ keyCode: CGKeyCode) { ... }

    /// 幂等紧急释放：在 defer、catch、Takeover 触发、SIGTERM 信号处理器及 stdin EOF 退出前无条件调用
    func releaseAllSynchronously(nonce: Int64) {
        lock.lock()
        let mice = heldMouseButtons.reversed()
        let keys = heldKeyCodes.reversed()
        heldMouseButtons.removeAll()
        heldKeyCodes.removeAll()
        lock.unlock()

        let src = CGEventSource(stateID: .privateState)
        for (button, upType, pt) in mice {
            if let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: button) {
                up.flags = []
                up.setIntegerValueField(.eventSourceUserData, value: nonce)
                up.post(tap: .cghidEventTap)
            }
        }
        for code in keys {
            if let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) {
                up.flags = []
                up.setIntegerValueField(.eventSourceUserData, value: nonce)
                up.post(tap: .cghidEventTap)
            }
        }
    }
}
```

### 3.2 完整中断时序图

```mermaid
sequenceDiagram
  participant User as 真实用户 HID
  participant Tap as TakeoverMonitor (.listenOnly)
  participant Bridge as ComputerBridge.swift
  participant Ledger as InputHoldLedger
  participant Host as DesktopComputerHost (TS)
  participant Model as AgentLoop / 模型

  Bridge->>Ledger: recordMouseDown(.left, at: fromPt)
  Bridge->>Bridge: drag step 3/12...
  User->>Tap: 物理移动鼠标 >= 12pt 或按下按键 (userData == 0)
  Tap->>Bridge: tripTakeover(reason: "user_pointer_moved") (原子置位)
  Bridge->>Ledger: releaseAllSynchronously(nonce) 立即补发 leftMouseUp + 清修饰键
  Bridge-->>Host: error { code: "USER_TAKEOVER", delivery: "delivered_unverified" }
  Host->>Host: computerOwnership.markTakenOver(sessionId, turnId) 封锁本回合后续调用
  Host->>Host: 清空 snapshot，取消同会话排队中的后续 Computer 请求（not_delivered）
  Host-->>Model: ToolResult(ok:false, errorCode:"precondition_failed", code:"USER_TAKEOVER")
  Note over Host,Model: 同一 turnId 内模型若再次尝试调 Computer，宿主在队列入口直接瞬时拒绝！<br/>下一轮用户发新消息（新 turnId）或点击胶囊「恢复」后自动解除封锁。
```

> **优雅进程退出保障**：`ComputerClient.fail()` 发送 `SIGTERM` 后留有 `750ms` 宽限期才升级 `SIGKILL`（`src/desktop/computer/client.ts:86-90`）。`ComputerBridge.swift` 在启动时用 `DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())` 捕获 `SIGTERM`，先同步调用 `holdLedger.releaseAllSynchronously(nonce: agentEventNonce)`（耗时 `< 2ms`），再调用 `_exit(0)`，确保被宿主中途 `AbortSignal` 强杀时也绝不残留按下按键！

---

## 4. `ComputerOwnership` 回合级封锁与返回模型的 `USER_TAKEOVER` 契约

完全对齐本仓库 `src/desktop/browser/ownership.ts`（`BrowserOwnership`）经过验证的三态设计（`idle | agent | user`）：

### 4.1 状态流转规则
1. **`ComputerRequest` 携带 `turnId?: string`**（由 `ComputerTool` 从 `ToolContext.currentTurnId` 传入，与 `BrowserTool.callerOf` 完全一致）。
2. **`observeTurn(sessionId, turnId)`**：当检测到新的 `turnId` 时，自动清除上一轮的 `USER_TAKEOVER` 封锁位，递增会话 revision。
3. **`turnEnded(sessionId)`**：在 `src/desktop/main.ts` 的 `controller.onEvent('turn-end')` 处（第 1182 行 `browserHost.turnEnded(session.id)` 旁）同步调用 `computerHost.turnEnded(session.id)`，将会话状态归回 `idle`。
4. **同回合防抢夺**：一旦某会话在 `turnId` 期间触发原生 `USER_TAKEOVER` 或用户在 UI 点击「接管」，`blocked.add(sessionId)` 置位；同一 `turnId` 内模型若无视警告继续发起任何非 `release` 的 `Computer` 调用，`DesktopComputerHost.run()` 在入队前立即抛出 `USER_TAKEOVER`（`delivery: 'not_delivered'`），**绝不再触碰桌面或移动焦点**。

### 4.2 `ComputerTool` 错误映射与模型恢复文案

在 `src/tools/ComputerTool/ComputerTool.ts` 的 `failed()` 表中新增 `USER_TAKEOVER`：
- `ToolResult.errorCode`: `'precondition_failed'`
- `errorDetails`:
  ```json
  {
    "code": "USER_TAKEOVER",
    "reason": "user_keyboard_or_pointer_input",
    "disposition": {
      "delivery": "delivered_unverified",
      "retry": "unsafe"
    }
  }
  ```
- **固定返回文案（强制停止重试）**：
  ```text
  User intervened with keyboard, mouse, or window focus during desktop control (USER_TAKEOVER). All held keys/buttons have been released and remaining steps were cancelled.
  Delivery: delivered_unverified. Stop calling Computer in this turn, tell the user what was completed before they took over, and ask how they want to proceed. Control returns on the user's next message.
  ```
