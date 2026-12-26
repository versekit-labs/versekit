import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mockChromeVersion } from "./fixtures/chrome-version.mjs";
import { LOGIN_URL, login, loginStatus } from "../src/login.mjs";

mockChromeVersion();

test("ACC-login-open-02 B站旧登录取消后，迟到的令牌不能覆盖新凭证", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "vk-bili-window-cancel-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const credentialRef = join(state, "bili.json");
  const accountId = "acc_bili_cancel_window";
  const oldExchange = Promise.withResolvers();
  const oldPolling = Promise.withResolvers();
  let polls = 0;
  const token = (name) => Response.json({
    code: 0,
    data: { cookie_info: { cookies: [] }, token_info: { access_token: name, refresh_token: "refresh" } },
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/auth_code")) return Response.json({ code: 0, data: { auth_code: "tv-auth" } });
    if (url.endsWith("/confirm")) return Response.json({ code: 0 });
    assert.ok(url.endsWith("/poll"));
    if (++polls === 1) {
      oldPolling.resolve();
      return oldExchange.promise;
    }
    return token("new-token");
  });
  const tab = () => ({
    url: async () => LOGIN_URL,
    waitFor: async () => {},
    close: t.mock.fn(async () => {}),
    cookies: async () => [{ name: "SESSDATA", value: "session" }, { name: "bili_jct", value: "csrf" }],
  });
  const oldTab = tab();
  const newTab = tab();
  const old = new AbortController();
  await login({ accountId, signal: old.signal, openTab: async () => oldTab });
  const status = loginStatus({ accountId, credentialRef });
  await oldPolling.promise;
  old.abort();
  await login({ accountId, signal: new AbortController().signal, openTab: async () => newTab });
  assert.equal((await loginStatus({ accountId, credentialRef })).state, "ok");

  oldExchange.resolve(token("old-token"));
  assert.equal((await status).state, "pending");
  assert.equal(JSON.parse(readFileSync(credentialRef, "utf8")).token_info.access_token, "new-token");
  assert.equal(oldTab.close.mock.callCount(), 1);
  assert.equal(newTab.close.mock.callCount(), 0);
});
