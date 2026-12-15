# Codex 与 Hanekawa 工具调用对比及优化实施计划

> 2026-12-15 审查版 · Hanekawa 基于 `0784b8c` 及当时的工作区改动 · Codex 基于本机 `/Users/lizhi/Downloads/codex-main/codex-rs` 源码快照，未取得提交号。

**建议先完成 01–06，解决调用失败、上下文预算、工具发现和大输出问题。** 07–11 优化命令执行、重复读取与调度。12–13 用真实工作负载决定哪些优化值得默认启用。预计 **11 个开发会话 + 2 个验收会话**，流式调度若需拆分，再留 1 个会话。编号表示计划顺序，所有项目均待实施。

优先修复一个会阻止请求发出的错误。当前 `AgentLoop` 在计算固定开销时计入了未加载的工具定义。即使模型只需看到 21 个工具，本地预算也可能按 29 个工具拦截请求。先修正这个差异，再把客户端工具发现推广到其他 Provider。

## 一、执行路线

每个会话负责一项可以独立检查的交付。原编号用于对照旧报告，优先级以本表为准。建议按顺序推进，尤其避免多个会话同时改动 `loop.ts`、`toolRunner.ts` 或同一 Provider。

| 会话 | 优先级 | 原编号 | 交付内容 | 关键依赖 |
|---|---|---|---|---|
| 01 | P0 | P0-3、P1-5 第一步 | 规范化调用，未知工具与错误参数可恢复 | 先留存基线 |
| 02 | P0 | P0-1 | 统一工具发现状态、预算与实际请求 | 01 的调用结果 |
| 03 | P0 | P0-1 | Chat、Responses、Anthropic 代理的客户端发现与缓存 | 02 |
| 04 | P0 | P1-6 | 大输出预览、落盘、测试摘要 | 复用现有裁剪账本 |
| 05 | P1 | P0-4 | Edit 保守容错与 MultiEdit 错误汇总 | 文件读写与回滚约束 |
| 06 | P1 | P0-2 | MCP Schema 保守压缩 | 03 的工具声明与计量 |
| 07 | P1 | P1-7 | Bash 非交互默认值、超时尾输出、工作目录 | 01、04 |
| 08 | P1 | P1-7 | 基于实际可见内容的 Read 去重 | 02、04 |
| 09 | P1 | P1-5 第二步 | 路径依赖与并行执行计划 | 01、05、07 |
| 10 | P1 | P1-5 第二步 | 接入执行、审批、Hook、会话记录与取消 | 09 |
| 11 | 实验 | P1-5 第三步 | 在调用完整性可确认时提前读取 | 08、10 |
| 12 | 验收 | 全部 | 真实模型、MCP 与代表性任务对比 | 复用开发前基线 |
| 13 | 验收 | 全部 | 综合回归、修复、默认策略与文档 | 12 |

**开始 01 之前**，记录当前提交、工作区差异、运行环境和会话 12 的样本与配置。审查时 Provider、运行时和用量统计已有未提交改动，单独检出 `0784b8c` 不能还原这次测量。保留现有工作，不要用重置工作区的方式建立对照组。若暂时无法调用真实模型，先保存可复现的本地基线，后续在同一条件下补跑两组。

## 二、审查证据与复现方法

### 2.1 工具定义体积

在普通桌面主会话配置下，用 [工具注册表](src/runtime/toolRegistry.ts) 组装 `getAllTools()`、Browser、Computer、ScheduledTask 和默认定义的 Agent。使用模拟宿主和模型，无额外 MCP、项目自定义 Agent 或协调角色。对 [buildOpenAITools](src/config/providers/openaiPayload.ts) 的返回值执行紧凑 JSON 序列化，用 `Buffer.byteLength` 计 UTF-8 字节，用 [countTextTokens](src/prompts/budget.ts) 做本地估算。

| 模拟状态 | 发送工具数 | 工具定义字节 | 本地估算 tokens |
|---|---:|---:|---:|
| 当前 Chat 全量声明，移除 ToolSearch | 28 | 104,057 | 34,670 |
| 保留 ToolSearch，尚未发现延迟工具 | 21 | 44,400 | 14,798 |
| 已发现 Browser | 22 | 64,281 | 21,418 |

在这个样本里，首轮工具定义体积减少 **57.3%**。估算差值为 19,872 tokens，仅覆盖工具数组。实际任务还要计算工具列表提示、搜索往返、历史、重试和缓存。后两行是用现有过滤函数构造的候选请求，当前 Chat 默认仍发送全量工具。

