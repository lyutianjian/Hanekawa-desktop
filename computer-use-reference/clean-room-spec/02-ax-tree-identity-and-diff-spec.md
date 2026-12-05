# 02 — AX 观察树、稳定身份与 UI Settle 净室规格

适用模块：`native/computer/Observation.swift`、`native/computer/ElementIdentity.swift`、`src/desktop/computer/observation.ts`、`src/desktop/computer/wait.ts`、`src/desktop/computer/host.ts`。

---

## 1. 现有实现对照与本轮实测暴露的四个核心缺口

基于本轮在 macOS 27.2.1（arm64）上的受控 AppKit / Electron 探针实测，当前 `hanekawa-computer/4` 观察链路存在以下四项必须升级的机制缺口：

| 编号 | 现象与实测数据 | 现有代码根因定位 | 生产影响 |
| :--- | :--- | :--- | :--- |
| **G-01** | 在测试窗口打开标准 `NSOpenPanel`（文件打开/保存 sheet）时，`AXSheet`（depth 0，归属宿主进程 PID）内部 depth 2 与 depth 6 出现 `AXSplitter`、`AXOutline`、`AXButton` 等远端控件，其实测 `AXUIElementGetPid` 返回独立 XPC 服务进程 `com.apple.appkit.xpc.openAndSavePanelService`（PID 不同，`samePid == false`） | `Observation.swift:67`<br>`guard AXUIElementGetPid(element, &ownerPID) == .success, ownerPID == pid else { truncated = true; return }` | 1. 文件选择框内部目录列表与确认按钮对模型完全不可见；<br>2. **更致命**：触发 `truncated = true` 后，整棵窗口树被判定为不完整观察，`host.ts:433` 清空差分基线，且 `wait.ts:17,52` 使 `wait_for` 与 `stableObservation` 永远返回 `'unsupported'`！ |
| **G-02** | 250 个节点 × 10 项属性读取基准实测：逐属性调用 `AXUIElementCopyAttributeValue` 耗时 **`48.73 ms`**；改用单次批量 `AXUIElementCopyMultipleAttributeValues` 耗时 **`12.12 ms`**（提速 **`4.02x`**） | `Observation.swift:66-97` 与 `ComputerBridge.swift:68` 对每个节点发起 10~14 次独立跨进程 Mach IPC | 复杂 Electron 窗口（800~1500 节点）逐属性 IPC 单次采样耗时可达 `200~450 ms`，在 `stableObservation` 轮询中叠加放大延迟 |
| **G-03** | 复杂 Electron / IDE 窗口（如多级 SplitView + 列表 + 内嵌 WebArea）DOM 映射 AX 树常达深度 `26~34`、节点数 `1100~1600` | `Observation.swift:62` 硬编码 `depth <= 24, elements.count < 1000`，且按纯 DFS 顺序消耗 1000 节点上限 | 排在长列表（如左侧 900 行文件树）右侧的主编辑区工具栏在原生层即被 `elements.count < 1000` 截断丢弃，`observation.ts` 的浅层文本优先策略拿不到已被原生丢弃的节点 |
| **G-04** | 异步加载场景（点击后先静默 250ms 才弹出菊花/加载条，或列表动画帧间短暂静止 200ms） | `wait.ts:47` `stableObservation()` 仅比较两次完整 JSON 字符串在 `200ms` 内不变即判 `'settled'`，未感知 `AXBusyIndicator` / `AXProgressIndicator` | 在慢速 IPC 或首帧未刷出前提前判定 `settled`，模型拿到过渡态树 |

---

## 2. 复杂桌面表面遍历范围与预算裁剪规格

### 2.1 六类复杂表面的遍历拓扑与边界规则

