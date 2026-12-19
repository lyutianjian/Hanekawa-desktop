# AGENTS.md

This file provides implementation guidance for Codex and other coding agents when changing Hanekawa. Hanekawa (package `hanekawa`) is a self-hosted coding agent with an Electron desktop app. It supports persistent sessions, permission-gated tools, subagents, skills, MCP, and context compaction. User-facing behavior belongs in `README.md`.

## Commands

Requires Node.js 24+. Desktop runtime is pinned to Electron 45.2.1 (macOS 13+, 64-bit platforms). Run `npm install`

```bash
npm run start:desktop
npm run typecheck
npm run build
npm run build:desktop
```

Run only tests relevant to the task by default. Run the full suite (`npm test` without a file filter) only when the user explicitly requests it, including for shared or cross-layer changes.

```bash
npm test -- test/<file>.test.ts
npm test -- --test-name-pattern="pattern" test/<file>.test.ts
```

Tests use `node:test`/`node:assert`; there is no lint script. TypeScript configs are intentionally split across base, build, preload, renderer, and DOM tests—keep their `rootDir`/`exclude` boundaries intact.

Use `npm test` for focused runs too: `scripts/test.mjs` gives child processes a disposable home/temp root and removes it on success, failure or interruption. Test fixtures must use scratch project paths for writes, never the repository's `process.cwd()`.

## Architecture

```text
desktop/ -> runtime/ + harness/ -> config/providers/
                |       |
          sessions/  prompts/  tools/  services/
```

- `harness/`: agent loop, context, permissions, tools, hooks, compaction.
- `runtime/`: project/session lifetimes, queues, commands, protocol.
- `sessions/`: JSONL records through `RecordStream`.
- `prompts/`: prompt composition and budgets; never imports `harness/`.
- `config/`: settings, models, routing, retries, providers.
- `tools/`: one directory per built-in (`GrepTool/`, `FileEditTool/`, ...) plus shared helpers at the root, all registered in `src/tools/index.ts`. A shell may add tools the shared registry cannot build through `BootstrapOptions.extraTools` — the desktop's `Browser`, which needs a window; such a tool reaches its host through a pure-type interface in `runtime/protocol/`, never by importing Electron.
- `services/`: project context, file history, background tasks, skills, memory.
- `desktop/`: Electron main, preload, shell host, renderer.

`services/` may depend on `tools/`, not the reverse. The harness uses `RecordStream`, never `SessionStore` directly. Keep decisions in the owning runtime/model layer, not Electron entry points or views.

## Runtime and sessions

