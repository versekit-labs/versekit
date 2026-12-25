// hifabu 的命令行参数解析。从 vk.mjs 抽出来是为了能单测：vk.mjs 一 import 就会执行命令。
//
// #112 的根因就在这里：--phone / --code 不在「带值参数」表里，被解析成布尔 true，
// 后面的手机号/验证码变成了位置参数，val("--phone") 永远是 undefined，命令直接报「要指定 --phone」。
// 带值参数集中在这一张表登记，并由测试覆盖。

export const VALUE_FLAGS = new Set([
  "--to", "--name", "--handle", "--credential", "--title", "--schedule", "--visibility",
  "--range", "--cut", "--publish", "--platform", "--concurrency", "--port", "--actor", "--origin",
  "--group", "--from", "--at",
  // 发布方案（#160）：账号列表带值，漏登记会静默退化成默认全组。
  "--accounts",
  // 账号登录：短信手机号与验证码（ACC-account-08）
  "--phone", "--code",
  // TikTok 官方接口的发布设置（#143）：隐私级别与文案都带值。
  "--privacy", "--caption",
  // 确认时改正文和话题（#175）：都带值。
  "--body", "--tags",
  // --data 只由 relay serve 用作中转目录；制作机命令接受它但使用完整版自己的数据目录。
  "--token", "--data", "--role",
  // 作品数据短表（ACC-data-06b）。
  "--by", "--sort", "--top", "--bottom", "--days",
  "--limit", "--offset",
]);

/** argv（不含 node 与脚本路径）→ { flags, pos }。带值参数缺值时记为 undefined，不吞掉下一个 --flag。 */
export function parseArgv(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      if (VALUE_FLAGS.has(token)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) flags[token] = undefined;
        else flags[token] = argv[++i];
      } else flags[token] = true;
    } else {
      pos.push(token);
    }
  }
  return { flags, pos };
}

/**
 * `hifabu account login <id> …` 的分派：参数 → 要发的命令与载荷。纯函数，便于单测；
 * 不认识的组合返回 null，由调用方报用法。
 */
export function loginCommandOf(accountId, flags) {
  const has = (f) => flags[f] === true;
  const val = (f) => (typeof flags[f] === "string" ? flags[f] : undefined);
  if (has("--cancel")) return { name: "account.login.cancel", args: { accountId } };
  if (has("--status")) return { name: "account.login.status", args: { accountId } };
  if (has("--resend")) return { name: "account.login.resend", args: { accountId } };
  if (has("--open")) return { name: "account.login.open", args: { accountId } };
  if (has("--qr")) return { name: "account.login.qr", args: { accountId } };
  if (val("--code")) return { name: "account.login.verify", args: { accountId, code: val("--code") } };
  if (val("--phone")) return { name: "account.login.start", args: { accountId, phone: val("--phone") } };
  return null;
}
