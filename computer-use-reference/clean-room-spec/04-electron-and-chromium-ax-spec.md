# 04 — Electron / Chromium 应用无障碍唤醒与兼容净室规格

实测对象：本仓库运行时 `Electron 45.2.1`（Chromium `156`, `arm64`, macOS `27.2.1`），隔离测试窗口（`sandbox: true, contextIsolation: true, nodeIntegration: false`，`showInactive()` 后台展示，零命令行启动标志注入）。

---

## 1. 唤醒前后实测对比数据（`AXManualAccessibility` vs `AXEnhancedUserInterface`）

Electron / Chromium 默认关闭渲染进程 AX 树构建以节省内存与排版开销（`app.isAccessibilitySupportEnabled() == false`）。本轮在两个全新隔离 Electron 进程上分别实测了未唤醒原始状态、`AXManualAccessibility = kCFBooleanTrue` 与 `AXEnhancedUserInterface = kCFBooleanTrue`：

| 观测维度 | 未唤醒原始状态 (`beforeWakeup`) | 设置 `AXManualAccessibility = true` | 设置 `AXEnhancedUserInterface = true` |
| :--- | :--- | :--- | :--- |
| **`AXUIElementCopyAttributeNames(appRoot)` 是否列出** | 列出 (`true`) | 列出 (`true`) | 列出 (`true`) |
| **`AXUIElementSetAttributeValue` 返回码 (`AXError`)** | — | **`0` (`.success`)** | **`-25208` (`kAXErrorUnexpected`)**（虽报错误码但实际仍触发了内部开启） |
| **Electron 主进程 `app.isAccessibilitySupportEnabled()`** | `false` | **`true`** | **`true`** |
| **唤醒后读回 `AXManualAccessibility`** | `false` | **`false`**（Chromium 将其实现为只写触发器，读回恒为 `false`！） | `false` |
| **唤醒后读回 `AXEnhancedUserInterface`** | `false` | **`false`**（不污染系统屏幕阅读器标志） | **`true`**（永久置位） |
| **窗口 AX 节点总数 (`nodeCount`)** | **`12`**（仅 `AXWindow:1`、红黄绿 `AXButton:3`、空壳 `AXGroup:8`） | **`192`**（完整暴露全部 DOM 与内嵌 `<iframe>`） | **`192`**（结构一致） |
| **`AXWebArea` 数量** | **`0`** (`hasWebArea: false`) | **`2`**（主文档 `1` + 内嵌 `<iframe>` `1`） | **`2`** |
| **冷启动首次完整树就绪耗时** | — | **`2,045.28 ms`**（主文档与 `<iframe>` 同批就绪） | **`2,036.15 ms`** |
| **是否触发窗口聚焦 / 抢前台** | `isFocused: false` | **`isFocused: false`** (`focusCount: 0`) | **`isFocused: false`** (`focusCount: 0`) |
| **主进程 RSS 内存增量** | 基线 | **`+2,480 KB`**（约 `+2.4 MB`） | 相当（受 GC 波动约 `±2 MB`） |
| **系统与第三方窗口管理器副作用** | 无 | **无副作用** | **有严重副作用**：向应用声明 VoiceOver 增强界面模式，导致部分应用关闭自动折叠面板，且已知会破坏 Magnet / Rectangle / AeroSpace 等 macOS 窗口平铺工具的 AX 尺寸调整行为 |

### 关键实测警示（修正原路线图假设）
1. **冷唤醒耗时约 `2.05s`，原计划的 `300~500ms` 等待预算必现超时**：Chromium 收到 `AXManualAccessibility` 后需跨进程通知全部 `RenderFrameHost` 序列化完整 DOM AX 树并回传浏览器主进程构建 `BrowserAccessibilityCocoa` 映射，实测冷启动耗时 **`2.04s`**；已唤醒后的二次观察耗时仅 **`< 15ms`**。因此唤醒轮询预算必须设为 **`2,500 ms`**（每 `50ms` 轮询一次，一旦检测到 `AXWebArea` 出现且节点数连续两次采样稳定即提前退出，已唤醒窗口开销为 `0ms`）。
2. **禁止通过读回 `AXManualAccessibility == true` 判断是否已唤醒**：实测唤醒成功后读回 `AXManualAccessibility` 仍为 **`false`**！必须通过窗口子树是否存在 `AXWebArea`（或进程 PID 级已唤醒缓存）判定。

