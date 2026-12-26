// 改时间、改文案和队列领取抢同一条稿（#1242，ACC-edit-race-01 / 02）。
//
// 领取一律由另一个 Node 进程通过真正的 runner.claim() 完成；先后顺序用「事务开始前 / 开始后」的钩子固定，
// 不靠碰运气的循环。只用 fixture，不碰任何真实账号或平台。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-edit-race-"));

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { shownArgs } = await import("./approve-shown.mjs");
const sched = await import("../src/schedule.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");

const PLATFORMS = ["bilibili", "xiaohongshu", "youtube"];
const h = createCoreHandlers({ adapters: PLATFORMS.map((platform) => ({ platform })), log: () => {} });
const db = () => core.open();
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const asset = join(mkdtempSync(join(tmpdir(), "vk-edit-race-assets-")), "v.mp4");
writeFileSync(asset, "fixture");
before(() => core.migrate());

// ------------------------------------------------------------------ 另一个进程

const src = (name) => new URL(`../src/${name}`, import.meta.url).href;
const PEER = `
  const input = JSON.parse(process.env.EDIT_RACE_INPUT);
  const core = await import(input.src.index);
  const store = await import(input.src.store);
  const { createRunner } = await import(input.src.runner);
  const { createCoreHandlers } = await import(input.src.handlers);
  let out;
  try {
    if (input.claim) {
      const { publishId, at } = input.claim;
      const mine = store.getPublish(publishId).account_id;
      const others = core.open().prepare("SELECT id FROM account WHERE id <> ?").all(mine).map(({ id }) => id);
      const run = createRunner({ now: () => at, heldLanes: () => others }).claim();
      const { title, body } = store.resolvePublishCopy(publishId);
      const { state, scheduled_at, visibility } = store.getPublish(publishId);
      out = { claimed: run ? { target: run.target_id, runAfter: run.run_after } : null, title, body, state, scheduledAt: scheduled_at, visibility };
    } else {
      out = { result: await createCoreHandlers({ log: () => {} })[input.command](input.args) };
    }
  } catch (err) {
    out = { error: err.message };
  }
  core.close();
  process.stdout.write(JSON.stringify(out));
`;

