import { test } from "node:test";
import assert from "node:assert/strict";
import { readNetworkDoctor } from "../src/doctor.mjs";
import { readSystemProxy } from "../src/system-proxy.mjs";
import { proxyFor as youtubeProxy } from "../../adapter-youtube/src/proxy.mjs";
import { proxyFor as tiktokProxy } from "../../adapter-tiktok-api/src/proxy.mjs";

const official = {
  youtube: { proxyFor: youtubeProxy, targets: () => ["https://api.video.test", "https://auth.video.test"] },
  tiktokApi: { proxyFor: tiktokProxy, targets: () => ["https://api.social.test"] },
};
const configure = (env = {}, options = {}) => readNetworkDoctor({
  official,
  env,
  nodeEnvProxy: false,
  readSystem: () => ({ status: "none" }),
  ...options,
});
const macProxy = (body) => () => readSystemProxy({
  platform: "darwin",
  run: async () => `<dictionary> {\n${body}\n}`,
});
const sensitive = /proxy\.internal|weekend-password|7193|pac-access-token|bad\.internal/;

test("legacy 官方接口按适配器的优先级和 NO_PROXY 判定", async () => {
  const env = {
    HTTPS_PROXY: "https://service:weekend-password@proxy.internal:7193",
    https_proxy: "http://ignored.test:1111",
    HTTP_PROXY: "http://ignored.test:2222",
    ALL_PROXY: "http://fallback.test",
    NO_PROXY: "api.video.test:443",
  };
  const result = await configure(env, { includeAddresses: true });
  assert.equal(result.network.youtube.available, null);
  assert.match(result.network.youtube.reason, /NO_PROXY.*部分/);
  assert.equal(result.addresses.youtube, undefined);
  assert.equal(result.network.tiktokApi.protocol, "HTTPS CONNECT");
  assert.deepEqual(result.addresses.tiktokApi, { host: "proxy.internal", port: 7193 });

  const bypassed = await configure({ ...env, NO_PROXY: ".video.test" });
  assert.equal(bypassed.network.youtube.protocol, "直连");
  assert.match(bypassed.network.youtube.reason, /NO_PROXY/);

  const fallback = await configure({ all_proxy: env.ALL_PROXY }, { includeAddresses: true });
  assert.equal(fallback.network.youtube.protocol, "HTTP CONNECT");
  assert.deepEqual(fallback.addresses.youtube, { host: "fallback.test", port: 80 });
  assert.equal((await configure({ HTTP_PROXY: env.HTTP_PROXY })).network.youtube.protocol, "直连");
});

test("系统代理和国内浏览器排障例外，分别报告 Node 与 biliup", async () => {
  const readSystem = macProxy("HTTPSEnable : 1\nHTTPSProxy : proxy.internal\nHTTPSPort : 7193");
  const result = await configure({}, { readSystem });
  assert.equal(result.network.overseasBrowser.protocol, "HTTP CONNECT");
  assert.equal(result.network.domesticBrowser.protocol, "直连");
  assert.equal(result.network.domesticNode.protocol, "直连");
  assert.equal(result.network.biliup.available, null);
  assert.match(result.network.youtube.reason, /系统启用了代理.*直连/);
  assert.doesNotMatch(JSON.stringify(result), sensitive);

  const exception = await configure({ HIFABU_DOMESTIC_PROXY: "system" }, { readSystem, includeAddresses: true, nodeEnvProxy: true });
  assert.match(exception.network.domesticBrowser.reason, /HIFABU_DOMESTIC_PROXY=system/);
  assert.deepEqual(exception.addresses.domesticBrowser, { host: "proxy.internal", port: 7193 });
  assert.equal(exception.network.youtube.available, null);
  assert.equal(exception.network.domesticNode.available, null);
  assert.equal(exception.network.biliup.available, null);
});

test("无效配置、PAC 和系统读取失败只返回固定原因，系统探测有超时", async () => {
  for (const [env, message] of [
    [{ HTTPS_PROXY: "http://service:weekend-password@bad.internal:71930" }, /无法解析/],
    [{ HTTPS_PROXY: "socks5://proxy.internal:7193" }, /只支持/],
    [{ HTTPS_PROXY: "http://service%ZZ:weekend-password@proxy.internal:7193" }, /无法解析/],
  ]) {
    const result = await configure(env, { includeAddresses: true });
    assert.equal(result.network.youtube.available, false);
    assert.match(result.network.youtube.reason, message);
    assert.deepEqual(result.addresses, {});
    assert.doesNotMatch(JSON.stringify(result), sensitive);
  }
  const pac = await configure({}, {
    includeAddresses: true,
    readSystem: macProxy("ProxyAutoConfigEnable : 1\nProxyAutoConfigURLString : https://proxy.internal/pac-access-token"),
  });
  assert.equal(pac.network.overseasBrowser.protocol, "PAC");
  assert.equal(pac.network.overseasBrowser.available, null);
  assert.deepEqual(pac.addresses, {});
  assert.doesNotMatch(JSON.stringify(pac), sensitive);

  const badRead = await configure({}, {
    readSystem: () => readSystemProxy({
      platform: "darwin",
      run: async () => { throw Object.assign(new Error("weekend-password"), { stderr: "proxy.internal:7193" }); },
    }),
  });
  assert.match(badRead.network.overseasBrowser.reason, /失败/);
  assert.doesNotMatch(JSON.stringify(badRead), sensitive);

  let signal;
  const timeout = await configure({}, {
    readSystem: () => readSystemProxy({
      platform: "darwin",
      timeoutMs: 10,
      run: (_file, _args, options) => {
        signal = options.signal;
        return new Promise(() => {});
      },
    }),
  });
  assert.equal(signal.aborted, true);
  assert.match(timeout.network.overseasBrowser.reason, /超时/);
  assert.equal(timeout.network.youtube.protocol, "直连");
});
