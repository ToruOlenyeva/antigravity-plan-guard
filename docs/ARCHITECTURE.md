[English](ARCHITECTURE.en.md) | [简体中文](ARCHITECTURE.md)

# Antigravity Plan Guard 架构设计规范

本文档详述 Google Antigravity 2.0 方案先行零信任门禁系统（`plan-guard`）的底层架构、生命周期钩子执行机制以及状态机演进模型。

---

## 1. 总体架构拓扑

Plan Guard 基于 Antigravity 插件系统的钩子架构进行轻量级无侵入切入，在智能体思考周期与工具调用周期之间构建安全护城河。

```mermaid
graph TD
    User["用户输入 / 任务启动"] --> Hook1["PreInvocation 钩子 (pre-invocation-inject.js)"]
    Hook1 --> Brain["智能体决策思考中枢"]
    Brain --> Hook2["PreToolUse 钩子 (pre-tool-use-guard.js)"]
    Hook2 --> Decision{"策略拦截网关"}
    Decision -- "只读操作 / 已确认" --> Engine["宿主工具执行引擎"]
    Decision -- "未授权修改 / 副作用" --> Deny["阻断并回掷方案引导提示"]
    Deny --> Brain
```

---

## 2. 核心设计原则

### 2.1 零信任原则（Zero-Trust Baseline）

任何涉及文件持久化、工作区内容变更或系统环境产生副作用的工具调用，均默认处于非受信任状态，直至捕获到明确的用户授权或方案确认标记。

### 2.2 方案先行保障（Plan-First Enforcement）

代码变更不得跳过方案对齐阶段。门禁系统在任务存在未完成清单项（如未闭环的 `todo` / 需求）时，在推理前置切面动态注入对齐指令，防止智能体在未形成完整设计前直接改写代码。

### 2.3 子智能体非受阻（Subagent Transparency）

只读调研类子智能体（如 `research`）或已被主流程显式授权的分支重构子会话，依据调用栈标记进行白名单穿透，杜绝次级智能体反复弹出确认弹窗造成交互阻塞。

---

## 3. 生命周期钩子契约

### 3.1 PreInvocation：方案状态分析与卡点注入

- <b>执行时机</b>：每一轮对话模型推理开始前。
- <b>核心职责</b>：扫描当前工作区任务卡点与对齐上下文；若存在未敲定事项，将安全提示注入系统动态上下文。

### 3.2 PreToolUse：执行前门禁拦截

