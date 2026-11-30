// Antigravity 全局方案审查门禁 (plan-guard) · Stop 钩子处理器与后台终端防卡死看门狗
const fs = require("fs");
const path = require("path");
const {
  resolveHostHomeDir,
  createEmptyGrants,
  mergeGrants,
  extractScopeGrantsFromPlan,
  hasPlanOrAccessProposalInText,
  readCurrentConversationPlanArtifact
} = require("./workspace-grants.cjs");
const {
  saveState,
  syncTranscriptState,
  readTaskLogSnapshot,
  isFastCompletionOrPromptTail
} = require("./transcript-state.cjs");

function readLogDeltaText(logPath, fromOffset, toOffset) {
  try {
    const delta = Math.max(0, toOffset - fromOffset);
    if (!delta || !logPath || !fs.existsSync(logPath)) return "";
    const readLen = Math.min(4096, delta);
    const start = toOffset - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const fd = fs.openSync(logPath, "r");
    try {
      const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
      return buf.slice(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return "";
  }
}

function isHeartbeatOnlyDelta(deltaText) {
  const cleaned = String(deltaText || "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\s]/g, "");
  if (!cleaned) return true;
  return /^[.\-\\|/*+=~_•·…⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]+$/.test(cleaned);
}

function bumpWakeupCount(latestStateObj, tid) {
  if (latestStateObj.state.activeBgTasks && latestStateObj.state.activeBgTasks[tid]) {
    latestStateObj.state.activeBgTasks[tid].wakeupCount =
      (Number(latestStateObj.state.activeBgTasks[tid].wakeupCount) || 0) + 1;
    saveState(latestStateObj.statePath, latestStateObj.state);
  }
}

function buildTailSnippet(snap, userLang) {
  const rawTail = String((snap && snap.tailText) || "").trim();
  if (rawTail) return rawTail.slice(-500);
  return userLang === "zh" ? "（暂无任何标准输出/错误输出）" : "(No stdout/stderr output yet)";
}

/**
 * 处理 Stop 生命周期钩子：负责回合状态复位、折叠外回复守卫、防漏弹窗唤醒及后台任务日志看门狗。
 */
async function handleStop(payload, deps = {}) {
  const reply = typeof deps.reply === "function" ? deps.reply : (obj) => obj;
  const detectUserLang = typeof deps.detectUserLang === "function" ? deps.detectUserLang : () => "zh";

  try {
    if (payload && payload.transcriptPath) {
      const synced = syncTranscriptState(payload.transcriptPath, payload);
      const reason = String(payload.terminationReason || "");
      if (reason === "USER_CANCELED" || (reason === "NO_TOOL_CALL" && payload.fullyIdle === true)) {
        const isSubagent = !synced.state.hasUserInput && synced.state.hasParentSenderMessage;
        let nextVoiceAwaiting = false;
        let nextVoiceGrants = createEmptyGrants();
        let nextVoiceContent = "";
        if (reason === "USER_CANCELED") {
          if (
            synced.state.isVoiceMode &&
            !synced.state.approved &&
            (synced.state.hasAskInTurn ||
              synced.state.currentAskStepFound ||
              synced.state.hasPlanProposalInTurn ||
              synced.state.hasPlanSinceLastReset ||
              (synced.state.pendingGrants && synced.state.pendingGrants.allowMutatingTools))
          ) {
            const planArtifactText = readCurrentConversationPlanArtifact(
              payload.transcriptPath,
              synced.state.hasPlanSinceLastReset || /implementation_plan\.md/i.test(synced.state.lastAssistantContent || "")
            );
            nextVoiceAwaiting = true;
            nextVoiceGrants = mergeGrants(
              synced.state.voicePendingGrants,
              mergeGrants(
                synced.state.pendingGrants,
                extractScopeGrantsFromPlan([planArtifactText, synced.state.lastAssistantContent || ""], synced.state.lockedWorkspaceRoots, resolveHostHomeDir())
              )
            );
            nextVoiceContent = synced.state.lastAssistantContent || synced.state.voiceProposedContent || "";
          }
        }
        if (reason === "NO_TOOL_CALL" && payload.fullyIdle === true && !isSubagent) {
          const wakeupCount = Number(synced.state.outerReplyWakeupCount) || 0;
          const toolCallsInTurn = Number(synced.state.turnToolCallCount) || 0;
          const lastHasTools = Boolean(synced.state.lastPlannerStepHasToolCalls);
          const finalLen = Number(synced.state.lastPlannerStepContentLen) || 0;
          const foldedLen = Number(synced.state.foldedToolStepSubstantiveLen) || 0;
          const hasFoldedMarkers = Boolean(synced.state.foldedToolStepHasFinalReportMarkers);

          const emptyFinalReplyAfterTools = toolCallsInTurn > 0 && (lastHasTools || finalLen === 0);
          const reportSwallowedInToolStep =
            (hasFoldedMarkers || foldedLen >= 240) &&
            finalLen < Math.min(120, Math.floor(foldedLen * 0.5));

          if (wakeupCount < 1 && (emptyFinalReplyAfterTools || reportSwallowedInToolStep)) {
            synced.state.outerReplyWakeupCount = wakeupCount + 1;
            synced.state.foldedToolStepSubstantiveLen = 0;
            synced.state.foldedToolStepHasFinalReportMarkers = false;
            saveState(synced.statePath, synced.state);
            const userLang = detectUserLang(payload.transcriptPath);
            return reply({
              decision: "continue",
              reason: userLang === "zh"
                ? "【折叠外回复守卫（Stop Hook 强控）】检测到你在本轮中将正式回复/结案汇报与工具调用混发在同一回合（导致回复正文被宿主折叠进 Worked for ... > 内部），或回合结束步未输出任何正文（折叠块外无气泡）！请立即在不调用任何工具的纯文本回合中，将面向用户的完整正式回复重新输出一遍，确保回复气泡 100% 呈现在 Worked for ... > 折叠块外部。"
                : "[Outer Reply Guard (Stop Hook)] Detected that your formal response/final report was mixed with tool calls in the same step (causing it to be collapsed inside 'Worked for ... >'), or the final step had empty content! Please immediately output the complete user-facing response in a pure-text turn WITHOUT calling any tools, ensuring the reply bubble renders outside the collapsed block."
            });
          }

          if (!synced.state.approved) {
            const lastText = String(synced.state.lastAssistantContent || "");
            const hasProposal = Boolean(
              synced.state.hasPlanSinceLastReset ||
              synced.state.deniedGateInTurn ||
              synced.state.hasPlanProposalInTurn ||
              synced.state.hasAskInTurn ||
              (synced.state.pendingGrants && synced.state.pendingGrants.allowMutatingTools) ||
              hasPlanOrAccessProposalInText(lastText, synced.state.lockedWorkspaceRoots, resolveHostHomeDir())
            );
            const hadPriorToolOrAccess = Boolean(
              synced.state.requestedAccessInTurn ||
              toolCallsInTurn > 0 ||
              synced.state.deniedGateInTurn ||
              synced.state.hasPlanSinceLastReset
            );
            if (synced.state.isVoiceMode) {
              if (hasProposal) {
                const planArtifactText = readCurrentConversationPlanArtifact(
                  payload.transcriptPath,
                  synced.state.hasPlanSinceLastReset || /implementation_plan\.md/i.test(lastText)
                );
                nextVoiceAwaiting = true;
                nextVoiceGrants = mergeGrants(
                  synced.state.pendingGrants,
                  extractScopeGrantsFromPlan([planArtifactText, lastText], synced.state.lockedWorkspaceRoots, resolveHostHomeDir())
                );
                nextVoiceContent = lastText;
              }
            } else if (!synced.state.hasAskInTurn && (Number(synced.state.missingAskWakeupCount) || 0) < 1) {
              if (hasProposal && hadPriorToolOrAccess) {
                synced.state.missingAskWakeupCount = (Number(synced.state.missingAskWakeupCount) || 0) + 1;
                saveState(synced.statePath, synced.state);
                const userLang = detectUserLang(payload.transcriptPath);
                return reply({
                  decision: "continue",
                  reason: userLang === "zh"
                    ? "【方案门禁提醒 · 漏调 ask_question 确认弹窗】检测到你在本轮出方案前已申请工具调用或路径访问权限（或已输出修改方案/尝试调用受控工具），但本轮未调用 ask_question 弹出确认窗口！本门禁仅支持点击 ask_question 弹窗确认，请立即调用 ask_question（在 question 中列出修改方案与外部项目/插件名，严禁裸写详细路径，options 固定为 [\"(Recommended) 确认执行\", \"暂不修改\"]）供用户点击确认。"
                    : "[Plan Guard Reminder | Missing ask_question Popup] Detected that you requested tool calls or path access permissions (or output a modification plan / attempted a gated tool) in this turn without calling ask_question! Confirmation is click-only via ask_question: please immediately call ask_question (list the modification plan and external project/plugin names without raw full paths, with options [\"(Recommended) Confirm & Execute\", \"Cancel\"])."
                });
              }
            }
          }
        }

        synced.state.approved = false;
        synced.state.approvedStepIndex = -1;
        synced.state.pendingGrants = createEmptyGrants();
        synced.state.approvedGrants = createEmptyGrants();
        synced.state.awaitingVoiceApproval = nextVoiceAwaiting;
        synced.state.voicePendingGrants = nextVoiceGrants;
        synced.state.voiceProposedContent = nextVoiceContent;
        synced.state.activeBgTasks = {};
        synced.state.turnToolCallCount = 0;
        synced.state.lastPlannerStepHasToolCalls = false;
        synced.state.lastPlannerStepContentLen = 0;
        synced.state.foldedToolStepSubstantiveLen = 0;
        synced.state.foldedToolStepHasFinalReportMarkers = false;
        synced.state.outerReplyWakeupCount = 0;
        synced.state.hasAskInTurn = false;
        synced.state.requestedAccessInTurn = false;
        synced.state.hasPlanProposalInTurn = false;
        synced.state.deniedGateInTurn = false;
        synced.state.missingAskWakeupCount = 0;
        saveState(synced.statePath, synced.state);
        return reply({ decision: "allow" });
      }

      if (reason === "NO_TOOL_CALL" && payload.fullyIdle === false && synced.state.activeBgTasks) {
        const brainDir = path.dirname(path.dirname(path.dirname(path.normalize(String(payload.transcriptPath)))));
        const pollMs = Math.max(100, Number(process.env.PLAN_GUARD_POLL_MS) || 1000);
        const fastStagnantMs = Math.max(200, Number(process.env.PLAN_GUARD_FAST_STAGNANT_MS) || 4000);
        const postOutputStagnantMs = Math.max(300, Number(process.env.PLAN_GUARD_POST_OUTPUT_STAGNANT_MS) || 10000);
        const initialStagnantMs = Math.max(400, Number(process.env.PLAN_GUARD_STAGNANT_MS) || 15000);
        const heartbeatStagnantMs = Math.max(300, Number(process.env.PLAN_GUARD_HEARTBEAT_STAGNANT_MS) || 45000);
        const maxWatchMs = Math.max(1000, Number(process.env.PLAN_GUARD_MAX_WATCH_MS) || 165000);

        const trackers = new Map();
        const watchInitNow = Date.now();
        for (const [tid, info] of Object.entries(synced.state.activeBgTasks)) {
          if (!info || (Number(info.wakeupCount) || 0) >= 3) continue;
          const resolvedLog = info.logPath || path.join(brainDir, ".system_generated", "tasks", tid + ".log");
          const snap = readTaskLogSnapshot(resolvedLog);
          trackers.set(tid, {
            taskId: tid,
            toolSummary: String(info.toolSummary || ""),
            logPath: resolvedLog,
            lastSize: snap.size,
            lastGrowthAt: watchInitNow,
            lastMeaningfulGrowthAt: watchInitNow,
            meaningfulGrowthCount: 0,
            heartbeatBytes: 0,
            tailText: snap.tailText
          });
        }

        if (trackers.size > 0) {
          const watchStart = Date.now();
          while (Date.now() - watchStart < maxWatchMs) {
            await new Promise((r) => setTimeout(r, pollMs));
            const latest = syncTranscriptState(payload.transcriptPath, payload);
            const activeMap = (latest.state && latest.state.activeBgTasks) || {};

            for (const tid of Array.from(trackers.keys())) {
              const latestInfo = activeMap[tid];
              if (!latestInfo || (Number(latestInfo.wakeupCount) || 0) >= 3) {
                trackers.delete(tid);
              }
            }
            if (trackers.size === 0) {
              return reply({ decision: "allow" });
            }

            const now = Date.now();
            for (const [tid, tracker] of trackers.entries()) {
              const snap = readTaskLogSnapshot(tracker.logPath);
              if (snap.size > tracker.lastSize) {
                const deltaBytes = snap.size - tracker.lastSize;
                const deltaText = readLogDeltaText(tracker.logPath, tracker.lastSize, snap.size);
                tracker.lastSize = snap.size;
                tracker.lastGrowthAt = now;
                tracker.tailText = snap.tailText;
                if (!isHeartbeatOnlyDelta(deltaText)) {
                  tracker.lastMeaningfulGrowthAt = now;
                  tracker.meaningfulGrowthCount += 1;
                  tracker.heartbeatBytes = 0;
                  continue;
                }
                tracker.heartbeatBytes += deltaBytes;
                const hbStagnantMs = now - tracker.lastMeaningfulGrowthAt;
                if (hbStagnantMs < heartbeatStagnantMs) continue;

                bumpWakeupCount(latest, tid);
                const userLang = detectUserLang(payload.transcriptPath);
                const hbSec = Math.max(1, Math.round(hbStagnantMs / 1000));
                const tailSnippet = buildTailSnippet(snap, userLang);
                const summaryLabel = tracker.toolSummary ? " (" + tracker.toolSummary + ")" : "";
                const zhHbReason = "【后台终端防假死巡检提醒】检测到后台终端任务 `" + tid + "`" + summaryLabel + " 在过去 " + hbSec + " 秒内仅输出了 " + tracker.heartbeatBytes + " 字节的点号/进度符/空白心跳，无任何实质性编译或日志推进（高度疑似子进程假死或死锁）。\n最新日志尾部快照：\n```\n" + tailSnippet + "\n```\n请立即调用 `manage_task(Action: \"status\", TaskId: \"" + tid + "\")` 或只读排查远端真实进程状态；若确认已卡死，请立即调用 `manage_task(Action: \"kill\", TaskId: \"" + tid + "\")` 终止后定位根因并处理。";
                const enHbReason = "[Background Terminal Anti-Heartbeat-Hang Watchdog] Background terminal task `" + tid + "`" + summaryLabel + " emitted only " + tracker.heartbeatBytes + " bytes of heartbeat dots/spinners/whitespace over the past " + hbSec + "s with zero substantive progress (likely deadlocked or looping).\nLatest log tail snapshot:\n```\n" + tailSnippet + "\n```\nPlease inspect its status immediately or terminate the hung task with `manage_task(Action: \"kill\", TaskId: \"" + tid + "\")` and diagnose the root cause.";
                return reply({
                  decision: "continue",
                  reason: userLang === "zh" ? zhHbReason : enHbReason
                });
              }

              const stagnantMs = now - tracker.lastGrowthAt;
              const isFastTail = snap.size > 0 && isFastCompletionOrPromptTail(snap.tailText);
              const thresholdMs = isFastTail
                ? fastStagnantMs
                : (snap.size > 0 ? postOutputStagnantMs : initialStagnantMs);

              if (stagnantMs >= thresholdMs) {
                bumpWakeupCount(latest, tid);
                const userLang = detectUserLang(payload.transcriptPath);
                const stagnantSec = Math.max(1, Math.round(stagnantMs / 1000));
                const tailSnippet = buildTailSnippet(snap, userLang);
                const summaryLabel = tracker.toolSummary ? " (" + tracker.toolSummary + ")" : "";
                const zhWakeReason = "【后台终端防卡死巡检提醒】检测到后台终端任务 `" + tid + "`" + summaryLabel + " 的输出日志已连续静默 " + stagnantSec + " 秒无新增字节（可能原因：启动的后台服务/子进程未断开 stdout/stderr 管道句柄导致命令已执行完却一直挂在 running、或正等待交互输入/发生死锁）。\n最新日志尾部快照：\n```\n" + tailSnippet + "\n```\n请立即根据上方日志快照判断：1) 若命令实际已完成目标（如服务已重启并输出健康状态 JSON），请立即调用 `manage_task(Action: \"kill\", TaskId: \"" + tid + "\")` 收割挂起句柄并继续完成回复；2) 若需查看完整状态或发送输入，请调用 `manage_task(Action: \"status\" / \"send_input\", TaskId: \"" + tid + "\")`。";
                const enWakeReason = "[Background Terminal Anti-Hang Watchdog] Background terminal task `" + tid + "`" + summaryLabel + " has produced 0 new log bytes for " + stagnantSec + "s (likely holding stdout/stderr handles open after completion, waiting for interactive prompt, or deadlocked).\nLatest log tail snapshot:\n```\n" + tailSnippet + "\n```\nPlease inspect the snapshot immediately: 1) If the command has already achieved its goal (e.g., server restarted and returned status JSON), call `manage_task(Action: \"kill\", TaskId: \"" + tid + "\")` to reap the hung process handle and finish your response; 2) Otherwise call `manage_task(Action: \"status\" / \"send_input\", TaskId: \"" + tid + "\")`.";
                return reply({
                  decision: "continue",
                  reason: userLang === "zh" ? zhWakeReason : enWakeReason
                });
              }
            }
          }

          if (trackers.size > 0) {
            const latest = syncTranscriptState(payload.transcriptPath, payload);
            const activeMap = (latest.state && latest.state.activeBgTasks) || {};
            const activeGraceMs = Math.max(postOutputStagnantMs * 2, pollMs * 3);
            for (const [tid, tracker] of trackers.entries()) {
              const latestInfo = activeMap[tid];
              if (!latestInfo || (Number(latestInfo.wakeupCount) || 0) >= 3) continue;
              const snap = readTaskLogSnapshot(tracker.logPath);
              const now = Date.now();
              if (snap.size > tracker.lastSize) {
                const deltaText = readLogDeltaText(tracker.logPath, tracker.lastSize, snap.size);
                tracker.lastSize = snap.size;
                tracker.lastGrowthAt = now;
                tracker.tailText = snap.tailText;
                if (!isHeartbeatOnlyDelta(deltaText)) {
                  tracker.lastMeaningfulGrowthAt = now;
                  tracker.meaningfulGrowthCount += 1;
                  tracker.heartbeatBytes = 0;
                }
              }
              const isActivelyProgressing =
                tracker.meaningfulGrowthCount > 0 &&
                (now - tracker.lastMeaningfulGrowthAt) < activeGraceMs;
              if (isActivelyProgressing) continue;

              bumpWakeupCount(latest, tid);
              const userLang = detectUserLang(payload.transcriptPath);
              const watchSec = Math.max(1, Math.round(maxWatchMs / 1000));
              const tailSnippet = buildTailSnippet(snap, userLang);
              const summaryLabel = tracker.toolSummary ? " (" + tracker.toolSummary + ")" : "";
              const zhTimeoutReason = "【后台终端防长挂巡检提醒】后台终端任务 `" + tid + "`" + summaryLabel + " 已持续运行超过总监听窗口 " + watchSec + " 秒仍未退出。为避免无感知卡死，请立即检查当前进程与日志进展并向用户同步最新状态。\n最新日志尾部快照：\n```\n" + tailSnippet + "\n```\n请调用 `manage_task(Action: \"status\", TaskId: \"" + tid + "\")` 或只读检查真实任务状态；若确认异常卡死请及时 `kill` 止损。";
              const enTimeoutReason = "[Background Terminal Long-Run Check] Background terminal task `" + tid + "`" + summaryLabel + " has remained running past the " + watchSec + "s watch window without exiting. Inspect its real process state and latest log tail now so it does not hang silently.\nLatest log tail snapshot:\n```\n" + tailSnippet + "\n```";
              return reply({
                decision: "continue",
                reason: userLang === "zh" ? zhTimeoutReason : enTimeoutReason
              });
            }
          }
        }
      }
    }
  } catch (e) {}
  return reply({ decision: "allow" });
}

module.exports = {
  readLogDeltaText,
  isHeartbeatOnlyDelta,
  handleStop
};