function peer(input) {
  const files = Object.fromEntries(["index", "store", "runner", "handlers"].map((name) => [name, src(`${name}.mjs`)]));
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", PEER], {
    encoding: "utf8",
    env: { ...process.env, EDIT_RACE_INPUT: JSON.stringify({ ...input, src: files }) },
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

const claimIn = (publishId, at) => peer({ claim: { publishId, at } });

/** 另一个进程领走这条稿的发布任务；稿件本身仍是 queued。 */
function claimed(publishId, at) {
  const got = claimIn(publishId, at);
  assert.equal(got.error, undefined);
  assert.equal(got.claimed?.target, publishId);
  assert.equal(got.state, "queued", "领取只改任务，稿件仍是 queued");
  return got;
}

/** 在本进程下一次开事务的前一刻 / 后一刻，插进另一个进程的动作。 */
function atNextBegin({ before: pre, after: post }, fn) {
  const conn = db();
  const { exec } = conn;
  let fired = false;
  conn.exec = function (sql) {
    if (fired || !/^BEGIN/.test(sql)) return exec.call(this, sql);
    fired = true;
    pre?.();
    const out = exec.call(this, sql);
    post?.();
    return out;
  };
  try {
    return fn();
  } finally {
    conn.exec = exec;
    assert.ok(fired, "命令没有开事务");
  }
}

// ------------------------------------------------------------------ fixture

let seq = 0;
/** 三个平台各一条、都已确认排队的稿；每个用例用自己的账号组和日期。 */
function fixture({ copy = {}, approve = PLATFORMS } = {}) {
  const n = ++seq;
  const group = store.addGroup({ name: `抢领取组 ${n}` });
  store.useGroup(group.id);
  for (const platform of PLATFORMS) store.addAccount({ platform, handle: `@${platform}${n}`, groupId: group.id });
  const { id: workId } = store.upsertWork({
    title: `作品 ${n}`,
    source: asset,
    cuts: [{ title: "成片", copy: { title: "通用标题", body: "通用正文", tags: ["通用"], ...copy }, versions: [{ language: "zh", asset }] }],
  });
  const cut = () => store.showWork(workId).cuts[0];
  const { created } = h["plan.apply"]({ cutId: cut().id, group: group.id });
  const pub = Object.fromEntries(created.map((c) => [c.platform, c.publishId]));
  assert.deepEqual(Object.keys(pub).sort(), PLATFORMS);
  const at = Math.floor(Date.now() / 1000) * 1000 + (n * 3 + 10) * DAY;
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE work_id = ?").run(at, workId);
  for (const platform of approve) h["publish.approve"](shownArgs({ publishId: pub[platform] }));
  // 公开的 YouTube 稿可能排成立即上传；这里统一成到点执行，先后顺序才由用例决定。
  db().prepare(`UPDATE run SET run_after = ? WHERE kind = 'publish' AND target_id IN (SELECT id FROM publish WHERE work_id = ?)`).run(at, workId);
  return {
    workId, pub, at, cut,
    title: (platform) => store.resolvePublishCopy(pub[platform]).title,
    edit: (args) => h["cut.edit"]({ cutId: cut().id, rev: cut().rev, ...args }),
  };
}

const TABLES = ["publish", "run", "work", "cut", "cut_version", "event"];
const snapshot = () => Object.fromEntries(TABLES.map((t) => [t, db().prepare(`SELECT * FROM ${t} ORDER BY id`).all().map((r) => ({ ...r }))]));

/** 整次拒绝：错误码对、点名平台，稿件、任务、版本和业务事件一行都没变。 */
function rejectsWhole(fn, { code = "publish_started", names }) {
  const was = snapshot();
  assert.throws(fn, (err) => {
    assert.equal(err.code, code, err.message);
    for (const name of names) assert.ok(err.message.includes(name), `要点名 ${name}：${err.message}`);
    return true;
  });
  assert.deepEqual(snapshot(), was);
}

// 三个命令各改一条会影响 YouTube 稿的内容或时间。
const COMMANDS = {
  "schedule.move": {
    code: "E_SCHEDULE_RUNNING",
    run: (f) => sched.moveSchedule({ workId: f.workId, at: f.at + HOUR }),
    check: (f, got) => assert.equal(got.scheduledAt, f.at + HOUR),
    dueAt: (f) => f.at + HOUR,
  },
  "cut.edit": {
    run: (f) => f.edit({ platforms: { [f.pub.youtube]: { title: "改过的标题", at: f.at + HOUR } } }),
    check: (f, got) => {
      assert.equal(got.title, "改过的标题");
      assert.equal(got.scheduledAt, f.at + HOUR);
    },
    dueAt: (f) => f.at + HOUR,
  },
  "publish.edit": {
    run: (f) => h["publish.edit"]({ publishId: f.pub.youtube, title: "改过的标题", visibility: "private", at: f.at + HOUR }),
    check: (f, got) => {
      assert.equal(got.title, "改过的标题");
      assert.equal(got.visibility, "private");
      assert.equal(got.scheduledAt, f.at + HOUR);
    },
    dueAt: (f) => f.at + HOUR,
  },
};

// ------------------------------------------------------------------ ACC-edit-race-01

for (const [name, c] of Object.entries(COMMANDS)) {
  test(`ACC-edit-race-01：${name}，领取先提交 → 整次拒绝并点名平台，什么都不变`, () => {
    const f = fixture();
    claimed(f.pub.youtube, f.at);
    rejectsWhole(() => c.run(f), { code: c.code, names: ["YouTube"] });
  });

  test(`ACC-edit-race-01：${name}，命令已经开始、事务还没开始时被领走 → 同样整次拒绝`, () => {
    const f = fixture();
    let was;
    assert.throws(
      () => atNextBegin({ before: () => { claimed(f.pub.youtube, f.at); was = snapshot(); } }, () => c.run(f)),
      (err) => err.code === (c.code ?? "publish_started") && err.message.includes("YouTube"),
    );
    assert.deepEqual(snapshot(), was);
  });

  test(`ACC-edit-race-01：${name}，修改先提交 → 修改期间领不走，之后按新时间和新内容领取`, () => {
    const f = fixture();
    let during;
    atNextBegin({ after: () => { during = claimIn(f.pub.youtube, f.at); } }, () => c.run(f));
    assert.match(during.error ?? "", /locked/, "写锁从读稿件之前就握着，另一个进程插不进来");

    assert.equal(claimIn(f.pub.youtube, f.at).claimed, null, "到了旧时间也不能领");
    const got = claimed(f.pub.youtube, c.dueAt(f));
    assert.equal(got.claimed.runAfter, c.dueAt(f));
    c.check(f, got);
  });
}

test("ACC-edit-race-01：schedule.move 的 force 不能绕过领取检查；撞车时也先说已被领取", () => {
  const f = fixture();
  // 同一个 YouTube 账号在目标时间附近另有一条，不带 force 会撞车。
  const { account_id: accountId } = store.getPublish(f.pub.youtube);
  const other = store.createWork({ title: "占位作品", assetPath: asset });
  store.createPublish({ timeSource: "user", workId: other.id, accountId, scheduledAt: f.at + HOUR });
  assert.equal(sched.moveSchedule({ workId: f.workId, at: f.at + HOUR }).code, "E_SCHEDULE_CONFLICT", "原有的撞车提示还在");

  claimed(f.pub.youtube, f.at);
  for (const force of [false, true]) {
    rejectsWhole(() => sched.moveSchedule({ workId: f.workId, at: f.at + HOUR, force }), { code: "E_SCHEDULE_RUNNING", names: ["YouTube"] });
  }
});

test("ACC-edit-race-01：几个平台都被领走时逐个点名", () => {
  const f = fixture();
  claimed(f.pub.youtube, f.at);
  claimed(f.pub.bilibili, f.at);
  rejectsWhole(() => sched.moveSchedule({ workId: f.workId, at: f.at + HOUR }), { code: "E_SCHEDULE_RUNNING", names: ["YouTube", "B站"] });
  rejectsWhole(() => f.edit({ generic: { title: "新通用标题" } }), { names: ["YouTube", "B站"] });
});

test("ACC-edit-race-01：publish.edit 在事务里重读稿件，不覆盖另一个进程刚存的内容", () => {
  const f = fixture({ approve: [] });
  const publishId = f.pub.xiaohongshu;
  atNextBegin(
    { before: () => assert.equal(peer({ command: "publish.edit", args: { publishId, body: "别处刚改的正文" } }).error, undefined) },
    () => h["publish.edit"]({ publishId, title: "这里改的标题" }),
  );
  const copy = store.resolvePublishCopy(publishId);
  assert.deepEqual([copy.title, copy.body], ["这里改的标题", "别处刚改的正文"]);
});

test("ACC-edit-race-01：cut.edit 在事务里重读稿件，刚被确认的稿改时间会同步到队列", () => {
  const f = fixture({ approve: [] });
  const publishId = f.pub.xiaohongshu;
  db().prepare("UPDATE publish SET time_source = 'user' WHERE id = ?").run(publishId); // 已经有人定过时间，确认不改成片版本
  const at = f.at + HOUR;
  atNextBegin(
    { before: () => assert.equal(peer({ command: "publish.approve", args: shownArgs({ publishId }) }).error, undefined) },
    () => f.edit({ platforms: { [publishId]: { at } } }),
  );
  assert.equal(store.getPublish(publishId).scheduled_at, at);
  assert.equal(db().prepare("SELECT run_after FROM run WHERE kind = 'publish' AND target_id = ?").get(publishId).run_after, at);
});

test("ACC-edit-race-01：cut.edit 在事务里重读版本，另一个进程刚重新入库 → 按原有版本冲突拒绝，不覆盖", () => {
  const f = fixture({ approve: [] });
  const { version } = db().prepare("SELECT id AS version FROM cut_version WHERE cut_id = ?").get(f.cut().id);
  const cutId = f.cut().id;
  const { rev } = f.cut();
  const { title } = store.getWork(f.workId);
  const ingest = `
    const input = JSON.parse(process.env.EDIT_RACE_INPUT);
    const store = await import(input.store);
    store.upsertWork(input.manifest);
  `;
  assert.throws(() => atNextBegin({
    before: () => {
      const res = spawnSync(process.execPath, ["--input-type=module", "-e", ingest], {
        encoding: "utf8",
        env: { ...process.env, EDIT_RACE_INPUT: JSON.stringify({
          store: src("store.mjs"),
          manifest: { title, source: asset, cuts: [{ title: "成片", copy: { title: "通用标题", body: "重新入库的正文", tags: ["通用"] }, versions: [{ language: "zh", asset }] }] },
        }) },
      });
      assert.equal(res.status, 0, res.stderr);
    },
  }, () => h["cut.edit"]({ cutId, rev, generic: { title: "人改的标题" } })), { code: "E_REV_CONFLICT" });
  const def = JSON.parse(db().prepare("SELECT meta_json FROM cut_version WHERE id = ?").get(version).meta_json).copy.default;
  assert.deepEqual([def.title, def.body], ["通用标题", "重新入库的正文"]);
});

test("ACC-edit-race-01：原有状态和冲突规则不放宽，三个命令的可编辑状态不统一", () => {
  const f = fixture();
  assert.throws(() => h["publish.edit"]({ publishId: f.pub.bilibili, title: "x" }), /不在等确认/, "publish.edit 仍不收已确认的稿");
  assert.throws(() => h["cut.edit"]({ cutId: f.cut().id, rev: f.cut().rev + 1, generic: { title: "x" } }), { code: "E_REV_CONFLICT" });
  db().prepare("UPDATE publish SET state = 'auto_running' WHERE id = ?").run(f.pub.bilibili);
  assert.throws(() => sched.moveSchedule({ workId: f.workId, at: f.at + HOUR }), { code: "E_SCHEDULE_RUNNING" });
  assert.throws(() => f.edit({ platforms: { [f.pub.bilibili]: { title: "x" } } }), /不能改/);
  const waiting = fixture({ approve: [] });
  assert.throws(() => sched.moveSchedule({ workId: waiting.workId, at: waiting.at + HOUR }), { code: "E_SCHEDULE_NOTHING" }, "改期仍只收已确认的稿");
});

// ------------------------------------------------------------------ ACC-edit-race-02

test("ACC-edit-race-02：只改 B站专属标题，YouTube 已被领取 → 照常保存", () => {
  const f = fixture();
  claimed(f.pub.youtube, f.at);
  f.edit({ platforms: { [f.pub.bilibili]: { title: "B站专属标题" } } });
  assert.equal(f.title("bilibili"), "B站专属标题");
  assert.equal(f.title("youtube"), "通用标题");
});

test("ACC-edit-race-02：改通用标题，已被领取的 YouTube 稿继承它 → 整次拒绝", () => {
  const f = fixture();
  claimed(f.pub.youtube, f.at);
  rejectsWhole(() => f.edit({ generic: { title: "新通用标题" } }), { names: ["YouTube"] });
});

test("ACC-edit-race-02：到点被领走、已经不能单独编辑的稿继承通用标题 → 同样整次拒绝", () => {
  const f = fixture();
  claimed(f.pub.bilibili, f.at);
  const { id: cutId, rev } = f.cut();
  const now = f.at + 60e3;
  rejectsWhole(() => store.editCut({ cutId, rev, generic: { title: "新通用标题" }, now }), { names: ["B站"] });
  db().prepare("UPDATE publish SET state = 'auto_running' WHERE id = ?").run(f.pub.bilibili);
  rejectsWhole(() => store.editCut({ cutId, rev, generic: { title: "新通用标题" }, now }), { names: ["B站"] });
});

test("ACC-edit-race-02：已被领取的 YouTube 稿有自己的标题 → 通用标题照常保存；没单独写的正文仍拒绝", () => {
  const f = fixture({ copy: { youtube: { title: "YouTube 专属标题" } } });
  claimed(f.pub.youtube, f.at);
  f.edit({ generic: { title: "新通用标题" } });
  assert.equal(f.title("youtube"), "YouTube 专属标题");
  assert.equal(f.title("bilibili"), "新通用标题");
  rejectsWhole(() => f.edit({ generic: { body: "新通用正文" } }), { names: ["YouTube"] });
});

test("ACC-edit-race-02：批量修改里有一条受影响的稿已被领取 → 全部不保存", () => {
  const f = fixture();
  claimed(f.pub.youtube, f.at);
  rejectsWhole(() => f.edit({ platforms: {
    [f.pub.bilibili]: { title: "B站专属标题" },
    [f.pub.youtube]: { title: "YouTube 专属标题" },
  } }), { names: ["YouTube"] });
  // 同一批里给 YouTube 的值和现在一样，就没有受影响的稿被领取。
  f.edit({ platforms: { [f.pub.bilibili]: { title: "B站专属标题" }, [f.pub.youtube]: { title: "通用标题", at: f.at } } });
  assert.equal(f.title("bilibili"), "B站专属标题");
});

test("ACC-edit-race-02：改期时，已被领取的稿本来就在目标时间 → 不受影响，其他稿照常改", () => {
  const f = fixture();
  const at = f.at + HOUR;
  db().prepare("UPDATE publish SET scheduled_at = ? WHERE id = ?").run(at, f.pub.youtube);
  claimed(f.pub.youtube, f.at);
  assert.equal(sched.moveSchedule({ workId: f.workId, at }).saved, true);
  assert.equal(store.getPublish(f.pub.bilibili).scheduled_at, at);
});