- <b>执行时机</b>：模型输出工具调用意图之后，宿主实际执行之前。
- <b>核心职责</b>：解析即将被调用的工具名称与参数负载，匹配白名单规则与当前确认状态。若未达放行标准，返回拒绝指令并附带标准化操作指南。
- <b>只读命令白名单穿透</b>：除内置纯只读工具外，终端命令层在剥离无害标准错误流重定向（`2>/dev/null`、`2>&1`）后严格审计管道与文件写入重定向，精准放行本地纯只读查询（如 `git -C <path> status/log/diff/branch/show`、`dir`、`ls`、`grep` 等）与远程只读 SSH 巡检（在拦截 `docker run/exec/rm/stop/restart`、`qm start/stop/destroy/set/guest exec`、`pct exec` 与 `find -delete/-exec` 等远程变更/容器逃逸命令的前提下，放行 `docker ps/top/inspect/logs`、`dpkg -l`、`opkg list-installed`、`qm status/list/config` 及只读 `find` 等诊断段）。
- <b>会话级工作区独立固化（Per-Conversation Workspace Locking，前后台切换 100% 零串扰）</b>：由于 Antigravity 原生设置中「工作区外文件访问（Non-Workspace File Access）」将读取与写入捆绑控制，当搭配原生<b>极速 / 自动</b>预设开启全盘访问时，`plan-guard` 承担起了「允许全盘读取、严格把控工作区内外修改」的核心边界职责。为彻底杜绝用户在前台切换项目时后台运行中的对话发生工作区漂移，`resolveAndLockWorkspaceRoots()` 严禁读取 `lastActiveProjectId`、`lastSidecarProjectId`、`DevToolsActivePort` 或 `app_storage.json` 等前台焦点状态，而是严格通过当前会话自身的 `convId` 查询 `conversation_summaries.db`（及 `profiles.__meta__.convProjectMap[convId]`）锁定所属 `projectId`，汇总 `profiles[projectId].paths` 与 `~/.gemini/config/projects/<projectId>.json` 中的工作区目录并持久化固化至会话私有的 `guard-state.json`（`lockedWorkspaceRoots`）；子智能体会话则通过 `sender=<parentConvId>` 直接从父会话 `guard-state.json` 继承工作区与已批准权限。
- <b>后台隐式权限申请与按单精准放行（`extractScopeGrantsFromPlan` & `verifyToolCallAgainstApprovedGrants`）</b>：
  1. <b>修改工具隐式申请</b>：主智能体在 `ask_question` 弹窗中仅需用自然语言向用户说明要修改哪些内容，无需罗列 `edit_file`、`write_file` 等具体工具名，`guard.cjs` 会在后台自动挂起 `pendingGrants.allowMutatingTools = true` 与 `pendingGrants.allowWorkspaceWrite = true`。
  2. <b>按项目名/插件名/文件芯片自动映射外部目录与弹窗禁裸路径</b>：当方案涉及修改工作区外的内容时，主智能体仅需在方案中写明要修改哪些工作区外的项目名或插件名（如「修改 `antigravity-relay` 插件」，严禁在 `ask_question` 文本中直接暴露 `C:/Users/...` 等冗长绝对路径，且 `brain/<id>/scratch` 临时目录默认免申报），`lib/workspace-grants.cjs` 会在后台自动扫描已知项目名、`~/.gemini/config/plugins/<name>` 插件目录名、兄弟项目目录名、同回合聊天正文 `[文件名](file:///...)` 芯片及 `implementation_plan.md`，自动提升为对应的外部目录前缀存入 `pendingGrants.externalPathPrefixes`。
  3. <b>同意后按单放行与越界硬阻断</b>：用户点击确认后，`pendingGrants` 激活为 `approvedGrants`；后续写盘工具与非只读终端命令若指向 `lockedWorkspaceRoots` 内或命中 `approvedGrants.externalPathPrefixes` 则直接放行，若指向未申请的工作区外路径则立即返回 `{"decision": "deny"}` 硬阻断并要求补充申请。
