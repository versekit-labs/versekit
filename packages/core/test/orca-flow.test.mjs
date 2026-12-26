// bin/orca-flow.mjs 的纯逻辑与离线派工测试。
import { after, test } from "node:test";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, realpathSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync, existsSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import assert from "node:assert/strict";

const posixOnly = process.platform === "win32" && "requires Unix Orca shell scripts and executable shims";

const testState = mkdtempSync(join(tmpdir(), "orca-flow-state-"));
after(() => rmSync(testState, { recursive: true, force: true }));
const originalLog = process.env.FLOW_LOG;
process.env.FLOW_LOG = join(testState, "flow.log");
const {
  taskTitle, parseTaskTitle, isActive, planCompletion, countActive, reusableTerminal,
  hasAcceptTask, inboxVerdict, lastJson, implSpec, reworkSpec, acceptSpec,
  orphanDispatch, buildingIssues, transcribeAgentctl, projectName, projectRules, hasLabel, flowConfig, coordinatorNotes, reasonText, settledReworks,
  linkedIssueOf, cleanupCandidates, dirtyReason, isActiveIssue, reworkPlacement,
  codexExhaustion, codexCooldown, rerouteExhaustedCodex, chooseChannel,
} = await import("../../../bin/orca-flow.mjs");
if (originalLog === undefined) delete process.env.FLOW_LOG;
else process.env.FLOW_LOG = originalLog;

const task = (id, title, status = "dispatched") => ({ id, task_title: title, status });
const worker = (dispatchId, taskId, { dispatchStatus = "dispatched", terminalState = "owned", liveness = "live", handle = `term_${dispatchId}` } = {}) => ({
  dispatchId, taskId, dispatchStatus, terminalState, agentTerminalHandle: handle,
  projection: { liveness: { verdict: liveness } },
});
const base = (over = {}) => ({ lanes: 2, acceptMax: 1, tasks: [], workers: [], issues: {}, ...over });

test("Task 标题是脚本和 Orca 之间唯一的对应：能写能读，别的标题不认", () => {
  assert.equal(taskTitle("impl", 12), "vk#12 实现");
  assert.equal(taskTitle("rework", 12, "r2"), "vk#12 返工 r2");
  assert.equal(taskTitle("accept", 12, "abc1234"), "vk#12 验收 abc1234");
  assert.deepEqual(parseTaskTitle("vk#12 验收 abc1234"), { issue: 12, kind: "accept", extra: "abc1234" });
  assert.deepEqual(parseTaskTitle("vk#7 实现"), { issue: 7, kind: "impl", extra: "" });
  assert.equal(parseTaskTitle("issue #356 实现（Orca 原生试跑）"), null);
  assert.equal(parseTaskTitle(undefined), null);
});

test("并行名额只算没结算、没被证实退出的 worker；验收与实现分开数", () => {
  const s = base({
    tasks: [task("t1", "vk#1 实现"), task("t2", "vk#2 返工 r1"), task("t3", "vk#3 验收 aaaaaaa"), task("t4", "vk#4 实现"), task("t5", "别的项目")],
    workers: [
      worker("d1", "t1"),
      worker("d2", "t2", { liveness: "unverifiable" }), // 缺证据不等于退出，照样占名额
      worker("d3", "t3"),
      worker("d4", "t4", { dispatchStatus: "completed", terminalState: "retained" }),
      worker("d5", "t5"),
    ],
  });
  assert.equal(isActive(s.workers[3]), false);
  assert.deepEqual(countActive(s), { build: 2, accept: 1, freeBuild: 0, freeAccept: 0 });
});

test("交活后：实现/返工在等验收时保留（FAIL 时复用），验收与已合并的回收", () => {
  const s = base({
    tasks: [task("t1", "vk#1 实现", "completed"), task("t2", "vk#2 验收 bbbbbbb", "completed"), task("t3", "vk#3 返工 r1", "completed"), task("t4", "vk#4 实现", "completed")],
    workers: [
      worker("d1", "t1", { dispatchStatus: "completed", terminalState: "reclaimable" }),
      worker("d2", "t2", { dispatchStatus: "completed", terminalState: "reclaimable" }),
      worker("d3", "t3", { dispatchStatus: "completed", terminalState: "reclaimable" }),
      worker("d4", "t4", { dispatchStatus: "completed", terminalState: "retained" }),
    ],
    issues: { 1: "review", 2: "review", 3: "done", 4: "done" },
  });
  assert.deepEqual(planCompletion(s).map((a) => [a.dispatchId, a.op]), [
    ["d1", "retain"],
    ["d2", "release"],
    ["d3", "release"],
    ["d4", "release"],
  ]);
});

test("返工优先复用同一 issue 保留着、进程还活的实现终端；退出的、别的 issue 的不复用", () => {
  const s = base({
    tasks: [task("t1", "vk#5 实现", "completed"), task("t2", "vk#6 实现", "completed"), task("t3", "vk#5 返工 r1", "completed")],
    workers: [
      worker("d3", "t3", { dispatchStatus: "completed", terminalState: "retained", liveness: "exited" }),
      worker("d2", "t2", { dispatchStatus: "completed", terminalState: "retained" }),
      worker("d1", "t1", { dispatchStatus: "completed", terminalState: "retained", handle: "term_impl5" }),
    ],
  });
  assert.equal(reusableTerminal(s, 5)?.agentTerminalHandle, "term_impl5");
  assert.equal(reusableTerminal(s, 7), null);
});

test("同一 issue 同一 head 建过验收 Task 就不重复建；失败、被停（blocked）的可以重建；换了 head 要重验", () => {
  const s = base({ tasks: [task("a", "vk#9 验收 1111111", "completed"), task("b", "vk#9 验收 2222222", "failed"), task("c", "vk#9 验收 4444444", "blocked")] });
  assert.equal(hasAcceptTask(s, 9, "1111111"), true);
  assert.equal(hasAcceptTask(s, 9, "2222222"), false);
  assert.equal(hasAcceptTask(s, 9, "4444444"), false, "额度用尽被 worker-stop 的验收要能用千问重派");
  assert.equal(hasAcceptTask(s, 9, "3333333"), false);
});

test("收件箱：只有事实类消息就 ack；有提问或升级就留给协调器，不 ack", () => {
  assert.deepEqual(inboxVerdict([{ type: "worker_done" }, { type: "heartbeat" }, { type: "merge_ready" }]), { ack: true, needs: [] });
  const v = inboxVerdict([{ type: "worker_done" }, { type: "question", id: "q1" }]);
  assert.equal(v.ack, false);
  assert.deepEqual(v.needs.map((m) => m.id), ["q1"]);
});

test("orca --json 输出前面有 keepalive 行时，取最后一个完整 JSON", () => {
  const out = '{"_keepalive":true}\n{"_keepalive":true}\n{\n  "ok": true,\n  "result": {"x": 1}\n}\n';
  assert.deepEqual(lastJson(out), { ok: true, result: { x: 1 } });
  assert.equal(lastJson(""), null);
});

