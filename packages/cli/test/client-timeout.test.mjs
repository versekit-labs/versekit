import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { close, migrate } from "../../core/src/index.mjs";
import { daemonSocketAddress } from "../../core/src/daemon.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url));
const timeScale = 100;

test("ACC-login-status-01: CLI 对登录状态和其他命令使用各自的超时", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-"));
  const originalHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  t.after(() => {
    close();
    if (originalHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  const { socket, state } = migrate();
  const loginResult = { mode: "window", state: "ok", next: "登录成功" };
  const requests = [];
  const daemon = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === "/api/accounts/slow/login/status") {
      setTimeout(() => res.end(JSON.stringify(loginResult)), 35_000 / timeScale);
    }
    if (req.url === "/api/accounts/slow/check") {
      setTimeout(() => res.end(JSON.stringify({ state: "ok" })), 60_000 / timeScale);
    }
  });
  const closeDaemon = () => new Promise((resolve) => {
    daemon.close(resolve);
    daemon.closeAllConnections();
  });
  try {
    daemon.listen(daemonSocketAddress(socket));
    await once(daemon, "listening");
    writeFileSync(join(state, "daemon.json"), JSON.stringify({ socket, pid: process.pid, offline: true }));

    // 先断言真 CLI 配置的等待时间，再缩短底层 HTTP 计时器。请求和超时事件仍走真实 IPC。
    const run = (timeout, ...args) => {
      const preload = `
        import assert from "node:assert/strict";
        import http from "node:http";
        import { syncBuiltinESMExports } from "node:module";
        const request = http.request;
        http.request = (options, callback) => {
          assert.equal(options.timeout, ${timeout});
          return request({ ...options, timeout: options.timeout / ${timeScale} }, callback);
        };
        syncBuiltinESMExports();
      `;
      const url = `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`;
      return exec(process.execPath, ["--import", url, cli, ...args], { timeout: 10_000 });
    };

    await t.test("35 秒后答复仍返回正常登录状态", async () => {
      const { stdout } = await run(90_000, "account", "login", "slow", "--status");
      assert.deepEqual(JSON.parse(stdout), loginResult);
    });

    await t.test("超过 90 秒只提示稍后再查", async () => {
      await assert.rejects(run(90_000, "account", "login", "pending", "--status"), (error) => {
        assert.equal(error.code, 1);
        assert.deepEqual(JSON.parse(error.stdout), {
          ok: false,
          error: { code: "error", message: "登录状态还没查完，稍后再查一次" },
        });
        return true;
      });
    });

    await t.test("其他命令仍按 30 秒超时", async () => {
      await assert.rejects(run(30_000, "today"), (error) => {
        assert.equal(error.code, 1);
        assert.equal(JSON.parse(error.stdout).error.message, "守护进程 30000ms 没有响应");
        return true;
      });
    });

    await t.test("视频号首页等到 60 秒才答复时，账号检查仍能拿到结果", async () => {
      const { stdout } = await run(90_000, "account", "check", "slow");
      assert.deepEqual(JSON.parse(stdout), { state: "ok" });
    });

    await t.test("账号检查超过 90 秒提示稍后再查", async () => {
      await assert.rejects(run(90_000, "account", "check", "pending"), (error) => {
        assert.equal(error.code, 1);
        assert.equal(JSON.parse(error.stdout).error.message, "账号检查还没完成，稍后再查一次");
        return true;
      });
    });

    assert.deepEqual(requests, [
      "POST /api/accounts/slow/login/status",
      "POST /api/accounts/pending/login/status",
      "GET /api/today",
      "POST /api/accounts/slow/check",
      "POST /api/accounts/pending/check",
    ]);
  } finally {
    await closeDaemon();
  }
});