---

## 2. 控件语义映射、密码脱敏与坐标精度实测

### 2.1 HTML/DOM 控件到 macOS AX 角色与能力实测映射表

| HTML / Electron 元素 | 唤醒后 `AXRole` / `AXSubrole` | 暴露 `actions` | `writableAttributes` | 后台交互最佳策略 |
| :--- | :--- | :--- | :--- | :--- |
| `<button>` / `[role="button"]` | `AXButton` | `["AXPress", "AXShowMenu", "AXScrollToVisible"]` | `["AXFocused"]` | `click` (`AXPress`) 100% 后台命中 |
| `<input type="checkbox">` | `AXCheckBox` | `["AXPress", ...]` | `["AXFocused"]` | `click` (`AXPress`) 切换勾选并触发 `change` |
| `<select>` | `AXPopUpButton` | `["AXPress", "AXShowMenu", ...]` | `["AXFocused"]` | `click` 展开菜单或前台键盘选择 |
| `<input type="text">` | `AXTextField` | `["AXShowMenu", "AXScrollToVisible"]` | `["AXValue", "AXFocused", "AXSelectedTextRange"]` | **`set_value`** 100% 后台命中且触发 DOM `input` + `change` 事件！ |
| `<input type="password">` | `AXTextField` / **`AXSecureTextField`** | 已由 `Observation.swift` 脱敏清空 | 已脱敏清空 | **自动命中现有 `secure()` 脱敏与祖先阻断逻辑**，无需额外特判！ |
| `<textarea>` | `AXTextArea` | `["AXShowMenu", "AXScrollToVisible"]` | `["AXValue", "AXFocused", "AXSelectedTextRange"]` | `set_value`（触发 `input`）+ `select_text` 100% 后台命中 |
| `<div contenteditable="true" role="textbox">` | `AXTextArea` | `["AXShowMenu", "AXScrollToVisible"]` | `["AXValue", "AXFocused", "AXSelectedTextRange"]` | 简单纯文本可用 `set_value`；富文本编辑器（如飞书/Notion/Monaco）不监听 `AXValue` 时必须走前台 `type_text` 或 `paste` |
| `<div style="overflow-y:auto" role="list">` | `AXList`（外包 `AXGroup`） | `["AXShowMenu", "AXScrollToVisible"]` | 无（Chromium 默认不暴露独立可写 `AXScrollBar`） | 已知列表项调 `perform_action(itemRef, "AXScrollToVisible")` 后台滚入视口；盲滚走前台 `scroll` |
| `<iframe srcdoc/...>` | 嵌套 `AXGroup` → 子 `AXWebArea` | 子元素正常暴露 `AXPress` 等 | 同主文档 | 同进程/跨 frame 均由 Chromium 主进程合成进同一棵 `AXWindow` 树（`ownerPID == electronMainPid`），`AXPress` 实测 2/2 后台命中 |
| `id="..."` 属性 | 额外属性 `"AXDOMIdentifier"` | — | — | 读取 `"AXDOMIdentifier"` 纳入 `ElementIdentity` 结构键与节点附加标识 |

### 2.2 坐标空间与 Retina 截图精度实测

在 `620×520 pt`（标题栏高 `28pt`，内容区 `contentBounds` 起点 `(650, 138)`，页面 `padding: 16px`）的隔离 Electron 窗口上，对 6 类 DOM 控件实测 `AXPosition/AXSize` 与 `contentBounds + getBoundingClientRect()` 的偏差：

| DOM `id` | `expectedScreenBounds` (`x, y, w, h` in pt) | 实测 `AXBounds` (`x, y, w, h` in pt) | $|\Delta x|$ | $|\Delta y|$ | $|\Delta w|$ | $|\Delta h|$ |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: |
| `btn-primary` | `(666, 158, 142.02, 31)` | `(666, 158, 143, 31)` | `0 pt` | `0 pt` | `0.98 pt` | `0 pt` |
| `input-title` | `(666, 201, 163.50, 29)` | `(666, 201, 164, 29)` | `0 pt` | `0 pt` | `0.50 pt` | `0 pt` |
| `textarea-body` | `(666, 242, 288.21, 72)` | `(666, 242, 289, 72)` | `0 pt` | `0 pt` | `0.79 pt` | `0 pt` |
| `rich-editor` | `(966.21, 251, 287.79, 54)` | `(966, 251, 288, 54)` | `0.21 pt` | `0 pt` | `0.21 pt` | `0 pt` |
| `scroll-list` | `(666, 326, 240, 120)` | `(666, 326, 240, 120)` | `0 pt` | `0 pt` | `0 pt` | `0 pt` |
| `canvas-box` | `(918, 336, 200, 100)` | `(918, 336, 200, 100)` | `0 pt` | `0 pt` | `0 pt` | `0 pt` |