test("任务书：实现在 Orca 新建的 worktree 里从 origin/main 开分支；返工留在原分支；都写明 GitHub 交付物与 ask", () => {
  const impl = implSpec({ number: 3, title: "t", body: "## 验收口径\n- [ACC-x-01]", branch: "issue-3" });
  assert.match(impl, /git switch -c issue-3 origin\/main/);
  assert.match(impl, /Closes #3/);
  assert.match(impl, /ask 命令/);
  assert.match(impl, /bin\/ghx pr create/);
  const rw = reworkSpec({ number: 3, title: "t", pull: 4, branch: "issue-3", round: 2, commentUrl: "u", commentBody: "verdict: FAIL", body: "b" });
  assert.match(rw, /第 2 轮/);
  assert.match(rw, /git switch issue-3/);
  assert.match(rw, /不新建分支/);
});

test("验收任务书：在共用 worktree 里切到 PR head、验完恢复干净；判定后只发 worker_done，不另发 escalation", () => {
  const s = acceptSpec({ number: 3, title: "t", pull: 4, head: "abcdef0123", branch: "issue-3", acc: ["ACC-x-01"], round: 2 });
  assert.match(s, /git switch --detach abcdef0123/);
  assert.match(s, /git status 为空/);
  assert.match(s, /round: 2/);
  assert.match(s, /bin\/ghx pr view 4 --comments.*最近一条判定 YAML/);
  assert.match(s, /不另发 escalation \/ merge_ready/);
  assert.match(s, /有一个例外：第 4 步那一条判定评论必须发到 PR #4，不用再问协调器/, "ACC-harness-accept-01");
  assert.match(s, /不发别的评论、不改 PR 和 issue/);
});

test("项目名：FLOW_PROJECT 优先，否则取 origin 仓库名（https / ssh / 带不带 .git），都没有用目录名", () => {
  assert.equal(projectName({ FLOW_PROJECT: "x" }, "https://github.com/a/b.git"), "x");
  assert.equal(projectName({}, "https://github.com/versekit-labs/versekit.git"), "versekit");
  assert.equal(projectName({}, "git@github.com:buxibuxi/trustbridge.git"), "trustbridge");
  assert.equal(projectName({}, "https://github.com/a/market-research"), "market-research");
  assert.equal(projectName({}, "", "/tmp/some/dir"), "dir");
  const moved = "https://github.com/hifabu/hifabu.git";
  assert.equal(projectName({}, moved, "/tmp/some/dir", "versekit"), "versekit", "仓库改名后按 flow.json 的 project 认");
  assert.equal(projectName({ FLOW_PROJECT: "x" }, moved, "/tmp/some/dir", "versekit"), "x", "环境变量仍最优先");
});

test("Task 前缀可换：别的项目用自己的前缀，互不认", () => {
  assert.equal(taskTitle("impl", 5, "", "trustbridge"), "trustbridge#5 实现");
  assert.deepEqual(parseTaskTitle("trustbridge#5 验收 abc1234", "trustbridge"), { issue: 5, kind: "accept", extra: "abc1234" });
  assert.equal(parseTaskTitle("trustbridge#5 实现", "vk"), null);
  assert.equal(parseTaskTitle("vk#5 实现", "trustbridge"), null);
});

test("项目专属约束只从 .orca-kit/flow-rules.md 的对应小节取列表行；没有就是空", () => {
  const md = "# 说明\n\n## 实现\n- 实现规则 A\n说明文字不进任务书\n\n## 验收\n- 验收规则 B\n- 验收规则 C\n";
  assert.equal(projectRules("impl", md), "- 实现规则 A\n");
  assert.equal(projectRules("accept", md), "- 验收规则 B\n- 验收规则 C\n");
  assert.equal(projectRules("accept", "# 没有小节\n"), "");
});

test("by:coordinator 标记从看板的 labels 读", () => {
  const s = base({ board: { rows: [{ number: 8, labels: ["s:changes", "by:coordinator"] }, { number: 9, labels: ["s:changes"] }] } });
  assert.equal(hasLabel(s, 8, "by:coordinator"), true);
  assert.equal(hasLabel(s, 9, "by:coordinator"), false);
});

test("flow.json：没有就是默认；钩子只收非空字符串；release:false 与 inbox:external 生效；写坏回默认并报错", () => {
  const d = flowConfig("{}");
  assert.deepEqual(d, { project: null, hooks: { beforeTick: [], beforeMerge: [] }, release: true, inbox: "flow", ci: "npm run ci", settle: true, cleanup: true });
  assert.equal(flowConfig(JSON.stringify({ settle: false })).settle, false);
  assert.equal(flowConfig(JSON.stringify({ ci: "npm --prefix research-console run ci" })).ci, "npm --prefix research-console run ci");
  assert.equal(flowConfig(JSON.stringify({ ci: "  " })).ci, "npm run ci");
  const c = flowConfig(JSON.stringify({ hooks: { beforeTick: ["a", "", 3, "b"], beforeMerge: ["node bin/local-ci.mjs --pending"] }, release: false, inbox: "external" }));
  assert.deepEqual(c.hooks.beforeTick, ["a", "b"]);
  assert.deepEqual(c.hooks.beforeMerge, ["node bin/local-ci.mjs --pending"]);
  assert.equal(c.release, false);
  assert.equal(c.inbox, "external");
  assert.equal(flowConfig(JSON.stringify({ inbox: "whatever" })).inbox, "flow");
  assert.equal(flowConfig(JSON.stringify({ project: "versekit" })).project, "versekit");
  assert.equal(flowConfig(JSON.stringify({ project: "../x y" })).project, null, "不能当文件名的项目名不收");
  const bad = flowConfig("{ 不是 json");
  assert.match(bad.error, /flow\.json 解析失败/);
  assert.equal(bad.release, true);
});

test("验收样例每条都带 evidence（有的项目闸门缺证据就拒绝合并）", () => {
  const spec = acceptSpec({ number: 1, title: "t", pull: 2, head: "abc1234", branch: "b", acc: ["ACC-a-01", "ACC-a-02"], round: 1 });
  assert.equal((spec.match(/^    evidence: /gm) ?? []).length, 4, "PASS、FAIL 两个样例各 2 条");
  assert.match(spec, /bin\/ghx pr checks 2.*headRefOid.*abc1234.*全绿就是 CI 证据.*--watch.*不在本地补跑全套 npm run ci/);
  assert.match(spec, /本地只跑本 PR 改到的文件对应的测试.*docs\/design\/、packages\/web\/public\/ 或 site\/.*npm run design:check/);
  assert.match(spec, /只有待验口径要求看界面时才起服务、开浏览器，且只看本 PR 改到的页面/);
  assert.match(spec, /只改文档、脚本或后端的 PR 不起服务、不开浏览器/);
  assert.doesNotMatch(spec, /上一轮 FAIL/);
});

test("协调器裁定：返工只带上一轮之后仓库成员的最近 3 条裁定，并提示先合 main", () => {
  const c = (t, body, author_association = "OWNER") => ({ created_at: t, body, html_url: `u${t}`, author_association });
  const cs = [c("1", "协调器裁定：旧的"), c("3", "别人的评论"), c("4", "协调器：A"), c("5", "  协调器裁定 B"), c("6", "协调器:C"), c("7", "协调器：D"), c("8", "协调器裁定：冒充", "NONE")];
  const notes = coordinatorNotes(cs, "2");
  assert.equal(coordinatorNotes(cs.slice(0, 2), "2"), "");
  assert.doesNotMatch(notes, /旧的|别人|冒充/);
  assert.doesNotMatch(notes, /协调器：A/, "只留最近 3 条");
  assert.match(notes, /B[\s\S]*C[\s\S]*D/);
  assert.equal(coordinatorNotes(null), "");
  const spec = reworkSpec({ number: 1, title: "t", pull: 2, branch: "b", round: 1, commentUrl: "x", commentBody: "FAIL", body: "", notes });
  assert.match(spec, /协调器裁定（上一轮验收之后，原文，优先于工单旧口径）/);
  assert.match(spec, /先 git merge origin\/main/);
  assert.doesNotMatch(reworkSpec({ number: 1, title: "t", pull: 2, branch: "b", round: 1, commentUrl: "x", commentBody: "FAIL", body: "" }), /协调器裁定（/);
});

test("返工原因：认领结果自带 reasonComments 就照抄；上一轮是 PASS 要点明", () => {
  const reason = reasonText([{ author: "owner", createdAt: "2026-11-23", body: "标题再短一点" }]);
  assert.match(reason, /owner（2026-11-23）：\n标题再短一点/);
  assert.equal(reasonText(undefined), "");
  const spec = reworkSpec({ number: 1, title: "t", pull: 2, branch: "b", round: 1, commentUrl: "x", commentBody: "PASS", body: "", reason, lastVerdict: "PASS" });
  assert.match(spec, /验收已 PASS，本次返工原因见下方评论/);
  assert.match(spec, /返工原因（最近一条验收之后的评论）：\n- owner/);
  assert.doesNotMatch(reworkSpec({ number: 1, title: "t", pull: 2, branch: "b", round: 1, commentUrl: "x", commentBody: "FAIL", body: "", lastVerdict: "FAIL" }), /验收已 PASS|返工原因（/);
});

test("返工核查：记录对应的 dispatch 不在跑（或 Run 里找不到）才交给 rework-check", () => {
  const recs = [{ issue: 1, dispatch: "d1" }, { issue: 2, dispatch: "d2" }, { issue: 3, dispatch: "gone" }];
  const workers = [
    { dispatchId: "d1", dispatchStatus: "dispatched", terminalState: "live" },
    { dispatchId: "d2", dispatchStatus: "completed", terminalState: "exited" },
  ];
  assert.deepEqual(settledReworks(recs, workers).map((r) => r.issue), [2, 3]);
});

test("回收 worktree：只看关联了 issue、不是主仓库、不是脚本所在目录的；issue 还开着或还有没回收的终端就不动", () => {
  const list = [
    { id: "a", path: "/w/issue-1", linkedIssue: 1 },
    { id: "b", path: "/w/accept-2", linkedItems: [{ provider: "github", type: "issue", number: 2 }] },
    { id: "c", path: "/repo", linkedIssue: 3, isMainWorktree: true },
    { id: "d", path: "/w/coordinator", linkedIssue: 4 },
    { id: "e", path: "/w/design" },
  ];
  assert.equal(linkedIssueOf(list[1]), 2);
  assert.deepEqual(cleanupCandidates(list, { root: "/w/coordinator" }).map((w) => w.id), ["a", "b"]);
  const s = base({
    issues: { 5: "review" },
    tasks: [task("t6", "vk#6 验收 abc1234", "completed"), task("t7", "vk#7 实现", "completed")],
    workers: [
      { dispatchId: "d6", taskId: "t6", dispatchStatus: "completed", terminalState: "reclaimable" },
      { dispatchId: "d7", taskId: "t7", dispatchStatus: "completed", terminalState: "released" },
    ],
  });
  assert.equal(isActiveIssue(s, 5), true, "还开着");
  assert.equal(isActiveIssue(s, 6), true, "终端还没回收");
  assert.equal(isActiveIssue(s, 7), false);
});

test("回收 worktree：有改动、有不在远端的提交、有要留的被忽略文件就不删；依赖与缓存不算", () => {
  assert.equal(dirtyReason("", "0"), null);
  assert.equal(dirtyReason("!! node_modules/\n!! dist/\n!! .playwright-mcp/\n!! .impeccable/hook.cache.json\n!! packages/cli/node_modules/", "0"), null);
  assert.match(dirtyReason(" M a.js", "0"), /未提交/);
  assert.match(dirtyReason("?? new.txt", "0"), /未提交/);
  assert.equal(dirtyReason("?? package-lock.json\n!! node_modules/", "0"), null);
  assert.equal(dirtyReason("!! package-lock.json\n!! node_modules/", "0"), null);
  assert.match(dirtyReason("!! packages/cli/package-lock.json", "0"), /被忽略但可能要留/);
  assert.match(dirtyReason("!! package-lock.json", "2"), /2 个提交不在任何远端/);
  assert.match(dirtyReason(" M package-lock.json", "0"), /未提交/);
  assert.match(dirtyReason("?? packages/cli/package-lock.json", "0"), /未提交/);
  assert.match(dirtyReason("?? package-lock.json\n?? new.txt", "0"), /未提交/);
  assert.match(dirtyReason("?? package-lock.json", "2"), /2 个提交不在任何远端/);
  assert.match(dirtyReason("", "2"), /2 个提交不在任何远端/);
  assert.match(dirtyReason("!! .accept-evidence/ci.log", "0"), /被忽略但可能要留.*\.accept-evidence/);
  // 验收 #368 第 1 轮：任意层级的同名目录都算，按整段比
  assert.equal(dirtyReason("!! research-console/dist/\n!! a/b/node_modules/\n!! web/.DS_Store", "0"), null);
  assert.equal(dirtyReason("!! research-console/dist/app.js", "0"), null);
  for (const f of ["dist-config.json", "dist-archive/", "node_modules-backup/", "dist", "notes/dist"]) {
    assert.notEqual(dirtyReason(`!! ${f}`, "0"), null, f);
  }
});

test("返工放置：复用原终端时带上本单 worktree（否则 Orca 按 Run 所有者目录核对报 terminal_worktree_mismatch）", () => {
  const reuse = { agentTerminalHandle: "term_x", dispatchId: "d1" };
  assert.deepEqual(reworkPlacement(reuse, { id: "wt-267" }, 267), { terminal: "term_x", worktreeId: "wt-267" });
  assert.deepEqual(reworkPlacement(null, { id: "wt-267" }, 267), { worktreeId: "wt-267" });
  assert.deepEqual(reworkPlacement(null, null, 267), { name: "issue-267" });
});

test("返工：复用原终端失败就回收它、同一轮改派新 agent，不退回 s:changes", () => {
  const src = readFileSync(new URL("../../../bin/orca-flow.mjs", import.meta.url), "utf8");
  const block = src.slice(src.indexOf("const retained = reusableTerminal(state, c.number);"), src.indexOf("// 6. 实现"));
  assert.match(block, /catch \(err\) \{[\s\S]*?worker-release[\s\S]*?\}\s*\}\s*\}\s*if \(started === undefined\)/);
  assert.match(block, /reworkPlacement\(reuse, wt, c\.number\)/);
});

test("versekit 实现 / 返工任务书写明界面单证据包三件事（ACC-harness-orca-15）", () => {
  const rule = projectRules("impl", readFileSync(new URL("../../../.orca-kit/flow-rules.md", import.meta.url), "utf8"));
  for (const part of ["ACC-v3-fid-08", "1360 宽", "vk demo seed", "docs/design/screenshots/impl/", "docs/design/screenshots/v3/", "#fafaf8", "34px", "antialiased", "tabular-nums", "焦点环 2px", "#ffd84a"]) {
    assert.ok(rule.includes(part), `实现约束缺：${part}`);
  }
});

// ---- ACC-harness-route-08：Codex 额度用完后同轮选路 ----

const LIMIT = "■ You've hit your usage limit. Upgrade to Pro or try again at Nov 25th, 2099 3:41 AM.";
const TIP = "Tip: When signed in with ChatGPT, use /usage to check your account usage and access available usage limit resets.";

test("route-02：用量上限提示认得出（含时间解析）；只有 Tip 提示行不算；解析不出时间按 5 小时", () => {
  const now = Date.parse("2026-11-24T10:00:00");
  const hit = codexExhaustion(`working...\n${LIMIT}\n❯`, now);
  assert.equal(hit.text, "2099-11-25 03:41:00");
  assert.equal(hit.until, Math.floor(new Date(2099, 10, 25, 3, 41).getTime() / 1000));
  assert.equal(codexExhaustion(TIP, now), null);
  assert.equal(codexExhaustion(`${TIP}\nsome output\n`, now), null);
  const noTime = codexExhaustion("You've hit your usage limit.", now);
  assert.equal(noTime.until, Math.floor((now + 5 * 3600 * 1000) / 1000));
  // Tip 在上限提示之后也不盖掉它
  assert.ok(codexExhaustion(`${LIMIT}\n${TIP}`, now));
  assert.equal(codexExhaustion("hit usage limit of tokens in file foo.txt", now), null);
});

function fakeState(provider = "codex", { title = "vk#99999 实现", status = "dispatched", labels = [] } = {}) {
  return {
    tasks: [{ id: "t1", task_title: title, status, spec: "原任务书" }],
    workers: [{ dispatchId: "d1", taskId: "t1", dispatchStatus: "dispatched", terminalState: "owned", agentTerminalHandle: "term_1",
      resource: { worktreeId: "repo::/wt/issue-99999" }, projection: { liveness: { verdict: "live" }, provider: { id: provider } } }],
    board: { rows: [{ number: 99999, labels }] },
  };
}
function fakeIo(text, agent = "antigravity") {
  const calls = [];
  return {
    calls,
    io: {
      read: () => text,
      stop: (id) => calls.push(["stop", id]),
      choose: (role, labels, round, options) => {
        calls.push(["choose", role, round, options.replacingAgent]);
        return agent === "opencode" ? { agent, model: "deepseek-v4.1-flash", channel: "volc" }
          : { agent, model: "gemini-4-neon-high", channel: agent };
      },
      createTask: (_c, t) => { calls.push(["task", t.title, t.spec]); return "t2"; },
      start: (_c, a) => { calls.push(["start", a.placement, a.channel.agent]); return { dispatchId: "d2", worktreeId: a.placement.worktreeId }; },
      link: () => {},
    },
  };
}

test("route-02：Codex worker 屏幕出现用量上限 → 写 codex-exhausted、停掉、同一轮在原 worktree 改派 Neon", () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-route-"));
  const { io, calls } = fakeIo(`x\n${LIMIT}`);
  const out = rerouteExhaustedCodex(fakeState(), { runId: "r" }, { stateDir: dir, io });
  assert.deepEqual(out.map((o) => [o.issue, o.kind, o.dispatchId]), [[99999, "impl", "d2"]]);
  const body = readFileSync(join(dir, "codex-exhausted"), "utf8").trim();
  const [ts, text] = body.split("\t");
  assert.equal(text, "2099-11-25 03:41:00");
  assert.ok(Number(ts) > Date.now() / 1000);
  assert.deepEqual(calls.map((c) => c[0]), ["stop", "choose", "task", "start"]);
  assert.deepEqual(calls[3], ["start", { worktreeId: "repo::/wt/issue-99999" }, "antigravity"]);
  assert.match(calls[2][1], /^vk#99999 实现 neon$/);
  assert.match(calls[2][2], /原任务书[\s\S]*本次改派 Neon[\s\S]*已有它的提交/);
  assert.equal(codexCooldown(dir)?.text, "2099-11-25 03:41:00");
});

test("route-02：只有 Tip 提示行、worker 不是 Codex、已结算 worker：什么都不做", () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-route-"));
  for (const [state, text] of [
    [fakeState(), TIP],
    [fakeState("claude"), LIMIT],
    [(() => { const s = fakeState(); s.workers[0].dispatchStatus = "completed"; return s; })(), LIMIT],
  ]) {
    const { io, calls } = fakeIo(text);
    assert.deepEqual(rerouteExhaustedCodex(state, { runId: "r" }, { stateDir: dir, io }), []);
    assert.deepEqual(calls, []);
  }
  assert.equal(existsSync(join(dir, "codex-exhausted")), false);
});

