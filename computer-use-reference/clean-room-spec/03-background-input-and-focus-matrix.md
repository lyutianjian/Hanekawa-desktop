# 03 — 后台无感输入与双应用并发隔离实测矩阵

实测环境：macOS 27.2.1（Build `26B131`, Apple Silicon `arm64`）、Node.js `24.22.1`、Electron `45.2.1`（Chromium `156`）。
实验方法：启动自建隔离前台应用 `AppA`（`.regular`，处于前台活跃态并以 30ms 周期持续接收带标记模拟输入流 `F0 F1 ...`），同时在**不调用 `activate`、不调用 `AXRaise`** 的前提下，向后台非活跃隔离窗口 `AppB`（原生 AppKit `.regular` 双窗口：未遮挡窗口 `B1` + 完全被 `AppA` 遮挡窗口 `B2`）与 `AppC`（隔离 Electron `BrowserWindow`，`showInactive()`，`isFocused == false`）执行各项公开 API 操作。

---

## 1. AppKit 与 Electron 非活跃窗口全动作实测总表

所有测试项中，前台应用 `AppA` 的失焦次数（`fgDeactivationsDelta`）均为 **`0`**，向 `AppA` 漏入的后台标记事件（`fgLeakedBgEventsDelta`）均为 **`0`**，`AppA` 文本流正则校验 `^(F\d+ )+$` 100% 完整无串扰，系统鼠标指针位移（`cursorMoved`）均为 **`false`**。