- Share one `ProjectRuntime` per `cwd`; `ProjectDirectory` must not duplicate it. Settings and agent definitions are read live; MCP containers/tool arrays are mutated in place.
- A session scope has a working dir (tools, Bash, permission workspace boundary) separate from its project dir (data dirs: plans, memory, spill, transcripts, diagnostics, sessions). `SessionMeta.coordination` carries role/threadId/workingDir and must be set before a lane opens.
- Each conversation owns its scope, pane, bridge, permission gate, prompt cache, loop, tool runner, context builder, and record stream. Never share these across sessions or subagent runs.
- `agent.contextManagement` and `permissions.mode` are snapshotted when a session scope is built; reloads do not change open sessions.
- Lifecycle order: install a replacement runtime before disposing the old one; interrupt a pane before releasing its scope; close the workspace before the project; await already-closing projects in `shutdownAll`.
- `main.ts ensureProject` is the only bootstrap path. It registers roots in `~/.hanekawa/projects.json` in added order; startup always opens a new empty session and uses a registered or explicit root, never bare `process.cwd()`.
- The global workspace (最近) keeps its identity and data keyed by the home directory; its sessions run in `~/Documents/hanekawa`, resolved through `getDefaultWorkingDir` and created when opened. Use `projectIsGlobal`, never display-name matching. The sidebar reads the registry and global session index live; only `remove-project` removes an added project row.
- Startup moves the pre-rename data once (`utils/legacyDataMigration.ts`) and the Electron `userData` preferences (`desktop/userDataMigration.ts`): `~/.myagent` and `~/Documents/myagent` are renamed only when the new path is absent, thread worktrees stay where git and coordination records already point, and the old worktree root is removed only when empty. The running app resolves no old path; `<cwd>/.myagent` is not read and the user moves it by hand.
- Resolve root-keyed commands through `ShellHost.cwdForRoot` or `ensureEntryForRoot`, never `knownCwdForRoot` alone.
- Closing a lane releases a runtime but does not delete the session or stop project background tasks. Use the dedicated session/project deletion paths so all artifacts are removed.
- On macOS/Windows ordinary window close hides the live window. Windows requires a valid tray; otherwise retain the visible window. Dock/tray recovery shows the same window. Explicit quit retains `QuitCoordinator` draining, and system session end is never blocked. The last lane does not quit the desktop app.
- Desktop `PowerSaveController` owns one `prevent-app-suspension` request across all controller turn/compaction activity and non-Monitor running project tasks. Bind lanes by controller identity, projects through `ProjectDirectory` add/closed callbacks (including closing entries). Keep activity facts Electron-free, renew on real resume, and dispose in quit finally. Visibility and renderer messages never control demand.
- Browser panel views stay attached to the main window across hide/show; only tabs not requested by the panel use `BrowserTabHost` parking. Before the first input per WebContents/document generation, wait for a real CDP frame so hit testing is ready; Stop/navigation cannot dispatch late input. `capturePage` fallback uses `stayHidden`, not an extra permanent power request.
- Native `Computer` uses our `native/computer/ComputerBridge.swift`, compiled by `copy-computer-assets.mjs` and shipped outside ASAR. `DesktopComputerHost` owns the global queue, process leases, per-session app consent and chat-owned bindings; native stdio is private and validated. Never restore CLI passthrough or execute model JavaScript in a Node context. Every observation/action attempt consumes old snapshot refs; actions return fresh AX evidence, never automatic retries. Screenshot coordinates are window-local points with explicit pixel mapping. Reap bindings and session app approvals on session switch, close lanes through the common detach path, and await helper termination before another desktop action or quit.
- Electron clipboard writes are asynchronous: context-menu actions await them and report failures. Sandboxed preload bundles may require only Electron; do not depend on removed Node shims (`Buffer`, `events`, `timers`, `url`, or `setImmediate`). Build preload for Node 24 and renderer for Chromium 156.
- Before the single-instance lock, `fixUserDataPaths` creates and fixes both Electron `userData` and `sessionData` to `appData/hanekawa`; keep legacy migration. `clean:dist` removes only script-relative `dist`, never icon sources in `build`.

## Coordination

- One coordinator session per project (pointer in `<projectData>/coordination/coordination.json`, file-locked); threads are ordinary sessions. Thread worktrees live under `~/.hanekawa-worktrees/<projectDataKey>/<threadId>` on branch `hanekawa/<slug>-<threadId>`.
- Coordination tools reach the host through the pure `CoordinationHost` interface (`runtime/protocol/coordinationHost.ts`), injected via `extraTools` and gated by `Tool.sessionRoles`.
- Turn origins are `user|coordinator|wake`; coordinator messages are never steered into a user-driven turn. Wakes go only through the wake engine/`decideWake`, not background notifications.
- Board snapshots and thread notes reach the coordinator as `coordination_update` records, delivered at step boundaries (and before a user/wake message) via `peekCoordinationUpdate` then `ackCoordinationUpdate` after the append; unsent snapshots coalesce, sent ones are never rewritten (cache prefix).
- The shell pushes `coordination-threads` to the renderer, coalesced per root. Notes are wrapped in an app-added `<thread-note>` marker, parsed by `renderer/model/threadNotes.ts` into cards; keep the two in step.
- Merges run in the app via git, never through the model: dirty main tree refuses, conflict runs `git merge --abort`.
- Thread/coordinator sessions refuse `/clear`, `/resume` and session switches. Deleting a thread marks it stale; deleting the coordinator ends the project's coordination: every thread session and worktree and the coordination directory go with it.
- The six scheduling settings are global only: `routing.coordinator` / `routing.thread` and `agent.coordination` in `config.json`, never a project layer or override. A session's explicit pick is `SessionMeta.coordination.modelOverride` / `effortOverride` — its own, never a project default — and `runtime/sessionSelection.ts` is the one resolver every open, rebuild, restart and cold-delivery path goes through. The retired per-project fields are read only by `config/coordinationMigration.ts`; a migrated conflict is reported where the user fixes it (the 线程调度 card), not resolved by picking a value.

