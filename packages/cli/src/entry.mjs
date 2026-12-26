import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * 程序目录里实际可用的 CLI 入口。旧版只有 vk.mjs。
 * 升级和回滚会替换程序目录，所以每次启动前都要重新解析，不能存成常量。
 */
export function cliEntry(appRoot = APP_ROOT) {
  const source = join(appRoot, "packages", "cli", "src");
  const current = join(source, "hifabu.mjs");
  const legacy = join(source, "vk.mjs");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}