| 动作类别 | 公开 API 调用路径 | AppKit 后台命中率 | Electron 后台命中率 | 触发 `isActive` / 抢焦点 | 系统指针移动 / 前台漏字符 | 实测耗时与关键行为细节 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **语义点击 (`AXPress`)** | `AXUIElementPerformAction(el, kAXPressAction)` | **10 / 10** (100%) | **8 / 8** (100%，含按钮 5/5、复选框 1/1、`<iframe>` 内按钮 2/2) | 否 (`0`) | 否 / `0` | AppKit `~102ms/次`，Electron `~16ms/次`；被完全遮挡窗口 `B2` 同样 100% 命中 |
| **语义辅助动作 (`perform_action`)** | `AXUIElementPerformAction(el, "AXIncrement")` 等 | **5 / 5** (100%) | 视元素暴露动作（见注 1） | 否 (`0`) | 否 / `0` | `NSStepper` 等暴露的语义动作 100% 后台生效；但弹出模态 `NSMenu`（`AXShowMenu`）会进入菜单追踪循环，不适合静默后台 |
| **语义设值 (`AXValue`)** | `AXUIElementSetAttributeValue(el, kAXValueAttribute, val)` | **2 / 2** (100%) | **3 / 3** (100%，`<input>`、`<textarea>`、`contenteditable`) | 否 (`0`) | 否 / `0` | **重要差异**：<br>• Electron `<input>` 同时触发 DOM `input` 与 `change` 事件，`<textarea>` 触发 `input` 事件（React/Vue 受控组件直接更新），`contenteditable` 改写文本但 `input` 事件计数为 `0`；<br>• AppKit `NSTextView` 触发 `didChangeNotification`，但 `NSTextField` 仅改 `stringValue` **不触发** `controlTextDidChange`（需配合 `AXConfirm`） |
| **窗口内焦点切换 (`AXFocused`)** | `AXUIElementSetAttributeValue(el, kAXFocusedAttribute, true)` | **2 / 2** (100%) | **3 / 3** (100%) | 否 (`0`) | 否 / `0` | 成功在后台切换 AppKit `window.firstResponder` 与 Electron `document.activeElement`。<br>**核心陷阱**：Electron 非活跃时 `el.AXFocused == true`，但 `appRoot.kAXFocusedUIElement` 返回 **`nil`**！AppKit 仅当目标窗口为该进程自身的顶层窗口（`appFocusedWindow`）时 `appRoot.kAXFocusedUIElement` 才指向该控件 |
| **文本选区设置 (`AXSelectedTextRange`)** | `AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute, cfRange)` | **1 / 1** (100%) | **1 / 1** (100%) | 否 (`0`) | 否 / `0` | 精确设置 UTF-16 选区（实测 `[6, 5]` 与 `[6, 4]`），不改变剪贴板与前台焦点 |
| **定向 Unicode 文本输入 (`postToPid`)** | `CGEventSource(.privateState)` + `keyboardSetUnicodeString` + `postToPid(pid)` | **1 / 1** (100%，5ms 与 25ms 间隔均完整命中 `"后台 English 😀 é\nLine2"`) | **0 / 1** (0%，`keyEventsCount == 0`) | 否 (`0`) | 否 / `0` | **核心分水岭**：<br>1. AppKit 非活跃进程收到 `postToPid` 键盘事件时，仅将其投递给该进程内部排最前的窗口（`kAXFocusedWindowAttribute`），若目标为该进程第 2 个背景窗口 `B2` 则落入 `B1`；<br>2. Electron/Chromium 的 `RenderWidgetHostViewCocoa` 在 `!window.isKeyWindow` 时直接丢弃原始键盘 `NSEvent`，DOM 收到 `0` 个 `keydown` |
| **定向菜单快捷键 (`Cmd+A` via `postToPid`)** | `CGEvent(virtualKey: 0, flags: .maskCommand).postToPid(pid)` | **0 / 1** (0%) | **0 / 1** (0%) | 否 (`0`) | 否 / `0` | 非活跃状态下 `NSApp.keyWindow == nil`，AppKit 菜单栏 `performKeyEquivalent:` 查找 nil-targeted 响应链（`Select All`）失败 |
| **剪贴板安全粘贴 (`paste`)** | `NSPasteboard.changeCount` 守卫 + `postToPid(Cmd+V)` / `AXPress(Paste 菜单项)` | **0 / 1** (`Cmd+V`) / **0 / 1** (`AXPress` nil-target 菜单项) | **1 / 1** (显式绑定 `click` 回调的自定义菜单项命中；标准编辑角色依赖 `keyWindow` 仍受限) | 否 (`0`) | 否 / `0` | 剪贴板 `changeCount` 并发保护 100% 验证通过（无并发复制时完整恢复多 UTI 快照；并发复制使 `changeCount` 递增时自动跳过恢复保留用户新内容）。但因非活跃通用应用 `Cmd+V` 响应链断开，**通用 `paste` 必须归入前台执行或改走 `set_value`** |
| **定向鼠标点击 (`postToPid` Mouse Click)** | `CGEvent(mouseType: .leftMouseDown/.Up).postToPid(pid)`（含显式写 `mouseEventWindowUnderMousePointer` = `windowNumber`） | **0 / 5** (未遮挡 `0/5`，遮挡 `0/3`) | **0 / 1** (`downs: 0`) | 否 (`0`) | 否 / `0` | **底层根因已证实**：子探针拦截 `NSEvent` 显示，经公开 `postToPid` 注入的鼠标事件到达目标进程时 `ev.windowNumber == 0` 且 `ev.window == nil`（`NSEvent` 窗口绑定依赖 WindowServer 私有路由字段而非公开 `CGEventField` 91/92），`-[NSApplication sendEvent:]` 无法命中任何视图（即使 `acceptsFirstMouse == true` 亦为 `0`） |
| **定向鼠标拖拽 (`postToPid` Drag)** | `leftMouseDown` → 8 步 `leftMouseDragged` → `leftMouseUp` via `postToPid` | **0 / 1** (`StandardView` 与 `FirstMouseView` 均为 `0`) | **0 / 1** (`moves: 0`) | 否 (`0`) | 否 / `0` | 同上，`ev.window == nil` 导致拖拽序列无法进入目标 `NSView` / Chromium 渲染层 |
| **定向滚轮滚动 (`postToPid` Scroll)** | `CGEvent(scrollWheelEvent2Source: .pixel).postToPid(pid)` | **0 / 1** (未遮挡 `0/1`，遮挡 `0/1`) | **0 / 1** (`scrollTop: 0 -> 0`) | 否 (`0`) | 否 / `0` | `scrollWheel` 事件同样因 `ev.window == nil` 被丢弃；注：AppKit `NSScrollView` 暴露可写 `AXScrollBar`（`AXValue` `0.0..1.0`）可在后台语义滚动，而 Chromium 默认隐藏滚动条（`scrollBars: []`），元素仅暴露 `AXScrollToVisible` |