## Loop, tools, and context

- `AgentLoop.run()` and `runTool()` use the shared enqueue path and one in-flight guard. Preserve abort/error and `tool_result` semantics.
- `ToolRunner` settles approval, result, and post-use records for every failure, denial, abort, or hook block. Only the loop batches contiguous safe calls.
- Provider replay data on assistant messages — `thinkingBlocks` (Anthropic), `reasoningDetails` (Chat Completions), `responseItems` (Responses) — is read only by its own payload builder, and the opaque ones only for the model that wrote them.
- Repair unmatched `tool_use`/`tool_result` pairs before provider calls. A model switch invalidates model-dependent prompt/cache state; changed compaction context needs a fresh token count.
- A turn that ends on a provider error appends a `turn_failure` record from `SessionController` (raw error, status, code, model, endpoint); its Chinese wording and kind live in the renderer's `model/turnFailure.ts`, so wording changes never rewrite history. `SessionMeta.lastTurnFailed` (cleared by the next user message) feeds the sidebar 「失败」 badge for sessions that are not open.
- Compaction retains the latest user message. Keep inputs and their references pending across provider fallback until a valid foreground response arrives. Automatic failures are fail-open behind the per-session circuit breaker. Cache sources and module state never cross sessions, streams, or projects.
- File tools read through `src/tools/textFile.ts` and write through `writeTextFile`: normalize reads to LF, preserve encoding/line endings on write, and keep `Read`'s whole-file state available to `Edit`.
- Every built-in tool is a `src/tools/<Name>Tool/` directory: the implementation, and a `prompt.ts` holding its description plus any tool-name constants. Descriptions name every accepted parameter and every capability the model's Claude Code prior expects but this tool lacks.
- `src/tools/inputAliases.ts` normalizes input before permissions, hooks, display, records, or execution read it. Renaming an alias onto a real parameter beats dropping it; dropping is for keys no parameter could honour. The prompt's shell line comes from `describeShell()` in `src/tools/BashTool/BashTool.ts`.
- Project instructions are `~/.hanekawa/AGENTS.md`, then `CLAUDE.md`/`AGENTS.md` walked upward from `cwd`, first match per directory, outermost first. With the `MEMORY.md` index they open the conversation as one `<system-reminder>` message, prepended after the budget cut — never in the system prompt. It is durable, not transient. The global file is snapshotted once per session id in `createRuntimeFactory` (feeding both that message and the memory section's wording); repo files follow `reloadSettings`. That index snapshot is never rewritten: another session's change to `MEMORY.md` reaches an open session as a durable `memory_update` record (added/removed lines) at a step boundary, through the per-session `MemoryIndexWatch`, which acknowledges a snapshot after its record is appended and can include the session's own edits, and the post-compact restore restates every change since the snapshot.

## Permissions and configuration

- Modes are `default`, `plan`, `auto`, `bypass`, plus internal `readonly` (built-in subagents and the coordinator scope, whose mode is locked via `PermissionGate` `lockMode`); thread scopes start in `auto`. `acceptEdits` is a legacy alias read as `auto` by `settings.ts` and `agentDefinitionLoader.ts`; never reintroduce it.
- A call is graded `readonly`/`normal`/`risky`/`critical` by the pure classifier in `src/harness/risk/`; `PermissionGate` only combines that grade with rules and mode (order and table in README "Permissions"). The gate never analyzes commands itself.
- A deny rule is absolute in every mode and never becomes a prompt. `critical` never gets allow, except in `bypass`, which refuses only a mass delete (`MASS_DELETE_CODES`: a root, home or workspace directory, or a recursive delete whose target is only known at runtime). `bypass` and `readonly` never ask: `bypass` ignores ask rules, `readonly` denies on them. Persisted allow rules cover `normal` only; `risky` memory is per-session and exact; `critical` is never remembered.
- Workspace boundaries use realpath of the nearest existing ancestor. File rules match resolved absolute paths; `Read`/`Edit` deny rules also apply to paths extracted from Bash. Cover new classifier behavior with the table-driven tests and the invariants in `test/permissionModes.test.ts`.
- Project-layer `permissions.mode` and `mcp.trustedServers` are ignored. `Config` must not expose `permissions.mode`. Preserve `WebFetch` host scoping (same-host redirects only) and tool-family rule aliases (`Edit` → write tools, `Read` → `Grep`/`Glob`).
- `config.json` is global only. Models, endpoints, routing, and `agent.*` belong in `ConfigService`, which reads only global config and legacy user settings. Ignore these fields in project/local settings; never automatically import or archive repository config. Report legacy project files for manual review and import after backing up the global file.
- Settings groups concatenate/union across layers, except `skills.disabled`, which is replaced per layer. Provider construction stays in `src/config/providers/registry.ts`.
- Preserve provider capability checks, retry/fallback propagation, and reference repair when models/endpoints are deleted.

## Protocol and desktop

- `src/runtime/protocol/` is Electron-free; wire values survive `structuredClone`, commands use strict schemas, and dispatch is exhaustive with `assertNever`.
- Renderer code must not value-import `harness/`, `services/`, `sessions/`, or `commands/`. Put pure decisions in `renderer/model/`, DOM/event wiring in `renderer/dom/` or the app shell, and settle every blocking request.
- One `BrowserWindow` multiplexes pane lanes over one transport; desktop `ShellHost` owns cross-project topology and all lane exits use the common detach/dispose path.
- Settings changes follow `mutate -> save if config changed -> reload -> after-reload action -> optional refresh/rebuild`, with unique change kinds, optimistic pending state, and one wire scope per category (except renderer-local `appearance`).
- Window views derive identity from `WireLaneInfo`. Context occupancy uses `AgentLoop.getContextBudget().usableContextWindow`, not the raw model window. `open-in-editor` resolves the real `entry.cwd` through `getDefaultWorkingDir`.
- `TokenUsage`'s three input fields are disjoint: uncached input, cache writes (`cacheCreationInputTokens`, optional — absent means the provider does not report writes, never zero writes), cache reads. Add them only through `promptTokens()`, and take the hit rate only from `cacheHitRate()`, whose denominator is that same sum: a write is a miss that was paid for. Usage arithmetic preserves absence rather than materializing a zero.
- Context occupancy is `promptTokens(usage.lastRequest)`, pushed through `RecordProxy.onRequestUsage`. Restore a resolved session with the synchronous `SessionStore.loadSessionUsage` snapshot before accepting live increments; an async restore must never discard history when a new request wins the race. Provider adapters settle each attempt through `ModelRequest.onUsage`, `withPricing` prices that actual provider, and `requestModel` supports providers that only return usage. Persist each spend once as `request_usage`; new `turn` events have `usageRecorded: true`, and new compact events describe compaction without repeating its spend. Old metrics remain readable. Foreground spend goes through `onRequestUsage`, auxiliary and child requests through `onAuxUsage`; a child's `usageReported` transcript is display data, not another charge. Late usage belongs to its session even after a runtime rebuild. Preserve `UsageCost.incomplete` when an attempt has no complete usage. Never add the end-of-run figure again.
- The desktop readout pairs a cumulative count with the *last request's* hit rate; the session-cumulative rate lives in the hover. A cumulative rate can only fall — the cold first request, every compaction and every subagent prompt sit in its denominator forever — so it answers how the session went, not whether the cache is working now.

## Renderer invariants

- `<cwd>/.hanekawa/` holds only user-written project configuration; nothing at runtime creates it. Runtime data (sessions, tool-result spills, attachments, plans, diagnostics) and personal settings (`settings.local.json`, `agents.local/`) live under `getProjectDataDir(cwd)` = `~/.hanekawa/projects/<key>/`; global settings/config under `~/.hanekawa/`. Session records normally append to JSONL. Install a compact boundary before pending input under the transcript lock so older readers see the same suffix. Preserve unrelated lines verbatim during boundary insertion and restore updates. `resolveToolPath` only resolves paths: global files are readable, writes still go through the permission gate. Tool outputs and background notifications redact configured API keys through `ConfigService.redactToolOutput`; global config edits use `tools/configFileView.ts` to preserve hidden keys. Broad searches skip runtime data, explicit paths do not. `SessionStore.init()` migrates legacy `<cwd>/.hanekawa/` runtime entries (`sessions/legacyProjectData.ts`): copy, verify, then delete; never overwrite.
- `/rewind` restores from per-session file history in `~/.hanekawa/file-history/`, never from the worktree: write tools call `trackFileEdit` *before* writing, `makeSnapshot` opens a snapshot per turn, and restores are addressed by `messageId`. Only files the agent's tools touched are captured. Keep backups deduplicated by version, collect a backup only once no surviving snapshot names it, and keep every per-file failure local — there is no session-wide disable.
- Changes to `hasOverlay` or `isStreaming` call `onShellChanged`. Streaming turns post `session-event` and `snapshot`; keep frame/render-signature work bounded.
- A failed renderer action goes through `reportError` in `app.ts`: beside its source when `model/errorReport.ts` says that place (projects page, thread list, merge bar) is on screen, otherwise in the toast stack (`#toasts` in `#canvas`, above the rewind layer, below the viewer). Never `activePane()?.note(...)` for window-level actions: that pane may be behind another screen.
- Every popover closes three ways: a press outside it (`dom/dismiss.ts`'s `onPressOutside`, scoped to the popover **and its trigger**, never to the bar around them), `focusout`, and Escape. A `focusout` with `relatedTarget === null` is the view's own repaint and must be ignored, and a `focus()` inside a paint goes last — it fires `focusout` synchronously, and a handler that repaints in answer re-enters the paint.
- Reuse the existing renderer model/view helpers, styling tokens, overlay behavior, and focus rules. Prefer pure model tests; DOM tests use `test/helpers/domStub.ts`.
- Markdown math is split in two: `renderer/model/markdown.ts` only *finds* TeX (a `marked` extension on a private `Marked` instance, four delimiter pairs) and `dom/markdownView.ts` typesets it with `katex.render` — the DOM-tree form, never `renderToString`, which `dom/dom.ts`'s innerHTML ban rules out. `katex.css` and its woff2 are copied out of `node_modules` by `scripts/copy-desktop-assets.mjs`, woff/ttf sources stripped.
- Shell code colouring lives in `renderer/model/syntax.ts`: Shiki's synchronous core with the JavaScript regex engine and only the shellscript grammar, its theme colours `var(--syntax-*)` strings mapped to `.syn-*` classes, so hex values exist only in the `styles.css` token blocks. Never switch it to `codeToHtml` or to async/worker highlighting.

## Workflow and conventions

### Commit scope

- Commit Hanekawa source code, tests, and the scripts, configuration, dependencies and assets required to build or run the project. Computer Use product code and its tests remain in scope.
- The only documentation allowed in commits is the repository root's `AGENTS.md` and `README.md`. Include related updates with the feature or fix. Keep all other documentation local, including plans, specs, comparisons, optimization notes and review reports.
- Exclude reference materials, the entire `computer-use-reference/` directory, archives, screenshots, mockups and standalone demos such as `pelican-bike.html`.
- Stage explicit paths or hunks and review `git diff --cached --name-status` before committing, including deletions and renames. Never force-add ignored material. Leave unrelated local files and edits intact.

### Development

Read the owning module, nearest tests, and relevant types before editing. Reuse existing helpers, registries, DTOs, and model functions. Preserve unrelated worktree changes.

- Use `.js` extensions for relative imports.
- Import strict schemas from `zod/v3`.
- `AGENTS.md` is the only guide this repo keeps. The runtime still reads `CLAUDE.md` from *other* projects; there is no second copy here to maintain.

### Test maintenance

- Do not add a test by default for every change. Before adding one, identify a concrete regression the existing suite would miss. For minor styling, wording, or behavior-preserving refactors, use existing checks or direct verification unless a specific risk warrants coverage.
- Keep the smallest case that catches the regression. Prefer extending an existing assertion or table in the nearest suite. Create a new test file only for a separate responsibility or a real isolation requirement.
- Test observable behavior through production code. Avoid reproducing implementation logic, pinning entire stylesheets or wording, or repeating the same assertion across layers unless each layer can fail independently.
- When replacing or removing behavior, update or delete obsolete cases and unused fixtures in the same change. Consolidate overlapping cases while preserving distinct failure modes.
- Run focused tests for the affected behavior and `npm run typecheck` for shared or cross-layer changes. Reset module caches when tests change environment, project, or session scope.
