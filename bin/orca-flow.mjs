#!/usr/bin/env node
// Orca 原生派工（versekit ACC-harness-orca-03..08，替代 cycle.sh / coordinator-loop.sh / worker-up.sh）。
// 不绑项目：项目名取 FLOW_PROJECT，其次 .orca-kit/flow.json 的 project，否则 origin 远端的仓库名；项目专属的任务书约束放 .orca-kit/flow-rules.md。
//
// 分工：
//   - GitHub（issue label、PR、验收判定）是给人看的事实源，读写只经 bin/agentctl.mjs。
//   - Orca 管执行：Task 与依赖、worker 放置（new-child / 已有 worktree）、复用同一终端、
//     liveness / attention、回收。脚本不建 worktree；停止未确认的 dispatch 记入状态目录，
//     每一轮都从「GitHub 现状 + orca task-list / worker-list」重新算该做什么（可重入、幂等）。
//   - 收件箱归协调器 agent：tick 只 ack 纯事实类消息（worker_done / heartbeat / merge_ready），
//     遇到 question / escalation 停下，不 ack，留给协调器 reply（官方：协调器是 agent）。
//
// 用法：
//   node bin/orca-flow.mjs tick [--dry-run] [--json]   跑一轮：回收 → 迁移 → 合并 → 放行 → 验收 → 返工 → 实现
//   node bin/orca-flow.mjs status [--json]             只读：在跑的 worker、待回答的消息
//   node bin/orca-flow.mjs watch [--every 180]         前台每 N 秒 tick 一次（协调器不在时用；可放进 LaunchAgent）
//
// 环境：FLOW_LANES（实现+返工并行上限，默认 2）、FLOW_ACCEPT_MAX（验收并行上限，默认 1）、
//       FLOW_PROJECT（默认 flow.json 的 project，再默认 origin 仓库名）、RUN_FILE（默认 ~/.orca/<项目>-run-id）、FLOW_LOG（默认 ~/.orca/<项目>-state/orca-flow.log）。
//       issue 带 by:coordinator label：协调器自己实现，验收 FAIL 后不自动派返工 agent（ACC-harness-orca-08）。
//       .orca-kit/flow.json（可选，ACC-harness-orca-09）：
//         { "project": "<项目名>",    // 仓库改名后仍沿用原来的 Run 文件、状态目录和 Task 前缀
//           "hooks": { "beforeTick": ["<命令>"…], "beforeMerge": ["<命令>"…] },
//           "release": true,          // false = 不跑 agentctl release-queued（项目用自己的放行，放进 beforeTick）
//           "inbox": "flow",          // "external" = 收件箱归别人（如 automation 里的协调器 agent），tick 不读不 ack
//           "ci": "npm run ci",       // 实现自查的 CI 命令（ACC-harness-orca-10）
//           "settle": true,           // false = 不做 retain / release（watch 不在 Run 所有者终端里跑的项目，ACC-harness-orca-11）
//           "cleanup": true }         // false = 合并后不回收 issue 的 worktree（ACC-harness-orca-12）

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { effectiveFailCount, latestVerdict, latestVoidedFailId, parseVerdict, voidedCommentIds } from "./agentctl.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOME = homedir();

/** 项目名：显式 FLOW_PROJECT > flow.json 的 project > origin 远端仓库名 > 仓库目录名。决定 Run 文件、状态目录、进程名、Task 前缀。 */
export function projectName(env = process.env, originUrl = null, rootDir = ROOT, configured = null) {
  if (env.FLOW_PROJECT) return env.FLOW_PROJECT;
  if (configured) return configured;
  const url = originUrl ?? spawnSync("git", ["remote", "get-url", "origin"], { cwd: rootDir, encoding: "utf8" }).stdout?.trim();
  const m = /([^/:]+?)(?:\.git)?$/.exec(url ?? "");
  return m?.[1] || rootDir.split("/").pop();
}
const PROJECT = projectName(process.env, null, ROOT, flowConfig().project);
const STATE_DIR = process.env.FLOW_STATE_DIR ?? join(HOME, `.orca/${PROJECT}-state`);
/** Task 前缀：versekit 沿用 vk，其余用项目名。 */
const PREFIX = process.env.FLOW_TASK_PREFIX ?? (PROJECT === "versekit" ? "vk" : PROJECT);

export const KINDS = { impl: "实现", rework: "返工", accept: "验收" };
const KIND_BY_ZH = Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [v, k]));

/** Task 标题是脚本与 Orca 之间唯一的对应关系：`<前缀>#<issue> <实现|返工 r<k>|验收 <head7>>`（versekit 前缀 vk）。 */
export function taskTitle(kind, issue, extra = "", prefix = PREFIX) {
  return `${prefix}#${issue} ${KINDS[kind]}${extra ? ` ${extra}` : ""}`;
}

export function parseTaskTitle(title, prefix = PREFIX) {
  const esc = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`^${esc}#(\\d+) (实现|返工|验收)(?: (\\S+))?$`).exec(String(title ?? ""));
  if (!m) return null;
  return { issue: Number(m[1]), kind: KIND_BY_ZH[m[2]], extra: m[3] ?? "" };
}

const SETTLED = new Set(["completed", "failed", "cancelled", "canceled", "abandoned", "stopped", "superseded"]);

/** 还占着并行名额的 worker：Dispatch 没结算、进程也没被证实退出。 */
export function isActive(w) {
  if (SETTLED.has(w.dispatchStatus)) return false;
  return w.projection?.liveness?.verdict !== "exited";
}

/** 交活后还没决定去处的终端（官方 Completion accounting：复用 / 保留 / 回收三选一）。 */
export function isReclaimable(w) {
  return w.terminalState === "reclaimable";
}

/**
 * 纯函数：给定现状，算出本轮的动作。不碰网络，便于离线测试。
 * state = {
 *   lanes, acceptMax,
 *   tasks:   [{ id, task_title, status }],
 *   workers: [{ dispatchId, taskId, dispatchStatus, terminalState, agentTerminalHandle, projection }],
 *   issues:  { [number]: state }   // 只需要 s:* 状态（open issue）
 * }
 */
export function planCompletion(state) {
  const byTask = new Map(state.tasks.map((t) => [t.id, t]));
  const actions = [];
  for (const w of state.workers) {
    const meta = parseTaskTitle(byTask.get(w.taskId)?.task_title);
    if (isReclaimable(w)) {
      // 实现 / 返工交活后先保留：验收 FAIL 时让同一个 agent 接着改（官方「交活后复用同一终端」）。
      const keep = meta && meta.kind !== "accept" && ["review", "accept"].includes(state.issues[meta.issue]);
      actions.push({ op: keep ? "retain" : "release", dispatchId: w.dispatchId, issue: meta?.issue ?? null, kind: meta?.kind ?? null });
    } else if (w.terminalState === "retained" && meta && meta.kind !== "accept") {
      // 保留只为下一轮返工；issue 一旦离开 review/accept/changes（合并、关闭、转人工），就回收，不占内存。
      const st = state.issues[meta.issue];
      if (!["review", "accept", "changes", "doing"].includes(st)) {
        actions.push({ op: "release", dispatchId: w.dispatchId, issue: meta.issue, kind: meta.kind });
      }
    }
  }
  return actions;
}

export function hasLabel(state, issue, label) {
  return ((state.board?.rows ?? []).find((r) => r.number === issue)?.labels ?? []).includes(label);
}

export function countActive(state) {
  const byTask = new Map(state.tasks.map((t) => [t.id, t]));
  let build = 0;
  let accept = 0;
  for (const w of state.workers) {
    if (!isActive(w)) continue;
    const meta = parseTaskTitle(byTask.get(w.taskId)?.task_title);
    if (!meta) continue;
    if (meta.kind === "accept") accept++;
    else build++;
  }
  return { build, accept, freeBuild: Math.max(0, state.lanes - build), freeAccept: Math.max(0, state.acceptMax - accept) };
}

/** 实现 / 返工 worker 还在跑的 issue：这些单不派验收（ACC-harness-orca-18）。 */
export function buildingIssues(state) {
  const byTask = new Map(state.tasks.map((t) => [t.id, t]));
  const busy = new Set();
  for (const w of state.workers) {
    if (!isActive(w)) continue;
    const meta = parseTaskTitle(byTask.get(w.taskId)?.task_title);
    if (meta && meta.kind !== "accept") busy.add(meta.issue);
  }
  return busy;
}

/** 某 issue 最近一个可复用的实现 / 返工终端：已保留、进程还活着。 */
export function reusableTerminal(state, issue) {
  const byTask = new Map(state.tasks.map((t) => [t.id, t]));
  const rows = state.workers.filter((w) => {
    const meta = parseTaskTitle(byTask.get(w.taskId)?.task_title);
    return meta && meta.issue === issue && meta.kind !== "accept" && w.terminalState === "retained" && w.projection?.liveness?.verdict === "live" && w.agentTerminalHandle;
  });
  return rows[0] ?? null; // worker-list 新的在前
}

/** 选路看最新交活的实现 / 返工 Dispatch，终端回收后也能查到实际模型。 */
function latestBuildProvider(state, issue) {
  const buildTasks = new Map(state.tasks.filter((task) => {
    const meta = parseTaskTitle(task.task_title);
    return meta?.issue === issue && meta.kind !== "accept";
  }).map((task) => [task.id, task]));
  const w = state.workers.find((row) => row.dispatchStatus === "completed" && buildTasks.has(row.taskId));
  if (!w) return undefined;
  const provider = w.projection?.provider;
  if (provider?.id && (provider.id !== "opencode" || provider.model)) return provider;

  // opencode 的启动参数不携带 --model，选中的 DeepSeek 模型随 Orca Task 显示名保留。
  const recordedModel = recordedOpencodeModel(buildTasks.get(w.taskId));
  if (recordedModel && (!provider?.id || provider.id === "opencode")) return { id: "opencode", model: recordedModel };

  // Orca 回收终端后会清空 projection.provider，但仍保留该 Dispatch 的启动参数。
  let launch;
  if (!provider?.id) {
    try {
      launch = orca(["orchestration", "worker-show", "--dispatch", w.dispatchId]).worker?.startOptions?.launch?.effective;
    } catch (err) {
      log(`  · #${issue} 读取交活模型失败（${err.message.slice(0, 200)}）`);
    }
  }
  const id = provider?.id ?? launch?.agent;
  return id ? { id, model: provider?.model ?? launch?.model } : undefined;
}

function buildDisplay(display, channel) {
  return channel?.agent === "opencode" ? `${display}（opencode/${channel.model}）` : display;
}

function recordedOpencodeModel(task) {
  return /（opencode\/([^）]+)）$/.exec(task.display_name ?? "")?.[1];
}

/**
 * 返工放在哪：复用原终端时也要带上本单 worktree——只带 --terminal，Orca 会按 --from（Run 所有者终端）
 * 所在的目录核对，报 terminal_worktree_mismatch（ACC-harness-orca-13）。新 agent 有本单目录就用，没有就新建 issue-N。
 */
export function reworkPlacement(reuse, wt, issue) {
  if (reuse) return { terminal: reuse.agentTerminalHandle, worktreeId: wt?.id ?? null };
  return wt ? { worktreeId: wt.id } : { name: `issue-${issue}` };
}

/** 同一个验收（issue + head）已经建过 Task 就不再建：失败、被停（Orca 记为 blocked）、取消的除外。 */
const REBUILDABLE = new Set(["failed", "blocked", "cancelled", "canceled"]);
function findAcceptTask(state, issue, head7, voidMarker = "") {
  return state.tasks.find((t) => {
    const meta = parseTaskTitle(t.task_title);
    if (!meta || meta.kind !== "accept" || meta.issue !== issue || meta.extra !== head7 || REBUILDABLE.has(t.status)) return false;
    // 仍在执行的任务照常去重。完成的任务只有处理过这次作废，才能拦住补派。
    return !voidMarker || t.status !== "completed" || t.spec?.endsWith(voidMarker);
  });
}

export function hasAcceptTask(state, issue, head7) {
  return Boolean(findAcceptTask(state, issue, head7));
}

/** 收件箱一批消息：纯事实类可以直接 ack；有 question / escalation 就要协调器。 */
export function inboxVerdict(messages) {
  const needs = messages.filter((m) => m.type === "question" || m.type === "escalation");
  return needs.length ? { ack: false, needs } : { ack: true, needs: [] };
}

/** 拉 issue 评论取协调器裁定；读取失败留日志，继续派工。 */
function fetchNotes(issue, since) {
  const r = run(join(ROOT, "bin/ghx"), ["api", "--paginate", "--slurp", `repos/{owner}/{repo}/issues/${issue}/comments`]);
  try {
    if (r.code !== 0) throw new Error(r.stderr.trim() || `gh api 退出码 ${r.code}`);
    const pages = JSON.parse(r.stdout);
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("issue 评论响应格式错误");
    return coordinatorNotes(pages.flat(), since);
  } catch (err) {
    log(`  ⚠ #${issue} 没取到裁定：${err.message.slice(0, 200)}`);
    return "";
  }
}