---

## 2. 关键底层机理结论（消除错误假设）

### 2.1 为什么此前 `DirectedInputProbe.swift` 误以为 `postToPid` 鼠标/滚轮与单窗键盘无条件可用？
1. **无窗口本地监听器假象**：`DirectedInputProbe.swift` 的 `receive` 模式运行在无窗口进程中，用 `NSEvent.addLocalMonitorForEvents` 统计到达进程事件队列的 `NSEvent` 数并直接 `return nil` 吞掉事件。`postToPid` 确实能把 `mouseDown`/`scrollWheel` 送到目标进程的 Mach 端口队列（因此 monitor 计数为 `1`），但它们携带的 **`NSEvent.window` 为 `nil`（`windowNumber == 0`）**，一旦进入真实 `NSApplication.sendEvent:` 分发即被丢弃，无法点击任何真实控件！
2. **启动激活假象**：`DirectedInputProbe.swift` 的 `receive-keyboard` 模式在无其他活跃测试应用压制时刚拉起即处于 `app.isActive == true`（导致 `scripts/test-computer-directed-input.mjs --keyboard-window` 第 65 行 `assert.equal(active, false)` 实测失败）。本轮引入真实前台活跃窗口 `AppA` 后才测出上述真实边界。

### 2.2 焦点校验属性的跨框架不对称性
在 `ComputerBridge.swift` 中校验后台目标控件是否已获焦点时，**绝不能只查 `appRoot.kAXFocusedUIElementAttribute`**：
- **AppKit 非活跃应用**：若目标窗口是该进程自身的 `kAXFocusedWindowAttribute`，则 `appRoot.kAXFocusedUIElement` **非空**且等于该窗口的 `firstResponder`，同时控件自身 `kAXFocusedAttribute == true`；若目标窗口是该进程的第 2 个非顶层窗口（如 `B2`），`postToPid` 键盘事件只会落入 `B1`，绝不能向 `B2` 发后台键盘事件！
- **Electron 非活跃应用**：即使 `AXFocused = true` 已成功切换 `document.activeElement` 且控件自身 `kAXFocusedAttribute == true`，只要窗口未获系统焦点，`appRoot.kAXFocusedUIElementAttribute` 恒返回 **`nil`**，且 Chromium 拒绝消费后台 `postToPid` 键盘事件。

---

## 3. 生产驱动执行分级规范（Background vs Foreground Tiering）

基于实测证据，将 `hanekawa-computer/5` 所有动作严格划分为三级执行策略，**严禁静默降级抢焦点**（需要前台的动作风险等级固定为 `risky`，受当前会话 `PermissionGate` 管控）：