**重复声明实验。** 用相同的简短用户输入和 `select:Browser` 调用记录构造下一次 Chat 请求，均在 `tools` 声明 Browser。保留搜索结果里的完整 `<functions>` 时请求为 88,202 B，改用原始匹配摘要时为 64,770 B，差 23,432 B。这个差值与上表的首轮节省不能相加。

### 2.2 行为复现

审查时分两批运行了 814 个相关现有测试，全部通过。下表另用临时程序在隔离目录中验证，包含模拟 Provider、实际请求构造器、工具执行和请求准备。临时程序未加入仓库，各会话应把对应场景转为正式回归测试。尚未运行真实模型对照实验。

| 场景 | 观察结果 | 对应会话 |
|---|---|---|
| 未知工具、Skill 禁止的工具 | 当前轮次抛错中断 | 01 |
| 普通对象工具收到解析失败后保留的字符串 | 返回 `$ must be an object`，模型可以继续 | 01 |
| Browser 传 `action: 'page.elements.snapshot', tab_id: 't1'` | 参数归一化前并发判定为 false，归一化后为 true | 01 |
| 已注册、当前允许、未搜索的延迟工具直接调用 | 执行成功，下一次请求仍缺少它的 Schema | 02 |
| 模拟开启 Chat / Responses 动态搜索，执行 `select:D` | 上下文集合已有 D，下一请求的 `tools` 仍缺 D | 02、03 |
| 模拟 Anthropic 代理回放搜索结果，关闭原生动态搜索 | 消息仍携带 `tool_reference` | 03 |
| MCP 返回 60,000 个 ASCII 字符 | ToolRunner 和默认请求准备均保留全文 | 04 |
| 文件为 `alpha  \nbeta\n`，匹配 `alpha\nbeta` | Edit 提示空白差异，MultiEdit 两项失败时仅报告第一项，文件未变 | 05 |
| MCP 字段通过本地 `$ref` 引用整数定义，传入字符串 | 当前本地校验放行，未验证远端如何处理 | 06 |
| Bash 先打印标记再等待，超时转后台 | 文件中有标记，工具返回文本没有标记 | 07 |
| 连续读取未变化的相同文本范围 | 两次都返回完整带行号内容 | 08 |
| Chat 工具参数按索引 0、1、0 交错到达 | 现有收集器最终正确组装两次调用，索引变化时第一项仍不完整 | 11 |

### 2.3 Codex 参考边界

以下链接指向本机源码。Codex 提供了可借鉴的机制，Hanekawa 仍按自己的权限、会话记录和多 Provider 协议实现。