// ------------------------------------------------------------------ 返工核查（agentctl 支持时才做，ACC-harness-orca-11）
//
// agentctl 的返工认领结果带 bodyHash（trustbridge）＝ 它认 <状态目录>/rework/<issue>.json 这份记录：
// tick 据此判断「返工 worker 还没推新提交」不转 review；worker 结束后 rework-check 决定退回或挂人工。
// 认领结果没有 bodyHash（versekit、market-research）就什么都不写、不调。

const REWORK_DIR = join(STATE_DIR, "rework");

function writeReworkRecord(c, dispatchId) {
  try {
    mkdirSync(REWORK_DIR, { recursive: true });
    writeFileSync(join(REWORK_DIR, `${c.number}.json`), JSON.stringify({ head: c.head, bodyHash: c.bodyHash, dispatch: dispatchId, pull: String(c.pull) }) + "\n");
  } catch (err) {
    log(`  ✗ 返工记录没写上（#${c.number}）：${err.message.slice(0, 160)}`);
  }
}

function replaceReworkDispatch(issue, previous, replacement) {
  const file = join(REWORK_DIR, `${issue}.json`);
  if (!existsSync(file)) return;
  const rec = JSON.parse(readFileSync(file, "utf8"));
  if (rec.dispatch === previous) writeFileSync(file, JSON.stringify({ ...rec, dispatch: replacement }) + "\n");
}

/** 记录对应的 dispatch 已不在跑（Run 里找不到也算结束）的返工：交给 agentctl rework-check，再删记录。 */
export function settledReworks(records, workers) {
  return records.filter((r) => {
    const w = workers.find((x) => x.dispatchId === r.dispatch);
    return !w || !isActive(w);
  });
}

function reworkCheck(state, dryRun, skip) {
  if (!existsSync(REWORK_DIR)) return;
  const records = [];
  for (const f of readdirSync(REWORK_DIR)) {
    const m = /^(\d+)\.json$/.exec(f);
    if (!m) continue;
    try {
      records.push({ issue: Number(m[1]), file: join(REWORK_DIR, f), ...JSON.parse(readFileSync(join(REWORK_DIR, f), "utf8")) });
    } catch {
      /* 坏文件跳过 */
    }
  }
  for (const r of settledReworks(records, state.workers ?? [])) {
    if (skip(r.issue)) continue;
    if (dryRun) {
      log(`  [dry-run] 返工 #${r.issue} 已结束，会 rework-check（派工时 head ${String(r.head).slice(0, 7)}）`);
      continue;
    }
    try {
      const out = agentctl(["rework-check", "--issue", String(r.issue), "--head", r.head, "--body-hash", r.bodyHash ?? ""]).trim();
      if (out) log(`  · 返工核查 #${r.issue}：${out.split("\n")[0].slice(0, 200)}`);
      unlinkSync(r.file);
    } catch (err) {
      log(`  ✗ 返工核查 #${r.issue}：${err.message.slice(0, 200)}`);
    }
  }
}

// ------------------------------------------------------------------ 项目配置（.orca-kit/flow.json）

/** 读 .orca-kit/flow.json；没有或写坏都回默认（写坏会在日志里说）。 */
export function flowConfig(text = null) {
  const defaults = { project: null, hooks: { beforeTick: [], beforeMerge: [] }, release: true, inbox: "flow", ci: "npm run ci", settle: true, cleanup: true };
  let src = text;
  if (src == null) {
    try {
      src = readFileSync(join(ROOT, ".orca-kit/flow.json"), "utf8");
    } catch {
      return defaults;
    }
  }
  let j;
  try {
    j = JSON.parse(src);
  } catch (err) {
    return { ...defaults, error: `.orca-kit/flow.json 解析失败：${err.message}` };
  }
  const list = (v) => (Array.isArray(v) ? v.filter((c) => typeof c === "string" && c.trim()) : []);
  return {
    project: typeof j.project === "string" && /^[\w.-]+$/.test(j.project) ? j.project : null,
    hooks: { beforeTick: list(j.hooks?.beforeTick), beforeMerge: list(j.hooks?.beforeMerge) },
    release: j.release !== false,
    inbox: j.inbox === "external" ? "external" : "flow",
    ci: typeof j.ci === "string" && j.ci.trim() ? j.ci.trim() : defaults.ci,
    settle: j.settle !== false,
    cleanup: j.cleanup !== false,
  };
}

/** 跑一个钩子命令（sh -c，仓库根目录）：失败只记日志，不中断本轮。 */
function runHook(stage, cmd, dryRun) {
  if (dryRun) {
    log(`  [dry-run] 钩子 ${stage}：${cmd}`);
    return true;
  }
  const r = spawnSync("sh", ["-c", cmd], { cwd: ROOT, encoding: "utf8", timeout: 30 * 60 * 1000 });
  const tail = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").filter(Boolean).slice(-3).join(" ｜ ").slice(0, 400);
  if (r.status === 0) {
    log(`  · 钩子 ${stage}：${cmd}${tail ? ` → ${tail}` : ""}`);
    return true;
  }
  log(`  ✗ 钩子 ${stage} 失败（rc=${r.status ?? r.signal}）：${cmd}${tail ? ` → ${tail}` : ""}`);
  return false;
}

// ------------------------------------------------------------------ 任务书（官方 Task-spec contract）

/**
 * 项目专属约束：.orca-kit/flow-rules.md 里 `## 验收` / `## 实现` 两节的列表行，原样拼进任务书「约束」。
 * 没有这个文件就是空：通用任务书不带任何项目的端口、红线。
 */
export function projectRules(section, text = null) {
  let src = text;
  if (src == null) {
    try {
      src = readFileSync(join(ROOT, ".orca-kit/flow-rules.md"), "utf8");
    } catch {
      return "";
    }
  }
  const title = section === "accept" ? "验收" : "实现";
  const m = new RegExp(`^## ${title}\\s*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(src);
  if (!m) return "";
  return m[1].split("\n").filter((l) => /^- /.test(l)).map((l) => l + "\n").join("");
}

const commonConstraints = () => `- 只改本 worktree 内、工单「涉及」列出的文件；不碰 worktree 以外的任何路径；不改已有的 API 形状、数据库 schema 和 commands.mjs 里已有的命令定义；口径要求新增的命令、字段、表，可以向后兼容地加（只加不改不删）
- 不改用户全局配置（~/.claude、~/.codex 等）；临时文件放本 worktree 或 TMPDIR
- 不改 issue 的 s:* label（状态由协调器迁移）；不合并 PR、不给自己发通行证
- 完成后必须能通过 ${flowConfig().ci}
- 需要协调器回答才能继续时（口径有歧义、要越出「涉及」范围、缺权限或账号），用任务书前言里给出的 ask 命令提问并等回答；不要自己猜，也不要用本地提问界面（协调器看不到）
- GitHub 交付物（本单要求，直接执行，不用先问）：推送本单分支；用 bin/ghx pr create 开 PR 或更新本单 PR。除此之外不在别的 issue/PR 上发评论；进度、提问、完成都走 orca orchestration
${projectRules("impl")}`;

export function implSpec({ number, title, body, branch }) {
  return `目标：#${number} ${title}

改动：按下面工单的「口径」逐条实现。

约束：
${commonConstraints()}
归属：你在 Orca 为本单新建的 worktree 里工作。先 git fetch origin，再 git switch -c ${branch} origin/main（分支已存在就 git switch ${branch}），只动这个分支。

可观察验收：
- 开 PR，body 含 Closes #${number} 与证据包 YAML（head_sha、acceptance 逐条 status: pass）
- 用 worker_done 结束，带 taskId 与 dispatchId 和 --outcome；--body 写三句话：做了什么、发现了什么、还剩什么

工单原文：
${body}`;
}

/**
 * 取仓库成员写的最近 3 条协调器裁定，原文带进验收和返工任务书。
 * 返工传入上一轮验收时间作为下限，验收读取完整的 issue 评论历史。
 */
export function coordinatorNotes(comments, since = "") {
  if (!Array.isArray(comments)) return "";
  return comments
    .filter((c) => ["OWNER", "MEMBER", "COLLABORATOR"].includes(c.author_association)
      && (!since || String(c.created_at ?? "") > since)
      && /^协调器(裁定|：|:)/.test(String(c.body ?? "").trimStart()))
    .sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")))
    .slice(-3)
    .map((c) => `${c.html_url ?? ""}\n${c.body}`)
    .join("\n\n");
}

/** agentctl 认领结果里自带的返工原因（trustbridge #737：最近验收之后的评论，含所有者的）。 */
export function reasonText(reasonComments) {
  if (!Array.isArray(reasonComments) || !reasonComments.length) return "";
  return reasonComments.map((c) => `- ${c.author ?? "?"}（${c.createdAt ?? ""}）：\n${c.body ?? ""}`).join("\n\n");
}

export function reworkSpec({ number, title, pull, branch, round, commentUrl, commentBody, body, notes = "", reason = "", lastVerdict = "" }) {
  const conflict = String(commentBody ?? "").startsWith("<!-- agent-merge-conflict -->");
  const task = conflict
    ? `解决 issue #${number} ${title} 的合并冲突（PR #${pull}，原分支 ${branch}）。`
    : `返工 issue #${number} ${title}（PR #${pull}，原分支 ${branch}，第 ${round} 轮）。`;
  const change = conflict
    ? "在原分支拉取并合并 PR 的目标分支（通常为 main），解决评论列出的冲突后提交，推送新 head 供重新验收"
    : "按最近验收意见在原分支继续修改";
  return `目标：${task}

${lastVerdict === "PASS" ? "验收已 PASS，本次返工原因见下方评论。\n\n" : ""}改动：${change}；不新建分支、不新建 issue、不改写历史。

最近评论：${commentUrl}

${conflict ? "合并冲突说明" : "验收意见"}（节选）：
${String(commentBody ?? "").slice(0, 6000)}
${reason ? `\n返工原因（最近一条验收之后的评论）：\n${reason}\n` : ""}${notes ? `\n协调器裁定（上一轮验收之后，原文，优先于工单旧口径）：\n${notes}\n` : ""}
约束：
- 在分支 ${branch} 上继续，PR #${pull} 保持同一个；改完 push 到同一分支
- 口径若在 main 上有修订，先 git merge origin/main
${commonConstraints()}
归属：本 worktree；先 git fetch origin，若当前不在 ${branch}，先 git switch ${branch} 并 git pull --ff-only。

可观察验收：
- 更新 PR #${pull} 的 body，含 Closes #${number} 与证据包 YAML（head_sha、acceptance 逐条 status: pass）
- 用 worker_done 结束，带 taskId 与 dispatchId 和 --outcome

工单原文：
${body}`;
}

export function acceptSpec({ number, title, pull, head, branch, acc, round, files, previousVerdict, notes = "" }) {
  const ids = acc.length ? acc : ["ACC-example-01"];
  const docsOnly = files?.length > 0 && files.every((path) => path.startsWith("docs/"));
  const localChecks = docsOnly
    ? "本 PR 只改 docs/，只核对文字和口径，不跑测试、不起服务、不开浏览器。"
    : `本地只跑本 PR 改到的文件对应的测试。${round >= 2 ? "复验时挑本轮待验条目对应的用例。" : ""}改了 docs/design/、packages/web/public/ 或 site/ 时另跑 npm run design:check。
   只有待验口径要求看界面时才起服务、开浏览器，且只看本 PR 改到的页面。只改文档、脚本或后端的 PR 不起服务、不开浏览器。${files?.length ? "" : "若 PR diff 确认只改 docs/，只核对文字和口径，不跑测试、不起服务、不开浏览器。"}`;
  let recheck = "";
  if (round >= 2) {
    const previousRound = previousVerdict ? (previousVerdict.round ?? round - 1) : "N";
    const failed = new Set([
      ...(previousVerdict?.acceptance ?? []).filter((item) => item.status === "fail").map((item) => item.id),
      ...(previousVerdict?.failed ?? []).map((item) => item.id),
    ]);
    const failedIds = ids.filter((id) => failed.has(id));
    const previousHead = previousVerdict?.headSha;
    const summary = previousHead && (failedIds.length || previousVerdict.verdict === "PASS")
      ? `上一轮 FAIL 条目：${failedIds.join("、") || "无"}。用 git diff --name-status ${previousHead} ${head} 确认从上一轮判定到本 head 的改动。`
      : `从 bin/ghx pr view ${pull} --comments 里的最近一条判定 YAML 取上一轮 FAIL 条目、round 和 head_sha，再对比它与本 head 的改动。`;
    recheck = `\n   ${summary}
   只复验上一轮 FAIL 的条目和上一轮判定 head 之后的改动影响到的条目。确认相关文件未改的上一轮 PASS 条目沿用证据，evidence 写「沿用 round ${previousRound}：相关文件未改」。缺少可沿用证据的条目按当前 head 核对。`;
  }
  // evidence 每条都要：有的项目（market-research）闸门缺证据就拒绝合并；versekit 解析时忽略它。
  const rows = (status) => ids.map((id) => `  - id: ${id}\n    status: ${status}\n    evidence: "<一行可回查证据：测试名 / 命令及输出；没有证据不得写 pass>"`).join("\n");
  return `目标：验收 issue #${number} ${title} 的 PR #${pull}（head ${head}）。

改动：不改实现代码，只产出判定。
${notes ? `\n协调器裁定（原文，解释或收窄 docs/design/ACCEPTANCE.md 的对应条目，两者冲突时以裁定为准）：\n${notes}\n` : ""}

约束：
- 只按 docs/design/ACCEPTANCE.md 的条目判定（本单：${ids.join(", ")}），条目外的「我觉得」不阻塞 PR
- PR head 落后 main 时，如果某条口径只在 head 上失败、失败来自本 PR 没改过的文件、main 上已修好，且 PR 与 main 的合并状态为 CLEAN，按合并 main 后的结果判定，并在该条 note 里记录两边现象与复现命令；失败来自本 PR 改过的文件时按 head 判定
- 不改实现代码、不合并 PR、不改 s:* label；不看实现方的思考过程，自己跑、留自己的证据
- 需要协调器回答才能继续时，用任务书前言里给出的 ask 命令提问并等回答
- 前言里「不要在 GitHub 上发言」的要求有一个例外：第 4 步那一条判定评论必须发到 PR #${pull}，不用再问协调器。除此之外不发别的评论、不改 PR 和 issue
${projectRules("accept")}
归属：你和实现方共用本单的 worktree。开始前 git status 必须为空；git fetch origin && git switch --detach ${head}（即 origin/${branch} 的当前 head）；验收完 git switch ${branch} 并保证 git status 为空。

可观察验收（必须逐条做到）：
1. 拉 PR diff 与 body 里的证据包 YAML
2. 用 bin/ghx pr checks ${pull} 看 GitHub 检查，查询前后用 bin/ghx pr view ${pull} --json headRefOid 确认 PR head 仍是 ${head}。检查全绿就是 CI 证据，还没跑完就等（bin/ghx pr checks ${pull} --watch），不在本地补跑全套 ${flowConfig().ci}
3. 逐条比对 ${ids.join(", ")}${recheck}
   ${localChecks}
4. 在 PR 留一条评论，按结论复制下面对应的一整块 YAML，acceptance 逐条填写 pass 或 fail；FAIL 时 failed 里为每条失败填写 id、expected、observed、repro

PASS 样例

\`\`\`yaml
verdict: PASS
round: ${round}
head_sha: "${head}"
acceptance:
${rows("pass")}
\`\`\`

FAIL 样例

\`\`\`yaml
verdict: FAIL
round: ${round}
head_sha: "${head}"
acceptance:
${rows("fail")}
failed:
  - id: ${ids[0]}
    expected: "…"
    observed: "…"
    repro:
      - "…"
\`\`\`

5. 判定发出后用 worker_done 结束（无论 PASS / FAIL 都是 --outcome succeeded；只有没能给出判定才 failed），--body 第一句写明 PASS 或 FAIL。不另发 escalation / merge_ready：合并与打回由协调器按判定自动做。`;
}

// ------------------------------------------------------------------ 外部命令

function run(cmd, args, { input, cwd = ROOT, env, timeout } = {}) {
  const r = spawnSync(cmd, args, { cwd, input, env, timeout, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 64 << 20 });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? String(r.error.message) : "") };
}