- <b>单回合授权生命周期（Turn-Scoped Approval Lifecycle）</b>：针对同一任务回合内的多步写盘、代码构建及 `call_mcp_tool` 浏览器自动化等连续操作，一旦通过 `ask_question` 或显式指令授权，当前回合内已申请范围内的受控工具调用均连续放行；当智能体主动结束回合（触发 `Stop` 钩子：`terminationReason === "NO_TOOL_CALL" && fullyIdle === true`）或收到新一条人类非授权指令（`USER_INPUT`）时，门禁立即归零 `approved = false` 并清空 `pendingGrants` 与 `approvedGrants`（保留会话固化的 `lockedWorkspaceRoots`），杜绝跨回合无感知越权修改。
- <b>同回合正文防藏匿与防漏调 `ask_question` 确认弹窗唤醒守卫（Stop Hook Missing-Ask Guard）</b>：`syncTranscriptState` 通过 `hasAskInTurn`、`requestedAccessInTurn`、`hasPlanProposalInTurn`、`deniedGateInTurn` 与 `hasPlanOrAccessProposalInText`（结合 `hasExternalReadPathInArgs` 标记出方案前的跨区读取与工具调用）实时审计单回合弹窗状态；若主智能体在本回合未通过授权、已在正文提出修改方案并存在前置工具或路径访问，却未调用 `ask_question` 弹窗就试图结束回合（`NO_TOOL_CALL && fullyIdle === true`），`handleStop` 拦截并返回 `{"decision": "continue"}`（单轮限唤醒 1 次 `missingAskWakeupCount < 1`），强制唤醒智能体补调纯点击式 `ask_question` 确认弹窗。
- <b>后台终端防卡死本地日志尾监控（Stop Hook Log-Tail Stagnation Watchdog）</b>：由 [lib/stop-handler.cjs](../lib/stop-handler.cjs) 接管实现。当智能体调用非守护后台命令（`run_command` 转为后台任务 `task-XXXX`）并停止调用工具等待通知时，宿主触发 `Stop` 钩子且载荷为 `terminationReason === "NO_TOOL_CALL" && fullyIdle === false`。此时若后台命令衍生了未断开 `stdout/stderr` 管道句柄的子进程（如重启 Sidecar 服务后紧跟 `Invoke-RestMethod` 验证），PowerShell 主进程不会退出，导致宿主永远等不到进程结束事件而无限挂在 `1 task running`。`guard.cjs stop`（`lib/stop-handler.cjs`）在 Node.js 本地以 0 Token 开销轮询监控 `.system_generated/tasks/task-XXXX.log` 的字节增长状态：
  1. <b>持续输出期零打扰与健康长任务直通</b>：只要日志文件字节数（`stat.size`）持续增长且经 `isHeartbeatOnlyDelta` 校验包含实质性进展，立即刷新 `lastGrowthAt`、`lastMeaningfulGrowthAt` 与 `meaningfulGrowthCount`，绝不打断正常的长耗时编译、传输或下载任务；即使持续运行抵达 `maxWatchMs`（默认 `165s`）监听窗口上限，只要仍观测到近期实质推进（`meaningfulGrowthCount > 0` 且距上次实质推进未超过 `activeGraceMs`，默认 `20s`），也会直接静默返回 `{"decision": "allow"}` 将后续收敛交回宿主原生完成事件；若期间任务正常结束写入 `transcript.jsonl`，同样立即返回 `{"decision": "allow"}`。
  2. <b>日志尾静默与假死兜底判定</b>：当日志尾停止增长时，若尾部已出现服务就绪、JSON 响应闭合或交互式输入提示特征，静默满 `4s` 即判定挂起；普通输出静默满 `10s` 或零输出死锁满 `15s` 亦判定挂起；纯点号/旋转符心跳空转满 `45s` 判定假死；抵达 `165s` 窗口上限但缺乏近期实质推进的任务则触发防长挂巡检提醒。
  3. <b>带快照定向唤醒与免审批收割</b>：判定挂起或缺乏近期实质推进超时后，`Stop` 钩子返回 `{"decision": "continue", "reason": "..."}` 并附带最新 500 字符日志尾快照，强制唤醒智能体调用已被列入免弹窗白名单的 `manage_task(Action: "kill" / "status" / "send_input")` 终止僵尸句柄并完成最终回复（每个任务最多唤醒 3 次防止死循环）。
- <b>中英文用户语言自适应识别（Auto Language Detection）</b>：门禁引擎实时从 `transcript.jsonl` 逆向扫描最新人类输入提取语言特征（中文匹配 `/[\u4e00-\u9fff]/`，英文匹配拉丁字母），无输入记录时回退操作系统区域配置。在 `PreInvocation` 注入、`PreToolUse` 拦截原因以及 `ask_question` 确认提示中自适应输出纯中文或纯英文文案，并适配中英双语动作按钮（单方案：「`(Recommended) 确认执行 / 暂不修改`」vs 「`(Recommended) Confirm & Execute / Cancel`」；多方案：「`(Recommended) 采用方案 A / 采用方案 B / 暂不修改`」vs 「`(Recommended) Option A / Option B / Cancel`」）。
- <b>复杂度分级与卡片呈现策略</b>：简单任务（`≤ 3` 文件）免写 `implementation_plan.md`（不弹大卡片，直接正文解释 + `ask_question` 确认）；复杂任务（`> 3` 文件或多方案架构设计）放行写入 `implementation_plan.md` 工件，配合 `ask_question` 选项面板与回合结束自动挂载的 `Implementation Plan` 大卡片形成双层交互。

### 3.3 Implementation Plan 大卡片与原生 Proceed 按钮的前端生命周期

经对 Antigravity 2.0 宿主事件流（`transcript.jsonl`）与前端渲染状态的实测比对，`Implementation Plan` 大卡片与蓝色「继续 `Ctrl+↵`」（`Proceed`）按钮的底层生命周期规律如下：

1. <b>非独立工具，强绑定 Artifact 工件载体</b>：
   - 宿主工具箱中不存在独立的 `Proceed` 按钮工具；大卡片与该按钮是 `write_file` / `edit_file` 写入 `.gemini/antigravity/brain/<conversation-id>/` 工件目录（如 `implementation_plan.md`）并携带 `ArtifactMetadata` 时的专属 UI 附属控件。不落盘 Artifact `.md` 文件则前端无挂载载体，不会渲染大卡片。