| 桌面表面类型 | AX 拓扑特征 | `v5` 遍历与归属判定规则 |
| :--- | :--- | :--- |
| **常规窗口与深层容器** | `AXWindow`（`subrole: AXStandardWindow / AXDialog / AXFloatingWindow`），Electron/IDE 常达 28~32 层 | 最大深度由 `24` 提升至 **`36`**；节点硬上限由 `1000` 提升至 **`1500`**（同步更新 `nativeSchema.ts` `index.max(1499)`、`depth.max(36)`、`nodes.max(1500)`） |
| **窗口模态 Sheet** | 作为宿主 `AXWindow` 的直接或二级子节点（`role == "AXSheet"`），`kAXWindowAttribute` 指向父窗口或自身 | 在 `window` 作用域下保留：当 `ownerWindow(element)` 等于当前选中窗口 **或** 该元素的 `AXSheet` 祖先挂在当前选中窗口下时，允许完整遍历，不触发跨窗口截断 |
| **跨进程文件对话框 (`NSOpenPanel` / `NSSavePanel`)** | `AXSheet` 或独立模态 `AXWindow` 内部嵌有 `AXRemoteUIElement`，其实测 `ownerPID` 对应系统 XPC 服务 `com.apple.appkit.xpc.openAndSavePanelService` | **受控白名单桥接**：当 `ownerPID != targetPid` 时，查询 `NSRunningApplication(processIdentifier: ownerPID)?.bundleIdentifier`（进程级字典缓存）：<br>• 若精确等于 `"com.apple.appkit.xpc.openAndSavePanelService"` 且祖先链位于当前应用已选中的 `AXWindow`/`AXSheet` 下，**放行遍历并标记节点 `hostedBy: "open_save_panel"`**（允许语义 `AXPress`/`AXValue`/`AXFocused`）；<br>• 其他任何外部 PID 节点：跳过该子节点但**不将整棵宿主窗口标记为 `truncated = true`**（除非根窗口自身失联），改记 `skippedForeignCount += 1`，防止外部小组件/输入法候选框污染整窗完整性 |
| **应用菜单栏与弹出上下文菜单** | 顶层菜单在 `appRoot.kAXMenuBarAttribute`；右键/按钮触发的 `NSMenu` 弹出菜单可能挂在目标控件 `kAXChildrenAttribute`（`role == "AXMenu"`）或 `appRoot` 下，无独立 `AXWindow` | 1. `scope: "application"` 遍历顺序固定为：`[kAXFocusedUIElement, kAXFocusedWindow, kAXExtrasMenuBar?, kAXMenuBar] + windows + appChildren`；<br>2. `scope: "window"` 下若被观察窗口子树内出现弹出 `AXMenu`（其 `ownerWindow == nil` 或等于当前窗口），放行遍历该 `AXMenu` 及其 `AXMenuItem`，不再因 `ownerWindow == nil` 误判 |
| **Finder 行内重命名编辑框** | 直接出现在 `appRoot.kAXWindowsAttribute` 数组中，`role == "AXTextField"`，`parent == AXApplication`，无 `AXWindow` 包装，输入时宽度随内容动态增长 | `listWindows()` 保留 `role` 字段；采样与动作期间若 `selectedWindow.role == "AXTextField"`，豁免 `sameRect(initial, frame)` 尺寸恒等限制，改按 `CFEqual(selected, live)` + 焦点身份锁定，且仅开放键盘输入、拒绝坐标点击/拖拽/滚轮 |
| **安全密码域 (`AXSecureTextField` / `<input type="password">`)** | AppKit `NSSecureTextField` 与唤醒后的 Electron `<input type="password">` 实测均暴露 `subrole == "AXSecureTextField"` | 保持绝对红线：`label` 替换为 `"[secure field]"`，`value` 替换为 `"[redacted]"`，`actions` 与 `writableAttributes` 置空，**禁止遍历任何后代节点**，动作层 `hasSecureAncestor`（上溯上限提升至 `40` 层匹配新深度预算）一律拒绝读写与按键 |

### 2.2 原生两阶段宽度优先配额 + 批量属性读取算法

为解决 **G-02（IPC 慢）** 与 **G-03（深层长列表饿死同级浅层工具栏）**，`Observation.swift` 采用如下精确算法：