/** orca 的 --json 输出前面可能有 keepalive 行；取最后一个完整 JSON 对象。 */
export function lastJson(text) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    /* 多段输出 */
  }
  const lines = t.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith("{")) continue;
    try {
      return JSON.parse(lines.slice(i).join("\n"));
    } catch {
      /* 继续往前找 */
    }
  }
  return null;
}

function orca(args, { strict = false, timeout } = {}) {
  const r = run("orca", [...args, "--json"], { timeout });
  const j = lastJson(r.stdout);
  if (!j || j.ok === false || ((strict || args[1] === "worker-start") && r.code !== 0) ||
    (strict && (j.ok !== true || !j.result || typeof j.result !== "object" || Array.isArray(j.result)))) {
    const why = j?.error ? JSON.stringify(j.error).slice(0, 600) : (r.stderr || r.stdout).slice(0, 600);
    const err = new Error(`orca ${args.slice(0, 2).join(" ")} 失败：${why}`);
    err.receipt = j;
    throw err;
  }
  return j.result ?? j;
}

function agentctl(args) {
  const r = run(process.execPath, [join(ROOT, "bin/agentctl.mjs"), ...args]);
  if (r.code !== 0) throw new Error(`agentctl ${args[0]} 失败（rc=${r.code}）：${(r.stderr || r.stdout).slice(0, 600)}`);
  // 坏判定、补口径这类告警 agentctl 写在 stderr：原样进日志，协调器才看得到。
  for (const line of r.stderr.split("\n").filter((l) => /^\[|⚠|告警/.test(l))) log(`  ⚠ ${line.trim()}`);
  return r.stdout;
}

function agentctlJson(args) {
  return lastJson(agentctl([...args, "--json"])) ?? {};
}

// ------------------------------------------------------------------ 日志

const LOG = process.env.FLOW_LOG ?? join(STATE_DIR, "orca-flow.log");
let QUIET = false;
function log(line) {
  const stamp = new Date().toTimeString().slice(0, 8);
  const text = `[${stamp}] ${line}`;
  if (!QUIET) process.stdout.write(text + "\n");
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, text + "\n");
  } catch {
    /* 日志写不进去不影响派工 */
  }
}

// ------------------------------------------------------------------ 现状

function context() {
  const runFile = process.env.RUN_FILE ?? join(HOME, `.orca/${PROJECT}-run-id`);
  if (!existsSync(runFile)) throw new Error(`没有 Run id 文件 ${runFile}：先在协调器终端 orca orchestration run-use，并把 id 写进去`);
  const runId = readFileSync(runFile, "utf8").trim();
  const run = orca(["orchestration", "run-show", "--id", runId]).run;
  const from = run?.coordinator_handle;
  if (!from) throw new Error(`Run ${runId} 没有协调器句柄：先在协调器终端 run-use`);
  const repoId = process.env.FLOW_REPO_ID ?? repoIdFor(ROOT);
  REPO_ID = repoId;
  return { runId, from, repoId };
}

function repoIdFor(path) {
  const repos = orca(["repo", "list"]).repos ?? [];
  // 协调器 worktree 与主仓库同一个 repo：按 git common dir 对上。
  const common = run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim().replace(/\/\.git$/, "");
  const hit = repos.find((r) => r.path === common || r.path === path);
  if (!hit) throw new Error(`Orca 里没登记这个仓库（${common}）：orca repo add --path ${common}`);
  return hit.id;
}

function listWorkers(runId) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const r = orca(["orchestration", "worker-list", "--run", runId, ...(cursor ? ["--cursor", cursor] : [])]);
    out.push(...(r.workers ?? []));
    if (!r.page?.hasMore) break;
    cursor = r.page.nextCursor;
  }
  return out;
}

function snapshot(ctx) {
  const tasks = (orca(["orchestration", "task-list", "--run", ctx.runId]).tasks ?? []).filter((t) => parseTaskTitle(t.task_title));
  const workers = listWorkers(ctx.runId);
  const board = lastJson(agentctl(["tick", "--json"])) ?? {};
  const issues = {};
  for (const row of board.rows ?? []) issues[row.number] = row.state;
  return {
    lanes: Number(process.env.FLOW_LANES ?? 2),
    acceptMax: Number(process.env.FLOW_ACCEPT_MAX ?? 1),
    tasks,
    workers,
    issues,
    board,
  };
}

let REPO_ID = null;

/** 只列本仓库的 worktree：Orca 里有多个项目，issue 号会撞（ACC-harness-orca-12）。 */
function worktrees() {
  return (orca(["worktree", "list"]).worktrees ?? []).filter((w) => !REPO_ID || w.repoId === REPO_ID);
}

/** issue 关联：Orca 的 linkedIssue 或 linkedItems 里的 GitHub issue。 */
export function linkedIssueOf(w) {
  if (w.linkedIssue) return Number(w.linkedIssue);
  const it = (w.linkedItems ?? []).find((l) => l.provider === "github" && l.type === "issue");
  return it ? Number(it.number) : null;
}

/**
 * 纯函数：可以考虑回收的 worktree——关联了 issue、不是主仓库、不是脚本自己所在的目录、没有在跑的 worker。
 * 是否真的关闭、目录是否干净，由 cleanupWorktrees 逐个再查。
 */
export function cleanupCandidates(list, { root, busyPaths = [] } = {}) {
  return list.filter((w) => linkedIssueOf(w) && !w.isMainWorktree && w.path !== root && !busyPaths.includes(w.path));
}

const DISPOSABLE_DIRS = new Set(["node_modules", "dist", ".playwright-mcp", ".impeccable"]);

/** 被忽略的路径是不是依赖 / 构建产物 / 缓存：路径里某一级目录正好叫这些名字（任意层级），或文件是 .DS_Store。按整段比，dist-config.json 不算。 */
export function disposable(path) {
  const isDir = path.endsWith("/");
  const parts = path.split("/").filter(Boolean);
  if (parts.at(-1) === ".DS_Store") return true;
  const dirs = isDir ? parts : parts.slice(0, -1);
  return dirs.some((d) => DISPOSABLE_DIRS.has(d));
}

/** 目录里有没有不能丢的东西：未提交改动、不在任何远端的提交、除依赖与构建产物外的被忽略文件。 */
export function dirtyReason(porcelainIgnored, unpushed) {
  const lines = String(porcelainIgnored ?? "").split("\n").filter(Boolean);
  if (lines.some((l) => !l.startsWith("!!") && l !== "?? package-lock.json")) return "有未提交的改动";
  if (Number(unpushed) > 0) return `有 ${unpushed} 个提交不在任何远端`;
  const kept = lines.filter((l) => l.startsWith("!!")).map((l) => l.slice(3)).filter((f) => f !== "package-lock.json" && !disposable(f));
  if (kept.length) return `有被忽略但可能要留的文件（${kept.slice(0, 3).join("、")}${kept.length > 3 ? " 等" : ""}）`;
  return null;
}

/** 旧 Dispatch 可能还标着 retained，但已无资源记录。只认 Orca 明确确认失效的终端。 */
function staleWorkerTerminal(w) {
  const liveness = w.projection?.liveness;
  if (!SETTLED.has(w.dispatchStatus) || w.resource !== null || !w.agentTerminalHandle ||
      liveness?.verdict !== "unverifiable" || liveness.reason !== "missing_status") return false;
  try {
    orca(["terminal", "show", "--terminal", w.agentTerminalHandle]);
  } catch (err) {
    return err.receipt?.error?.code === "terminal_handle_stale";
  }
  return false;
}

/** 合并后回收：issue 已关闭、目录干净、没人在用 → orca worktree rm。每个目录的同一原因只记一次。 */
function cleanupWorktrees(state, dryRun) {
  const warned = join(STATE_DIR, "cleanup-warned");
  const seen = new Set();
  try {
    for (const key of readFileSync(warned, "utf8").split("\n")) seen.add(key);
  } catch {
    /* 没有 */
  }
  for (const w of cleanupCandidates(worktrees(), { root: ROOT })) {
    const n = linkedIssueOf(w);
    const skip = (why, detail = "") => {
      const key = `${w.path}\t${why}`;
      if (seen.has(key)) return;
      seen.add(key);
      log(`  ⚠ 跳过回收 #${n} 的 worktree ${w.path}：${why}${detail ? `（${detail.trim().slice(0, 200)}）` : ""}`);
      try {
        appendFileSync(warned, key + "\n");
      } catch {
        /* 只是去重 */
      }
    };
    if (state.issues?.[n]) {
      skip("issue 仍开着");
      continue;
    }
    const st = run(join(ROOT, "bin/ghx"), ["issue", "view", String(n), "--json", "state", "-q", ".state"]);
    if (st.code !== 0 || st.stdout.trim() !== "CLOSED") {
      if (st.stdout.trim() === "OPEN" && st.code === 0) skip("issue 仍开着");
      else skip("无法确认 GitHub issue 已关闭", st.stderr || st.stdout);
      continue;
    }
    if (isActiveIssue(state, n, staleWorkerTerminal)) {
      skip("还有未回收的 worker 终端");
      continue;
    }
    const porcelain = run("git", ["-C", w.path, "status", "--porcelain", "--ignored"]);
    if (porcelain.code !== 0) {
      skip("无法检查 git status", porcelain.stderr);
      continue;
    }
    const unpushed = run("git", ["-C", w.path, "rev-list", "--count", "HEAD", "--not", "--remotes"]);
    if (unpushed.code !== 0) {
      skip("无法检查未推送提交", unpushed.stderr);
      continue;
    }
    const why = dirtyReason(porcelain.stdout, unpushed.stdout.trim());
    if (why) {
      skip(why);
      continue;
    }
    if (dryRun) {
      log(`  [dry-run] 会回收 #${n} 的 worktree ${w.path}`);
      continue;
    }
    try {
      orca(["worktree", "rm", "--worktree", `id:${w.id}`, "--force"]);
      log(`  · 回收 #${n} 的 worktree（已关闭、干净）：${w.path}`);
    } catch (err) {
      skip("Orca 删除失败", err.message);
    }
  }
}

