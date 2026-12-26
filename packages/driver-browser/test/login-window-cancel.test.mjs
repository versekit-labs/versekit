import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const state = mkdtempSync(join(tmpdir(), "vk-window-queue-"));
process.env.HIFABU_HOME = state;
process.env.HIFABU_BROWSER_POOL = "2";
process.env.HIFABU_CDP_PORT = String(35000 + Math.floor(Math.random() * 20000));
process.env.HIFABU_CHROME_BIN = fileURLToPath(new URL("./fixtures/fake-chrome.mjs", import.meta.url));
delete process.env.HIFABU_CHROME_PROFILE;

const driver = await import("../src/index.mjs");

test("ACC-login-open-03 取消排队仅移除自己的位置，已有窗口与其他请求保持原顺序", { timeout: 30_000 }, async (t) => {
  t.after(async () => {
    await driver.closeAllAccounts({ shutdown: true });
    rmSync(state, { recursive: true, force: true });
  });
  const [collect, login] = await Promise.all([
    driver.openAccount({ accountId: "acc_collect", background: true }),
    driver.openAccount({ accountId: "acc_login", loginWindow: true }),
  ]);
  const queue = async (accountId, controller) => {
    const queued = Promise.withResolvers();
    const opening = driver.openAccount({
      accountId, loginWindow: true, signal: controller.signal,
      onOpenStage(stage) { if (stage === "queue") queued.resolve(); },
    });
    await queued.promise;
    return { opening };
  };
  const first = await queue("acc_first", new AbortController());
  const controller = new AbortController();
  const canceled = await queue("acc_canceled", controller);
  const last = await queue("acc_last", new AbortController());
  const rejection = assert.rejects(canceled.opening, { message: "已取消" });
  controller.abort(new Error("已取消"));
  await rejection;
  assert.equal(collect.closed, false);
  assert.equal(login.closed, false);

  let lastStarted = false;
  void last.opening.then(() => { lastStarted = true; });
  await driver.closeAccount("acc_collect");
  await first.opening;
  assert.equal(lastStarted, false);
  assert.equal(login.closed, false);
  await driver.closeAccount("acc_first");
  await last.opening;
  assert.equal(login.closed, false);
});