1. **批量属性一次读取（`copyNodeSnapshot`）**：
   使用单个静态 `CFArray` 常量一次调用 `AXUIElementCopyMultipleAttributeValues(element, CORE_ATTRS, [], &values)`（不设 `.stopOnError`，因为部分控件无 `AXSubrole` 或 `AXSelectedTextRange` 属正常返回 `kAXValueIllegalType` 占位）：
   ```swift
   private let CORE_ATTRS: CFArray = [
       kAXRoleAttribute as CFString,               // 0
       kAXSubroleAttribute as CFString,            // 1
       kAXTitleAttribute as CFString,              // 2
       kAXDescriptionAttribute as CFString,        // 3
       kAXIdentifierAttribute as CFString,         // 4
       kAXValueAttribute as CFString,              // 5
       kAXEnabledAttribute as CFString,            // 6
       kAXPositionAttribute as CFString,           // 7
       kAXSizeAttribute as CFString,               // 8
       kAXWindowAttribute as CFString,             // 9
       kAXSelectedTextRangeAttribute as CFString,  // 10
       kAXChildrenAttribute as CFString,           // 11
       "AXDOMIdentifier" as CFString,              // 12 (Electron/WebKit 稳定 DOM id)
   ] as CFArray
   ```
   仅对非密码节点额外调用 `AXUIElementCopyActionNames`（1 次）及在角色属于可交互/可编辑集合时检查 `AXUIElementIsAttributeSettable`（避免对成百上千个纯静态 `AXStaticText` / `AXGroup` 发起无意义的可写性查询，进一步削减 60% IPC）。

2. **长列表单容器子项软配额（Container Child Cap）**：
   - 当某父节点的 `role` 属于列表/表格容器（`AXTable`、`AXOutline`、`AXList`、`AXGrid`、`AXBrowser`）且直接子节点数 `> 80` 时：
     - 若本次调用**未指定 `rootRef`**（即全窗/全局概览扫描）：优先保留**当前可见视口内（`bounds.intersects(containerBounds)`）或已选中（`AXSelected == true`）的前 60 行** + 首尾各 5 行锚点，设置 `truncated = true`，并在容器节点的 `value` 摘要附注 `"[rows: \(children.count), Subset shown; pass rootRef to inspect more]"`；
     - 若本次调用**显式指定了该容器为 `rootRef`**：解除 60 行单容器配额，允许其使用完整 `1500` 节点预算！
   - 这样即使窗口左侧有一个 5,000 行的文件树，也不会把 1,500 个原生节点名额吃光，右侧主界面的按钮和输入框 100% 出现在首屏快照中。

3. **采样预算参数表**：
   - 最大深度：`maxDepth = 36`
   - 最大节点数：`maxNodes = 1500`
   - 单元素读消息超时：`0.25s`（动作执行前对目标元素单独提升为 `1.0s`）
   - 单次观察墙钟软预算：`3.0s`（在节点间检查 `ProcessInfo.processInfo.systemUptime - start < 3.0`）
   - 宿主文本渲染预算：`28,000` UTF-16 字符（`src/desktop/computer/observation.ts`，超限时按 `depth` 升序选入节点，再按原 DFS 索引升序输出，保证树形阅读顺序不变）。

---

## 3. 短引用（`ref`）、稳定身份（`identity`）与差分基线状态机

### 3.1 三层标识符职责严格分离

| 标识符 | 格式示例 | 生命周期 | 作用边界 |
| :--- | :--- | :--- | :--- |
| **快照句柄 (`snapshotId`)** | `s8d4f2a10-...` | 单次观察（或单次 `batch` 生命周期内） | 绑定动作时的界面版本；任何非只读动作（或 `batch` 结束）、新观察、单独 `screenshot` 立即令旧 `snapshotId` 失效 |
| **模型短引用 (`ref`)** | `s8d4f2a10-...:e18` | 与所属 `snapshotId` 完全绑定 | 模型在动作参数中唯一合法的目标句柄；跨快照复用旧前缀立即报 `STALE_SNAPSHOT` |
| **内部元素身份 (`identity`)** | `n42` | 同一绑定、同一窗口/scope 连续**完整观察**期间 | 仅用于 `DesktopComputerHost` 在 `renderObservation()` 中跨 revision 对齐节点生成 `diff`（`+` 新增、`~` 修改、`-` 删除、`(from oldRef)` 移位），**从不暴露为动作入参** |