- **精度结论**：位置误差 `<= 0.21 pt`，尺寸误差 `< 1.0 pt`（源于 Chromium 将浮点 CSS 盒模型向上取整为整数屏幕点）。
- **`ScreenCaptureKit` 联合验证**：非活跃 Electron 窗口无阴影捕获输出 `1240×1040 px`，精确等于 `boundsPt (620×520) × 2.0`（Retina 2x），与现有 `click_at` 窗口局部点换算公式完全兼容，零标题栏/阴影偏移。

---

## 3. `ComputerBridge.swift` / `Observation.swift` 精确接入逻辑

### 3.1 何时触发唤醒（合规边界）
1. **必须在用户审批之后触发**：`bind` 仅锁定进程身份，在 `DesktopComputerHost.bind()` 完成会话级首次「应用访问」审批（用户点击「允许」或处于 `bypass` 模式）进入首次 `observe` 时才允许写 `AXManualAccessibility`，严禁在 `list_apps` 或未获批准前触碰目标进程属性。
2. **惰性按需触发（避免对原生 AppKit 应用多做无用等待）**：
   在 `AppSession` 维护布尔状态 `var manualAXRequested = false`。首次对选中 `AXWindow` 执行浅层探测（深度 `<= 4`，上限 `32` 节点）：
   - **满足以下任一特征即判定为未唤醒的 Chromium/Electron 懒加载空壳窗口**：
     1. `appRoot` 的 `AXUIElementCopyAttributeNames` 包含 `"AXManualAccessibility"`，**且**当前窗口浅层扫描未发现 `AXWebArea`，且窗口总节点数 `<= 24`（仅外框按钮与空 `AXGroup`）；
     2. 或目标进程 `Bundle` 内存在 `Frameworks/Electron Framework.framework` / Chromium Helper 特征且窗口内无 `AXWebArea`。

### 3.2 原生唤醒函数签名与状态机（可直接合入 `Observation.swift`）

```swift
@MainActor extension AppSession {
    /// Wake lazy Chromium/Electron AX trees on approved target processes only.
    func ensureAccessibilityAwakeIfNeeded(appRoot: AXUIElement, window: AXUIElement) async throws {
        guard !manualAXRequested else { return }
        var attrNames: CFArray?
        guard AXUIElementCopyAttributeNames(appRoot, &attrNames) == .success,
              let names = attrNames as? [String],
              names.contains("AXManualAccessibility") else {
            return
        }
        if containsWebAreaOrRichSubtree(window, maxNodes: 32) {
            manualAXRequested = true
            return
        }
        manualAXRequested = true
        // Use AXManualAccessibility only; never set AXEnhancedUserInterface.
        _ = AXUIElementSetAttributeValue(appRoot, "AXManualAccessibility" as CFString, kCFBooleanTrue)

        let start = ProcessInfo.processInfo.systemUptime
        var lastCount = 0
        var stableTicks = 0
        while ProcessInfo.processInfo.systemUptime - start < 2.5 {
            try await Task.sleep(nanoseconds: 50_000_000) // 50ms poll
            let probe = quickProbeCountAndWebArea(window, limit: 256)
            if probe.hasWebArea {
                if probe.count == lastCount && probe.count > 12 {
                    stableTicks += 1
                    if stableTicks >= 2 { return } // 100ms stable after AXWebArea materialized
                } else {
                    stableTicks = 0
                }
            }
            lastCount = probe.count
        }
        // Soft timeout: proceed with whatever AX tree is available without throwing.
    }
}
```

> **注意**：由于 `ensureAccessibilityAwakeIfNeeded` 需要异步 `Task.sleep` 等待冷启动树就绪（约 `2.05s`），`AppSession.observe(_ input:)` 的签名需从同步 `throws -> [String: Any]` 升级为 **`async throws -> [String: Any]`**（`Main.main()` 本身已是 `async` 循环，改动零阻抗，且请求总 `timeoutMs` 仍由宿主 `AbortSignal` 兜底）。
