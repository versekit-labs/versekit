// 制作机按需取作品数据（docs/design/ACCOUNT-DATA-2026-12-05.md §5.5）：只在被问到时取，不在后台轮询。
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildFeedback, feedbackOptions, feedbackTime } from "../../core/src/stats-feedback.mjs";

const freshMs = 3_600_000;
const maxPages = 25;
const messages = {
  device_inactive: "这台电脑的 Hifabu 登录已经失效，请重新登录。",
  device_role_required: "只有制作机能这样取数据，请核对这台电脑登录时选的角色。",
  account_delete_in_progress: "这个 Hifabu 账号正在删除，取不到数据。",
  stats_rate_limited: "取数据太频繁了，过一会儿再试。",
  offline_mode: "离线模式取不到数据，本机也还没有缓存。",
};

export const statsCacheDir = (dataDir) => join(dataDir, "stats");

function readCache(filename) {
  try {
    const data = JSON.parse(readFileSync(filename, "utf8"));
    return Array.isArray(data?.posts) && Array.isArray(data.accounts) && Number.isFinite(data.fetchedAt) ? data : null;
  } catch {
    return null; // 缺了或坏了的缓存重新取就好。
  }
}

function writeCache(filename, data) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    renameSync(temporary, filename);
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function download(access, params, cached) {
  const first = await access.query({ ...params, ...(cached && Number.isSafeInteger(cached.version) && { ifVersion: cached.version }) });
  if (first?.notModified === true && cached) return cached;
  const posts = [];
  let page = first;
  for (let count = 1; ; count++) {
    if (!Array.isArray(page?.posts) || !Array.isArray(page.accounts)) {
      throw Object.assign(new Error("Hifabu 返回的作品数据不完整，请稍后重试。"), { code: "cloud_response_invalid" });
    }
    posts.push(...page.posts);
    if (!page.cursor) return { version: first.version, posts, accounts: first.accounts };
    if (count === maxPages) throw Object.assign(new Error("作品太多，用 --days 缩短范围再取。"), { code: "stats_too_many" });
    page = await access.query({ ...params, cursor: page.cursor });
  }
}

const unreachable = (err) => ["offline_mode", "cloud_unavailable", "stats_rate_limited"].includes(err.code) || err.status >= 500;

async function fetchStats({ dataDir, access, params, now }) {
  const directory = statsCacheDir(dataDir);
  // 每组查询参数各记各的缓存和版本号；登录凭据进键里，换账号不会读到别人的缓存。
  const key = createHash("sha256").update(JSON.stringify([access.identity, params])).digest("hex");
  const filename = join(directory, `${key}.json`);
  const cached = readCache(filename);
  const age = cached ? now - cached.fetchedAt : Infinity;
  if (age >= 0 && age < freshMs) return { ...cached, source: "cache" };
  try {
    const data = { ...await download(access, params, cached), fetchedAt: now };
    // 取数期间退出了登录，就不能把缓存再写回来。
    if (access.current()) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeCache(filename, data);
    }
    return { ...data, source: "service" };
  } catch (err) {
    if (err.code === "account_delete_in_progress") rmSync(directory, { recursive: true, force: true });
    if (cached && unreachable(err)) {
      const why = err.code === "stats_rate_limited" ? "取数据太频繁" : "连不上 Hifabu";
      return { ...cached, source: "cache", notice: `${why}，下面是本机缓存，数据截至 ${feedbackTime(cached.fetchedAt)}。` };
    }
    if (!messages[err.code]) throw err;
    throw Object.assign(new Error(messages[err.code]), { code: err.code, ...(err.code === "device_inactive" && { hint: "hifabu cloud login" }) });
  }
}

export async function makerFeedback({ dataDir, access, args, projectId, deliveries, now = Date.now() }) {
  const options = feedbackOptions(args);
  if (!access) throw Object.assign(new Error("这台电脑还没登录 Hifabu。"), { code: "cloud_login_required", hint: "hifabu cloud login" });
  if (access.role !== "maker") throw Object.assign(new Error(messages.device_role_required), { code: "device_role_required" });
  const include = [...(options.detail ? ["detail"] : []), ...(options.comments ? ["comments"] : [])];
  // 不按 workKeys 取：升级前交过的期本机没有记录，按项目标识在本机筛才不会漏。
  const params = { days: options.days, ...(options.group && { group: options.group }), ...(include.length && { include }) };
  const data = await fetchStats({ dataDir, access, params, now });
  const scoped = !options.group && projectId;
  return {
    asOf: data.fetchedAt, source: data.source, ...(data.notice && { notice: data.notice }),
    ...(scoped && { projectId }),
    ...buildFeedback({ posts: data.posts, accounts: data.accounts, deliveries, projectId, options }),
  };
}