### 3.2 `ElementIdentityRegistry` 匹配改进（解决值变化导致 `~` 退化为 `+ / -` 的问题）

**现有代码缺陷对照（`native/computer/ElementIdentity.swift:24-29`）**：
当前 `ElementIdentity.swift` 用完整 `fingerprint`（包含 `kAXValueAttribute`！）参与 `ElementIdentityRegistry.identify()` 匹配：
```swift
let matches = (committed[hash] ?? []).filter {
    CFEqual($0.element, element) && $0.fingerprint == fingerprint && $0.parent == parent
}
```
这导致一个隐藏缺陷：当一个输入框或计数器静态文本的 **`AXValue` 发生变化**（例如计算器显示屏从 `"0"` 变为 `"3"`）时，`fingerprint` 不相等，`ElementIdentityRegistry` 会给同一个 `AXUIElement` 分配全新的 `n<next>` 身份！结果 `observation.ts` 把它渲染成 **`- old:e5` 删除加 `+ new:e5` 新增**，而不是预期的 **`~ new:e5` 原地修改**！

**`v5` 净室修正规则**：
将指纹拆分为两个纯函数：
1. **`structuralKey(element)`**（用于 `ElementIdentityRegistry.identify` 跨帧跟踪同一控件实例）：
   `[AXRole, AXSubrole, AXIdentifier, AXDOMIdentifier]`（对于无 `Identifier` 的静态按钮/菜单项补充 `AXTitle`，但**绝不包含可变的 `AXValue` 与 `AXSelectedTextRange`**）。
   匹配条件：`CFEqual($0.element, element) && $0.structuralKey == structuralKey && $0.parent == parent` 唯一命中时复用原 `n<id>`！这样输入框打字、进度条推进、计算器结果变化时，`identity` 保持不变，`renderObservation()` 精确输出 `~ s_new:e5 ... value="3"`！
2. **`contentFingerprint(element)`**（保存在 `AppSession.fingerprints[index]`，用于跨轮单次动作防陈旧校验）：
   包含完整 `[AXRole, AXSubrole, AXTitle, AXDescription, AXIdentifier, AXDOMIdentifier, AXValue]`，确保单步外部调用在元素内容已被异步改写时安全拦截。

### 3.3 动态场景下的映射与失效矩阵

| 界面演变场景 | `AXUIElement` 句柄 (`CFEqual`) | `ElementIdentity` (`n<id>`) | 差分渲染输出 (`renderObservation`) | 旧 `ref` 有效性 |
| :--- | :--- | :--- | :--- | :--- |
| **控件值原地更新**（输入框内容变化、开关勾选、计数更新） | 相同 | **保持相同 `n<id>`**（`structuralKey` 不变） | 输出单行修改：`~ s2:e5 AXTextField ... value="new"` | `s1:e5` 已消费失效，后续使用 `s2:e5` |
| **长列表顶部插入一行**（原第 0..N 行下移为 1..N+1） | 原各行句柄相同 | 原各行 `n<id>` 保持相同，新行获新 `n_new` | 新行 `+ s2:e4 ...`；未变旧行虽然 `index` 递增，但若属性未变：在 `observation.ts:13` 因 `old.index !== node.index`（`ComputerNode.index` 是 `node` 字段！）输出 `~ s2:e5 (from s1:e4)` 明确告知移位；无属性且无索引变化的节点完全省略 | 必须按新前缀 `s2:e5` 寻址，杜绝按下移前的旧槽位误点 |
| **列表重排 (`Reverse rows`)** | 相同 | 保持相同 `n<id>` | 输出 `~ s2:e0 (from s1:e79)` 等显式移位映射 | 旧快照失效 |
| **虚拟滚动（Virtual List 回收复用 DOM/NSView 壳）** | 底层视图壳可能复用同一 `AXUIElement` 指针，或销毁重建 | 若无唯一 `AXIdentifier`/`AXDOMIdentifier` 且连 `Title` 都改变，`structuralKey` 变化分配新 `n<id>`；若应用只改 `AXValue` 则输出 `~` 更新最新文本 | 模型始终看到当前视口真实文本与新 `s2:e<idx>` | 每次滚动动作已消费旧快照，模型无法拿滚动前 `ref` 误击新行 |
| **局部子树钻取 (`get_state` 带 `rootRef`)** | 局部遍历 | `identities.begin(..., subtree: true)` 临时清空，返回 `mode: 'full'`, `baseRevision: null` | 不覆盖外层窗口 `ObservationBaseline`（`binding.previous = undefined`），随后不带 `rootRef` 回到全窗时自动触发一次完整树重建基线 | 仅当次子树 `ref` 有效 |
| **截断树 (`truncated: true`)** | 部分遍历 | `identities.finish(complete: false)` 不提交基线 | 强制回退 `mode: 'full'`，且 `binding.previous = undefined`（绝不把被截断省略的节点在下一帧谎报为 `- removed`） | 当前已输出行的 `ref` 在本快照内仍可点击 |
| **切换窗口 (`windowId` 变更) 或切换 `scope`** | 跨根 | `self.window != window` 自动清空 `committed` | 强制输出 `mode: 'full'`, `baseRevision: null` | 旧窗口 `ref` 全部失效 |

