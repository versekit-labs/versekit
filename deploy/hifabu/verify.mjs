import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const hifabu = "https://hifabu.com";
const callback = hifabu + "/login/google/callback";
const keyPath = "/.well-known/hifabu-machine-key.pem";
const download = hifabu + "/download/";

export async function verifyDeployment(expectedPem, request = fetch) {
  const check = async (url, status, options) => {
    const response = await request(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(10_000) })
      .catch(() => { throw new Error(`无法请求 ${url}。`); });
    if (response.status !== status) throw new Error(`${url} 返回 ${response.status}，预期 ${status}。`);
    return response;
  };
  await check("https://assurelane.ai/", 200);
  await check(hifabu + "/", 200);
  const checkInstaller = async (path) => {
    const url = download + path;
    const response = await check(url, 200, { method: "HEAD" });
    const contentType = response.headers.get("Content-Type");
    if (!/^text\/plain\s*;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*$/i.test(contentType ?? "")) {
      throw new Error(`${url} 的 Content-Type 为 ${contentType ?? "未声明"}，预期 text/plain; charset=utf-8。`);
    }
  };
  await checkInstaller("install.ps1");
  const { version } = await (await check(download + "latest.json", 200)).json();
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version)) {
    throw new Error(`${download}latest.json 的版本无效。`);
  }
  await checkInstaller(version + "/install.ps1");
  const key = await check(hifabu + keyPath, 200);
  if ((await key.text()).trim() !== expectedPem.trim()) {
    throw new Error("hifabu.com 返回的机器公钥与服务器签名私钥不匹配。");
  }
  const login = await check(hifabu + "/login", 200);
  if (!(await login.text()).includes('action="/login/google"')) {
    throw new Error("/login 缺少 Google 登录表单。");
  }
  const google = await check(hifabu + "/login/google", 303, {
    method: "POST",
    headers: { Origin: hifabu },
    body: new URLSearchParams(),
  });
  const location = new URL(google.headers.get("Location") ?? "", hifabu);
  if (location.origin !== "https://accounts.google.com" ||
      location.searchParams.getAll("redirect_uri").length !== 1 ||
      location.searchParams.get("redirect_uri") !== callback) {
    throw new Error("Google 登录跳转的来源或回调地址不符。");
  }

  const checkError = async (path, status, errorCode, options) => {
    const response = await check(hifabu + path, status, options);
    const data = await response.json().catch(() => null);
    if (data?.error_code !== errorCode) {
      throw new Error(`${path} 未返回账号服务的 ${errorCode}。`);
    }
  };
  const post = { method: "POST", headers: { Origin: hifabu, "Content-Type": "application/json" }, body: "{}" };
  await checkError("/api/devices/link/demo/decision", 401, "session_required", post);
  for (const action of ["push", "query"]) await checkError("/api/stats/" + action, 401, "device_inactive", post);
  const feedback = await check(hifabu + "/account/feedback", 303);
  if (new URL(feedback.headers.get("Location") ?? "", hifabu).href !== hifabu + "/login") {
    throw new Error("我的反馈页面未跳转到登录页。");
  }
  await check(hifabu + "/admin/feedback", 403);
  await checkError("/api/feedback", 401, "feedback_login_required");
  await checkError("/api/feedback", 401, "feedback_login_required", post);
  await checkError("/api/feedback/demo/images", 401, "feedback_login_required", {
    method: "POST", headers: { Origin: hifabu, "Content-Type": "image/png" }, body: new Uint8Array(),
  });
  await checkError("/api/admin/feedback", 403, "forbidden");
  for (const path of ["/api/admin/samples/demo", "/api/admin/samples/demo/example"]) {
    const response = await check(hifabu + path, 404);
    if ((await response.text()).includes('"samples_not_found"')) {
      throw new Error(`${path} 已被代理到账号服务。样本管理仅限本机。`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const key = createPrivateKey(readFileSync(process.argv[2]));
    const expected = createPublicKey(key).export({ type: "spki", format: "pem" });
    await verifyDeployment(expected);
    console.log("自检通过：首页、下载、公钥、登录、配对、统计、反馈鉴权及样本管理隔离。");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