### Tier 1：纯后台无感执行（默认路径，零激活、零移鼠、风险等级 `normal`）
满足条件即 100% 走后台，永不调用 `activate()` 或 `AXRaise`：
1. **`click`**：目标元素暴露 `AXPress`（覆盖 AppKit 与 Electron 按钮、链接、复选框、菜单项、`<iframe>` 控件）。
2. **`perform_action`**：目标元素暴露非菜单阻塞型语义动作（`AXIncrement`、`AXDecrement`、`AXConfirm`、`AXCancel`、`AXScrollToVisible` 等）。
3. **`set_value`**：目标元素暴露可写 `AXValue`（覆盖 AppKit 文本框与 Electron `<input>`/`<textarea>`/`contenteditable`；对 Electron 常规表单输入应提示模型**优先用 `set_value` 替代 `type_text`**，既快又无感且触发 React `input`/`change` 事件！）。
4. **`focus`**：目标元素暴露可写 `AXFocused`。
5. **`select_text`**：目标元素暴露可写 `AXSelectedTextRange` 与字符串 `AXValue`。
6. **语义滚动（`scroll` 的无感快径）**：当 `scroll` 指定了 `ref` 且目标 `AXScrollArea` 下存在可写垂直/水平 `AXScrollBar`（AppKit 原生表格/文本区）时，直接按比例读写 `AXScrollBar` 的 `AXValue`（`0.0..1.0`）完成后台无感滚动；Electron 列表若需将某已知子项滚入视口，优先对该子项调用 `perform_action(ref, "AXScrollToVisible")`。

### Tier 2：受限后台直投（满足焦点前置不变量时免激活，否则显式回退/报错，风险等级 `risky`）
仅限 **`type_text`** 与**不含菜单加速修饰键（无 `cmd`/`ctrl`/`alt`）的单键 `press_key`**（如 `Return`、`Tab`、`Escape`、`Backspace`、方向键）：
- **允许后台 `postToPid` 直投的充要条件**（四项缺一不可）：
  1. 调用方未显式传 `foreground: true`；
  2. 目标进程**非 Chromium/Electron 懒加载 Web 窗口**（即窗口子树不含 `AXWebArea`，因为实测 Chromium `RenderWidgetHostViewCocoa` 在非 key 窗口下丢弃 `postToPid` 键盘事件 `0/1`）；
  3. `appRoot.kAXFocusedWindowAttribute` 非空且 `CFEqual(appFocusedWindow, selectedWindow)`（确保多窗口应用不会把按键投进另一扇背景窗口）；
  4. `appRoot.kAXFocusedUIElementAttribute` 非空、无密码框祖先，且（若传入 `ref`）`CFEqual(appFocusedElement, targetElement)`。
- **执行方式**：使用 `CGEventSource(stateID: .privateState)`，携带本次 helper 实例的 `eventSourceUserData` 标记，按扩展字素簇配对发送 `postToPid(pid)`，每对事件间隔 `20ms` 并在每对前复验上述 4 条不变量。
- **不满足条件时的行为**：
  - 若是 Electron `AXWebArea` 窗口或非 `appFocusedWindow` 多窗口：若调用在普通物理输入授权下（默认 `foreground` 允许激活），自动切换至 Tier 3 前台激活路径；若调用方显式要求仅后台（`backgroundOnly: true`），立即返回 `UNSUPPORTED`（`delivery: 'not_delivered'`），提示模型改用 `set_value` 或允许前台输入。

### Tier 3：显式前台执行（必须 `activate` + `AXRaise` + 校验 `frontmostApplication`，风险等级 `risky`）
以下操作在公开 macOS API 下**无法可靠在非活跃窗口执行**，必须将目标应用与选中窗口提到前台，并在整个事件序列期间开启 `USER_TAKEOVER` 监听与前台焦点守卫：
1. **`click_at`**（所有窗口局部坐标点击，含左/右/中键、双击/三击、`holdKey`、`durationMs`）；
2. **`drag`**（窗口内点到点平滑拖拽）；
3. **`scroll`**（无语义滚动条可用时的物理像素滚轮事件，含 Electron 列表坐标滚动）；
4. **含 `cmd`/`ctrl`/`alt` 修饰键的 `press_key`**（如 `cmd+a`、`cmd+s`、`cmd+z`）及 Electron 窗口内的键盘输入；
5. **`paste`**（写系统剪贴板 → 前台 `Cmd+V` → `120ms` 后校验 `changeCount` 恢复原剪贴板）。
