import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { setPageText } from "../../../core/src/egress.mjs";

// 即使走非离线命令，也只访问本机注册替身。出口探测不用真的启动浏览器。
setPageText(async () => "");
const fetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = String(input);
  appendFileSync(join(process.env.FAKE_LARK_DIR, "fetch.log"), url + "\n");
  const registration = process.env.HIFABU_FEISHU_ACCOUNTS_URL;
  if (!registration?.startsWith("http://127.0.0.1:") || url !== registration + "/oauth/v1/app/registration") {
    throw new Error("Only the local registration fixture is allowed");
  }
  return fetch(input, { ...options, redirect: "error" });
};