/** issue 还开着，或它还有没回收的终端（在跑、交活待定、保留中）→ 不动它的目录。 */
export function isActiveIssue(state, n, staleTerminal = () => false) {
  if (state.issues?.[n]) return true;
  const byTask = new Map((state.tasks ?? []).map((t) => [t.id, t]));
  return (state.workers ?? []).some((w) => {
    if (parseTaskTitle(byTask.get(w.taskId)?.task_title)?.issue !== n) return false;
    if (w.projection?.liveness?.verdict === "exited") return false;
    return !["released", "exited"].includes(w.terminalState) && !staleTerminal(w);
  });
}

/** 找某 issue 的 worktree：先认 Orca 里挂着的 issue 号，再认分支名。 */
function worktreeFor(issue, branch) {
  const all = worktrees();
  const mine = all.filter((w) => w.repoId === undefined || !w.isArchived);
  const linked = mine.find((w) => Number(w.linkedIssue) === issue || (w.linkedItems ?? []).some((l) => l.provider === "github" && l.type === "issue" && Number(l.number) === issue));
  if (linked) return linked;
  const byBranch = branch && mine.find((w) => (w.branch ?? "").replace(/^refs\/heads\//, "") === branch);
  if (byBranch) return byBranch;
  return mine.find((w) => String(w.path ?? "").endsWith(`/issue-${issue}`)) ?? null;
}

// ------------------------------------------------------------------ 动作

/**
 * worker-start 判为失败但回执里已有 dispatchId 时（例如 outcome_unknown：指令已写入、没看到这一轮开始），
 * 那个 agent 可能已经在跑。先 worker-stop 掉它，再让调用方退回或改派，避免同一 worktree 里出现两个 worker
 * （ACC-harness-orca-19；2026-11-25 #435）。
 */
export function orphanDispatch(receipt) {
  const id = receipt?.dispatchId;
  return typeof id === "string" && id && id !== "dry-run" ? id : null;
}

function turnStartUnobserved(receipt) {
  return [receipt?.stage, receipt?.failedStage].includes("turn_start_unobserved");
}

function failedStartReceipt(error) {
  const envelope = error.receipt;
  return { ...envelope?.error?.data, ...(envelope?.result ?? envelope) };
}

function receiptWorktree(receipt) {
  return receipt?.worktreeId ?? (receipt?.effects ?? []).find((e) => e.kind === "worktree")?.id;
}

const STOP_CHECK_MS = 10_000;
const STOP_POLL_MS = 500;
const stopPoll = new Int32Array(new SharedArrayBuffer(4));

function stoppedDispatch(id, timeout = STOP_CHECK_MS) {
  const { dispatch } = orca(["orchestration", "worker-show", "--dispatch", id], { strict: true, timeout });
  if (dispatch?.id !== id || typeof dispatch.status !== "string") {
    throw new Error("worker-show 回执缺失或 dispatch 编号不符");
  }
  return dispatch.status;
}

function confirmWorkerStop(id) {
  const receipt = orca(["orchestration", "worker-stop", "--dispatch", id], { strict: true, timeout: STOP_CHECK_MS });
  const stoppedId = receipt.dispatchId ?? receipt.dispatch?.id;
  if (stoppedId != null && stoppedId !== id) throw new Error("worker-stop 回执 dispatch 编号不符");
  if (receipt.ok === false || receipt.stopped === false || ["failed", "outcome_unknown"].some(
    (status) => status === receipt.status || status === receipt.state,
  )) throw new Error("worker-stop 回执未成功");

  const deadline = performance.now() + STOP_CHECK_MS;
  let remaining = STOP_CHECK_MS;
  while (remaining > 0) {
    const start = performance.now();
    const status = stoppedDispatch(id, Math.max(1, Math.floor(remaining)));
    const now = performance.now();
    if (now >= deadline) break;
    if (status === "stopped" || status === "completed") return status;
    const pause = Math.min(deadline - now, start + STOP_POLL_MS - now);
    if (pause > 0) Atomics.wait(stopPoll, 0, 0, pause);
    remaining = deadline - performance.now();
  }
  throw new Error("worker-show 在 10 秒内未确认已停止");
}

function startWorker(ctx, { taskId, placement, channel, label, dryRun, retryOf }) {
  if (!Object.hasOwn(WORKER_AGENTS, channel.agent)) throw new Error(`不支持派工通道 ${channel.agent}`);
  const target = [];
  if (placement.terminal) target.push("--terminal", placement.terminal);
  else if (channel.agent === "opencode") target.push("--agent", "opencode");
  else target.push("--agent", channel.agent, "--model", channel.model);
  if (placement.worktreeId) target.push("--worktree", `id:${placement.worktreeId}`);
  else if (!placement.terminal) target.push("--worktree", "new-child", "--base-branch", "origin/main", "--name", placement.name, "--repo", `id:${ctx.repoId}`, "--setup", "run");
  const args = ["orchestration", "worker-start", "--run", ctx.runId, "--from", ctx.from, "--task", taskId, ...target];
  if (retryOf) args.push("--retry-of", retryOf);
  if (dryRun) {
    log(`  [dry-run] orca ${args.join(" ")}`);
    return { dispatchId: "dry-run", worktreeId: placement.worktreeId ?? null };
  }
  const r = orca(args);
  if (["failed", "outcome_unknown"].includes(r.status) || ["failed", "outcome_unknown"].includes(r.state)) {
    const err = new Error(r.lastFailure ?? r.lastError ?? r.error?.message ?? `worker-start: ${r.status ?? r.state}（${r.failedStage ?? r.stage ?? "?"}）`);
    err.receipt = r;
    throw err;
  }
  const created = receiptWorktree(r);
  const eff = r.launch?.effective;
  log(`  ✓ ${label}：dispatch=${r.dispatchId}${eff ? `（${eff.agent}${eff.model ? `/${eff.model}` : ""}）` : ""}${created ? ` worktree=${created.split("::")[1] ?? created}` : ""}`);
  return { dispatchId: r.dispatchId, worktreeId: created ?? placement.worktreeId ?? null };
}

// ------------------------------------------------------------------ Codex 额度（ACC-harness-route-02）

/** 冷却文件：「到期 epoch 秒<TAB>到期时间文本」，bin/worker-channel.sh 读同一个文件。 */
function quotaCooldown(stateDir, file, now) {
  try {
    const [ts, ...rest] = readFileSync(join(stateDir, file), "utf8").trim().split("\t");
    const until = Number(ts);
    if (!Number.isFinite(until) || until * 1000 <= now) return null;
    return { until, text: rest.join("\t") };
  } catch {
    return null;
  }
}

export function codexCooldown(stateDir = STATE_DIR, now = Date.now()) {
  return quotaCooldown(stateDir, "codex-exhausted", now);
}

const pad2 = (n) => String(n).padStart(2, "0");
const fmtLocal = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

/** 解析「try again at …」里的时间，返回毫秒时间戳；解析不出返回 null。 */
function parseResetTime(text, now) {
  const t = text.trim().replace(/[.。]+$/, "");
  const rel = /^in\s+(?:(\d+)\s*(?:days?|d)\s*)?(?:(\d+)\s*(?:hours?|hrs?|h)\s*)?(?:(\d+)\s*(?:minutes?|mins?|m)\s*)?$/i.exec(t);
  if (rel && (rel[1] || rel[2] || rel[3])) return now + (((Number(rel[1] ?? 0) * 24 + Number(rel[2] ?? 0)) * 60) + Number(rel[3] ?? 0)) * 60000;
  const full = Date.parse(t.replace(/(\d)(st|nd|rd|th)\b/gi, "$1"));
  if (Number.isFinite(full) && full > now) return full;
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(t);
  if (clock) {
    let h = Number(clock[1]);
    if (clock[4]) h = (h % 12) + (/pm/i.test(clock[4]) ? 12 : 0);
    const d = new Date(now);
    d.setHours(h, Number(clock[2]), Number(clock[3] ?? 0), 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  return null;
}

/**
 * 从 Codex worker 的屏幕文本认「用量上限」。只看末尾 40 行；Codex 自带的 `Tip:` 提示行
 * （含 "usage limit" 字样）不算用完（ACC-harness-codex-07）。认到返回 { until(epoch 秒), text }，
 * 解析不出重置时间按 5 小时算；否则 null。
 */
export function codexExhaustion(text, now = Date.now()) {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(-40);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (/^(?:[•>■⚠*-]\s*)?Tip:/i.test(l)) continue;
    if (!/(hit|reached|exceeded)\s+(?:your|the)\s+(?:\w+\s+)?usage limit|usage limit\s+(?:reached|exceeded)/i.test(l)) continue;
    // 重置时间可能折到下一行
    const near = /try again/i.test(l) ? l : [l, lines[i + 1] ?? ""].join(" ");
    const m = /try again\s+(at|in)\s+(.+?)\s*$/i.exec(near);
    const ms = m ? parseResetTime(m[1].toLowerCase() === "in" ? `in ${m[2]}` : m[2], now) : null;
    const until = ms ?? now + 5 * 3600 * 1000;
    return { until: Math.floor(until / 1000), text: fmtLocal(new Date(until)) };
  }
  return null;
}

/** 读 worker 屏幕末尾；读不到返回空串（不影响本轮别的事）。 */
function readWorkerTail(dispatchId) {
  try {
    const r = orca(["orchestration", "worker-read", "--dispatch", dispatchId, "--source", "terminal", "--limit", "60"]);
    const tail = r.terminal?.tail;
    return Array.isArray(tail) ? tail.join("\n") : JSON.stringify(r);
  } catch {
    return "";
  }
}

/** 检查 Codex 的用量上限；io 参数供离线测试注入。 */
export function rerouteExhaustedCodex(state, ctx, options = {}) {
  return rerouteQuotaWorkers(state, ctx, { ...options, agents: ["codex"] }).replacements;
}

// ------------------------------------------------------------------ Neon 额度（ACC-harness-route-07）

const NEON_EXHAUSTED = "neon-exhausted";
const NEON_IDLE_MS = 15 * 60 * 1000;

function neonCooldown(notice, now, fallbackHours) {
  const duration = /\bResets\s+in\s+(?:(\d+)\s*d\s*)?(?:(\d+)\s*h\s*)?(?:(\d+)\s*m\s*)?(?:(\d+)\s*s)?(?!\w)/i.exec(notice);
  let ms = now + fallbackHours * 3600 * 1000;
  if (duration?.slice(1).some(Boolean)) {
    const [, days = 0, hours = 0, minutes = 0, seconds = 0] = duration;
    const reset = now + (days * 86400 + hours * 3600 + minutes * 60 + Number(seconds)) * 1000;
    if (Number.isFinite(new Date(reset).getTime())) ms = reset;
  }
  return { until: Math.floor(ms / 1000), text: fmtLocal(new Date(ms)) };
}

function neonExhaustion(lines, now) {
  const notices = lines.join(" ").split(/\bIndividual\s+quota\s+reached\b/i);
  if (notices.length > 1) return neonCooldown(notices.at(-1), now, 5);
  if (lines.at(-1) !== ">") return null;

  // 404 单独不算额度用完。Error ID 必须和错误一起出现在空提示符前，中间没有新的命令或输出。
  const errorStart = lines.findLastIndex((line) => /^(?:⚠\uFE0F?\s*)?NOT_FOUND\s+\(code 404\)(?::|$)/i.test(line));
  if (errorStart < 0) return null;
  const detail = lines.slice(errorStart + 1, -1).filter((line) => !/^Resets\s+in\b/i.test(line));
  if (detail.length !== 1 || !/^Error ID\b/i.test(detail[0])) return null;
  return neonCooldown(lines.slice(errorStart, -1).join(" "), now, 1);
}

function neonStalledAtPrompt(w, lines, now) {
  if (lines.at(-1) !== ">" || !w.resource?.worktreeId) return false;
  // TUI 有时在活动状态行下也会保留一个空提示符。
  if (/^(?:[\u2800-\u28ff✦✧]\s*)?(?:Thinking\b|Working\b|Running\s+\S)/i.test(lines.at(-2) ?? "")) return false;

  let info;
  try {
    info = orca(["orchestration", "worker-show", "--dispatch", w.dispatchId]);
  } catch (err) {
    log(`  · 检查 Neon dispatch ${w.dispatchId} 的停滞证据失败：${err.message.slice(0, 200)}`);
    return false;
  }
  const { dispatch, terminal, observation, projection } = info;
  const activity = projection?.stage?.activity ?? w.projection?.stage?.activity;
  if (dispatch?.status !== "dispatched" || dispatch.lastHeartbeatAt !== null ||
      observation?.agentWait || activity === "working") return false;
  // Orca 用 SQLite 的 UTC 时间格式；补上时区，避免在非 UTC 机器上提前改派。
  const dispatchedAt = Date.parse(String(dispatch.dispatchedAt).replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/, "$1T$2Z"));
  if (!(now - dispatchedAt > NEON_IDLE_MS) || !terminal?.worktreePath || terminal.worktreeId !== w.resource.worktreeId) return false;

  const git = (args) => run("git", ["--no-optional-locks", "-C", terminal.worktreePath, ...args]);
  const status = git(["status", "--porcelain", "--untracked-files=normal"]);
  if (status.code !== 0 || status.stdout.trim()) return false;
  const commit = git(["log", "-1", "--format=%ct"]);
  const committedAt = Number.parseInt(commit.stdout, 10) * 1000;
  return commit.code === 0 && now - committedAt > NEON_IDLE_MS;
}

const VOLC_EXHAUSTED = "volc-exhausted";
const QWEN_EXHAUSTED = "qwen-exhausted";

function opencodeExhaustion(w, task, lines, now) {
  const notice = /\b(?:exceeded\s+the\s+.*?\s+usage\s+quota|AccountQuotaExceeded|quota\s+exceeded)\b/i;
  const last = lines.findLastIndex((line) => notice.test(line));
  if (last === -1) return null;

  // 数字偏移足够确定时区，终端里的 CST 等缩写可能有歧义。
  const message = lines.slice(last, last + 3).join(" ");
  const reset = /\bIt will reset at\s+(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(?:\s*(Z|[+-]\d{2}:?\d{2}|UTC|GMT))?(?=$|[\s.。"')\]}])/i.exec(message);
  const zone = reset?.[3]?.replace(/^(?:UTC|GMT)$/i, "Z") ?? "";
  const parsed = reset ? Date.parse(`${reset[1]}T${reset[2]}${zone}`) : NaN;
  const until = Number.isFinite(parsed) ? parsed : now + 3600 * 1000;
  // 旧验收任务没有记录模型，终端仍可能显示所用的 DeepSeek 模型。
  const model = w.projection.provider.model || recordedOpencodeModel(task) || lines.join(" ");
  const qwen = /\b(?:qwen|alibaba-token-plan-cn|deepseek-v4\.1-flash-1017)\b|千问/i.test(model);
  const text = Number.isFinite(parsed)
    ? [reset[1], reset[2], reset[3]].filter(Boolean).join(" ")
    : fmtLocal(new Date(until));
  return {
    file: qwen ? QWEN_EXHAUSTED : VOLC_EXHAUSTED,
    source: `DeepSeek（${qwen ? "千问" : "火山"}）`, reason: "额度用完",
    cooldown: { until: Math.floor(until / 1000), text },
  };
}

function quotaSignal(w, task, tail, now) {
  if (w.projection.provider.id === "codex") {
    const cooldown = codexExhaustion(tail, now);
    return cooldown && { file: "codex-exhausted", cooldown, reason: "额度用完" };
  }
  const lines = stripVTControlCharacters(tail).split("\n").map((line) => line.trim()).filter(Boolean).slice(-40);
  if (w.projection.provider.id === "opencode") return opencodeExhaustion(w, task, lines, now);
  // Neon 的空提示符上方可能有一整行界面分隔线，保留它上方的错误或活动状态作为判断依据。
  if (lines.at(-1) === ">" && /^─{2,}$/.test(lines.at(-2) ?? "")) lines.splice(-2, 1);
  const cooldown = neonExhaustion(lines, now);
  if (cooldown) return { file: NEON_EXHAUSTED, cooldown, reason: "额度用完" };
  if (!task.spec || !neonStalledAtPrompt(w, lines, now)) return null;
  return { file: NEON_EXHAUSTED, cooldown: neonCooldown("", now, 1), reason: "停住不动（空提示符、超过 15 分钟无 Git 进展且未发 heartbeat）" };
}

function rerouteQuotaWorkers(state, ctx, {
  dryRun = false, now = Date.now(), stateDir = process.env.STATE_DIR ?? STATE_DIR,
  agents = ["codex", "antigravity", "opencode"], io = {}, report, startup,
} = {}) {
  const f = {
    read: readWorkerTail,
    stop: (id) => orca(["orchestration", "worker-stop", "--dispatch", id]),
    choose: chooseChannel,
    createTask, start: startWorker, link: linkWorktree,
    ...io,
  };
  const byTask = new Map(state.tasks.map((t) => [t.id, t]));
  const pending = [];
  const cooldowns = new Map();
  const replacements = [];
  const stoppedAccepts = new Set();
  let stopped = false;
  function failed(issue, message, err) {
    const detail = `#${issue} ${message}（${err.message.slice(0, 300)}）`;
    if (report) {
      report.errors.push(err.message);
      coordinatorNotice(report, issue, detail);
    } else {
      log(`  ✗ ${detail}`);
    }
  }

  // 先记录本轮所有冷却，再为每张单选通道。同轮耗尽的通道一律跳过。
  for (const w of state.workers) {
    const agent = w.projection?.provider?.id;
    if (!isActive(w) || !agents.includes(agent)) continue;
    const task = byTask.get(w.taskId);
    const meta = parseTaskTitle(task?.task_title);
    if (!meta || startup?.blocked(meta.issue)) continue;
    const signal = quotaSignal(w, task, f.read(w.dispatchId), now);
    if (!signal) continue;
    const { file, cooldown, reason, source = WORKER_AGENTS[agent] } = signal;
    try {
      const keep = cooldowns.get(file) ?? quotaCooldown(stateDir, file, now);
      if (!keep || keep.until < cooldown.until) {
        if (!dryRun) {
          mkdirSync(stateDir, { recursive: true });
          writeFileSync(join(stateDir, file), `${cooldown.until}\t${cooldown.text}\n`);
        }
        cooldowns.set(file, cooldown);
      } else {
        cooldowns.set(file, keep);
      }
      pending.push({ w, task, meta, agent, file, reason, source });
    } catch (err) {
      failed(meta.issue, `${source} 冷却记录写入失败`, err);
    }
  }

  for (const { w, task, meta, agent, file, reason, source } of pending) {
    const { issue, kind } = meta;
    const cooldown = cooldowns.get(file);
    const detail = `${source} ${reason}，到 ${cooldown.text} 为止`;
    if (dryRun) {
      const candidates = agent === "opencode"
        ? kind === "accept" ? "Neon → Codex" : "备用 DeepSeek → Codex → Neon"
        : agent === "codex" ? "Neon → DeepSeek" : "Codex → DeepSeek";
      log(`  [dry-run] ${detail} → #${issue} 将尝试改派 ${candidates}`);
      continue;
    }
    try {
      const worktreeId = w.resource?.worktreeId;
      if (!worktreeId || !task.spec) throw new Error("找不到原 worktree 或任务书");
      f.stop(w.dispatchId);
      stopped = true;
      if (kind === "accept") stoppedAccepts.add(issue);
      const role = kind === "accept" ? "acceptance" : kind === "rework" ? "rework" : "engineer";
      const round = kind === "rework" ? /^r(\d+)/.exec(meta.extra)?.[1] ?? "1" : "";
      const labels = (state.board?.rows ?? []).find((i) => i.number === issue)?.labels ?? [];
      const previous = kind === "accept" ? latestBuildProvider(state, issue) : undefined;
      const channel = f.choose(role, labels, round, {
        stateDir, replacingAgent: agent, previousAgent: previous?.id, previousModel: previous?.model, exhaustedFile: file,
        avoidAgents: startup?.avoid,
      });
      const target = WORKER_AGENTS[channel.agent];
      log(`  ⚠ ${detail} → #${issue} 改派 ${target}（${channel.channel}/${channel.model}），原 worktree 接着做（${channel.reason}）`);
      // 验收的原任务书与标题保留 head 和去重键。改派说明随任务显示名及日志记录。
      const spec = kind === "accept" ? task.spec : `${task.spec}\n\n【改派说明】上一个 worker（${source}）因${reason}被停掉，本次改派 ${target}（首选，以实际启动通道为准）。本 worktree 里已有它的提交与未提交改动：先 git status / git log 看进度，接着做，不要重做、不要丢弃。`;
      const title = agent === "codex" && kind !== "accept"
        ? taskTitle(kind, issue, `${kind === "rework" ? `r${round}-` : ""}${target.toLowerCase()}`)
        : task.task_title;
      const display = buildDisplay(`#${issue} ${KINDS[kind]}（改派 ${target}）`, channel);
      const taskId = f.createTask(ctx, { title, display, spec, deps: task.deps, dryRun });
      const options = { taskId, placement: { worktreeId }, channel, label: `改派 #${issue}`, dryRun };
      // 验收改派沿用原任务书，并核对原 PR/head 是否已收到判定。
      const review = kind === "accept" && /^目标：验收 issue #\d+ .*? 的 PR #(\d+)（head ([0-9a-f]+)）。/i.exec(task.spec);
      const route = {
        role, labels, round, previousAgent: previous?.id, previousModel: previous?.model, exhaustedFile: file, stateDir,
        ...(review && { review: { pull: review[1], head: review[2] } }),
      };
      const started = startup ? startup.start(issue, options, route) : f.start(ctx, options);
      if (!started) continue;
      if (kind !== "accept") f.link(started.worktreeId, { issue, status: "in-progress", comment: `${source} ${reason}，改派 ${WORKER_AGENTS[started.channel?.agent] ?? target}` }, dryRun);
      if (kind === "rework") replaceReworkDispatch(issue, w.dispatchId, started.dispatchId);
      replacements.push({ issue, kind, dispatchId: started.dispatchId, from: w.dispatchId });
    } catch (err) {
      if (err instanceof NoWorkerChannel && startup) {
        startup.unavailable(issue, kind, err, detail);
      } else {
        if (err.deferRequeue && kind !== "accept") startup?.requeue.set(issue, kind === "rework" ? "changes" : "ready");
        failed(issue, `${source} ${reason}后的改派失败`, err);
      }
    }
  }
  return { stopped, stoppedAccepts, replacements };
}

class NoWorkerChannel extends Error {
  constructor(detail) {
    super(`没有可用的非 Claude 通道${detail ? `（${detail}）` : ""}`);
  }
}

/** 选通道：沿用 bin/worker-channel.sh 的规则，验收优先 DeepSeek。 */
export function chooseChannel(role, labels = [], round = "", {
  dryRun = false, previousAgent, previousModel, replacingAgent, exhaustedFile, startupRetry = false,
  avoidAgents = [], stateDir = process.env.STATE_DIR ?? STATE_DIR,
} = {}) {
  const env = { ...process.env, STATE_DIR: stateDir };
  const providerKeys = { volc: "ARKCLI_CODING_PLAN_API_KEY", qwen: "QWEN_TOKEN_PLAN_CN_API_KEY" };
  if (quotaCooldown(stateDir, QWEN_EXHAUSTED, Date.now()) || exhaustedFile === QWEN_EXHAUSTED) env[providerKeys.qwen] = "";
  if (exhaustedFile === VOLC_EXHAUSTED) env[providerKeys.volc] = "";

  const args = ["--role", role];
  if (labels.length) args.push("--labels", labels.join(","));
  if (round !== "") args.push("--round", String(round));
  if (previousAgent) args.push("--previous-agent", previousAgent);
  if (previousModel) args.push("--previous-model", previousModel);
  if (replacingAgent) args.push("--replacing-agent", replacingAgent);
  if (startupRetry) args.push("--startup-retry");
  const skipped = new Set(avoidAgents);
  const failures = [];
  while (true) {
    const r = run(join(ROOT, "bin/worker-channel.sh"), [...args, "--avoid-agents", [...skipped].join(",")], { env });
    if (r.code !== 0) {
      const reason = r.stderr.trim().split("\n").at(-1)?.replace(/^worker-channel: 没有可用的非 Claude 通道（(.*)），本轮不派工$/, "$1");
      throw new NoWorkerChannel([...failures, reason].filter(Boolean).join("；"));
    }
    const [channel, model, reason] = r.stdout.trim().split("|");
    if (channel === "codex" || channel === "antigravity") return { agent: channel, model, reason, channel };
    if (!Object.hasOwn(providerKeys, channel) || env[providerKeys[channel]] === "") throw new Error(`未知或不可用通道 ${channel}`);
    if (dryRun) return { agent: "opencode", model, reason, channel }; // 空跑不改 opencode 配置
    const set = run(join(ROOT, "bin/opencode-model.sh"), [channel, model], { env });
    if (set.code === 0) return { agent: "opencode", model, reason, channel };
    failures.push(`opencode ${channel} 配置失败：${set.stderr.trim().slice(0, 160)}`);
    log(`  · ${failures.at(-1)}`);
    env[providerKeys[channel]] = "";
    if (Object.values(providerKeys).every((key) => env[key] === "")) skipped.add("opencode");
  }
}

function createTask(ctx, { title, display, spec, deps, dryRun }) {
  if (dryRun) return `dry-${title}`;
  const args = ["orchestration", "task-create", "--run", ctx.runId, "--from", ctx.from, "--task-title", title, "--display-name", display, "--spec", spec];
  let taskDeps = deps;
  if (typeof taskDeps === "string") {
    try {
      taskDeps = JSON.parse(taskDeps);
    } catch {
      taskDeps = [];
    }
  }
  if (Array.isArray(taskDeps) && taskDeps.length) args.push("--deps", JSON.stringify(taskDeps));
  return orca(args).task.id;
}

function linkWorktree(worktreeId, fields, dryRun) {
  if (!worktreeId || dryRun) return;
  const args = ["worktree", "set", "--worktree", `id:${worktreeId}`];
  if (fields.issue) args.push("--issue", String(fields.issue));
  if (fields.pr) args.push("--pr", String(fields.pr));
  if (fields.status) args.push("--workspace-status", fields.status);
  if (fields.comment) args.push("--comment", fields.comment);
  try {
    orca(args);
  } catch (err) {
    log(`  · 卡片状态没写上（不影响派工）：${err.message.slice(0, 160)}`);
  }
}

// ------------------------------------------------------------------ 一轮

/** 官方 Completion accounting：交活终端 retain 或 release。只做这一件事，不派工，可以和 watch 并行跑。 */
function settleTerminals(state, dryRun, blocked = () => false) {
  for (const a of planCompletion(state)) {
    if (!blocked(a.issue)) settleTerminal(a, dryRun);
  }
}

function settleTerminal({ op, dispatchId, issue, kind }, dryRun) {
  if (dryRun) {
    log(`  [dry-run] ${op} ${dispatchId}（#${issue} ${kind ?? ""}）`);
    return;
  }
  try {
    orca(["orchestration", `worker-${op}`, "--dispatch", dispatchId]);
    log(`  · ${op === "retain" ? "保留" : "回收"} #${issue ?? "?"} ${kind ? KINDS[kind] : ""} 终端（${dispatchId}）`);
  } catch (err) {
    log(`  ✗ ${op} ${dispatchId}：${err.message.slice(0, 200)}`);
  }
}

const WORKER_AGENTS = { codex: "Codex", antigravity: "Neon", opencode: "DeepSeek" };

function isStartupFailure(w) {
  return w?.dispatchStatus === "failed" && w.projection?.stage?.detail === "agent_readiness";
}

function inspectStartupFailure(w, channel) {
  const { dispatch, worker, projection } = orca(["orchestration", "worker-show", "--dispatch", w.dispatchId]);
  if (dispatch.status !== "failed" || worker.stage !== "agent_readiness") return null;
  const launch = worker.startOptions?.launch?.effective ?? worker.startOptions?.launch?.requested ?? channel ?? projection?.provider;
  const agent = launch?.agent ?? worker.startOptions?.agent ?? launch?.id;
  if (!Object.hasOwn(WORKER_AGENTS, agent) && agent !== "claude") return null;
  return { agent, reason: dispatch.lastFailure ?? worker.lastError ?? "agent_readiness", worktreeId: worker.worktreeId ?? w.resource?.worktreeId };
}

/**
 * 纯函数：从 agentctl 输出里挑要写进流程日志的行。「✗ 不合并 #N：」后面以 `- ` 开头的原因行
 * 并进同一行（用「；」隔开），日志里看得到为什么不合并（ACC-harness-orca-16）。
 */
export function transcribeAgentctl(out) {
  const rows = [];
  let open = null;
  for (const raw of String(out ?? "").split("\n")) {
    const line = raw.trim();
    if (open && /^- /.test(line)) {
      open.reasons.push(line.slice(2).trim());
      continue;
    }
    open = null;
    if (!/✓|↩|✗ 不合并|已迁移|→/.test(line)) continue;
    const row = { line, reasons: [] };
    rows.push(row);
    if (/✗ 不合并/.test(line)) open = row;
  }
  return rows.map((r) => (r.reasons.length ? `${r.line.replace(/[：:]\s*$/, "：")}${r.reasons.join("；")}` : r.line));
}

function pullView(pull) {
  const response = run(join(ROOT, "bin/ghx"), ["pr", "view", String(pull), "--json", "headRefName,headRefOid,changedFiles,files,comments"]);
  const pr = lastJson(response.stdout);
  if (response.code !== 0 || !pr) throw new Error(`读取 PR #${pull} 失败：${response.stderr.trim().slice(0, 200)}`);
  // gh pr view 从旧到新返回评论；判定解析器用从新到旧的顺序和 REST 评论 ID。
  const comments = (pr.comments ?? []).map((c) => ({ ...c, id: c.url?.match(/#issuecomment-(\d+)$/)?.[1] ?? c.id })).reverse();
  return { pr, comments };
}

function coordinatorNotice(report, issue, body) {
  log(`  ⚠ 需要协调器：${body}`);
  report.needsCoordinator.push({ type: "escalation", issue, subject: body, body });
}

// 同一轮共享失败计数和待回滚的 issue。回滚留到派工之后，避免本轮 claim 又拿到同一张单。
function startupRecovery(ctx, report, { dryRun, settle }) {
  const previous = new Map();
  const failures = new Map();
  const avoid = new Set();
  const requeue = new Map();

  const stopDir = join(STATE_DIR, "unconfirmed-stops", encodeURIComponent(ctx.runId));
  const pendingStops = new Map();
  const held = new Set();

  for (const name of existsSync(stopDir) ? readdirSync(stopDir) : []) {
    if (!name.endsWith(".json")) continue;
    const entry = JSON.parse(readFileSync(join(stopDir, name), "utf8"));
    pendingStops.set(entry.id, entry);
  }

  function stopFile(id) {
    return join(stopDir, `${encodeURIComponent(id)}.json`);
  }

  function holdNotice(entry, reason) {
    const { issue, taskId, id, worktreeId } = entry;
    coordinatorNotice(report, issue, `#${issue} task ${taskId} dispatch ${id} worktree ${worktreeId ?? "未知"}：${reason}`);
  }

  function block(issue) {
    held.add(issue);
    requeue.delete(issue);
  }

  function completedStart(entry, tasks, status) {
    if (status === "completed" || tasks.some((task) => task.id === entry.taskId && task.status === "completed")) return true;
    if (!entry.review) return false;
    const { pull, head } = entry.review;
    const { comments } = pullView(pull);
    const voided = voidedCommentIds(comments);
    const normalizedHead = head.toLowerCase();
    return comments.some((comment) => {
      if (voided.has(String(comment.id))) return false;
      const sha = parseVerdict(comment.body)?.headSha;
      return sha && normalizedHead.startsWith(sha.toLowerCase());
    });
  }

  function clearStop(entry) {
    if (!dryRun) unlinkSync(stopFile(entry.id));
    pendingStops.delete(entry.id);
  }

  function finishStop(entry, tasks, status) {
    if (completedStart(entry, tasks, status)) {
      block(entry.issue);
      holdNotice(entry, "已有完成回执或当前 head 的验收判定，请核对结果");
      clearStop(entry);
      return false;
    }
    if (status !== "stopped") throw new Error(`worker-show 状态为 ${status}`);
    clearStop(entry);
    return true;
  }

  function checkPendingStops(state) {
    if (!pendingStops.size) return;
    const building = buildingIssues(state);
    for (const entry of pendingStops.values()) {
      try {
        const completed = state.tasks.some((task) => task.id === entry.taskId && task.status === "completed");
        const status = completed ? "completed" : stoppedDispatch(entry.id);
        if (finishStop(entry, state.tasks, status) && entry.kind !== "accept" &&
            state.issues[entry.issue] === "doing" && !building.has(entry.issue)) {
          requeue.set(entry.issue, entry.kind === "rework" ? "changes" : "ready");
        }
      } catch (err) {
        holdNotice(entry, `仍未确认停止（${err.message.slice(0, 200)}），请检查旧 worker`);
      }
    }
  }

  function blocked(issue) {
    return held.has(issue) || [...pendingStops.values()].some((entry) => entry.issue === issue);
  }

  function fence(issue, options, route, receipt) {
    const id = orphanDispatch(receipt);
    if (!id) return true;
    const entry = {
      issue, id, taskId: options.taskId, kind: route.kind, review: route.review,
      worktreeId: options.placement.worktreeId ?? receiptWorktree(receipt),
    };
    pendingStops.set(id, entry);
    try {
      // 先留记录，进程中断后下一轮也得确认旧 dispatch 已停。
      mkdirSync(stopDir, { recursive: true });
      const file = stopFile(id);
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(entry) + "\n");
      renameSync(temporary, file);

      const status = confirmWorkerStop(id);
      const tasks = turnStartUnobserved(receipt) || options.finalStart
        ? orca(["orchestration", "task-list", "--run", ctx.runId], { strict: true, timeout: STOP_CHECK_MS }).tasks : [];
      if (!Array.isArray(tasks)) throw new Error("task-list 回执缺少任务列表");
      if (!finishStop(entry, tasks, status)) return false;
      log(`  · ${options.label}：启动结果不明，已停掉 dispatch ${id} 再退回，免得留下孤儿 worker`);
      return true;
    } catch (err) {
      holdNotice(entry, `未确认停止或结果核对失败（${err.message.slice(0, 200)}），请检查旧 worker`);
      return false;
    }
  }

  function record(issue, w, failure) {
    const key = `${issue}:${failure.agent}`;
    if (avoid.has(failure.agent)) return;
    const earlier = failures.get(key);
    failures.set(key, w.dispatchId);
    const repeated = earlier && earlier !== w.dispatchId;
    if (repeated || (previous.get(issue) ?? []).some((row) => {
      if (row.dispatchId === w.dispatchId) return false;
      try {
        return inspectStartupFailure(row)?.agent === failure.agent;
      } catch (err) {
        log(`  · 检查 #${issue} 更早的失败 ${row.dispatchId}：${err.message.slice(0, 160)}`);
        return false;
      }
    })) {
      avoid.add(failure.agent);
      log(`  · #${issue} 的 ${WORKER_AGENTS[failure.agent] ?? failure.agent} 已启动失败两次，本轮新单停用该通道`);
    }
  }

  function unavailable(issue, kind, err, detail) {
    if (blocked(issue)) return;
    const originalState = kind === "rework" ? "changes" : "ready";
    if (kind !== "accept") requeue.set(issue, originalState);
    coordinatorNotice(report, issue, `${err.message}，#${issue}${detail ? `：${detail}` : ""}${kind === "accept" ? "，保留 s:review" : `，退回 s:${originalState}`}`);
  }

  function recover(n, w, failure, route, attempted) {
    const detail = `${WORKER_AGENTS[failure.agent] ?? failure.agent} 启动失败（${failure.reason}）`;
    if (!failure.worktreeId) {
      unavailable(n, route.kind, new Error("找不到原 worktree，无法改派"), detail);
      return null;
    }
    attempted.add(failure.agent);
    try {
      const channel = routeNew(route, {
        replacingAgent: Object.hasOwn(WORKER_AGENTS, failure.agent) ? failure.agent : undefined,
        avoidAgents: [...attempted], startupRetry: true,
      });
      log(`  ${dryRun ? "[dry-run] " : ""}#${n} ${detail}→ 改派 ${WORKER_AGENTS[channel.agent]}（${channel.reason}）`);
      const started = start(n, {
        taskId: w.taskId, retryOf: w.dispatchId, placement: { worktreeId: failure.worktreeId },
        channel, label: `改派 #${n}`, dryRun,
      }, route, attempted);
      return started && { ...started, rerouted: true, channel: started.channel ?? channel };
    } catch (err) {
      if (err instanceof NoWorkerChannel) unavailable(n, route.kind, err, detail);
      else {
        report.errors.push(err.message);
        unavailable(n, route.kind, new Error(`改派未成功（${err.message.slice(0, 300)}）`), detail);
      }
      return null;
    }
  }

  function recoverExisting(state) {
    const byTask = new Map(state.tasks.map((t) => [t.id, parseTaskTitle(t.task_title)]));
    const busy = new Set(state.workers.filter(isActive).map((w) => byTask.get(w.taskId)?.issue));
    for (const w of state.workers.filter(isStartupFailure)) {
      const meta = byTask.get(w.taskId);
      if (!meta || meta.kind === "accept") continue;
      if (!previous.has(meta.issue)) previous.set(meta.issue, []);
      previous.get(meta.issue).push(w);
    }
    const seen = new Set();
    let startedAny = false;
    for (const w of state.workers) { // worker-list 按新到旧排列。
      const meta = byTask.get(w.taskId);
      if (!meta || meta.kind === "accept" || state.issues[meta.issue] !== "doing" || busy.has(meta.issue) || seen.has(meta.issue) || blocked(meta.issue)) continue;
      seen.add(meta.issue);
      if (!isStartupFailure(w) || hasLabel(state, meta.issue, "hold:human")) continue;
      try {
        const failure = inspectStartupFailure(w);
        if (!failure) continue;
        record(meta.issue, w, failure);
        const role = meta.kind === "rework" ? "rework" : "engineer";
        const round = meta.kind === "rework" ? /^r(\d+)/.exec(meta.extra)?.[1] ?? "1" : "";
        const labels = (state.board.rows ?? []).find((i) => i.number === meta.issue)?.labels ?? [];
        const build = meta.kind === "rework" ? latestBuildProvider(state, meta.issue) : undefined;
        const attempted = new Set();
        for (const row of previous.get(meta.issue) ?? []) {
          if (row.taskId !== w.taskId || row.dispatchId === w.dispatchId) continue;
          const earlier = inspectStartupFailure(row);
          if (earlier) attempted.add(earlier.agent);
        }
        const started = recover(meta.issue, w, failure, { kind: meta.kind, role, round, labels, previousAgent: build?.id }, attempted);
        if (!started) continue;
        report.dispatched.push({ issue: meta.issue, kind: meta.kind, dispatchId: started.dispatchId, rerouted: true });
        startedAny = true;
        linkWorktree(started.worktreeId, { issue: meta.issue, status: "in-progress", comment: `启动失败，改派 ${WORKER_AGENTS[started.channel.agent]}` }, dryRun);
        if (!dryRun && meta.kind === "rework") replaceReworkDispatch(meta.issue, w.dispatchId, started.dispatchId);
      } catch (err) {
        report.errors.push(err.message);
        coordinatorNotice(report, meta.issue, `#${meta.issue} 核查或处理启动失败时出错（${err.message.slice(0, 300)}）`);
      }
    }
    return startedAny;
  }

  function start(issue, options, route, attempted = new Set()) {
    if (blocked(issue)) return null;
    route = { kind: route.role === "acceptance" ? "accept" : route.role === "rework" ? "rework" : "impl", ...route };
    try {
      return startWorker(ctx, options);
    } catch (err) {
      const receipt = failedStartReceipt(err);
      const id = orphanDispatch(receipt);
      let readiness;
      if (!options.finalStart && id && [receipt.stage, receipt.failedStage].includes("agent_readiness")) {
        // 停掉 dispatch 会改变 Orca 的状态，所以先取 ACC-harness-route-06 的失败现场。
        try {
          readiness = inspectStartupFailure({ dispatchId: id, resource: { worktreeId: receiptWorktree(receipt) } }, options.channel);
        } catch (inspectError) {
          log(`  · #${issue} 读取启动检查失败（${inspectError.message.slice(0, 200)}）`);
        }
      }
      if (!fence(issue, options, route, receipt)) return null;
      if (options.finalStart || turnStartUnobserved(receipt)) err.deferRequeue = true;
      if (options.finalStart) throw err;
      if (turnStartUnobserved(receipt)) {
        if (!id) throw err;
        const worktreeId = options.placement.worktreeId ?? receiptWorktree(receipt);
        if (options.placement.terminal) {
          err.stoppedStart = { retryOf: id, worktreeId, finalStart: true };
          throw err;
        }
        if (!worktreeId) throw err;
        const started = start(issue, { ...options, placement: { worktreeId }, retryOf: id, finalStart: true }, route, attempted);
        if (started) log(`  · ${options.label}：原地重试 dispatch ${id} → ${started.dispatchId}`);
        return started;
      }
      const w = listWorkers(ctx.runId).find((row) => row.taskId === options.taskId);
      if (!w || ((!readiness || w.dispatchId !== id) && !isStartupFailure(w)) || w.dispatchId === options.retryOf) throw err;
      const failure = w.dispatchId === id && readiness ? readiness : inspectStartupFailure(w, options.channel);
      if (!failure || attempted.has(failure.agent)) throw err;
      if (settle && isReclaimable(w)) settleTerminal({ op: "release", dispatchId: w.dispatchId, issue }, dryRun);
      record(issue, w, failure);
      return recover(issue, w, failure, route, attempted);
    }
  }

  function routeNew({ role, labels, round, ...route }, options = {}) {
    return chooseChannel(role, labels, round, {
      dryRun, ...route, ...options,
      avoidAgents: [...avoid, ...(options.avoidAgents ?? [])],
    });
  }

  return { checkPendingStops, blocked, recoverExisting, start, routeNew, requeue, unavailable, avoid };
}

function reportOrphanedIssues(state, report, startup) {
  const activeTasks = new Set(state.workers.filter(isActive).map((w) => w.taskId));
  const activeIssues = new Set(state.tasks.filter((t) => activeTasks.has(t.id)).map((t) => parseTaskTitle(t.task_title)?.issue));
  for (const d of report.dispatched) activeIssues.add(d.issue);
  const waiting = (state.board.rows ?? []).filter((r) => r.state === "doing" && !activeIssues.has(r.number) && !startup.requeue.has(r.number) && !startup.blocked(r.number));
  // 常规行已经由 agentctl 对过 PR。hold:human 等提前返回的行没有这个信息。
  const unknown = waiting.filter((r) => !["确认在跑", "查停滞", "转 review", "返工中"].includes(r.action));
  let pulls = [];
  if (unknown.length) {
    const response = run(join(ROOT, "bin/ghx"), ["api", "--paginate", "--slurp", "repos/{owner}/{repo}/pulls?state=open&per_page=100"]);
    const pages = lastJson(response.stdout);
    if (response.code === 0 && Array.isArray(pages)) pulls = pages.flat();
    else {
      const error = `查询待巡检单的 PR 失败：${response.stderr.trim().slice(0, 300)}`;
      report.errors.push(error);
      log(`  ✗ ${error}`);
      pulls = null;
    }
  }
  for (const row of waiting) {
    const n = row.number;
    if (row.action === "转 review" || row.action === "返工中") continue;
    if (unknown.includes(row) && (!pulls || pulls.some((pr) =>
      new RegExp(`(close[sd]?|fix(es|ed)?|resolve[sd]?)\\s+#${n}\\b`, "i").test(pr.body ?? "") ||
      new RegExp(`(^|[/_-])issue-${n}([/_-]|$)`, "i").test(pr.head?.ref ?? "")))) continue;
    coordinatorNotice(report, n, `#${n} 在 s:doing 但没人在做`);
  }
}

export async function tick({ dryRun = false } = {}) {
  const ctx = context();
  const report = { needsCoordinator: [], dispatched: [], merged: [], errors: [] };
  log(`== tick（Run ${ctx.runId}${dryRun ? "，dry-run" : ""}）==`);
  const cfg = flowConfig();
  const startup = startupRecovery(ctx, report, { dryRun, settle: cfg.settle });
  if (cfg.error) log(`  ✗ ${cfg.error}（按默认配置跑）`);
  for (const cmd of cfg.hooks.beforeTick) if (!runHook("beforeTick", cmd, dryRun)) report.errors.push(`beforeTick: ${cmd}`);

  // 0. 收件箱：纯事实类 ack 掉；有提问 / 升级就留给协调器（不 ack，后面的消息也先不读）。
  if (cfg.inbox === "flow") try {
    const box = orca(["orchestration", "check", "--run", ctx.runId, "--terminal", ctx.from]);
    const messages = box.messages ?? [];
    if (messages.length) {
      const v = inboxVerdict(messages);
      for (const m of messages) log(`  ← [${m.type}] ${m.subject}`);
      if (v.ack && !dryRun) orca(["orchestration", "check", "--run", ctx.runId, "--terminal", ctx.from, "--ack", box.deliveryId]);
      else if (!v.ack) {
        report.needsCoordinator = v.needs.map((m) => ({ id: m.id, type: m.type, subject: m.subject, body: m.body, delivery: box.deliveryId }));
        log(`  ⚠ 需要协调器：${v.needs.length} 条（delivery=${box.deliveryId}，处理完 reply 并 ack）`);
      }
    }
  } catch (err) {
    log(`  · 读收件箱失败（跳过，不影响派工）：${err.message.slice(0, 200)}`);
  }

  // 1. 机械迁移（doing → review）与合并 / 打回：全在 agentctl，状态驱动，不依赖消息。
  for (const [what, args] of [
    ["迁移", ["tick", "--apply"]],
    ["合并", ["merge", "--pending", ...(dryRun ? ["--dry-run"] : [])]],
  ]) {
    if (dryRun && what === "迁移") continue;
    if (what === "合并") for (const cmd of cfg.hooks.beforeMerge) if (!runHook("beforeMerge", cmd, dryRun)) report.errors.push(`beforeMerge: ${cmd}`);
    try {
      const out = agentctl(args).trim();
      for (const line of transcribeAgentctl(out)) {
        log(`  ${what}：${line.trim()}`);
        if (/✓ 合并/.test(line)) report.merged.push(line.trim());
      }
    } catch (err) {
      report.errors.push(err.message);
      log(`  ✗ ${what}：${err.message.slice(0, 300)}`);
    }
  }

  let state = snapshot(ctx);

  // 2. 交活后的终端：保留（等验收结论，FAIL 时复用）或回收。settle:false 的项目由 Run 所有者跑 `orca-flow settle`。
  startup.checkPendingStops(state);
  if (cfg.settle) settleTerminals(state, dryRun, startup.blocked);
  if (!dryRun) state = snapshot(ctx);
  if (startup.recoverExisting(state) && !dryRun) state = snapshot(ctx);
  reworkCheck(state, dryRun, (issue) => startup.requeue.has(issue) || startup.blocked(issue));
  // 额度用尽的 worker 同一轮在原 worktree 改派，占用原来的名额（ACC-harness-route-08）。
  const { stopped, stoppedAccepts, replacements } = rerouteQuotaWorkers(state, ctx, { dryRun, report, startup });
  report.dispatched.push(...replacements.map(({ issue, kind, dispatchId }) => ({ issue, kind, dispatchId, rerouted: true })));
  if (stopped) state = snapshot(ctx);
  reportOrphanedIssues(state, report, startup);
  if (flowConfig().cleanup) cleanupWorktrees(state, dryRun);

  let free = countActive(state);
  log(`  在跑：实现/返工 ${free.build}/${state.lanes}，验收 ${free.accept}/${state.acceptMax}`);

  // 3. 排队放行：s:queued → s:ready（只补空位）。项目用自己的放行（flow.json release:false）就跳过。
  if (cfg.release && free.freeBuild > 0) {
    try {
      const out = agentctl(["release-queued", "--free-lanes", String(free.freeBuild), ...(dryRun ? ["--dry-run"] : [])]).trim();
      for (const line of out.split("\n").filter((l) => /#\d+/.test(l))) log(`  放行：${line.trim()}`);
    } catch (err) {
      log(`  ✗ 放行：${err.message.slice(0, 200)}`);
    }
  }

  // 4. 验收：s:review 且当前 head 还没有判定。
  if (free.freeAccept > 0) {
    const queue = agentctlJson(["claim", "--role", "acceptance"]).queue ?? [];
    for (const q of queue) {
      if (free.freeAccept <= 0) break;
      const head7 = String(q.head ?? "").slice(0, 7);
      if (!q.head || stoppedAccepts.has(q.number) || startup.blocked(q.number)) continue;
      if (buildingIssues(state).has(q.number)) {
        log(`  · #${q.number} 跳过验收：实现 / 返工 worker 还在跑，等它交活`);
        continue;
      }
      try {
        const { pr, comments } = pullView(q.pull);
        const voidedFailId = latestVoidedFailId(comments, q.head);
        // 任务书随 Task 持久化，供后续轮次识别同一次作废，避免重复补派。
        const voidMarker = voidedFailId ? `\n\n<!-- orca-flow: voided-fail ${voidedFailId} -->` : "";
        const existingTask = findAcceptTask(state, q.number, head7, voidMarker);
        if (existingTask) {
          log(`  · #${q.number} 跳过验收：head ${q.head} 已有验收任务 ${existingTask.id}（${existingTask.status}）`);
          continue;
        }
        const branch = pr.headRefName;
        if (!branch) throw new Error(`读不到 PR #${q.pull} 的分支`);
        let files = pr.headRefOid === q.head && pr.files?.length === pr.changedFiles
          ? pr.files?.map((file) => file.path) : undefined;
        if (files?.length && files.every((path) => path.startsWith("docs/"))) {
          // GraphQL 只给改名后的路径，文档版还要确认改名前也在 docs/。
          const pages = lastJson(run(join(ROOT, "bin/ghx"), ["api", "--paginate", "--slurp", `repos/{owner}/{repo}/pulls/${q.pull}/files?per_page=100`]).stdout);
          const changes = Array.isArray(pages) ? pages.flat() : [];
          files = changes.length === pr.changedFiles
            ? changes.flatMap((file) => file.previous_filename ? [file.filename, file.previous_filename] : [file.filename])
            : undefined;
        }
        const previousVerdict = latestVerdict(comments);
        const round = Math.max(1 + effectiveFailCount(comments), previousVerdict ? (previousVerdict.round ?? 1) + 1 : 1);
        const previous = latestBuildProvider(state, q.number);
        const labels = (state.board.rows ?? []).find((i) => i.number === q.number)?.labels ?? [];
        const route = { role: "acceptance", labels, previousAgent: previous?.id, previousModel: previous?.model, review: { pull: q.pull, head: q.head } };
        const channel = startup.routeNew(route);
        const notes = fetchNotes(q.number);
        log(`  → 验收 #${q.number}（PR #${q.pull}，head ${head7}，round ${round}，${channel.channel}/${channel.model}，${channel.reason}）`);
        const taskId = createTask(ctx, {
          title: taskTitle("accept", q.number, head7),
          display: buildDisplay(`#${q.number} 验收`, channel),
          spec: acceptSpec({ number: q.number, title: q.title, pull: q.pull, head: q.head, branch, acc: q.acc ?? [], round, files, previousVerdict, notes }) + voidMarker,
          dryRun,
        });
        const wt = worktreeFor(q.number, branch);
        // 没有 Orca 登记的本单 worktree 时另建 accept-N：用 issue-N 会和已检出的同名分支撞上。
        const placement = wt ? { worktreeId: wt.id } : { name: `accept-${q.number}` };
        const started = startup.start(q.number, { taskId, placement, channel, label: `验收 #${q.number}`, dryRun }, route);
        if (!started) continue;
        linkWorktree(started.worktreeId, { issue: q.number, pr: q.pull, status: "in-review", comment: `验收中（head ${head7}）` }, dryRun);
        report.dispatched.push({ issue: q.number, kind: "accept", dispatchId: started.dispatchId, ...(started.rerouted && { rerouted: true }) });
        free = { ...free, freeAccept: free.freeAccept - 1 };
      } catch (err) {
        if (err instanceof NoWorkerChannel) startup.unavailable(q.number, "accept", err);
        else {
          report.errors.push(err.message);
          log(`  ✗ 验收 #${q.number}：${err.message.slice(0, 400)}`);
        }
      }
    }
  }

  function claimBuild(role, issueState) {
    const args = ["claim", "--role", role];
    if (dryRun) return agentctlJson([...args, "--dry-run"]);
    if (Object.entries(state.issues).some(([issue, status]) => status === issueState && startup.blocked(Number(issue)))) {
      const preview = agentctlJson([...args, "--dry-run"]);
      // claim 有竞争时会顺延到下一张，也要避开仍在等停止确认的候选。
      if ([...(preview.wouldClaim ?? []), ...(preview.wouldBlock ?? [])].some(({ number }) => startup.blocked(number))) return {};
    }
    return agentctlJson(args);
  }

  // 5. 返工：s:changes → s:doing；已选模型有可复用的终端时沿用。
  //    by:coordinator 的单由协调器自己返工：不认领，只提醒一次（ACC-harness-orca-08）。
  const selfOwned = Object.entries(state.issues).filter(([n, st]) => st === "changes" && hasLabel(state, Number(n), "by:coordinator"));
  for (const [n] of selfOwned) log(`  ⚠ #${n} 验收打回，是协调器自己实现的单（by:coordinator）：不派返工 agent，等协调器自己改`);
  const loggedReworkSkips = new Set();
  while (free.freeBuild > 0) {
    const res = claimBuild("rework", "changes");
    const c = dryRun ? res.wouldClaim?.[0] : res.claimed;
    for (const b of res.blocked ?? res.wouldBlock ?? []) log(`  ⚠ #${b.number} 返工到顶，转人工：${b.why}`);
    for (const s of res.skipped ?? []) {
      if (loggedReworkSkips.has(s.number)) continue;
      loggedReworkSkips.add(s.number);
      log(`  · #${s.number} 跳过：${s.why}`);
    }
    if (!c || startup.blocked(c.number)) break;
    try {
      const spec = reworkSpec({ number: c.number, title: c.title, pull: c.pull, branch: c.branch, round: c.round, commentUrl: c.commentUrl, commentBody: c.commentBody, body: c.body ?? "", notes: c.reasonComments ? "" : fetchNotes(c.number, c.commentCreatedAt), reason: reasonText(c.reasonComments), lastVerdict: c.lastVerdict ?? "" });
      const retained = reusableTerminal(state, c.number);
      const previous = latestBuildProvider(state, c.number) ?? retained?.projection?.provider;
      const labels = (state.board.rows ?? []).find((i) => i.number === c.number)?.labels ?? [];
      const route = { role: "rework", labels, round: c.round, previousAgent: previous?.id };
      const channel = startup.routeNew(route);
      const taskId = createTask(ctx, {
        title: taskTitle("rework", c.number, `r${c.round}`), display: buildDisplay(`#${c.number} 返工 r${c.round}`, channel), spec, dryRun,
      });
      const provider = retained?.projection?.provider;
      const reuse = provider?.id === channel.agent &&
        (!provider.model || provider.model === channel.model) ? retained : null;
      const wt = worktreeFor(c.number, c.branch);
      let started;
      let fallback;
      if (reuse) {
        log(`  → 返工 #${c.number} round ${c.round}：复用原 agent 终端（${reuse.dispatchId}，${channel.reason}）`);
        try {
          started = startup.start(c.number, { taskId, placement: reworkPlacement(reuse, wt, c.number), channel, label: `返工 #${c.number}`, dryRun }, route);
        } catch (err) {
          fallback = err.stoppedStart;
          // 复用不成（终端已不在本单目录、已退出等）：回收它，同一轮改派新 agent，不把单子来回迁移（ACC-harness-orca-13）。
          log(`  ⚠ 复用 #${c.number} 原终端失败（${err.message.slice(0, 200)}），回收它，改派新 agent`);
          if (!dryRun) {
            try {
              orca(["orchestration", "worker-release", "--dispatch", reuse.dispatchId]);
            } catch {
              /* 回收失败不挡新派 */
            }
          }
        }
      }
      if (started === undefined) {
        log(`  → 返工 #${c.number} round ${c.round}：新 agent（${channel.channel}/${channel.model}，${channel.reason ?? "本轮备用"}）`);
        started = startup.start(c.number, { taskId, placement: fallback?.worktreeId ? { worktreeId: fallback.worktreeId } : reworkPlacement(null, wt, c.number),
          channel, label: `返工 #${c.number}`, dryRun, retryOf: fallback?.retryOf, finalStart: fallback?.finalStart }, route);
      }
      if (started) {
        linkWorktree(started.worktreeId, { issue: c.number, pr: c.pull, status: "in-progress", comment: `返工 round ${c.round}` }, dryRun);
        report.dispatched.push({ issue: c.number, kind: "rework", dispatchId: started.dispatchId, ...(started.rerouted && { rerouted: true }) });
        if (c.bodyHash && !dryRun) writeReworkRecord(c, started.dispatchId);
      }
    } catch (err) {
      if (err instanceof NoWorkerChannel) startup.unavailable(c.number, "rework", err);
      else {
        report.errors.push(err.message);
        log(`  ✗ 返工 #${c.number}：${err.message.slice(0, 400)}，退回 s:changes`);
        if (err.deferRequeue) startup.requeue.set(c.number, "changes");
        else if (!dryRun) agentctl(["set", "--issue", String(c.number), "--to", "changes", "--force"]);
      }
    }
    free = { ...free, freeBuild: free.freeBuild - 1 };
    if (dryRun) break;
  }

  // 6. 实现：s:ready → s:doing；复用本单 worktree，或在协调器下新建。
  while (free.freeBuild > 0) {
    const res = claimBuild("engineer", "ready");
    for (const s of res.skipped ?? []) log(`  · #${s.number} 跳过：${s.why}`);
    const c = dryRun ? res.wouldClaim?.[0] : res.claimed;
    if (!c || startup.blocked(c.number)) break;
    try {
      const labels = (state.board.rows ?? []).find((i) => i.number === c.number)?.labels ?? [];
      const route = { role: "engineer", labels };
      const channel = startup.routeNew(route);
      const branch = `issue-${c.number}`;
      log(`  → 实现 #${c.number} ${c.title}（${channel.channel}/${channel.model}，${channel.reason ?? "本轮备用"}，口径 ${(c.acc ?? c.ids ?? []).join(", ")}）`);
      const taskId = createTask(ctx, { title: taskTitle("impl", c.number), display: buildDisplay(`#${c.number} 实现`, channel), spec: implSpec({ number: c.number, title: c.title, body: c.body ?? "", branch }), dryRun });
      const wt = worktreeFor(c.number, branch);
      const started = startup.start(c.number, { taskId, placement: wt ? { worktreeId: wt.id } : { name: branch }, channel, label: `实现 #${c.number}`, dryRun }, route);
      if (started) {
        linkWorktree(started.worktreeId, { issue: c.number, status: "in-progress", comment: "实现中" }, dryRun);
        report.dispatched.push({ issue: c.number, kind: "impl", dispatchId: started.dispatchId, ...(started.rerouted && { rerouted: true }) });
      }
    } catch (err) {
      if (err instanceof NoWorkerChannel) startup.unavailable(c.number, "impl", err);
      else {
        report.errors.push(err.message);
        log(`  ✗ 实现 #${c.number}：${err.message.slice(0, 400)}，退回 s:ready`);
        if (err.deferRequeue) startup.requeue.set(c.number, "ready");
        else if (!dryRun) agentctl(["set", "--issue", String(c.number), "--to", "ready", "--force"]);
      }
    }
    free = { ...free, freeBuild: free.freeBuild - 1 };
    if (dryRun) break;
  }

  if (!dryRun) for (const [issue, to] of startup.requeue) {
    if (startup.blocked(issue)) continue;
    try {
      // doing → ready 是派工失败的正常迁移。未找到可用通道的返工退回 changes。
      agentctl(["set", "--issue", String(issue), "--to", to, ...(to === "changes" ? ["--force"] : [])]);
    } catch (err) {
      report.errors.push(err.message);
      coordinatorNotice(report, issue, `#${issue} 退回 s:${to} 失败（${err.message.slice(0, 300)}）`);
    }
  }

  if (!report.dispatched.length && !report.needsCoordinator.length) {
    const triage = Object.entries(state.issues).filter(([, s]) => s === "triage").map(([n]) => `#${n}`);
    if (free.build === 0 && free.accept === 0 && triage.length) log(`  · 没有在跑的活；s:triage 里还有 ${triage.join(" ")}（要协调器补口径转 s:queued）`);
  }
  return report;
}

function status() {
  const ctx = context();
  const state = snapshot(ctx);
  const byTask = new Map(state.tasks.map((t) => [t.id, t]));
  const rows = state.workers
    .filter((w) => parseTaskTitle(byTask.get(w.taskId)?.task_title) && (isActive(w) || w.terminalState === "retained" || isReclaimable(w)))
    .map((w) => ({
      task: byTask.get(w.taskId).task_title,
      dispatchId: w.dispatchId,
      stage: w.projection?.stage?.worker,
      liveness: w.projection?.liveness?.verdict,
      terminal: w.terminalState,
      attention: w.projection?.attention?.categories ?? [],
      requiresAction: w.projection?.attention?.requiresAction ?? false,
      nextAction: w.projection?.nextAction?.argv ?? [],
    }));
  return { runId: ctx.runId, active: countActive(state), workers: rows };
}

// ------------------------------------------------------------------ 入口

function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // pid 可能被别的进程复用：只认本项目的 watch。
  const cmd = run("ps", ["-o", "command=", "-p", String(pid)]).stdout;
  return cmd.includes(`orca-flow[${PROJECT}]`) || /orca-flow\.mjs/.test(cmd);
}

async function main(argv) {
  const [cmd = "tick"] = argv;
  const json = argv.includes("--json");
  const dryRun = argv.includes("--dry-run");
  if (cmd === "tick") {
    QUIET = json;
    const r = await tick({ dryRun });
    if (json) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
    return r.needsCoordinator.length ? 10 : 0;
  }
  if (cmd === "settle") {
    // 给 watch 不在 Run 所有者终端里的项目（flow.json settle:false）：所有者处理完收件箱后跑这一条收尾。
    const ctx = context();
    log(`== settle（Run ${ctx.runId}${dryRun ? "，dry-run" : ""}）==`);
    settleTerminals(snapshot(ctx), dryRun);
    return 0;
  }
  if (cmd === "status") {
    const s = status();
    if (json) process.stdout.write(JSON.stringify(s, null, 2) + "\n");
    else {
      process.stdout.write(`Run ${s.runId}：实现/返工 ${s.active.build}，验收 ${s.active.accept}\n`);
      for (const w of s.workers) process.stdout.write(`  ${w.task}  ${w.dispatchId}  ${w.stage}/${w.liveness}/${w.terminal}${w.requiresAction ? `  ⚠ ${w.attention.join(",")} → ${w.nextAction.join(" ")}` : ""}\n`);
    }
    return 0;
  }
  if (cmd === "watch") {
    // 同一项目只允许一个 watch：两个 watch 会同时认领、把同一单派两次。
    process.title = `orca-flow[${PROJECT}]`;
    const lock = process.env.FLOW_LOCK ?? join(STATE_DIR, "orca-flow.lock");
    const other = existsSync(lock) ? Number(readFileSync(lock, "utf8").trim()) : 0;
    if (other && other !== process.pid && alive(other)) {
      process.stderr.write(`已有 orca-flow watch 在跑：pid=${other}\n`);
      return 14;
    }
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, String(process.pid));
    const drop = () => {
      try {
        if (readFileSync(lock, "utf8").trim() === String(process.pid)) unlinkSync(lock);
      } catch {
        /* 已经没了 */
      }
    };
    process.on("exit", drop);
    for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(0));
    const i = argv.indexOf("--every");
    const every = Math.max(60, Number(i >= 0 ? argv[i + 1] : 180)) * 1000;
    // 每轮起一个子进程跑 tick：main 更新（含 beforeTick 里的 pull）后下一轮就用新代码，不用重启 watch。
    for (;;) {
      const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "tick"], {
        cwd: ROOT, stdio: ["ignore", "inherit", "inherit"], timeout: 60 * 60 * 1000, env: process.env,
      });
      if (r.error || (r.status !== 0 && r.status !== 10)) log(`✗ tick 子进程异常退出（rc=${r.status ?? r.signal}${r.error ? `，${r.error.message}` : ""}）`);
      await new Promise((res) => setTimeout(res, every));
    }
  }
  process.stderr.write("用法：node bin/orca-flow.mjs tick|settle|status|watch [--dry-run] [--json] [--every <秒>]\n");
  return 2;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code ?? 0),
    (err) => {
      process.stderr.write(`orca-flow：${err.message}\n`);
      process.exit(1);
    },
  );
}