| Codex 实现 | 可借鉴的做法 | Hanekawa 的取舍 |
|---|---|---|
| [工具搜索](file:///Users/lizhi/Downloads/codex-main/codex-rs/core/src/tools/handlers/tool_search.rs) | 延迟工具索引、按需搜索 | 先打通发现和调用，再依据检索样本决定是否引入 BM25 |
| [Schema 预处理](file:///Users/lizhi/Downloads/codex-main/codex-rs/tools/src/json_schema.rs)、[渐进压缩](file:///Users/lizhi/Downloads/codex-main/codex-rs/tools/src/json_schema/compaction.rs) | 规范化、清理不可达定义、按预算逐步压缩、校验结果 | 保留调用约束，5,000 B 仅作候选触发值 |
| [未知工具](file:///Users/lizhi/Downloads/codex-main/codex-rs/core/src/tools/registry.rs)、[参数解析](file:///Users/lizhi/Downloads/codex-main/codex-rs/core/src/tools/handlers/mod.rs) | 将模型可纠正的错误返回模型 | 仍由权限、Hook 和会话记录机制处理相应生命周期 |
| [按行定位补丁](file:///Users/lizhi/Downloads/codex-main/codex-rs/apply-patch/src/seek_sequence.rs) | 从严格匹配逐步放宽 | Edit 支持任意子串，须区分完整行和局部替换 |
| [流事件处理](file:///Users/lizhi/Downloads/codex-main/codex-rs/core/src/stream_events_utils.rs)、[并行调度](file:///Users/lizhi/Downloads/codex-main/codex-rs/core/src/tools/parallel.rs)、[有序回收](file:///Users/lizhi/Downloads/codex-main/codex-rs/core/src/session/turn.rs) | 完整事件触发、取消、共享或独占执行、有序回收 | 路径级调度是 Hanekawa 新设计，需单独验证 |
| [输出截断](file:///Users/lizhi/Downloads/codex-main/codex-rs/utils/output-truncation/src/lib.rs)、[进程环境](file:///Users/lizhi/Downloads/codex-main/codex-rs/core/src/unified_exec/process_manager.rs) | 保留头尾、减少交互等待 | 延用现有落盘、后台任务和脱敏机制 |

本轮保留专用文件工具、Diff、`/rewind` 和分级权限。暂不引入 CodeMode、完整 PTY 守护进程或用 `apply_patch` 替换 Edit 系列，也不开放任意 Bash 并行。这些改动会引入新的运行时或执行语义，现有测量不足以支持该投入。

## 三、第一阶段 · 调用可靠性与输入开销

### 01 · 让模型能纠正调用错误

**入口**　[AgentLoop](src/harness/loop.ts) · [ToolRunner](src/harness/toolRunner.ts) · [inputAliases](src/tools/inputAliases.ts) · [toolValidation](src/harness/toolValidation.ts) · [Provider 适配器](src/config/providers/)

1. 对模型发出的每个调用，先按当前会话、角色和 Skill 的可用工具集解析工具名，再归一化参数，最后判断并发。调度、权限、Hook、显示、记录与执行应使用同一份规范化参数。保留直接 `runTool()` 的校验和隔离行为。
2. 精确工具名优先。内置工具可做唯一的大小写匹配，`read_file` 等只读别名须先证明参数和语义一致。不要模糊匹配 MCP 名称，也不要把 `exec_command`、`edit_file`、`write_file` 自动转换为有副作用的调用。无法等价映射时提示可用工具及其参数。
3. 未知工具、当前 Skill 禁止的调用均不得执行。保留原调用 ID，生成配对的 `tool_use` 和失败的 `tool_result`，区分输入错误与权限拒绝。建议名称仅从当前可用集合选取。配置中写错 `allowedTools` 仍应在运行前报错。取消、持久化失败和 Provider 故障继续沿原路径处理。
4. Chat 与 Responses 在解析原始参数时保留失败原因，Anthropic 区分 SDK 已解析对象与仍为字符串的输入。解析失败应在工具校验前返回简短、脱敏的错误，不猜测或自动补全命令。保持 Responses 等协议的原始回放数据完整。

**验收**　混合批次中未知调用不阻断后续合法调用，所有已处理调用的 ID 和结果一一对应。禁止项零执行，错误 JSON 不进入宽松 MCP 工具。Browser 别名与正式参数得到相同并发判定。覆盖 [loop](test/loop.test.ts)、[toolRunner](test/toolRunner.test.ts)、[inputAliases](test/inputAliases.test.ts)、[loopAbort](test/loopAbort.test.ts) 和三类 Provider 测试。

### 02 · 统一工具发现、上下文预算与实际请求

**入口**　[loop.ts](src/harness/loop.ts) 的 `toolsForRequest`、`fixedRequestOverheadTokens`、`describeContextSources`、`buildModelRequest`、`trackDiscoveredTools` · [toolSearch.ts](src/utils/toolSearch.ts) · [ContextBuilder](src/harness/contextBuilder.ts) · [compact.ts](src/harness/compact.ts)

**优先复现预算错误。** 使用第 2.1 节的 29 个注册工具，模拟支持动态搜索的 Provider。设置 `AgentLoop` 顶层 `contextWindow: 48000`，保留默认 20,000 输出预留，发送简短用户消息。两组都应只加载 21 个工具。

| 对照条件 | 审查时的结果 |
|---|---|
| 保留 8 个未发现工具的原始定义 | 固定开销估算 36,305 tokens，超过 28,000 有效窗口，模型调用 0 次 |
| 仅缩短这 8 个工具的描述并简化其 Schema，名称不变 | 模型调用 1 次 |

**实施要点**

- 在选择历史和判断压缩前，根据当前允许的工具、搜索模式、Provider 能力、有效历史和本轮引用，统一算出可搜索工具、实际声明工具、延迟列表和原生引用。完整集合供搜索与执行查找，预算只计实际声明的定义以及真实发送的列表提示等内容。固定开销、压缩请求、正常请求和上下文明细共用同一选择逻辑。
- 当前 `trackDiscoveredTools` 能解析 JSON 并更新内存集合，下一次过滤却重新扫描历史中的 `tool_reference` 和压缩边界。统一读取成功 ToolSearch 的结构化 `matches`、历史原生引用及 `preCompactDiscoveredTools`。保留旧记录可读性，不从任意文本猜测工具名。
- 已注册且允许的延迟工具可以直接进入普通校验与审批。成功调用或参数错误后，下一步提供相应定义，保证重开会话后可恢复。未知、越权或已移除工具不得因此加入声明。直接调用产生的发现没有原生引用，不能据此设置 `defer_loading`。
- 保持 `HANEKAWA_TOOL_SEARCH` 的关闭、自动阈值和开启行为。当前工具集中缺少 ToolSearch 时，不能把其余允许工具隐藏到无法发现的状态。MCP 重连、Skill 退出、模型切换和压缩后重新按有效集合计算。

**验收**　两组预算对照都能发送首轮请求。增大未发现工具的 Schema 不应挤掉历史，发现后开销按实际定义增加。覆盖发现、直呼、压缩、恢复、切换和移除。重点测试 [loop](test/loop.test.ts)、[contextBuilder](test/contextBuilder.test.ts)、[contextBreakdown](test/contextBreakdown.test.ts)、[compact](test/compact.test.ts) 与 [toolRegistry](test/toolRegistry.test.ts)。

### 03 · 为各 Provider 补齐客户端 ToolSearch

**入口**　[ToolSearchTool](src/tools/ToolSearchTool/ToolSearchTool.ts) · [工具说明](src/tools/ToolSearchTool/prompt.ts) · [Anthropic](src/config/providers/anthropicPayload.ts) · [Chat](src/config/providers/openaiPayload.ts) · [Responses](src/config/providers/responsesPayload.ts) · [会话引用](src/harness/sessionReferences.ts)

把客户端发现与原生扩展能力分开。当前原生能力判断仍由 Provider 持有，不应把所有 `supportsDynamicToolSearch()` 统一改成 true。

| 请求路径 | 搜索结果与下一步声明 |
|---|---|
| 支持原生扩展的 Anthropic | 保持现有 beta、`tool_reference` 和 `defer_loading` 的配套处理。压缩后失去对应引用时发送普通定义 |
| Anthropic 代理或原生扩展关闭 | 使用客户端发现，发送普通文本摘要和已发现的工具定义，不发送原生字段或专属 beta |
| OpenAI Chat / Responses | 结果只传匹配名称和必要提示，完整 Schema 由 `tools` 交付一次，保留各自的历史回放协议 |
| 用户关闭搜索或当前不可搜索 | 声明全部允许工具，移除 ToolSearch 和延迟列表 |

- 在序列化请求时按目标能力处理旧搜索记录，覆盖从原生端点切到代理、从 Chat 切到 Anthropic 等情况。不要仅凭 `providerName === 'anthropic'` 判定原生能力。历史 JSONL 保持不变。
- 常驻工具置前，新增定义置后。尾部瞬态列表使用精简 `searchHint`，MCP 可按服务器分组，保留可准确选择的全名。统一延迟判断，更新工具提示词，避免继续承诺结果中包含完整 `<functions>`。
- Chat 的 `buildOpenAIPromptCacheKey` 当前纳入全部定义。比较按稳定部分生成键和现状的缓存读取、费用与时延，再决定是否调整。Responses 主会话优先沿用会话 ID。缓存键相同也不能保证历史前缀命中。
- 可将 ReadSession 改为延迟工具。当前用户消息已有 `session_reference_context` 时直接声明 ReadSession，仍须满足角色和 Skill 限制。仅提供调用能力，源会话正文继续由正式工具读取。

**验收**　每种路径跑通“首轮 → 搜索 → 下一轮调用 → 再请求”，检查最终请求体中的声明、提示、搜索结果、原生字段与回放 ID。加入无匹配、跨端点恢复、关闭搜索、明确引用会话的用例。更新 [config](test/config.test.ts)、[anthropicProvider](test/anthropicProvider.test.ts)、[openaiProvider](test/openaiProvider.test.ts)、[responsesProvider](test/responsesProvider.test.ts) 与 [sessionReferenceContext](test/sessionReferenceContext.test.ts) 中受影响的断言。

### 04 · 控制大输出，保留可继续操作的信息

**入口**　[ToolRunner](src/harness/toolRunner.ts) · [outputPreview](src/harness/outputPreview.ts) · [ToolResultTrimState](src/harness/toolResultTrimState.ts) · [requestPrep](src/harness/requestPrep.ts) · [AgentTool](src/tools/AgentTool/AgentTool.ts) · [ReadSession](src/tools/ReadSessionTool/ReadSessionTool.ts)

现有 Bash、Grep、Glob 超过 12,000 字符会优先落盘，普通预览已经保留头尾，命令摘要已识别部分 `FAIL`。通用字符上限和 Agent 摘要仍只留开头。请求准备另有约 25,000 tokens 的单结果上限。

1. 复用现有预览逻辑，为普通文本和 Agent 结论补上中间截断，省略标记计入上限。日志可试用头 40%、尾 60%，优先展示失败位置、退出状态与结论。避免切坏 Unicode 字符。
2. MCP 大结果先脱敏，再保存完整文本，最后生成有界预览。16,000 字符作为首轮实验值。落盘失败要明确说明。避免预览、协议映射或显示详情再次带回全文。历史已冻结的裁剪结果原样回放。
3. ReadSession 优先保持可解析的结构化分页。预览保留会话身份、覆盖范围、搜索完成状态、`hasMore`、`nextCursor` 等适用字段，明确区分当前页与完整会话。检查 `metadata.display.detail` 的副本。若内容为超长单行 JSON，须验证用 Read 可以取回省略部分，必要时改为可分页的分行输出。
4. 补充 pytest、cargo/rustc、go test、Jest、Vitest 的真实失败样本。Bash/Grep 阈值先保持现状，再对照 18,000–20,000 字符方案的二次读取率与总输入量。

**验收**　60,000 字符 MCP 样本可从预览定位脱敏后的完整内容，末尾异常可见。验证落盘失败、单长行、分页、恢复后的前缀一致性及图片引用。重点测试 [outputPreview](test/outputPreview.test.ts)、[toolResultTrimState](test/toolResultTrimState.test.ts)、[requestPrep](test/requestPrep.test.ts)、[readSessionTool](test/readSessionTool.test.ts)、[agentTool](test/agentTool.test.ts)。

### 05 · 收紧 Edit 自动容错，汇总 MultiEdit 错误

**入口**　[FileEditTool](src/tools/FileEditTool/FileEditTool.ts) · [MultiEditTool](src/tools/MultiEditTool/MultiEditTool.ts) · [fileState](src/tools/fileState.ts) · [路径安全](src/tools/pathSafety.ts)

- 保留精确子串匹配及现有弯引号行为。新增容错只用于精确匹配失败、`replaceAll !== true`、完整行且全文件唯一的场景。优先处理可确认无歧义的行尾空白差异。缩进调整仅在所有非空行具有同一可逆前缀变化、替换后相对层级明确时考虑。
- 混合 Tab 与空格、语义敏感空白、Unicode 标点差异、疑似行号前缀和多候选位置，不能确认时给出原文片段与行号，让模型修正。不得仅凭唯一命中将破折号、负号、全角空格或真实数字列自动改写。
- 两个工具共用返回原文真实 `start`、`end` 与匹配方式的定位逻辑。目前二者按 `oldString.length` 拼接，长度不同会导致误删或残留。用真实区间检查重叠，按位置逆序应用。
- MultiEdit 对同一份原始内容收集未命中、多命中、空输入和重叠项，逐项标明索引，限制诊断片段总长。任何一项失败都不落笔。保留配置密钥还原、编码、换行、目标复核、写前备份和 Diff。

**验收**　覆盖正反例、局部子串、重复片段、CRLF、Python/YAML、Makefile、Markdown、TSV、符号链接及并发外部修改。检查整个文件的最终字节、失败时零修改和 `/rewind`。参考 [tools](test/tools.test.ts)、[fileToolLineEndings](test/fileToolLineEndings.test.ts)、[fileToolSymlinkSafety](test/fileToolSymlinkSafety.test.ts)、[trackFileEdit](test/trackFileEdit.test.ts)。

### 06 · 压缩 MCP Schema，保留调用约束

**入口**　[MCP 包装器](src/services/mcp/toolWrapper.ts) · [API Schema](src/harness/toolApiSchema.ts) · [本地校验](src/harness/toolValidation.ts)

以实际序列化 UTF-8 字节衡量。先对大型样本清理不可达定义、重复说明与冗长示例，仍保留字段用途、单位、枚举和条件要求。只处理 Schema 节点，不能误删名为 `description` 的真实业务参数。复用处理后的 API Schema 做声明和预算，原始输入及校验依据保持不变。

本地校验只覆盖部分 JSON Schema 语义。不得为满足字节目标直接清空有效 `$ref`、折叠任意深层对象或移除 `oneOf`、`anyOf`、`allOf`。无法安全缩短时保留原定义。先记录仍然超预算的真实样本，再决定是否需要额外的 Provider 适配。

**验收**　小 Schema 不变，大 Schema 逐项记录压缩前后体积。覆盖引用链、循环引用、嵌套数组、联合类型、业务字段同名和中文描述。比较正确调用与错误调用，确认无悬空引用、无原对象突变。参考 [mcpToolWrapper](test/mcpToolWrapper.test.ts)、[toolValidation](test/toolValidation.test.ts)。

## 四、第二阶段 · 执行效率与并发

### 07 · Bash 非交互执行、超时尾输出与 cwd

**入口**　[BashTool](src/tools/BashTool/BashTool.ts) · [Bash 提示词](src/tools/BashTool/prompt.ts) · [权限](src/harness/permissions.ts) · [风险分类](src/harness/risk/bash.ts) · [后台任务](src/services/backgroundTasks/registry.ts)

1. 默认使用 `GIT_TERMINAL_PROMPT=0`、`PAGER=cat`、`GIT_PAGER=cat`、`GH_PAGER=cat`，尊重明确覆盖。保持现有 Git 编辑器、环境清理和平台处理。stdin 已关闭，分页器默认值只能减少部分交互等待。
2. 超时转后台时保留任务 ID、输出路径及状态，附最近约 30 行、最多约 2,000 字符的脱敏输出并清除终端控制序列。当前 stdout 和 stderr 分开收集且各有容量上限，简单拼接后切尾会丢失时间顺序和超限后的新输出。按到达顺序维护有界尾部，验证跨块文本与脱敏。显式后台、用户手动转后台和硬超时仍各守原有语义。
3. 加入可选 `cwd` 与 `workdir` 别名，相对目录从会话工作目录解析。把同一个实际执行目录用于风险分类、相对路径规则、拒绝规则、审批展示、写目标提取、文件历史、前后台启动和同命令服务识别。会话工作区边界、项目数据目录和后续命令默认目录保持不变。不能让用户传入的目录自行扩大授权范围。

**验收**　子目录写入后可回滚，越界和符号链接按现有权限处理。两个目录启动同名服务互不误停。超时前输出能在返回值看见，之后的输出仍写入后台文件，无密钥泄漏。参考 [bashShell](test/bashShell.test.ts)、[bashToolWriteTargets](test/bashToolWriteTargets.test.ts)、[permissionModes](test/permissionModes.test.ts)、[backgroundTasks](test/backgroundTasks.test.ts)、[tools](test/tools.test.ts)。

### 08 · 仅在模型仍能看到原文时去重 Read

**入口**　[FileReadTool](src/tools/FileReadTool/FileReadTool.ts) · [fileState](src/tools/fileState.ts) · [请求准备](src/harness/requestPrep.ts) · [历史选择](src/harness/contextBuilder.ts) · [裁剪账本](src/harness/toolResultTrimState.ts)

`readPageState` 已复用经文件状态验证的整文件内容。目标是减少重复发送的文本，同时保留 Edit 的新鲜度检查。当前每行和整页均有输出限制，磁盘缓存中有全文不能证明模型看过全文。

- 在会话内关联文件版本、实际完整交付的文本范围和结果 ID。仅对同版本、完整覆盖、原文仍在本次请求中的重复文本做精简。优先在能确认最终历史选择的位置决定，避免 FileReadTool 提前只返回存根，随后预算又把原文裁掉。
- 压缩、微压缩、历史裁剪、结果替换、换模型、外部修改、写入或回滚后重新核对。无法证明可见则返回正文。同批尚未交付的调用之间不得互相引用。图片、截断行和不完整页面不能当作完整内容。
- 保留权限检查、读取证明与文件记忆通知。已发送内容保持稳定，不追溯改写历史。测量长文件重复读取减少的输入量，同时检查模型是否因为存根反复请求。

**验收**　覆盖全覆盖、部分覆盖、未修改但历史被裁、长行截断、压缩恢复、外部替换和跨会话。逐次检查最终 Provider 请求中原文确实存在。参考 [readPages](test/readPages.test.ts)、[fileReadImage](test/fileReadImage.test.ts)、[contextPolicy](test/contextPolicy.test.ts)、[progressiveCompact](test/progressiveCompact.test.ts)。

### 09 · 先验证路径依赖计划

**入口**　[runToolCallsInOrder](src/harness/loop.ts) · [路径解析](src/tools/pathSafety.ts) · [文件历史](src/services/fileHistory/fileHistoryService.ts) · [现有并发测试](test/loop.test.ts)

本会话先交付可单测的依赖计算逻辑，下一会话接入真实执行。保留现有连续安全调用并发能力与并发上限 10。每项调用只在所有更早的冲突项完成后启动，后续调用不能越过全局独占项。

| 调用组合 | 第一版规则 |
|---|---|
| Read A + Read B，包括同一文件的只读操作 | 允许并行 |
| Read A + Edit B，Edit A + Edit B | 能证明资源独立时允许并行 |
| Read A → Edit A，Edit A → Read A，Edit A → Edit A | 按模型顺序串行 |
| Grep、Glob、只读 Bash、只读 Agent 与文件写入 | 先串行，搜索或命令可能访问正在修改的文件 |
| 非只读 Bash、Computer、Browser 写、交互、未知副作用操作 | 全局独占 |
| 其他已支持的安全只读组合 | 保持现有工具分类和输入级判定 |

以工具真实访问目标为准，考虑相对路径、符号链接、同一文件的别名、尚不存在的写入目标和 Delete 删除链接本身的语义。不能证明独立时保留串行。调度不得代替权限判定或写入前目标复核。

**验收**　用可控的异步任务验证启动顺序和最大并发数，覆盖 `Read A → Edit B → Read B → Edit A`、同一资源多次读写、全局独占前后、分类失败、路径别名和超过 10 个调用。避免仅靠固定毫秒阈值判断是否并行。

### 10 · 将调度接入 ToolRunner 与会话生命周期

**入口**　[ToolRunner](src/harness/toolRunner.ts) · [RecordStream](src/harness/recordStream.ts) · [权限门](src/harness/permissions.ts) · [桌面审批队列](src/desktop/renderer/paneSession.ts) · [会话运行时](src/runtime/createRuntime.ts)

- 仅在 AgentLoop 内调度，复用 `run()` 与 `runTool()` 的单一在途约束。保留逐调用校验、审批、Hook、写前备份、目标复核和结果确认。存在会影响其他调用的 Hook 时先串行。桌面已支持多审批请求，先验证队列与逐项取消行为，再判断是否还需要互斥。
- 区分实时进度、实际执行顺序、持久化事件和模型回放顺序。当前 `Promise.allSettled` 保持返回数组顺序，ToolRunner 在执行期间已经写记录。仅排序返回数组无法保证记录顺序。先定义记录提交点，保证调用先于结果、每个 ID 只结算一次、模型按调用顺序收到结果。不得为排序把写前审批记录延迟到文件写入之后。
- 中断后停止派发，等待已启动任务结算，区分拒绝、取消、执行错误和记录写入错误。保留 `afterResultRecorded` 的确认时机。验证并发操作共享的文件读取状态、任务状态和会话记录不会互相覆盖。

**验收**　用逆序完成、审批拒绝、Hook 阻断、混合异常与取消场景检查 JSONL、重开回放、桌面审批、Diff 和 `/rewind`。重点测试 [loop](test/loop.test.ts)、[loopAbort](test/loopAbort.test.ts)、[recordStream](test/recordStream.test.ts)、[rendererPermissionView](test/rendererPermissionView.test.ts)、[fileHistoryService](test/fileHistoryService.test.ts)。

### 11 · 有条件地提前启动只读操作

**入口**　[AnthropicProvider](src/config/providers/anthropicProvider.ts) · [ResponsesProvider](src/config/providers/responsesProvider.ts) · [OpenAIProvider](src/config/providers/openaiProvider.ts) · [重试](src/config/retry.ts) · [AgentLoop](src/harness/loop.ts)

先量出“首个完整调用到响应结束”的可重叠时间。只对存在明显等待且可隔离的场景做实验。**若收益不足或取消语义无法保证，保留流结束后调度，记录实验结论即可。**

| Provider | 候选触发点 | 限制 |
|---|---|---|
| Anthropic | `content_block_stop` | 已确认对应 tool_use、ID、名称和完整参数，最终响应可核对 |
| Responses | `response.output_item.done` | 只接受完整 function_call，核对最终 output 和 call_id |
| Chat Completions | 默认等待流结束 | 索引可交错；新 index、JSON 暂时可解析均不构成完成信号 |

- 仅考虑已完成校验、确定无需弹窗、没有相关 Hook 或顺序冲突的本地读取。不能越过更早的写入、未完成调用或独占操作。首版排除 Bash、WebSearch、MCP、Agent 和桌面操作。
- 直接执行 Read 会改变 `readFileState`、`readFiles` 和记忆通知。提前工作限于可隔离的数据读取，正式执行前核对文件版本、调用身份、参数和权限。流成功且助手消息落盘后，经正常 ToolRunner 路径提交状态和结果。
- 每次请求尝试独立持有取消信号和预读结果。失败重试、模型回退、输出上限升级、用户中断和会话关闭时取消并回收未完成工作。清空 Promise 集合不足以停止 I/O，也无法撤销共享状态修改。

**验收**　模拟交错参数、重复 ID、完成后断流、重试、取消、文件变化和写后读。验证每个工具最多执行一次、失败尝试不留读取证明或记录、用量按真实请求尝试结算。与原调度对比端到端时延，保留无提前执行的对照组。

## 五、验收与交接

### 12 · 用同一组任务对比基线和候选版本

开发前确定样本，验收时保持模型、端点、上下文窗口、推理强度、权限模式、MCP 清单、项目初始文件和任务输入一致。分别记录冷启动与缓存已预热的结果。先跑可重复的本地回放，再在可用端点上重复真实任务。注明每组样本量、失败次数和未覆盖的协议，不把模拟结果当成在线效果。

| 任务组 | 最少覆盖场景 | 主要观察量 |
|---|---|---|
| 工具发现 | 无 MCP、大型 MCP、只用内置工具、首次 Browser、重复调用、会话引用、切换模型 | 声明字节、搜索轮次、调用成功率、缓存读取与费用 |
| 异常恢复与编辑 | 错工具名、畸形参数、拒绝、空白差异、多处失败、歧义文本 | 自纠正次数、整轮失败率、最终文件是否逐字正确 |
| 输出与重复读取 | 长日志尾部失败、MCP 大结果、跨页会话、长文件重读、裁剪后重读 | 二次读取次数、实际输入量、关键证据是否可见 |
| 命令与并发 | 两个子目录、超时转后台、同路径依赖、跨文件编辑、流中断、取消与回滚 | 首个工具启动时间、工具等待、总时延、记录与文件一致性 |

每组同时报告任务成功率、模型请求数、工具首调成功率、重试和压缩次数、端到端时延中位数。样本充足时再给 P95。区分请求体字节、本地 token 估算和实际用量。按 [usage.ts](src/harness/usage.ts) 的 `promptTokens()`、`cacheHitRate()` 汇总未缓存输入、缓存写入和读取，未报告的缓存写入保留缺失状态。按实际请求统计费用，计入搜索、重试、压缩和子代理，不重复累计整轮汇总。

**决策标准**　出现未授权执行、错误修改、上下文缺失、重复执行、回滚或协议配对错误时，先修复再验收。对会增加额外轮次、降低缓存命中或增大复杂度的策略，按任务成功率、总费用与总时延决定取舍。未获得真实样本时保留“待验证”，不给出固定提速或降本承诺。

### 13 · 综合回归与交接

每个开发会话先运行对应的聚焦测试，跨层变更当次就跑类型检查和全量测试。使用 `npm test` 让子进程获得隔离的临时目录，写入样本放在临时项目。最终验收再从完整工作区执行以下检查。

```bash
npm run typecheck
npm test
npm run build
npm run build:desktop
```

- 类型检查与构建核对 Provider、协议和桌面边界。全量测试覆盖共享运行时、回放、权限和取消。桌面实际检查多审批、工具结果展开、跨会话切换、后台输出、Diff 与回滚。
- 同步更新用户可见行为对应的 `README.md` 和工具说明。遵守项目提交范围，独立审查文档不随功能提交自动纳入。
- 每个会话交接时写清已完成范围、改动文件、验证结果、未覆盖场景及下一会话依赖。若实现偏离本文，记录实际行为与依据，后续以当前源码和测试为准。
