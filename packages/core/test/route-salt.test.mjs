import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { close, loadRouteSalt, migrate, open, paths } from "../src/index.mjs";

const posixOnly = process.platform === "win32" && "requires POSIX file ownership and permissions";
const fileError = (error) => {
  assert.equal(error.code, "route_unknown");
  assert.match(error.message, /线路指纹盐/);
  assert.equal(error.cause, undefined);
  return true;
};

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "vk-route-salt-"));
  const previous = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  t.after(() => {
    close();
    if (previous === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  migrate();
  return join(paths().state, "route-salt");
}

test("ACC-net-route-13 两个发布进程首次初始化读到同一个私有的 32 字节盐", { skip: posixOnly }, async (t) => {
  const file = setup(t);
  const run = promisify(execFile);
  const core = new URL("../src/index.mjs", import.meta.url).href;
  const child = `import { loadRouteSalt } from ${JSON.stringify(core)}; console.log(loadRouteSalt().toString("hex"));`;
  const results = await Promise.all([1, 2].map(() => run(process.execPath, ["--input-type=module", "--eval", child])));
  assert.equal(results[0].stdout, results[1].stdout);
  const bytes = readFileSync(file);
  assert.equal(bytes.length, 32);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(bytes, loadRouteSalt());
  assert.equal(open().prepare("SELECT count(*) AS n FROM meta WHERE key='network.route_salt_initialized'").get().n, 1);
});

for (const [name, damage] of [
  ["缺失", (file) => rmSync(file)],
  ["32 字节内容变更", (file, original) => writeFileSync(file, original.map((byte) => byte ^ 255))],
  ["长度错误", (file) => writeFileSync(file, "fake-secret")],
  ["其他用户可读", (file) => chmodSync(file, 0o644)],
  ["目录", (file) => { rmSync(file); mkdirSync(file); }],
  ["符号链接", (file, original) => {
    rmSync(file);
    writeFileSync(file + ".elsewhere", original, { mode: 0o600 });
    symlinkSync(file + ".elsewhere", file);
  }],
]) {
  test(`ACC-net-route-13 初始化后盐文件${name}，失败且不重建`, { skip: posixOnly }, (t) => {
    const file = setup(t);
    const original = loadRouteSalt();
    damage(file, original);
    assert.throws(loadRouteSalt, fileError);
    assert.throws(loadRouteSalt, fileError);
  });
}

test("ACC-net-route-13 账本有指纹时，缺盐也不能首次初始化", { skip: posixOnly }, (t) => {
  const file = setup(t);
  open().prepare("INSERT INTO meta(key,value) VALUES (?,?)").run(
    "publish.submission.youtube.old", JSON.stringify({ routeFingerprint: "a".repeat(64) }));
  assert.throws(loadRouteSalt, fileError);
  assert.throws(() => statSync(file), { code: "ENOENT" });
});
