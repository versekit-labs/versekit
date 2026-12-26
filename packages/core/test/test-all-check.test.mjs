// 全量测试后的残留检查本身要能抓到「躲在独占根目录之外」的残留（ACC-test-cleanup-01 口径 (c)）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { stopTestServices, testServiceProcesses } from "../../../scripts/ci/test-service-processes.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const runner = join(repo, "scripts", "ci", "test-all.mjs");
const fixture = join(repo, "scripts", "ci", "fixtures", "leave-outside-tmp.test.mjs");
const serviceFixture = join(repo, "scripts", "ci", "fixtures", "install-service.test.mjs");
// NODE_TEST_CONTEXT 是外层 node --test 塞进来的；留着的话内层的 --test 会当成「递归」直接跳过。
const { NODE_TEST_CONTEXT: _skip, ...baseEnv } = process.env;
// 扫描目录换成本测试自己的沙盒：不在真 /tmp 里留 vk* 目录，别的并发全量测试撞不见。
const sandbox = mkdtempSync(join(tmpdir(), "chk-"));
const run = (leave, command = process.execPath, args = [runner]) =>
  spawnSync(command, [...args, "--test-reporter=tap"], {
    cwd: repo,
    encoding: "utf8",
    env: { ...baseEnv, HIFABU_TEST_ALL_FILES: fixture, HIFABU_TEST_ALL_SCAN: sandbox, HIFABU_LEAVE_DIR: leave },
  });

test("扫描目录下留 vk* 目录：残留检查列出来、退出码非 0、并清掉", () => {
  const leave = join(sandbox, `vk-leave-${process.pid}`);
  const r = run(leave);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /测试残留检查失败/);
  assert.ok(r.stderr.includes(`临时目录 ${leave}`) || r.stderr.includes(leave.replace(/^\/var\//, "/private/var/")), r.stderr);
  assert.ok(!existsSync(leave), "检查失败的同时把残留收掉");
});

test("没有残留：检查通过、退出码 0", () => {
  const r = run(join(sandbox, "not-a-vk-dir"));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /测试残留检查：通过/);
});

test("ACC-brand-05 npm test 支持文件筛选变量", () => {
  const leave = join(sandbox, "not-a-vk-dir");
  const npm = process.env.npm_execpath;
  const r = process.platform === "win32"
    ? (npm ? run(leave, process.execPath, [npm, "test", "--"]) : run(leave, "cmd.exe", ["/d", "/c", "npm", "test", "--"]))
    : run(leave, "npm", ["test", "--"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^# tests 1$/m);
});

for (const [mode, entry] of [["leak", "hifabu.mjs"], ["leak", "vk.mjs"], ["timeout", "hifabu.mjs"], ["timeout", "vk.mjs"]]) {
  test(`ACC-testenv-04 ${entry}：${mode === "leak" ? "遗留服务即使 HOME 已删也会报出" : "安装器超时后清理临时 HOME 与后台服务"}`, (t) => {
    const pidFile = join(sandbox, `${mode}-${entry}.pid`);
    const home = mode === "leak" ? join(sandbox, "vk-service-leak") : "";
    const r = spawnSync(process.execPath, [runner, "--test-reporter=tap"], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...baseEnv,
        HIFABU_TEST_ALL_FILES: serviceFixture,
        HIFABU_TEST_ALL_SCAN: sandbox,
        HIFABU_LEAVE_DIR: home,
        HIFABU_FIXTURE_PIDFILE: pidFile,
        HIFABU_FIXTURE_ENTRY: entry,
      },
    });
    const { pid, home: serviceHome } = JSON.parse(readFileSync(pidFile, "utf8"));
    t.after(() => stopTestServices([serviceHome]));
    assert.equal(r.status, 1, r.stdout + r.stderr);
    if (mode === "leak") {
      assert.match(r.stderr, /测试残留检查失败/);
      assert.ok(r.stderr.includes(`${entry} serve 进程 pid ${pid}（HOME=${home}）`), r.stderr);
    } else {
      assert.match(r.stdout, /testTimeoutFailure/);
      assert.match(r.stdout, /测试残留检查：通过.*Hifabu 服务 0/);
    }
    assert.ok(!existsSync(serviceHome));
    assert.deepEqual(testServiceProcesses([serviceHome]), []);
  });
}

test("收尾", () => rmSync(sandbox, { recursive: true, force: true }));