2. <b>非阻塞写入与「回合结束（Yield Turn）」延迟挂载机制</b>：
   - `ask_question` 为回合内阻塞式工具（调用即刻挂起当前回合并渲染选项弹窗）；而 `write_file(implementation_plan.md)` 为毫秒级非阻塞调用，返回 `"Created file."` 后模型仍处于当前推理回合内。
   - 宿主前端在 `write_file` 调用瞬间<b>不会立即渲染大卡片</b>，而是将其暂存于当前回合队列中；<b>仅当模型彻底停止调用后续工具、主动结束当前回合（Yield Turn）的那一瞬间</b>，前端才会在该回合消息气泡底部挂载可点击的 `Implementation Plan` 大卡片。
   - 因此，当同一回合内先后调用 `write_file(implementation_plan.md)` 与 `ask_question` 时，在等待用户点击 `ask_question` 期间大卡片尚未挂载（此时可通过正文中的 `[implementation_plan.md](file:///...)` 链接芯片点击展开右侧分栏预览），待用户回答完毕且该回合结束时，大卡片即刻挂载落位。
3. <b>Go `proto3` 零值忽略陷阱与 `.metadata.json` 钩子级按钮物理剥离机制</b>：
   - <b>底层根因（Go `proto3` 零值特性）</b>：在 `language_server.exe` 二进制中，`ArtifactMetadata.RequestFeedback` 定义为 `protobuf:"varint,6,opt,name=request_feedback,json=requestFeedback,proto3" json:"request_feedback,omitempty"`。由于 Go `proto3` 将布尔值 `false` 视为默认零值（未设置），一旦磁盘上的 `implementation_plan.md.metadata.json` 存在 `"requestFeedback": true`，模型在调用 `write_file` 时传入 `RequestFeedback: false` 会被后端忽略，导致前端卡片右下角一直渲染蓝色「继续 `Ctrl+↵`」按钮；
   - <b>三阶物理覆写（`stripArtifactFeedbackButton`）</b>：`guard.cjs` 在 `PreToolUse`（写盘前预清理）、异步多阶守护进程（写盘后 `80ms / 250ms / 600ms`）与 `PostToolUse`（写盘完成回调）三道关卡直接通过 `fs.writeFileSync` 将 `<file>.metadata.json` 中的 `"requestFeedback"` 强制覆写为 `false`；
   - <b>无按钮纯净大卡片效果</b>：当磁盘 `.metadata.json` 被锁死为 `"requestFeedback": false` 后，即使该消息气泡处于聊天窗口最底部最新激活态，前端也<b>仅渲染宽大、可点击展开的 `Implementation Plan` 纯净大卡片，彻底剥离右下角的蓝色「继续 `Ctrl+↵`」按钮</b>。
4. <b>点击 `Proceed` 后的底层日志报文结构</b>：
   - 若用户直接点击「继续 `Ctrl+↵`」按钮，宿主向 `transcript.jsonl` 追加一条 `source: "USER_EXPLICIT", type: "USER_INPUT"` 记录，固定载荷格式为：
     ```text
     Comments on artifact URI: file:///.../implementation_plan.md

     The user has approved this document.
     ```
   - `guard.cjs` 的 `isUserAuthorized()` 同步兼容识别 `approved this document` 特征串，实现状态机授权收敛。

---

## 4. 接口协议定义

### 4.1 拦截决策响应契约

门禁脚本通过标准输出（stdout）向宿主返回 JSON 格式的判定决策：

```json
{
  "verdict": "allow",
  "reason": "Read-only inspection permitted"
}
```

阻断响应格式：

```json
{
  "verdict": "deny",
  "reason": "Modification intercepted: please present the diff and call ask_question first."
}
```

---

## 5. 目录与工程结构

```
plan-guard/
├── .gitignore
├── LICENSE
├── README.md
├── README.en.md
├── plugin.json
├── hooks.json
├── hooks.example.json
├── assets/
│   └── logo.svg
├── docs/
│   ├── ARCHITECTURE.md
│   └── ARCHITECTURE.en.md
├── lib/
│   ├── command-policy.cjs
│   ├── read-only-audit.cjs
│   ├── stop-handler.cjs
│   ├── workspace-grants.cjs
│   └── transcript-state.cjs
└── guard.cjs
```