---

## 4. 动作后 UI Settle 稳定等待与 `wait_for` 收敛规格

### 4.1 动作后自动 UI Settle（`stableObservation` 升级）

每次动作（或 `batch` 最后一步）送达后，宿主在不重发动作的前提下执行有界收敛采样：

| 参数项 | 设定值 | 判定规则说明 |
| :--- | :--- | :--- |
| **总轮询预算 (`settleBudgetMs`)** | 默认 `1,000 ms`（若检测到活跃 `AXBusyIndicator` / `AXProgressIndicator` 自动延长至上限 `2,500 ms`） | 预算耗尽不报错、不重发动作，返回最后一次可用采样及 `wait: { status: 'timed_out', elapsedMs }` |
| **采样轮询间隔 (`pollIntervalMs`)** | `80 ms` | 首帧在动作返回后延迟 `40 ms` 采集（避开事件刚入队尚未进主线程 RunLoop 的空窗期） |
| **静默收敛窗口 (`quietWindowMs`)** | `200 ms` | 连续多次完整采样（`!observation.truncated`）的归一化状态签名 `[scope, windowId, bounds, semanticNodesDigest]` 持续 `>= 200 ms` 完全一致，且树中无 `AXBusyIndicator(value=1)`，即返回 `wait.status = 'settled'` |
| **窗口合法关闭豁免** | 确认句柄从同一 `processId` 的 `list_windows` 消失 | 如对话框点击「确定」或 Finder 重命名框按 `Return` 导致当前选中窗口本身关闭：确认进程未重启且原 `windowId` 已不存在后，立即结束等待，返回动作送达回执、最新 `windows` 列表与 `wait.status = 'unsupported'`（无悬空 `ref`） |

### 4.2 显式 `wait_for` 收敛判定规则

1. **窗口级条件（`kind: 'window'`）**：
   - 仅调用轻量 `list_windows`（无需遍历整棵 AX 树），支持等待新弹窗出现（`titleIncludes` + `state: 'present'`）或当前弹窗消失（`windowId` + `state: 'absent'`）。
   - 命中后返回窗口列表证据（不自动切换当前绑定的选中窗口、不发布旧 AX `ref`）。
2. **元素级条件（`kind: 'element'`）**：
   - 同一节点必须同时满足全部给定的 `role`、`labelIncludes`、`valueIncludes`（大小写敏感字面子串，仅匹配非脱敏公开字段）。
   - **完整性安全锁**：
     - 当 `state === 'present'` 时：**即使 `observation.truncated === true`，只要已采样的节点集中已存在完全匹配的目标节点，允许立即判定 `'matched'`**（修复长列表窗口中目标按钮已在浅层出现却因底部列表截断而返回 `'unsupported'` 的过度保守问题）！
     - 当 `state === 'absent'` 时：**必须要求 `!observation.truncated`** 才能证明目标元素确实不存在；若树被截断则只能返回 `'unsupported'`，绝不把“因预算截断未扫到”误判为“元素已消失”。