test("route-02：返工 worker 在 Neon 不可用时改派 DeepSeek（保留轮次）；dry-run 只记日志不动手", () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-route-"));
  let { io, calls } = fakeIo(LIMIT, "opencode");
  rerouteExhaustedCodex(fakeState("codex", { title: "vk#99999 返工 r1" }), { runId: "r" }, { stateDir: dir, io });
  assert.deepEqual(calls[1], ["choose", "rework", "1", "codex"]);
  assert.match(calls[2][1], /^vk#99999 返工 r1-deepseek$/);
  assert.deepEqual(parseTaskTitle("vk#99999 返工 r1-deepseek"), { issue: 99999, kind: "rework", extra: "r1-deepseek" });
  const dry = mkdtempSync(join(tmpdir(), "flow-route-"));
  ({ io, calls } = fakeIo(LIMIT));
  assert.deepEqual(rerouteExhaustedCodex(fakeState(), { runId: "r" }, { stateDir: dry, dryRun: true, io }), []);
  assert.deepEqual(calls, []);
  assert.equal(existsSync(join(dry, "codex-exhausted")), false);
});

test("route-02：冷却期内派新单走 Neon，到点恢复 Codex（chooseChannel 读同一个冷却文件）", { skip: posixOnly }, () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-route-"));
  mkdirSync(join(dir, "bin"));
  const exe = (n, b) => { writeFileSync(join(dir, "bin", n), `#!/usr/bin/env bash\n${b}\n`); chmodSync(join(dir, "bin", n), 0o755); };
  exe("codex", 'echo "Logged in"; exit 0');
  exe("agy", "exit 0");
  const saved = { ...process.env };
  Object.assign(process.env, { PATH: `${join(dir, "bin")}:/usr/bin:/bin:${process.env.PATH}`, STATE_DIR: dir, CLAUDE_PROBE: "0" });
  try {
    writeFileSync(join(dir, "codex-exhausted"), `${Math.floor(Date.now() / 1000) + 3600}\t2099-01-01 00:00:00\n`);
    assert.equal(chooseChannel("engineer", []).agent, "antigravity");
    writeFileSync(join(dir, "codex-exhausted"), `${Math.floor(Date.now() / 1000) - 5}\t过去\n`);
    assert.equal(chooseChannel("engineer", []).agent, "codex");
    // route-03：Neon 走 antigravity 通道，worker-start 带 --agent antigravity --model gemini-4-neon-high
    const neon = chooseChannel("engineer", ["model:neon"]);
    assert.deepEqual([neon.agent, neon.model], ["antigravity", "gemini-4-neon-high"]);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

const REASON = "Agent startup blocked: agent-update-prompt";
const testHead = "a".repeat(40);
const flowScript = fileURLToPath(new URL("../../../bin/orca-flow.mjs", import.meta.url));

function boardIssue(number, state, file = null) {
  const scope = file ? `\n## 涉及\n- 改：\`${file}\`\n` : "";
  return {
    number, title: `工单 ${number}`, updated_at: new Date().toISOString(),
    body: `## 验收口径\n- [ACC-harness-route-06]\n${scope}`,
    labels: [{ name: `s:${state}` }],
  };
}

function startupAttempt(dispatchId, taskId, issue, agent) {
  return {
    dispatchId, taskId, terminalState: "reclaimable", dispatchStatus: "failed",
    projection: { provider: null, stage: { detail: "agent_readiness" } },
    resource: { worktreeId: `repo::/wt/issue-${issue}` },
    agent, model: { codex: "gpt-6.2-sol", antigravity: "gemini-4-neon-high", opencode: "deepseek-v4.1-flash", claude: "sonnet" }[agent],
  };
}

function fakeOrca() {
  const fs = require("node:fs");
  const path = process.env.FAKE_ORCA_STATE;
  const state = JSON.parse(fs.readFileSync(path, "utf8"));
  const [, , object, command, ...args] = process.argv;
  const arg = (name) => args[args.indexOf(name) + 1];
  const save = () => fs.writeFileSync(path, JSON.stringify(state));
  let result;
  switch (`${object} ${command}`) {
    case "orchestration run-show": result = { run: { coordinator_handle: "term_coordinator" } }; break;
    case "orchestration check": result = { messages: [] }; break;
    case "orchestration task-list": result = { tasks: state.tasks }; break;
    case "orchestration worker-list": result = { workers: state.workers }; break;
    case "orchestration worker-read": {
      const w = state.workers.find((row) => row.dispatchId === arg("--dispatch"));
      result = { terminal: { tail: w.screen ?? [] } };
      break;
    }
    case "orchestration worker-stop": {
      const w = state.workers.find((row) => row.dispatchId === arg("--dispatch"));
      state.stops.push(w.dispatchId);
      const mode = state.stopModes?.[w.dispatchId];
      const task = state.tasks.find((row) => row.id === w.taskId);
      task.status = mode === "completed" ? "completed" : "blocked";
      if (mode !== "exit" && mode !== "missing") w.dispatchStatus = mode === "poll" ? "stopping" : "stopped";
      if (mode === "completed") task.result = "原 worker 的 worker_done";
      save();
      if (mode === "missing") process.exit(0);
      if (mode === "exit") {
        process.stdout.write(JSON.stringify({ ok: true, result: { dispatchId: w.dispatchId } }));
        process.exit(1);
      }
      result = { dispatchId: w.dispatchId };
      break;
    }
    case "orchestration worker-show": {
      const w = state.workers.find((row) => row.dispatchId === arg("--dispatch"));
      state.shows?.push(w.dispatchId);
      const status = w.dispatchStatus;
      if (status === "stopping") w.dispatchStatus = "stopped";
      save();
      const mode = state.stopModes?.[w.dispatchId];
      if (mode === "show-error") process.exit(1);
      result = {
        dispatch: {
          id: mode === "wrong-id" ? "another-dispatch" : w.dispatchId, status, lastFailure: state.reason,
          dispatchedAt: w.dispatchedAt, lastHeartbeatAt: w.lastHeartbeatAt,
        },
        worker: { stage: w.projection.stage?.detail, worktreeId: w.resource.worktreeId, startOptions: { launch: { effective: { agent: w.agent, model: w.model } } } },
        terminal: { worktreeId: w.resource.worktreeId, worktreePath: w.worktreePath },
        observation: { agentWait: w.agentWait ?? null },
        projection: w.projection,
      };
      break;
    }
    case "orchestration worker-release": {
      const w = state.workers.find((row) => row.dispatchId === arg("--dispatch"));
      // Orca can acknowledge release while the legacy row remains retained (#1021).
      if (w.resource !== null) w.terminalState = "released";
      save();
      result = {};
      break;
    }
    case "orchestration task-create": {
      const depsArg = args.includes("--deps") ? arg("--deps") : null;
      const deps = depsArg === null ? [] : JSON.parse(depsArg);
      if (!Array.isArray(deps)) {
        process.stdout.write(JSON.stringify({ ok: false, error: { message: "Invalid --deps: must be a JSON array of task IDs" } }));
        process.exit(1);
      }
      const task = { id: `new-task-${state.tasks.length}`, task_title: arg("--task-title"), display_name: arg("--display-name"), spec: arg("--spec"), deps };
      state.taskCreateDeps.push(depsArg);
      state.tasks.unshift(task);
      save();
      result = { task };
      break;
    }
    case "orchestration worker-start": {
      const taskId = arg("--task");
      const issue = Number(/#(\d+)/.exec(state.tasks.find((row) => row.id === taskId).task_title)[1]);
      if (args.includes("--agent") && arg("--agent") === "claude") {
        throw new Error("worker-start unexpectedly requested Claude");
      }
      const terminal = args.includes("--terminal") ? arg("--terminal") : null;
      const agent = terminal ? null : arg("--agent");
      const model = args.includes("--model") ? arg("--model") : null;
      const retryOf = args.includes("--retry-of") ? arg("--retry-of") : null;
      const dispatchId = `start-${state.starts.length + 1}`;
      const worktree = arg("--worktree");
      const baseBranch = args.includes("--base-branch") ? arg("--base-branch") : null;
      const from = arg("--from");
      const worktreeId = worktree === "new-child" ? `repo::/wt/issue-${issue}` : worktree.slice(3);
      if (state.workers.some((w) => w.screen && w.resource.worktreeId === worktreeId && w.dispatchStatus === "dispatched")) {
        throw new Error("上一个 worker 还在同一 worktree 里跑");
      }
      const attempt = state.unknownStarts?.[issue]?.[state.starts.filter((start) => start.issue === issue).length];
      const fail = attempt === "readiness" || state.fail[issue]?.includes(agent);
      const unknown = !fail && attempt;
      const retryFlags = args.filter((flag) => flag === "--retry-of").length;
      const setup = args.includes("--setup") ? arg("--setup") : null;
      state.starts.push({ issue, taskId, agent, model, retryOf, retryFlags, dispatchId, terminal, worktree, baseBranch, from, setup });
      state.workers.unshift({
        dispatchId, taskId, agent, model,
        dispatchStatus: fail || unknown ? "failed" : "dispatched", terminalState: fail || unknown ? "reclaimable" : "active",
        resource: { worktreeId }, projection: { stage: { detail: unknown ? "turn_start_unobserved" : fail ? "agent_readiness" : "ready" }, provider: null },
      });
      const task = state.tasks.find((row) => row.id === taskId);
      task.status = fail || unknown ? "failed" : "dispatched";
      save();
      if (unknown) {
        const receipt = {
          state: "outcome_unknown", [unknown === "nonzero" ? "failedStage" : "stage"]: "turn_start_unobserved",
          dispatchId, effects: unknown === "no-worktree" ? [] : [{ kind: "worktree", id: worktreeId }],
        };
        if (unknown === "nonzero") {
          process.stdout.write(JSON.stringify({ ok: false, error: { message: "未观察到启动", data: receipt } }));
          process.exit(1);
        }
        result = receipt;
        break;
      }
      if (fail) {
        process.stdout.write(JSON.stringify({ ok: false, error: { message: state.reason, data: { dispatchId, failedStage: "agent_readiness" } } }));
        process.exit(1);
      }
      result = { status: "ready", dispatchId, effects: [{ kind: "worktree", id: worktreeId }] };
      break;
    }
    case "terminal show": {
      const terminal = state.terminals.find((entry) => entry.handle === arg("--terminal"));
      if (!terminal) {
        process.stdout.write(JSON.stringify({ ok: false, error: { code: "terminal_handle_stale" } }));
        process.exit(1);
      }
      result = { terminal };
      break;
    }
    case "worktree list": result = { worktrees: state.worktrees }; break;
    case "worktree rm": {
      const id = arg("--worktree").slice(3);
      if (!args.includes("--force")) throw new Error("cleanup requires --force");
      state.removed.push(id);
      state.worktrees = state.worktrees.filter((w) => w.id !== id);
      save();
      result = {};
      break;
    }
    case "worktree set": result = {}; break;
    default: throw new Error(`unexpected orca command: ${object} ${command}`);
  }
  process.stdout.write(JSON.stringify({ ok: true, result }));
}

async function offlineTick(t, {
  issues, pulls = [], prViews = {}, comments = {}, tasks = [], workers = [], worktrees = [],
  fail = {}, unknownStarts = {}, stopModes = {}, lanes = 2, acceptMax = 0, deepSeek = [], closedIssues = [], terminals = [], notePages = {},
}) {
  const dir = mkdtempSync(join(testState, "tick-"));
  const fixture = join(dir, "orca.json");
  const flowLog = join(dir, "orca-flow.log");
  writeFileSync(fixture, JSON.stringify({ tasks, workers, worktrees, terminals, fail, unknownStarts, stopModes, reason: REASON, starts: [], stops: [], shows: [], removed: [], taskCreateDeps: [] }));
  writeFileSync(join(dir, "run"), "offline-run");
  mkdirSync(join(dir, "home"));
  writeFileSync(join(dir, "orca"), `#!/usr/bin/env node\n(${fakeOrca})();\n`, { mode: 0o755 });
  writeFileSync(join(dir, "codex"), "#!/bin/sh\necho 'Logged in'\n", { mode: 0o755 });
  writeFileSync(join(dir, "agy"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  writeFileSync(join(dir, "opencode"), "#!/bin/sh\nprintf '%s\\n' 'Alibaba Token Plan (China)'\n", { mode: 0o755 });
  writeFileSync(join(dir, "curl"), `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const url = new URL(process.argv.at(-1));
const channels = { 'ark.cn-beijing.volces.com': 'volc', 'token-plan.cn-beijing.maas.aliyuncs.com': 'qwen' };
const channel = channels[url.hostname];
if (!channel) process.exit(87);
appendFileSync(process.env.FIXTURE_DEEPSEEK_LOG, channel + '\\n');
console.log('{}\\n' + (${JSON.stringify(deepSeek)}.includes(channel) ? 200 : 401));
`, { mode: 0o755 });
  // CI 的 HEAD 可能是 detached。测试让协调器钩子看到分支，并拦住任何真实 fetch / checkout。
  writeFileSync(join(dir, "git"), `#!/bin/sh
case "$1" in
  symbolic-ref) echo refs/heads/offline; exit 0 ;;
  fetch|checkout) exit 87 ;;
esac
PATH="$FIXTURE_PATH" exec git "$@"
`, { mode: 0o755 });
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$1 $2" in
  "auth token") echo fixture ;;
  "api --paginate")
    case "$4" in
      */files*) node -e 'const n = process.argv[1].split("/").at(-2); console.log(JSON.stringify([JSON.parse(process.env.FIXTURE_PR_VIEWS)[n].files.map(f => ({ filename: f.path }))]));' "$4" ;;
      */issues/*/comments) node -e '
        const n = process.argv[1].split("/").at(-2);
        const pages = JSON.parse(process.env.FIXTURE_NOTE_PAGES)[n];
        if (pages === null) {
          console.error("fixture comment retrieval failed");
          process.exit(1);
        }
        console.log(JSON.stringify(pages ?? [[]]));
      ' "$4" ;;
      *) printf '%s\\n' "$FIXTURE_PULLS" ;;
    esac ;;
  "pr view") node -e '
    const n = process.argv[1], pr = JSON.parse(process.env.FIXTURE_PR_VIEWS)[n] ?? {};
    const state = JSON.parse(require("node:fs").readFileSync(process.env.FAKE_ORCA_STATE));
    if (state.stops.length && pr.commentsAfterStop) pr.comments = pr.commentsAfterStop;
    console.log(JSON.stringify(pr));
  ' "$3" ;;
  "issue view")
    case " $FIXTURE_CLOSED_ISSUES " in
      *" $3 "*) echo CLOSED ;;
      *) exit 87 ;;
    esac ;;
  *) exit 87 ;;
esac
`, { mode: 0o755 });
  const labelChanges = [];
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname).replace(/^\/repos\/example\/versekit\//, "");
    const [, number, label] = /^issues\/(\d+)(?:\/labels(?:\/(.*))?)?$/.exec(path) ?? [];
    const issue = issues.find((row) => row.number === Number(number));
    let data;
    if (req.method === "GET") {
      if (path === "issues") data = issues;
      else if (path === "pulls") data = pulls;
      else if (/^issues\/\d+\/comments$/.test(path)) data = comments[path.split("/")[1]] ?? [{ body: `verdict: FAIL\nhead_sha: ${testHead}\n` }];
      else data = issue;
    } else if (req.method === "POST" && /^issues\/\d+\/comments$/.test(path)) {
      let input = "";
      for await (const chunk of req) input += chunk;
      const thread = comments[path.split("/")[1]];
      data = { id: 1000 + thread.length, created_at: new Date().toISOString(), body: JSON.parse(input).body };
      thread.push(data);
    } else if (req.method === "DELETE" && issue?.labels.some((l) => l.name === label)) {
      issue.labels = issue.labels.filter((l) => l.name !== label);
      data = issue.labels;
    } else if (req.method === "POST" && issue && path.endsWith("/labels")) {
      let input = "";
      for await (const chunk of req) input += chunk;
      for (const name of JSON.parse(input).labels) {
        issue.labels.push({ name });
        labelChanges.push([issue.number, name]);
      }
      data = issue.labels;
    }
    res.writeHead(data === undefined ? 404 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data ?? path));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const env = {
    ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: join(dir, "home"), FAKE_ORCA_STATE: fixture,
    FIXTURE_PATH: process.env.PATH, FIXTURE_PULLS: JSON.stringify([pulls]), FIXTURE_CLOSED_ISSUES: closedIssues.join(" "),
    FLOW_REPO_ID: "repo", FLOW_PROJECT: "versekit", FLOW_TASK_PREFIX: "vk", FLOW_LANES: String(lanes), FLOW_ACCEPT_MAX: String(acceptMax),
    FLOW_STATE_DIR: dir, FLOW_LOG: flowLog, STATE_DIR: dir, RUN_FILE: join(dir, "run"),
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "remote.origin.url", GIT_CONFIG_VALUE_0: "https://github.com/example/versekit.git",
    GIT_ALLOW_PROTOCOL: "file", GH_TOKEN: "fixture", AGENTCTL_API_BASE: `http://127.0.0.1:${server.address().port}`,
    CLAUDE_PROBE: "0", CODEX_BIN: "codex", AGY_BIN: "agy", IMPL_CHANNEL: "", IMPL_MODEL: "",
    ARKCLI_CODING_PLAN_API_KEY: deepSeek.includes("volc") ? "fixture" : "",
    QWEN_TOKEN_PLAN_CN_API_KEY: deepSeek.includes("qwen") ? "fixture" : "",
    FIXTURE_DEEPSEEK_LOG: join(dir, "deepseek-probes"), OPENCODE_CONFIG_FILE: join(dir, "opencode-config.json"),
  };
  return {
    dir,
    labelChanges,
    updateOrca(update) {
      const state = JSON.parse(readFileSync(fixture, "utf8"));
      update(state);
      writeFileSync(fixture, JSON.stringify(state));
    },
    async voidFail(issue) {
      return promisify(execFile)(process.execPath, ["bin/agentctl.mjs", "void", "--issue", String(issue), "--reason", "验收账号离线"], { env, timeout: 10_000 });
    },
    async tick({ expectError } = {}) {
      let code = 0;
      const tickEnv = { ...env, FIXTURE_PR_VIEWS: JSON.stringify(prViews), FIXTURE_NOTE_PAGES: JSON.stringify(notePages) };
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [flowScript, "tick", "--json"], { env: tickEnv, timeout: 45_000 }).catch((err) => {
        code = err.code;
        return err;
      });
      assert.ok(code === 0 || code === 10, stderr);
      const report = JSON.parse(stdout);
      if (expectError) {
        assert.equal(report.errors.length, 1);
        assert.match(report.errors[0], expectError);
      } else {
        assert.deepEqual(report.errors, []);
      }
      return { report, code, log: readFileSync(flowLog, "utf8"), ...JSON.parse(readFileSync(fixture, "utf8")) };
    },
  };
}

test("ACC-harness-orca-20：旧 retained 句柄已失效，只剩 Setup 的关闭工单可回收；仍有 worker 或检查失败时记录一次", { skip: posixOnly }, async (t) => {
  const clean = mkdtempSync(join(testState, "clean-worktree-"));
  const git = (args) => execFileSync("git", ["-C", clean, ...args], { stdio: "pipe" });
  git(["init"]);
  writeFileSync(join(clean, ".gitignore"), "node_modules/\n");
  git(["add", ".gitignore"]);
  git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "Fixture"]);
  git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  mkdirSync(join(clean, "node_modules"));
  writeFileSync(join(clean, "node_modules", "dependency"), "");
  writeFileSync(join(clean, "package-lock.json"), "{}");

  const setupOnly = { id: "setup-only", repoId: "repo", path: clean, linkedIssue: 1021 };
  const live = { id: "live", repoId: "repo", path: join(testState, "live"), linkedIssue: 1022 };
  const missing = { id: "missing", repoId: "repo", path: join(testState, "missing"), linkedIssue: 1023 };
  const runner = await offlineTick(t, {
    issues: [], closedIssues: [1021, 1022, 1023],
    worktrees: [setupOnly, live, missing],
    terminals: [{ handle: "term_setup", title: "Setup", worktreeId: setupOnly.id }, { handle: "term_1022", worktreeId: live.id }],
    tasks: [1021, 1022].map((n) => task(`t${n}`, taskTitle("impl", n), "completed")),
    workers: [1021, 1022].map((n) => ({
      ...worker(String(n), `t${n}`, { dispatchStatus: "completed", terminalState: "retained" }),
      resource: null, projection: { liveness: { verdict: "unverifiable", reason: "missing_status" } },
    })),
  });
  const result = await runner.tick();
  assert.deepEqual(result.removed, [setupOnly.id]);
  assert.match(result.log, /回收 #1021 的 worktree/);
  const next = await runner.tick();
  assert.deepEqual(next.removed, [setupOnly.id]);
  assert.equal((next.log.match(/跳过回收 #1022.*还有未回收的 worker 终端/g) ?? []).length, 1);
  assert.equal((next.log.match(/跳过回收 #1023.*无法检查 git status/g) ?? []).length, 1);
});

test("ACC-harness-orca-20：没有本单目录的返工新建子 worktree，已有目录的实现复用", { skip: posixOnly }, async (t) => {
  const existing = { id: "repo::/wt/issue-1025", repoId: "repo", linkedIssue: 1025 };
  const runner = await offlineTick(t, {
    issues: [boardIssue(1024, "changes", "bin/worker-channel.sh"), boardIssue(1025, "ready", "bin/orca-flow.mjs")],
    pulls: [{ number: 2024, body: "Closes #1024", head: { ref: "issue-1024", sha: testHead } }],
    worktrees: [existing],
  });
  const { starts } = await runner.tick();
  assert.deepEqual(starts.map(({ issue, worktree, baseBranch, from }) => [issue, worktree, baseBranch, from]), [
    [1024, "new-child", "origin/main", "term_coordinator"],
    [1025, `id:${existing.id}`, null, "term_coordinator"],
  ]);
});

test("ACC-harness-orca-23：返工跳过原因每轮每单只记一次，空跑也记", { skip: posixOnly }, async () => {
  const dir = mkdtempSync(join(testState, "rework-skips-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const script = join(bin, "orca-flow.mjs");
  copyFileSync(flowScript, script);
  const why = "与 #1131 涉及同一文件（packages/cli/src/），串行";
  const claimed = {
    number: 1154, title: "另一张返工单", pull: 1170, branch: "issue-1154", round: 1,
    reasonComments: [],
  };
  writeFileSync(join(bin, "agentctl.mjs"), `
import { readFileSync } from "node:fs";
export function effectiveFailCount() {}
export function latestVerdict() {}
export function latestVoidedFailId() {}
export function parseVerdict() {}
export function voidedCommentIds() {}
const [command, , role] = process.argv.slice(2);
if (command === "claim" && role === "rework") {
  const { starts } = JSON.parse(readFileSync(process.env.FAKE_ORCA_STATE, "utf8"));
  const claimed = process.env.FIXTURE_CLAIM_REWORK === "1" && starts.length === 0 ? ${JSON.stringify(claimed)} : null;
  console.log(JSON.stringify({ claimed, skipped: ${JSON.stringify([{ number: 1155, why }])} }));
} else console.log("{}");
`);
  writeFileSync(join(bin, "orca"), `#!/usr/bin/env node\n(${fakeOrca})();\n`, { mode: 0o755 });
  writeFileSync(join(bin, "worker-channel.sh"), "#!/bin/sh\necho 'codex|gpt-6.2-sol|fixture'\n", { mode: 0o755 });
  const state = join(dir, "orca.json");
  const log = join(dir, "flow.log");
  const runFile = join(dir, "run");
  writeFileSync(runFile, "offline-run");
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: dir, FAKE_ORCA_STATE: state,
    FLOW_REPO_ID: "repo", FLOW_PROJECT: "versekit", FLOW_TASK_PREFIX: "vk", FLOW_ACCEPT_MAX: "0",
    FLOW_STATE_DIR: dir, FLOW_LOG: log, STATE_DIR: dir, RUN_FILE: runFile,
  };
  for (const { flags, lanes, expected } of [
    { flags: [], lanes: "2", expected: [] },
    { flags: [], lanes: "1", expected: [1154] },
    { flags: [], lanes: "2", expected: [1154] },
    { flags: ["--dry-run"], lanes: "2", expected: [] },
  ]) {
    writeFileSync(state, JSON.stringify({ tasks: [], workers: [], worktrees: [], starts: [], fail: {}, taskCreateDeps: [] }));
    writeFileSync(log, "");
    const { stdout } = await promisify(execFile)(process.execPath, [realpathSync(script), "tick", "--json", ...flags], {
      env: { ...env, FLOW_LANES: lanes, FIXTURE_CLAIM_REWORK: expected.length ? "1" : "0" }, timeout: 10_000,
    });
    assert.deepEqual(lastJson(stdout)?.errors, []);
    assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).starts.map(({ issue }) => issue), expected);
    assert.deepEqual(
      readFileSync(log, "utf8").split("\n").filter((line) => line.includes("· #1155 跳过：")).map((line) => line.slice(line.indexOf("·"))),
      [`· #1155 跳过：${why}`],
    );
  }
});

test("ACC-harness-void-01：void 后同 head 补派一次，补派任务完成后也不会重复派", { skip: posixOnly }, async (t) => {
  const issue = boardIssue(1021, "changes");
  const head7 = testHead.slice(0, 7);
  const branch = "issue-1021";
  const prComments = [{
    id: 42, created_at: "2026-12-01T00:00:00Z", body: `verdict: FAIL\nround: 1\nhead_sha: ${head7}\n`,
  }];
  const title = `vk#1021 验收 ${head7}`;
  const runner = await offlineTick(t, {
    issues: [issue], pulls: [{ number: 1026, body: "Closes #1021", head: { ref: branch, sha: testHead } }],
    comments: { 1026: prComments },
    prViews: { 1026: {
      headRefName: branch, headRefOid: testHead,
      get comments() {
        return prComments.map((c) => ({ ...c, id: `node-${c.id}`, url: `https://example.test/#issuecomment-${c.id}` }));
      },
    } },
    tasks: [task("original-accept", title, "completed")], acceptMax: 1, lanes: 0,
  });
  await runner.voidFail(issue.number);
  assert.deepEqual(issue.labels, [{ name: "s:review" }]);
  assert.match(prComments.at(-1).body, /voids: 42$/);

  const { starts, tasks, report } = await runner.tick();
  assert.deepEqual(report.dispatched.map(({ issue, kind }) => [issue, kind]), [[1021, "accept"]]);
  assert.equal(starts.length, 1);
  const replacement = tasks.find(({ id }) => id === starts[0].taskId);
  assert.equal(replacement.task_title, title);
  assert.ok(replacement.spec.includes(`head_sha: "${testHead}"`));
  assert.match(replacement.spec, /round: 1/);
  assert.equal(tasks.find(({ id }) => id === "original-accept").status, "completed");

  const fixture = join(runner.dir, "orca.json");
  const finished = JSON.parse(readFileSync(fixture, "utf8"));
  finished.tasks.find(({ id }) => id === replacement.id).status = "completed";
  Object.assign(finished.workers[0], { dispatchStatus: "completed", terminalState: "released" });
  writeFileSync(fixture, JSON.stringify(finished));
  const next = await runner.tick();
  assert.deepEqual(next.report.dispatched, []);
  assert.ok(next.log.includes(`#1021 跳过验收：head ${testHead} 已有验收任务 ${replacement.id}（completed）`));
});

test("ACC-harness-void-02/03：旧验收任务跳过有日志，未作废的同 head FAIL 也不补派", { skip: posixOnly }, async (t) => {
  const issues = [1022, 1023].map((number) => boardIssue(number, "review"));
  const pulls = issues.map(({ number }) => ({ number: number + 100, body: `Closes #${number}`, head: { ref: `issue-${number}`, sha: testHead } }));
  const runner = await offlineTick(t, {
    issues, pulls, acceptMax: 1, lanes: 0,
    comments: { 1122: [], 1123: [{ id: 77, created_at: "2026-12-01", body: `verdict: FAIL\nhead_sha: ${testHead}` }] },
    tasks: issues.map(({ number }) => task(`accept-${number}`, `vk#${number} 验收 ${testHead.slice(0, 7)}`, "completed")),
  });
  const { log, starts, tasks } = await runner.tick();
  assert.deepEqual(starts, []);
  assert.equal(tasks.length, 2);
  assert.ok(log.includes(`#1022 跳过验收：head ${testHead} 已有验收任务 accept-1022（completed）`));
  assert.ok(issues[1].labels.some(({ name }) => name === "s:changes"));
});

test("ACC-harness-orca-22：验收附上可信裁定，取评论失败记日志并继续派工", { skip: posixOnly }, async (t) => {
  const issues = [1157, 1158, 1159].map((number) => boardIssue(number, "review"));
  const pulls = issues.map(({ number }) => ({ number: number + 100, body: `Closes #${number}`, head: { ref: `issue-${number}`, sha: testHead } }));
  const comments = {
    1257: [{ body: `verdict: FAIL\nround: 1\nhead_sha: ${"b".repeat(40)}`, created_at: "2026-12-24T00:00:00Z" }],
    1258: [],
    1259: [],
  };
  const prViews = Object.fromEntries(pulls.map(({ number, head }) => [number, {
    headRefName: head.ref, comments: comments[number],
  }]));
  const note = (day, author_association, body) => ({
    created_at: `2026-12-${day}T00:00:00Z`, author_association, body,
    html_url: `https://example.test/issues/1157#issuecomment-${day}`,
  });
  const oldest = note(17, "OWNER", "协调器裁定：最早一条");
  const owner = note(18, "OWNER", "协调器裁定：上一轮之前的裁定\n第二行原文");
  const member = note(19, "MEMBER", "协调器：成员的裁定");
  const collaborator = note(20, "COLLABORATOR", "协调器:协作者的裁定");
  const outsider = note(21, "CONTRIBUTOR", "协调器裁定：外人冒充");
  const runner = await offlineTick(t, {
    issues, pulls, prViews, comments, acceptMax: 3, lanes: 0,
    notePages: { 1157: [[oldest, owner], [member, collaborator, outsider]], 1158: [[outsider]], 1159: null },
  });

  const { report, log, tasks } = await runner.tick();
  assert.deepEqual(report.dispatched.map(({ issue, kind }) => [issue, kind]).sort(), [[1157, "accept"], [1158, "accept"], [1159, "accept"]]);
  const specFor = (issue) => tasks.find(({ task_title }) => task_title.startsWith(`vk#${issue} 验收 `)).spec;
  const spec = specFor(1157);
  assert.match(spec, /round: 2/);
  assert.match(spec, /协调器裁定（原文，解释或收窄 docs\/design\/ACCEPTANCE\.md 的对应条目，两者冲突时以裁定为准）/);
  assert.ok(spec.includes([owner, member, collaborator].map(({ html_url, body }) => `${html_url}\n${body}`).join("\n\n")));
  assert.doesNotMatch(spec, /最早一条|外人冒充/);
  assert.doesNotMatch(specFor(1158), /协调器裁定/);
  assert.doesNotMatch(specFor(1159), /协调器裁定/);
  assert.doesNotMatch(log, /#1158 没取到裁定/);
  assert.match(log, /#1159 没取到裁定：fixture comment retrieval failed/);
});

test("ACC-flowops-03：派发文档验收，按最近的判定 YAML 生成复验范围", { skip: posixOnly }, async (t) => {
  const issue = boardIssue(762, "review");
  issue.body = "- [ACC-flowops-01]\n- [ACC-flowops-03]\n- [ACC-flowops-04]";
  const head = "b".repeat(40);
  const previousHead = "c".repeat(40);
  const branch = "issue-762";
  const pull = { number: 77, body: "Closes #762", head: { ref: branch, sha: head } };
  const runner = await offlineTick(t, {
    issues: [issue], pulls: [pull], acceptMax: 1,
    prViews: {
      77: {
        headRefName: branch, headRefOid: head, changedFiles: 1, files: [{ path: "docs/design/ACCEPTANCE.md" }],
        comments: [
          { body: `verdict: FAIL\nround: 1\nhead_sha: ${testHead}\nfailed:\n  - id: ACC-flowops-01` },
          { body: `证据包\n\`\`\`yaml\nhead_sha: ${previousHead}\n\`\`\`\n判定\n\`\`\`yaml\nverdict: FAIL\nround: 2\nhead_sha: ${previousHead}\nacceptance:\n  - id: ACC-flowops-01\n    status: pass\n  - id: ACC-flowops-03\n    status: fail\nfailed:\n  - item: ACC-flowops-04\n\`\`\`` },
          { body: "重新提交后请验收。" },
        ],
      },
    },
  });
  const { tasks } = await runner.tick();
  const { spec } = tasks.find((row) => row.task_title === "vk#762 验收 bbbbbbb");
  assert.match(spec, /round: 3/);
  assert.match(spec, /上一轮 FAIL 条目：ACC-flowops-03、ACC-flowops-04。/);
  assert.ok(spec.includes(`git diff --name-status ${previousHead} ${head}`));
  assert.match(spec, /只复验上一轮 FAIL 的条目和上一轮判定 head 之后的改动影响到的条目/);
  assert.match(spec, /沿用 round 2：相关文件未改/);
  assert.match(spec, /只改 docs\/，只核对文字和口径，不跑测试、不起服务、不开浏览器/);
  assert.doesNotMatch(spec, /npm run design:check|本地只跑本 PR/);
});

function neonWorker(dispatchId, taskId, issue, screen, provider = "antigravity") {
  const running = worker(dispatchId, taskId);
  return {
    ...running, screen,
    resource: { worktreeId: `repo::/wt/issue-${issue}` },
    projection: { ...running.projection, provider: { id: provider } },
  };
}

function completedBuild(taskId, id, model, terminalState = "retained") {
  const finished = worker(`finished-${taskId}`, taskId, { dispatchStatus: "completed", terminalState });
  const provider = terminalState === "released" ? null : { id, model };
  return {
    ...finished, agent: id, model, resource: {},
    projection: { ...finished.projection, provider },
  };
}

test("route-08(b)(d)：返工和验收按最近一次交活模型选路，包括已回收的终端", { skip: posixOnly }, async (t) => {
  const rework = boardIssue(540, "changes", "bin/worker-channel.sh");
  const review = boardIssue(541, "review", "bin/orca-flow.mjs");
  review.labels.push({ name: "model:neon" }); // 最近的返工实际用了 Codex
  const pull = (issue, sha) => ({ number: issue + 200, body: `Closes #${issue}`, head: { ref: `issue-${issue}`, sha } });
  const oldHead = "b".repeat(40);
  const pulls = [pull(540, testHead), pull(541, oldHead)];
  const runner = await offlineTick(t, {
    issues: [rework, review], pulls, acceptMax: 1, lanes: 1,
    prViews: { 741: { headRefName: "issue-541", comments: [] } },
    comments: {
      740: [oldHead, testHead].map((head, i) => ({
        id: i + 1, created_at: `2026-12-0${i + 1}T00:00:00Z`, body: `verdict: FAIL\nhead_sha: ${head}\n`,
      })),
      741: [],
    },
    worktrees: [540, 541].map((issue) => ({ id: `repo::/wt/issue-${issue}`, repoId: "repo", linkedIssue: issue })),
    tasks: [
      task("rw-540", "vk#540 返工 r1", "completed"),
      task("impl-540", "vk#540 实现", "completed"),
      task("rw-541", "vk#541 返工 r1", "completed"),
      task("impl-541", "vk#541 实现", "completed"),
    ],
    workers: [
      completedBuild("rw-540", "antigravity", "gemini-4-neon-high"),
      completedBuild("impl-540", "codex", "gpt-6.2-sol", "released"),
      completedBuild("rw-541", "codex", "gpt-6.2-sol", "released"),
      completedBuild("impl-541", "antigravity", "gemini-4-neon-high", "released"),
    ],
  });
  const result = await runner.tick();
  assert.deepEqual(result.starts.map(({ issue, agent, worktree }) => [issue, agent, worktree]), [
    [541, "antigravity", "id:repo::/wt/issue-541"],
    [540, "codex", "id:repo::/wt/issue-540"],
  ]);
  assert.match(result.log, /#540 round 2.*上一轮用 Neon → 换 Codex/);
  assert.match(result.log, /#541.*验收改用 Neon/);
});

test("route-08(c)：Codex 在验收中耗尽时仍在原 head 改派，避开实际交活的 Neon", { skip: posixOnly }, async (t) => {
  const spec = `原验收任务书\nhead_sha: ${testHead}`;
  const title = taskTitle("accept", 542, testHead.slice(0, 7));
  const runner = await offlineTick(t, {
    issues: [boardIssue(542, "review")], acceptMax: 1, deepSeek: ["volc"],
    tasks: [{ ...task("accept", title), spec }, task("impl", "vk#542 实现", "completed")],
    workers: [
      neonWorker("exhausted", "accept", 542, [LIMIT], "codex"),
      completedBuild("impl", "antigravity", "gemini-4-neon-high"),
    ],
  });
  const result = await runner.tick();
  assert.deepEqual(result.stops, ["exhausted"]);
  assert.deepEqual(result.starts.map(({ agent, model, worktree }) => [agent, model, worktree]),
    [["opencode", null, "id:repo::/wt/issue-542"]]);
  const replacement = result.tasks.find((row) => row.id === result.starts[0].taskId);
  assert.equal(replacement.spec, spec);
  assert.equal(replacement.task_title, title);
  assert.match(result.log, /Codex 额度用完.*#542 改派 DeepSeek/);
});

test("ACC-harness-route-09：12-08 火山额度报错按 +0800 写冷却，在原 head 改派独立验收", { skip: posixOnly }, async (t) => {
  const issue = 549;
  const spec = `原验收任务书\nhead_sha: ${testHead}`;
  const title = taskTitle("accept", issue, testHead.slice(0, 7));
  const runner = await offlineTick(t, {
    issues: [boardIssue(issue, "review")], acceptMax: 1, deepSeek: ["volc", "qwen"],
    tasks: [{ ...task("accept", title), spec }, task("impl", taskTitle("impl", issue), "completed")],
    workers: [
      neonWorker("volc-limit", "accept", issue, [
        "Error: You have exceeded the 5-hour usage quota. It will reset at 2026-12-08 23:57:01 +0800 CST",
        "❯",
      ], "opencode"),
      completedBuild("impl", "antigravity", "gemini-4-neon-high"),
    ],
  });
  // 固定 dsh-model.sh 的时钟，避免旧实况的冷却记录在测试检查前被正常清理。
  const reset = Date.parse("2026-12-08T15:57:01Z") / 1000;
  writeFileSync(join(runner.dir, "date"), `#!/bin/sh\necho ${reset - 60}\n`, { mode: 0o755 });

  const result = await runner.tick();
  assert.equal(readFileSync(join(runner.dir, "volc-exhausted"), "utf8"), `${reset}\t2026-12-08 23:57:01 +0800\n`);
  assert.equal(existsSync(join(runner.dir, "qwen-exhausted")), false);
  assert.equal(existsSync(join(runner.dir, "deepseek-probes")), false);
  assert.deepEqual(result.stops, ["volc-limit"]);
  assert.deepEqual(result.starts.map(({ agent, model, worktree }) => [agent, model, worktree]),
    [["codex", "gpt-6.2-sol", `id:repo::/wt/issue-${issue}`]]);
  const replacement = result.tasks.find((row) => row.id === result.starts[0].taskId);
  assert.equal(replacement.spec, spec);
  assert.equal(replacement.task_title, title);
  assert.match(result.log, /DeepSeek（火山） 额度用完，到 2026-12-08 23:57:01 \+0800 为止 → #549 改派 Codex/);
});

test("ACC-harness-route-09：千问两种额度报错都改派，无法解析恢复时间时冷却一小时", { skip: posixOnly }, async (t) => {
  const cases = [
    { issue: 550, id: "qwen-code", notice: '\x1b[31mError: {"code":"AccountQuotaExceeded"}\x1b[0m' },
    { issue: 551, id: "qwen-message", notice: "Error: quota exceeded. It will reset at unknown" },
  ];
  const runner = await offlineTick(t, {
    issues: cases.map(({ issue }) => boardIssue(issue, "review")), acceptMax: cases.length,
    tasks: cases.map(({ issue, id }) => ({
      ...task(id, taskTitle("accept", issue, testHead.slice(0, 7))),
      display_name: `#${issue} 验收（opencode/deepseek-v4.1-flash-1017）`, spec: "原验收任务书",
    })),
    workers: cases.map(({ issue, id, notice }) => neonWorker(id, id, issue, [notice, "❯"], "opencode")),
  });

  const start = Math.floor(Date.now() / 1000);
  const result = await runner.tick();
  const [until] = readFileSync(join(runner.dir, "qwen-exhausted"), "utf8").trim().split("\t");
  assert.ok(Number(until) >= start + 3600 && Number(until) <= Math.floor(Date.now() / 1000) + 3600, until);
  assert.equal(existsSync(join(runner.dir, "volc-exhausted")), false);
  assert.deepEqual(result.stops, cases.map(({ id }) => id));
  assert.deepEqual(result.starts.map(({ issue, agent }) => [issue, agent]), [[550, "antigravity"], [551, "antigravity"]]);
  assert.match(result.log, /DeepSeek（千问） 额度用完.*#551 改派 Neon/);
});

test("ACC-harness-route-09：DeepSeek 实现先试备用通道，备用也在冷却时改派 Codex", { skip: posixOnly }, async (t) => {
  const issue = 552;
  const doing = boardIssue(issue, "doing");
  doing.labels.push({ name: "model:deepseek" });
  const impl = { ...task("impl", taskTitle("impl", issue)), spec: "原实现任务书" };
  const worker = neonWorker("volc-limit", "impl", issue, ["Error: quota exceeded"], "opencode");
  const options = { issues: [doing], tasks: [impl], workers: [worker], deepSeek: ["volc", "qwen"] };
  const alternate = await offlineTick(t, options);
  const fallback = await offlineTick(t, options);
  const until = Math.floor(Date.now() / 1000) + 3600;
  writeFileSync(join(fallback.dir, "qwen-exhausted"), `${until}\tfixture\n`);

  const switched = await alternate.tick();
  assert.deepEqual(switched.stops, ["volc-limit"]);
  assert.deepEqual(switched.starts.map(({ agent, worktree }) => [agent, worktree]),
    [["opencode", `id:repo::/wt/issue-${issue}`]]);
  assert.equal(readFileSync(join(alternate.dir, "deepseek-probes"), "utf8"), "qwen\n");
  assert.match(switched.tasks[0].display_name, /（opencode\/deepseek-v4\.1-flash-1017）$/);
  assert.match(switched.log, /#552 改派 DeepSeek（qwen\/deepseek-v4\.1-flash-1017）/);

  const rerouted = await fallback.tick();
  assert.deepEqual(rerouted.stops, ["volc-limit"]);
  assert.deepEqual(rerouted.starts.map(({ agent, worktree }) => [agent, worktree]),
    [["codex", `id:repo::/wt/issue-${issue}`]]);
  assert.equal(existsSync(join(fallback.dir, "deepseek-probes")), false);
});

test("route-08(c)：两个通道同轮用完时直接兜底，验收没有独立模型则本轮停派", { skip: posixOnly }, async (t) => {
  const limit = ["Individual quota reached. Resets in 1h"];
  const runner = await offlineTick(t, {
    issues: [boardIssue(543, "doing"), boardIssue(544, "doing"), boardIssue(545, "review")], acceptMax: 1, deepSeek: ["volc"],
    tasks: [
      { ...task("codex", "vk#543 实现"), spec: "Codex 任务书" },
      { ...task("neon", "vk#544 实现"), spec: "Neon 任务书" },
      { ...task("accept", "vk#545 验收 aaaaaaa"), spec: "验收任务书" },
      task("impl", "vk#545 实现", "completed"),
    ],
    workers: [
      neonWorker("codex-limit", "codex", 543, [LIMIT], "codex"),
      neonWorker("neon-limit", "neon", 544, limit),
      neonWorker("accept-limit", "accept", 545, limit),
      completedBuild("impl", "opencode", "deepseek-v4.1-flash"),
    ],
    pulls: [{ number: 745, body: "Closes #545", head: { ref: "issue-545", sha: testHead } }],
    prViews: { 745: { headRefName: "issue-545", comments: [] } },
    comments: { 745: [] },
  });
  const result = await runner.tick();
  assert.equal(result.code, 10);
  assert.deepEqual(result.report.needsCoordinator.map(({ issue }) => issue), [545]);
  assert.deepEqual(result.stops, ["codex-limit", "neon-limit", "accept-limit"]);
  assert.deepEqual(result.starts.map(({ issue, agent, model }) => [issue, agent, model]),
    [[543, "opencode", null], [544, "opencode", null]]);
  assert.match(result.log, /⚠ 需要协调器：没有可用的非 Claude 通道.*#545.*保留 s:review/);
});

test("route-08(c)：实现、返工、验收的 Neon 额度用完，同一轮在原 worktree 改派 Codex", { skip: posixOnly }, async (t) => {
  const original = [
    { ...task("impl", "vk#501 实现"), spec: "原实现任务书", deps: "[]" },
    { ...task("rework", "vk#502 返工 r1"), spec: "原返工任务书", deps: [] },
    { ...task("accept", `vk#503 验收 ${testHead.slice(0, 7)}`), spec: `原验收任务书\nhead_sha: ${testHead}`, deps: ["task_x"] },
  ];
  const limit = ["Individual quota reached for this model.", "Resets in 91h36m40s"];
  const runner = await offlineTick(t, {
    issues: [boardIssue(501, "doing"), boardIssue(502, "doing"), boardIssue(503, "review"), boardIssue(504, "review")],
    tasks: [...original, task("task_x", "vk#503 实现", "completed"), task("healthy", "vk#504 验收 bbbbbbb")],
    workers: [
      neonWorker("d1", "impl", 501, limit), neonWorker("d2", "rework", 502, limit),
      neonWorker("d3", "accept", 503, limit), neonWorker("healthy", "healthy", 504, ["Quota settings: Resets in 1h"]),
    ],
    acceptMax: 2,
  });
  const start = Math.floor(Date.now() / 1000);
  const result = await runner.tick();
  const duration = 91 * 3600 + 36 * 60 + 40;
  const [until, text] = readFileSync(join(runner.dir, "neon-exhausted"), "utf8").trim().split("\t");
  assert.ok(Number(until) >= start + duration && Number(until) <= Math.floor(Date.now() / 1000) + duration, until);
  assert.match(text, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(existsSync(join(runner.dir, "codex-exhausted")), false);
  assert.deepEqual(result.stops, ["d1", "d2", "d3"]);
  assert.deepEqual(result.taskCreateDeps, [null, null, '["task_x"]']);
  assert.deepEqual(result.starts.map(({ issue, agent, model, worktree }) => [issue, agent, model, worktree]), [
    [501, "codex", "gpt-6.2-sol", "id:repo::/wt/issue-501"],
    [502, "codex", "gpt-6.2-sol", "id:repo::/wt/issue-502"],
    [503, "codex", "gpt-6.2-sol", "id:repo::/wt/issue-503"],
  ]);
  assert.deepEqual(result.report.dispatched.map(({ issue, kind, rerouted }) => [issue, kind, rerouted]), [
    [501, "impl", true], [502, "rework", true], [503, "accept", true],
  ]);
  for (const [{ issue, taskId }, source] of result.starts.map((row, i) => [row, original[i]])) {
    const replacement = result.tasks.find((row) => row.id === taskId);
    assert.equal(replacement.task_title, source.task_title);
    assert.ok(replacement.spec.startsWith(source.spec));
    assert.ok(result.log.includes(`Neon 额度用完，到 ${text} 为止 → #${issue} 改派 Codex`));
  }
  const acceptance = result.tasks.find((row) => row.id === result.starts[2].taskId);
  assert.equal(acceptance.spec, original[2].spec);
  assert.deepEqual(acceptance.deps, original[2].deps);
  assert.equal(hasAcceptTask(result, 503, testHead.slice(0, 7)), true);
  assert.deepEqual((await runner.tick()).starts, result.starts);
});

test("ACC-flowops-01：改派时解析依赖字符串，省略未提供或无效的依赖", { skip: posixOnly }, async (t) => {
  const cases = [
    { issue: 510, deps: '["task_x"]', expected: '["task_x"]' },
    { issue: 511, deps: undefined, expected: null },
    { issue: 512, deps: "坏值", expected: null },
    { issue: 513, deps: '"task_x"', expected: null },
  ];
  const limit = ["Individual quota reached for this model.", "Resets in 1h"];
  const runner = await offlineTick(t, {
    issues: cases.map(({ issue }) => boardIssue(issue, "doing")),
    tasks: [
      task("task_x", "vk#509 实现", "completed"),
      ...cases.map(({ issue, deps }) => ({ ...task(`task-${issue}`, taskTitle("impl", issue)), spec: "原任务书", deps })),
    ],
    workers: cases.map(({ issue }) => neonWorker(`d-${issue}`, `task-${issue}`, issue, limit)),
    lanes: cases.length,
  });
  const result = await runner.tick();
  assert.deepEqual(result.taskCreateDeps, cases.map(({ expected }) => expected));
});

test("route-07：Neon 重置时间解析不出时按 5 小时冷却", { skip: posixOnly }, async (t) => {
  const runner = await offlineTick(t, {
    issues: [boardIssue(505, "doing")],
    tasks: [{ ...task("impl", "vk#505 实现"), spec: "原任务书" }],
    workers: [neonWorker("d1", "impl", 505, ["Individual quota reached. Resets in unknown"])],
  });
  const start = Math.floor(Date.now() / 1000);
  await runner.tick();
  const [until] = readFileSync(join(runner.dir, "neon-exhausted"), "utf8").split("\t");
  assert.ok(Number(until) >= start + 5 * 3600 && Number(until) <= Math.floor(Date.now() / 1000) + 5 * 3600, until);
});

const neonPromptDivider = "─".repeat(120);

test("ACC-flowops-02：Neon 404 加 Error ID 后停在提示符，冷却 1 小时并改派原 worktree", { skip: posixOnly }, async (t) => {
  const error = "⚠ NOT_FOUND (code 404): Requested entity was not found.";
  const errorId = "Error ID: quota-fixture";
  const screens = [
    [error, errorId, "", neonPromptDivider, "\x1b[32m> \x1b[0m"],
    [error, "", neonPromptDivider, ">"],
    [error, errorId, "> npm run ci", "> node --test", "TAP version 13"],
    [error, errorId, "", ">"],
    [error, errorId, "> npm run ci", "TAP version 13", neonPromptDivider, ">"],
  ];
  const issues = [520, 521, 522, 532, 533];
  const runner = await offlineTick(t, {
    issues: issues.map((issue) => boardIssue(issue, "doing")),
    tasks: issues.map((issue) => ({ ...task(`task-${issue}`, taskTitle("impl", issue)), spec: "原任务书" })),
    workers: issues.map((issue, i) => ({
      ...neonWorker(`d-${issue}`, `task-${issue}`, issue, screens[i]), lastHeartbeatAt: new Date().toISOString(),
    })),
    lanes: issues.length,
  });
  const start = Math.floor(Date.now() / 1000);
  const result = await runner.tick();
  assert.deepEqual(result.stops, ["d-520", "d-532"]);
  const [until] = readFileSync(join(runner.dir, "neon-exhausted"), "utf8").split("\t");
  assert.ok(Number(until) >= start + 3600 && Number(until) <= Math.floor(Date.now() / 1000) + 3600, until);
  assert.deepEqual(result.starts.map(({ agent, model, worktree }) => [agent, model, worktree]), [
    ["codex", "gpt-6.2-sol", "id:repo::/wt/issue-520"],
    ["codex", "gpt-6.2-sol", "id:repo::/wt/issue-532"],
  ]);
});

test("ACC-flowops-02：只改派超过 15 分钟无改动、提交或 heartbeat 的空提示符", { skip: posixOnly }, async (t) => {
  const old = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const recent = new Date().toISOString();
  function gitWorktree(committedAt) {
    const cwd = mkdtempSync(join(testState, "neon-wt-"));
    execFileSync("git", ["init", "--quiet"], { cwd });
    execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "--quiet", "--allow-empty", "-m", "fixture"], {
      cwd, env: { ...process.env, GIT_AUTHOR_DATE: committedAt, GIT_COMMITTER_DATE: committedAt },
    });
    return cwd;
  }
  const clean = gitWorktree(old);
  const dirty = gitWorktree(old);
  writeFileSync(join(dirty, "worker-progress"), "in progress");
  const cases = [
    { issue: 523 },
    { issue: 524, dispatchedAt: recent },
    { issue: 525, lastHeartbeatAt: old },
    { issue: 526, worktreePath: dirty },
    { issue: 527, worktreePath: gitWorktree(recent) },
    { issue: 528, screen: ["⠋ Thinking…", "", neonPromptDivider, ">"] },
    { issue: 529, screen: ["> npm run ci", "> node --test", "TAP version 13"], activity: "working" },
    { issue: 530, activity: "working" },
    { issue: 531, agentWait: { source: "prompt-text" } },
    { issue: 534, screen: ["Running npm run ci", neonPromptDivider, ">"] },
  ];
  const runner = await offlineTick(t, {
    issues: cases.map(({ issue }) => boardIssue(issue, "doing")),
    tasks: cases.map(({ issue }) => ({ ...task(`task-${issue}`, taskTitle("impl", issue)), spec: "原任务书" })),
    workers: cases.map(({ issue, screen = ["目标：任务书", "", neonPromptDivider, ">"], activity = "idle", ...evidence }) => {
      const w = neonWorker(`d-${issue}`, `task-${issue}`, issue, screen);
      return {
        ...w, worktreePath: clean, lastHeartbeatAt: null, dispatchedAt: old.slice(0, 19).replace("T", " "), ...evidence,
        projection: { ...w.projection, stage: { activity } },
      };
    }),
    lanes: cases.length,
  });
  const start = Math.floor(Date.now() / 1000);
  const result = await runner.tick();
  const [until] = readFileSync(join(runner.dir, "neon-exhausted"), "utf8").split("\t");
  assert.ok(Number(until) >= start + 3600 && Number(until) <= Math.floor(Date.now() / 1000) + 3600, until);
  assert.match(result.log, /Neon 停住不动.*#523 改派 Codex/);
  assert.deepEqual(result.stops, ["d-523"]);
  assert.deepEqual(result.starts.map(({ agent, model, worktree }) => [agent, model, worktree]), [
    ["codex", "gpt-6.2-sol", "id:repo::/wt/issue-523"],
  ]);
});

test("route-06：已结算的 Codex 实现和 Neon 返工同轮复用原 worktree，Codex 两次失败后本轮新单走 Neon", { skip: posixOnly }, async (t) => {
  const runner = await offlineTick(t, {
    issues: [boardIssue(406, "doing", "bin/orca-flow.mjs"), boardIssue(407, "doing", "bin/worker-channel.sh"), boardIssue(408, "ready", "README.md")],
    pulls: [{ number: 500, body: "Closes #407", head: { sha: testHead, ref: "issue-407" } }],
    tasks: [task("impl", "vk#406 实现", "failed"), task("rework", "vk#407 返工 r1", "failed")],
    workers: [
      startupAttempt("d2", "impl", 406, "codex"),
      startupAttempt("r1", "rework", 407, "antigravity"),
      { ...startupAttempt("d1", "impl", 406, "codex"), terminalState: "released" },
    ],
    lanes: 3, deepSeek: ["volc"],
  });
  const result = await runner.tick();
  assert.equal(result.code, 0);
  assert.deepEqual(result.starts.map(({ issue, taskId, agent, model, retryOf, worktree }) => [issue, taskId, agent, model, retryOf, worktree]), [
    [406, "impl", "antigravity", "gemini-4-neon-high", "d2", "id:repo::/wt/issue-406"],
    [407, "rework", "opencode", null, "r1", "id:repo::/wt/issue-407"],
    [408, "new-task-2", "antigravity", "gemini-4-neon-high", null, "new-child"],
  ]);
  assert.deepEqual(result.report.dispatched.map(({ issue, kind, rerouted }) => [issue, kind, rerouted]), [
    [406, "impl", true], [407, "rework", true], [408, "impl", undefined],
  ]);
  assert.match(result.log, /#406 Codex 启动失败（Agent startup blocked: agent-update-prompt）→ 改派 Neon/);
  assert.match(result.log, /#407 Neon 启动失败（Agent startup blocked: agent-update-prompt）→ 改派 DeepSeek/);
  assert.ok(result.workers.filter((w) => ["d2", "r1"].includes(w.dispatchId)).every((w) => w.terminalState === "released"));
  assert.deepEqual(runner.labelChanges, [[408, "s:doing"]]);
  assert.equal((await runner.tick()).starts.length, 3, "下一轮不会重试已有新 worker 的旧 Dispatch");
});

test("route-06：worker-start 当场失败便原地改派，三个通道均启动失败则本轮退回 ready 并告警", { skip: posixOnly }, async (t) => {
  const runner = await offlineTick(t, {
    issues: [boardIssue(406, "ready", "bin/orca-flow.mjs"), boardIssue(407, "ready", "README.md")],
    fail: { 406: ["codex", "antigravity", "opencode"] }, deepSeek: ["volc"],
  });
  const { starts, log, code, report } = await runner.tick();
  assert.deepEqual(starts.map(({ issue, agent, retryOf, worktree }) => [issue, agent, retryOf, worktree]), [
    [406, "codex", null, "new-child"],
    [406, "antigravity", "start-1", "id:repo::/wt/issue-406"],
    [406, "opencode", "start-2", "id:repo::/wt/issue-406"],
    [407, "codex", null, "new-child"],
  ]);
  assert.deepEqual(runner.labelChanges, [[406, "s:doing"], [407, "s:doing"], [406, "s:ready"]]);
  assert.equal(code, 10);
  assert.deepEqual(report.needsCoordinator.map(({ issue }) => issue), [406]);
  assert.match(log, /⚠ 需要协调器：没有可用的非 Claude 通道.*#406：DeepSeek 启动失败（Agent startup blocked: agent-update-prompt），退回 s:ready/);
});

test("ACC-harness-route-09：派工或改派无候选，保持验收队列并恢复实现与返工队列", { skip: posixOnly }, async (t) => {
  const limit = ["Individual quota reached. Resets in 1h"];
  const issue = (number, state, label) => {
    const row = boardIssue(number, state, `bin/fixture-${number}.sh`);
    if (label) row.labels.push({ name: label });
    return row;
  };
  const pull = (number) => ({ number: number + 100, body: `Closes #${number}`, head: { sha: testHead, ref: `issue-${number}` } });
  const runner = await offlineTick(t, {
    issues: [issue(561, "doing"), issue(562, "doing"), issue(563, "ready", "model:sonnet"),
      issue(564, "changes", "model:opus"), issue(565, "review")],
    pulls: [564, 565].map(pull), comments: { 665: [] },
    prViews: { 665: { headRefName: "issue-565", comments: [] } },
    acceptMax: 1,
    tasks: [
      { ...task("impl", "vk#561 实现"), spec: "原任务书" },
      { ...task("rework", "vk#562 返工 r1"), spec: "原返工任务书" },
    ],
    workers: [neonWorker("codex-quota", "impl", 561, [LIMIT], "codex"),
      neonWorker("neon-quota", "rework", 562, limit)],
  });
  const result = await runner.tick();
  assert.equal(result.code, 10);
  assert.deepEqual(result.stops, ["codex-quota", "neon-quota"]);
  assert.deepEqual(result.starts, []);
  assert.deepEqual(result.report.needsCoordinator.map(({ issue }) => issue).sort(), [561, 562, 563, 564, 565]);
  assert.match(result.log, /⚠ 需要协调器：没有可用的非 Claude 通道.*该 label 已停用（model:sonnet）.*#563/);
  assert.match(result.log, /⚠ 需要协调器：没有可用的非 Claude 通道.*该 label 已停用（model:opus）.*#564/);
  assert.deepEqual(runner.labelChanges.slice(-4), [[561, "s:ready"], [562, "s:changes"], [564, "s:changes"], [563, "s:ready"]]);
});

test("ACC-harness-route-09：旧 Claude 标签可正常派工，验收启动失败按独立模型原地改派", { skip: posixOnly }, async (t) => {
  const review = boardIssue(566, "review");
  const ready = boardIssue(567, "ready", "bin/orca-flow.mjs");
  ready.labels.push({ name: "model:opus" });
  const runner = await offlineTick(t, {
    issues: [review, ready], pulls: [{ number: 666, body: "Closes #566", head: { sha: testHead, ref: "issue-566" } }],
    prViews: { 666: { headRefName: "issue-566", comments: [] } }, comments: { 666: [] },
    tasks: [task("impl", "vk#566 实现", "completed")],
    workers: [completedBuild("impl", "codex", "gpt-6.2-sol")],
    fail: { 566: ["opencode"] }, acceptMax: 1, deepSeek: ["volc"],
  });
  const { starts, tasks, log } = await runner.tick();
  assert.deepEqual(starts.map(({ issue, agent, retryOf, worktree, baseBranch, from }) => [issue, agent, retryOf, worktree, baseBranch, from]), [
    [566, "opencode", null, "new-child", "origin/main", "term_coordinator"],
    [566, "antigravity", "start-1", "id:repo::/wt/issue-566", null, "term_coordinator"],
    [567, "codex", null, "new-child", "origin/main", "term_coordinator"],
  ]);
  assert.equal(starts[0].taskId, starts[1].taskId);
  assert.match(tasks.find(({ id }) => id === starts[1].taskId).spec, new RegExp(testHead));
  assert.match(log, /实现 #567.*该 label 已停用（model:opus）/);
});

test("route-06：已结算且无 PR、无 worker_done 的 doing 工单每轮只报一次", { skip: posixOnly }, async (t) => {
  const frozen = boardIssue(409, "doing");
  frozen.labels.push({ name: "hold:human" });
  const runner = await offlineTick(t, {
    issues: [boardIssue(406, "doing"), boardIssue(407, "doing"), boardIssue(408, "doing"), frozen],
    pulls: [
      { number: 500, body: "Closes #407", head: { sha: testHead, ref: "issue-407" } },
      { number: 501, head: { sha: testHead, ref: "issue-409" } },
    ],
    tasks: [task("orphan", "vk#406 实现", "completed"), task("running", "vk#408 实现")],
    workers: [worker("closed", "orphan", { dispatchStatus: "completed", terminalState: "released" }), worker("live", "running")],
  });
  for (let rounds = 1; rounds <= 2; rounds++) {
    const { code, log, report, starts } = await runner.tick();
    assert.equal(code, 10);
    assert.deepEqual(report.needsCoordinator.map(({ body }) => body), ["#406 在 s:doing 但没人在做"]);
    assert.equal(log.match(/⚠ 需要协调器：#406 在 s:doing 但没人在做/g).length, rounds);
    assert.deepEqual(starts, []);
  }
  assert.deepEqual(runner.labelChanges, []);
});

test("不合并的原因并进同一行写进流程日志（ACC-harness-orca-16）", () => {
  const out = "✓ 合并 #1（PR #2 → abc1234）\n✗ 不合并 #395：\n    - CI 还没跑完：test\n    - verdict 的 head_sha 与 PR head 不一致\n↩ #7 已打回 s:changes\n· 无关的行";
  assert.deepEqual(transcribeAgentctl(out), [
    "✓ 合并 #1（PR #2 → abc1234）",
    "✗ 不合并 #395：CI 还没跑完：test；verdict 的 head_sha 与 PR head 不一致",
    "↩ #7 已打回 s:changes",
  ]);
  assert.deepEqual(transcribeAgentctl("✗ 不合并 #9："), ["✗ 不合并 #9："]);
  assert.deepEqual(transcribeAgentctl(""), []);
});

test("通用约束只禁改已有的 API、schema、命令，口径要的新增可以加（ACC-harness-orca-17）", () => {
  const src = readFileSync(new URL("../../../bin/orca-flow.mjs", import.meta.url), "utf8");
  const line = src.split("\n").find((l) => l.startsWith("const commonConstraints"));
  assert.ok(line.includes("不改已有的 API 形状、数据库 schema 和 commands.mjs 里已有的命令定义"));
  assert.ok(line.includes("口径要求新增的命令、字段、表，可以向后兼容地加"));
  assert.ok(!line.includes("不改 api 形状"));
});

test("实现 / 返工 worker 还在跑的单不派验收（ACC-harness-orca-18）", () => {
  const state = {
    tasks: [
      { id: "t1", task_title: taskTitle("impl", 398) },
      { id: "t2", task_title: taskTitle("rework", 401, "r1") },
      { id: "t3", task_title: taskTitle("accept", 402, "abc1234") },
      { id: "t4", task_title: taskTitle("impl", 403) },
    ],
    workers: [
      { dispatchId: "d1", taskId: "t1", dispatchStatus: "dispatched", projection: { liveness: { verdict: "live" } } },
      { dispatchId: "d2", taskId: "t2", dispatchStatus: "dispatched", projection: { liveness: { verdict: "live" } } },
      { dispatchId: "d3", taskId: "t3", dispatchStatus: "dispatched", projection: { liveness: { verdict: "live" } } },
      { dispatchId: "d4", taskId: "t4", dispatchStatus: "completed", projection: { liveness: { verdict: "live" } } },
    ],
  };
  assert.deepEqual([...buildingIssues(state)].sort(), [398, 401]);
  const src = readFileSync(new URL("../../../bin/orca-flow.mjs", import.meta.url), "utf8");
  assert.match(src, /buildingIssues\(state\)\.has\(q\.number\)/);
});

test("ACC-harness-orca-19：识别需要停止的 dispatch", () => {
  assert.equal(orphanDispatch({ state: "outcome_unknown", stage: "turn_start_unobserved", dispatchId: "ctx_701ce25b6ed7" }), "ctx_701ce25b6ed7");
  assert.equal(orphanDispatch({ status: "failed" }), null);
  assert.equal(orphanDispatch(undefined), null);
  assert.equal(orphanDispatch({ dispatchId: "dry-run" }), null);
});

test("ACC-harness-orca-24：新建 worktree 只建一次，非零退出的结果不明在原处重试", { skip: posixOnly }, async (t) => {
  const runner = await offlineTick(t, {
    issues: [boardIssue(1280, "ready", "bin/orca-flow.mjs")],
    stopModes: { "start-1": "poll" }, unknownStarts: { 1280: ["nonzero"] },
  });
  const { starts, stops, shows, tasks, report, log } = await runner.tick();
  assert.deepEqual(stops, ["start-1"]);
  assert.deepEqual(shows, ["start-1", "start-1"]);
  assert.deepEqual(starts.map(({ taskId, agent, model, worktree, setup, retryOf, retryFlags }) =>
    [taskId, agent, model, worktree, setup, retryOf, retryFlags]), [
    ["new-task-0", "codex", "gpt-6.2-sol", "new-child", "run", null, 0],
    ["new-task-0", "codex", "gpt-6.2-sol", "id:repo::/wt/issue-1280", null, "start-1", 1],
  ]);
  assert.equal(tasks.length, 1);
  assert.deepEqual(report.dispatched, [{ issue: 1280, kind: "impl", dispatchId: "start-2" }]);
  assert.deepEqual(runner.labelChanges, [[1280, "s:doing"]]);
  assert.match(log, /原地重试 dispatch start-1 → start-2/);
});

test("ACC-harness-orca-24：重试也失败就停止第二个 dispatch 并退回", { skip: posixOnly }, async (t) => {
  for (const [stage, error] of [["nonzero", /未观察到启动/], ["readiness", /Agent startup blocked/]]) {
    await t.test(stage, async (t) => {
      const runner = await offlineTick(t, {
        issues: [boardIssue(1280, "ready", "bin/orca-flow.mjs")],
        unknownStarts: { 1280: ["state", stage] },
      });
      const { starts, stops, shows, report } = await runner.tick({ expectError: error });
      assert.equal(starts.length, 2);
      assert.deepEqual(stops, ["start-1", "start-2"]);
      assert.deepEqual(shows, stops);
      assert.deepEqual(report.dispatched, []);
      assert.deepEqual(runner.labelChanges, [[1280, "s:doing"], [1280, "s:ready"]]);
    });
  }
});

test("ACC-harness-orca-24：额度改派重试失败，确认停止后才将实现退回队列", { skip: posixOnly }, async (t) => {
  for (const confirmed of [true, false]) {
    await t.test(confirmed ? "已停止" : "停止未确认", async (t) => {
      const runner = await offlineTick(t, {
        issues: [boardIssue(1280, "doing", "bin/orca-flow.mjs")],
        tasks: [{ ...task("impl", "vk#1280 实现"), spec: "原实现任务书" }],
        workers: [neonWorker("exhausted", "impl", 1280, [LIMIT], "codex")],
        unknownStarts: { 1280: ["state", "state"] },
        stopModes: confirmed ? {} : { "start-2": "exit" },
      });
      const { starts, stops, shows, report } = await runner.tick(confirmed ? { expectError: /turn_start_unobserved/ } : {});
      assert.deepEqual(starts.map(({ dispatchId, retryOf }) => [dispatchId, retryOf]), [
        ["start-1", null], ["start-2", "start-1"],
      ]);
      assert.deepEqual(stops, ["exhausted", "start-1", "start-2"]);
      assert.deepEqual(shows, confirmed ? ["start-1", "start-2"] : ["start-1"]);
      assert.deepEqual(report.dispatched, []);
      assert.deepEqual(runner.labelChanges, confirmed ? [[1280, "s:ready"]] : []);
      assert.equal(report.needsCoordinator.length, 1);
    });
  }
});

test("ACC-harness-orca-24：已有 retry-of 时换成刚停的 dispatch，保留工作区文件和提交", { skip: posixOnly }, async (t) => {
  const cwd = mkdtempSync(join(testState, "orca-retry-wt-"));
  execFileSync("git", ["init", "--quiet"], { cwd });
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "--quiet", "--allow-empty", "-m", "worker progress"], { cwd });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
  const file = join(cwd, "worker-progress");
  writeFileSync(file, "in progress");
  const worktreeId = `repo::${cwd}`;
  const runner = await offlineTick(t, {
    issues: [boardIssue(1280, "doing", "bin/orca-flow.mjs")],
    tasks: [task("impl", "vk#1280 实现", "failed")],
    workers: [{ ...startupAttempt("prior", "impl", 1280, "codex"), resource: { worktreeId } }],
    unknownStarts: { 1280: ["state"] },
  });
  const { starts, stops, report } = await runner.tick();
  assert.deepEqual(starts.map(({ worktree, agent, model, taskId, retryOf, retryFlags }) =>
    [worktree, agent, model, taskId, retryOf, retryFlags]), [
    [`id:${worktreeId}`, "antigravity", "gemini-4-neon-high", "impl", "prior", 1],
    [`id:${worktreeId}`, "antigravity", "gemini-4-neon-high", "impl", "start-1", 1],
  ]);
  assert.deepEqual(stops, ["start-1"]);
  assert.equal(report.dispatched[0].dispatchId, "start-2");
  assert.equal(readFileSync(file, "utf8"), "in progress");
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }), head);
});

test("ACC-harness-orca-24：启动回执没有新 worktree id，只确认停止后退回", { skip: posixOnly }, async (t) => {
  const runner = await offlineTick(t, {
    issues: [boardIssue(1280, "ready", "bin/orca-flow.mjs")],
    unknownStarts: { 1280: ["no-worktree"] },
  });
  const { starts, stops, report } = await runner.tick({ expectError: /turn_start_unobserved/ });
  assert.equal(starts.length, 1);
  assert.deepEqual(stops, ["start-1"]);
  assert.deepEqual(report.dispatched, []);
  assert.deepEqual(runner.labelChanges, [[1280, "s:doing"], [1280, "s:ready"]]);
});

test("ACC-harness-orca-25：验收任务被标 blocked 仍跨轮阻止，确认停止后恢复队列", { skip: posixOnly }, async (t) => {
  const runner = await offlineTick(t, {
    issues: [boardIssue(1280, "review")],
    pulls: [{ number: 1316, body: "Closes #1280", head: { ref: "issue-1280", sha: testHead } }],
    prViews: { 1316: { headRefName: "issue-1280", comments: [] } }, comments: { 1316: [] },
    stopModes: { "start-1": "exit" }, unknownStarts: { 1280: ["nonzero"] }, acceptMax: 1,
  });
  for (const reason of [/worker-stop 失败/, /worker-show 状态为 failed/]) {
    const { starts, stops, tasks, report, code } = await runner.tick();
    assert.equal(code, 10);
    assert.equal(starts.length, 1);
    assert.equal(tasks[0].status, "blocked");
    assert.deepEqual(stops, ["start-1"]);
    assert.deepEqual(report.dispatched, []);
    assert.equal(report.needsCoordinator.length, 1);
    const { body } = report.needsCoordinator[0];
    assert.match(body, /#1280 task new-task-0 dispatch start-1 worktree repo::\/wt\/issue-1280/);
    assert.match(body, reason);
  }
  runner.updateOrca((state) => { state.workers[0].dispatchStatus = "stopped"; });
  const { starts, report } = await runner.tick();
  assert.equal(starts.length, 2);
  assert.equal(report.dispatched[0].dispatchId, "start-2");
  assert.deepEqual(report.needsCoordinator, []);
});

test("ACC-harness-orca-25：复用终端时仅在停止确认后改派，改派再次结果不明时停止", { skip: posixOnly }, async (t) => {
  for (const stopMode of ["missing", "wrong-id", "show-error", "confirmed"]) {
    await t.test(stopMode, async (t) => {
      const confirmed = stopMode === "confirmed";
      const worktreeId = "repo::/wt/issue-1280";
      const issue = boardIssue(1280, "changes", "bin/orca-flow.mjs");
      issue.labels.push({ name: "model:codex" });
      const runner = await offlineTick(t, {
        issues: [issue],
        pulls: [{ number: 1316, body: "Closes #1280", head: { ref: "issue-1280", sha: testHead } }],
        tasks: [task("impl", "vk#1280 实现", "completed")],
        workers: [completedBuild("impl", "codex", "gpt-6.2-sol")],
        worktrees: [{ id: worktreeId, linkedIssue: 1280, repoId: "repo" }],
        stopModes: { "start-1": stopMode }, unknownStarts: { 1280: ["state", "state"] },
      });
      const { starts, stops, report } = await runner.tick(confirmed ? { expectError: /turn_start_unobserved/ } : {});
      assert.ok(starts[0].terminal, JSON.stringify(starts));
      assert.deepEqual(stops, confirmed ? ["start-1", "start-2"] : ["start-1"]);
      assert.deepEqual(report.dispatched, []);
      if (confirmed) {
        assert.equal(starts.length, 2);
        assert.deepEqual([starts[1].terminal, starts[1].retryOf], [null, "start-1"]);
        assert.deepEqual(runner.labelChanges, [[1280, "s:doing"], [1280, "s:changes"]]);
      } else {
        assert.equal(starts.length, 1);
        assert.deepEqual(runner.labelChanges, [[1280, "s:doing"]]);
        assert.equal(report.needsCoordinator.length, 1);
      }
    });
  }
});

test("ACC-harness-orca-25：已有完成回执或当前 head 判定时交协调器核对", { skip: posixOnly }, async (t) => {
  for (const result of ["worker_done", "当前 head 判定后到达旧 head 判定", "当前 head 判定已作废"]) {
    await t.test(result, async (t) => {
      const completed = result === "worker_done";
      const voided = result === "当前 head 判定已作废";
      const verdict = (id, head, status) => ({
        id, body: `verdict: ${status.toUpperCase()}\nround: 1\nhead_sha: ${head}\nacceptance:\n  - id: ACC-harness-orca-25\n    status: ${status}`,
      });
      const commentsAfterStop = completed ? [] : [verdict(1, testHead, voided ? "fail" : "pass"), verdict(2, "b".repeat(40), "pass")];
      if (voided) commentsAfterStop.push({ id: 3, body: "<!-- agent-verdict-void -->\nvoids: 1" });
      const runner = await offlineTick(t, {
        issues: [boardIssue(1280, "review")],
        pulls: [{ number: 1316, body: "Closes #1280", head: { ref: "issue-1280", sha: testHead } }],
        comments: { 1316: [] },
        prViews: { 1316: {
          headRefName: "issue-1280", comments: [], commentsAfterStop,
        } },
        stopModes: completed ? { "start-1": "completed" } : {}, unknownStarts: { 1280: ["state"] }, acceptMax: 1,
      });
      const { starts, stops, report, tasks } = await runner.tick();
      assert.equal(starts.length, voided ? 2 : 1);
      assert.deepEqual(stops, ["start-1"]);
      assert.equal(report.dispatched.length, voided ? 1 : 0);
      if (voided) assert.deepEqual(report.needsCoordinator, []);
      else assert.match(report.needsCoordinator[0].body, /已有完成回执或当前 head 的验收判定/);
      if (completed) {
        assert.equal(tasks[0].result, "原 worker 的 worker_done");
        assert.equal((await runner.tick()).starts.length, 1);
      }
    });
  }
});
