// 「作品表现怎么样」的短表（docs/design/ACCOUNT-DATA-2026-12-05.md §5.6、§5.7）。
// 完整版读本机库、制作机读 stats.query，两端把记录整成同一个形状后都走这里：聚合、排序、百分位和排版只写一遍。
// 记录形状同 stats.push：posts[] 和 accounts[]。没有的指标省略，不补 0。

const BY = ["platform", "language", "format"];
const SORTS = ["fans_delta", "play", "fav_rate", "share_rate", "exit_2s_rate"];
const PLATFORM_NAMES = { bilibili: "B 站", douyin: "抖音", shipinhao: "视频号", tiktok: "TikTok", "tiktok-api": "TikTok", xiaohongshu: "小红书", youtube: "YouTube" };
const LANGUAGE_NAMES = { zh: "中文", "zh-CN": "中文", en: "英文", "en-US": "英文" };
const STATE_NAMES = { auth_expired: "登录过期", paused: "暂停中" };
const SUMMED = ["play", "like", "comment", "fav", "share", "fans_delta"];

const invalid = (message) => Object.assign(new Error(message), { code: "invalid_args" });
const platformName = (platform) => PLATFORM_NAMES[platform] ?? platform;
const round = (value) => Math.round(value * 10_000) / 10_000;

export function feedbackOptions({ by, sort, top, bottom, days = 90, group, platform, detail = false, comments = false }) {
  if (by !== undefined && !BY.includes(by)) throw invalid(`--by 只能是 ${BY.join("、")}。`);
  if (sort !== undefined && !SORTS.includes(sort)) throw invalid(`--sort 只能是 ${SORTS.join("、")}。`);
  for (const [flag, value] of [["--top", top], ["--bottom", bottom]]) {
    if (value !== undefined && !(Number.isInteger(value) && value > 0)) throw invalid(`${flag} 要是正整数。`);
  }
  if (!Number.isInteger(days) || days < 1 || days > 400) throw invalid("--days 要在 1 到 400 之间。");
  const ranked = sort !== undefined || top !== undefined || bottom !== undefined;
  return { by, sort: ranked ? sort ?? "fans_delta" : undefined, top, bottom, days, group, platform, detail, comments };
}

const total = (posts, key) => {
  const values = posts.map((post) => post.metrics?.[key]).filter(Number.isFinite);
  return values.length ? values.reduce((sum, value) => sum + value, 0) : undefined;
};

// 比率只在两个数都有的平台稿上算，免得缺收藏数的平台把分母撑大。
function ratio(posts, key) {
  const both = posts.filter(({ metrics }) => Number.isFinite(metrics?.[key]) && metrics.play > 0);
  const play = total(both, "play");
  return play > 0 ? round(total(both, key) / play) : undefined;
}

function weighted(posts, key) {
  const having = posts.filter(({ metrics }) => Number.isFinite(metrics?.[key]));
  if (!having.length) return undefined;
  const weights = having.every(({ metrics }) => metrics.play > 0) ? having.map(({ metrics }) => metrics.play) : having.map(() => 1);
  return round(having.reduce((sum, { metrics }, i) => sum + metrics[key] * weights[i], 0) / weights.reduce((a, b) => a + b));
}

function summarise(posts) {
  const published = posts.map(({ publishedAt }) => publishedAt).filter(Number.isFinite);
  const best = posts.filter(({ multiple }) => Number.isFinite(multiple)).sort((a, b) => b.multiple - a.multiple)[0];
  return {
    publishedAt: published.length ? Math.min(...published) : undefined,
    ...Object.fromEntries(SUMMED.map((key) => [key, total(posts, key)])),
    fav_rate: ratio(posts, "fav"),
    share_rate: ratio(posts, "share"),
    exit_2s_rate: weighted(posts, "exit_2s_rate"),
    ...(best && { multiple: best.multiple, multiplePlatform: best.platform }),
  };
}

// 百分位读的时候算：本次查询结果里同一个账号的作品，按播放排。
function withPercentiles(posts) {
  const plays = new Map();
  for (const { accountKey, metrics } of posts) {
    if (!Number.isFinite(metrics?.play)) continue;
    if (!plays.has(accountKey)) plays.set(accountKey, []);
    plays.get(accountKey).push(metrics.play);
  }
  return posts.map((post) => {
    const all = plays.get(post.accountKey);
    if (!Number.isFinite(post.metrics?.play) || all.length < 2) return post;
    return { ...post, playPercentile: Math.round(100 * all.filter((play) => play <= post.metrics.play).length / all.length) };
  });
}

const titleKey = (title) => String(title ?? "").replace(/#[^\s#]+/gu, "").replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();

function titleIndex(deliveries) {
  const index = new Map();
  for (const [workKey, entry] of Object.entries(deliveries)) {
    for (const title of [entry.title, ...(entry.titles ?? [])]) {
      const key = titleKey(title);
      if (!key) continue;
      if (!index.has(key)) index.set(key, new Set());
      index.get(key).add(workKey);
    }
  }
  return (title) => {
    const found = index.get(titleKey(title));
    return found?.size === 1 ? [...found][0] : undefined;
  };
}

function orientation(cut) {
  if (/竖|9\s*[x:×]\s*16|vertical|portrait/i.test(cut ?? "")) return "竖屏";
  if (/横|16\s*[x:×]\s*9|horizontal|landscape/i.test(cut ?? "")) return "横屏";
  return cut || "没有区分";
}

const dimension = {
  platform: (post) => platformName(post.platform),
  language: (post) => LANGUAGE_NAMES[post.delivery?.language] ?? post.delivery?.language ?? "没有区分",
  format: (post) => orientation(post.delivery?.cut),
};

const grouped = (items, keyOf) => {
  const out = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(item);
  }
  return out;
};

/**
 * `deliveries` 是本机记的 workKey → { projectId, episode, title, titles }。给了 `projectId` 又没指定账号组时，
 * 只留这个项目的期；指定账号组时全部保留，对不上期的历史作品按单条列。
 */
export function buildFeedback({ posts, accounts, deliveries = {}, projectId, options }) {
  const match = titleIndex(deliveries);
  const placed = withPercentiles(posts)
    .map((post) => {
      const own = post.delivery?.workKey;
      const byTitle = own ? undefined : match(post.title);
      return { post: byTitle ? { ...post, matchedByTitle: true } : post, workKey: own ?? byTitle };
    })
    .filter(({ post }) => !options.platform || post.platform === options.platform || platformName(post.platform) === options.platform)
    .filter(({ workKey }) => options.group || !projectId || workKey?.startsWith(`${projectId}/`) || deliveries[workKey]?.projectId === projectId);
  let episodes = [...grouped(placed, ({ post, workKey }) => workKey ?? `${post.platform}/${post.externalId}`)].map(([key, entries]) => {
    const own = entries.map(({ post }) => post);
    const { workKey } = entries[0];
    const known = workKey ? deliveries[workKey] : undefined;
    return {
      key, workKey, ...(workKey && { episode: known?.episode ?? workKey.slice(workKey.indexOf("/") + 1) }),
      title: known?.title ?? own.find(({ title }) => title)?.title ?? key,
      ...summarise(own),
      ...(options.by && {
        breakdown: [...grouped(own, dimension[options.by])].map(([label, part]) => ({ label, ...summarise(part), posts: part.map(({ externalId }) => externalId) })),
      }),
      posts: own,
    };
  }).sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));

  let ranking;
  if (options.sort) {
    const having = episodes.filter((row) => row[options.sort] !== undefined).sort((a, b) => b[options.sort] - a[options.sort]);
    const unranked = episodes.length - having.length;
    const keys = (rows) => rows.map(({ key }) => key);
    const { top, bottom } = options;
    ranking = {
      sort: options.sort, unranked,
      ...(top && { top: keys(having.slice(0, top)) }),
      ...(bottom && { bottom: keys(having.slice(-bottom).reverse()) }),
    };
    if (top || bottom) {
      const chosen = new Set([...(ranking.top ?? []), ...(ranking.bottom ?? [])]);
      episodes = having.filter(({ key }) => chosen.has(key));
    } else episodes = [...having, ...episodes.filter((row) => row[options.sort] === undefined)];
  }
  return {
    options, ...(ranking && { ranking }), episodes,
    accounts: accounts.filter(({ platform }) => !options.platform || platform === options.platform || platformName(platform) === options.platform),
  };
}

const pad = (n) => String(n).padStart(2, "0");
const date = (ms) => {
  if (!Number.isFinite(ms)) return "—";
  const at = new Date(ms);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
};
export const feedbackTime = (ms) => Number.isFinite(ms) ? `${date(ms)} ${pad(new Date(ms).getHours())}:${pad(new Date(ms).getMinutes())}` : "—";
const amount = (value) => value === undefined ? "—" : String(Math.round(value * 100) / 100);
const percent = (value) => Number.isFinite(value) ? `${Math.round(value * 1000) / 10}%` : "—";
// 标题和评论是别人写的文字：压成一行，不让它改变表的结构。
const cell = (value) => String(value ?? "").replace(/[\s|]+/g, " ").trim();

const stoppedNote = (account) => account.state === "ok" ? ""
  : `数据停在 ${feedbackTime(account.lastCollectedAt)}（${STATE_NAMES[account.state] ?? account.state}）`;

function accountLabel(account, accounts) {
  const same = accounts.filter(({ platform }) => platform === account.platform).length > 1;
  return `${platformName(account.platform)}${same && account.groupName ? `（${cell(account.groupName)}）` : ""}`;
}

function rowNotes(posts, accounts) {
  const keys = new Set(posts.map(({ accountKey }) => accountKey));
  const notes = accounts.filter((account) => keys.has(account.accountKey) && account.state !== "ok")
    .map((account) => `${accountLabel(account, accounts)}${stoppedNote(account)}`);
  if (posts.some(({ matchedByTitle }) => matchedByTitle)) notes.push("按标题对上的期");
  if (posts.some(({ gone }) => gone)) notes.push("有作品在平台上已删除");
  return notes.join("；");
}

const columns = ["发布时间", "涨粉", "播放", "收藏/播放", "分享/播放", "2 秒退出率", "倍数", "备注"];

function values(row, notes) {
  return [
    date(row.publishedAt), amount(row.fans_delta), amount(row.play), percent(row.fav_rate), percent(row.share_rate),
    percent(row.exit_2s_rate), row.multiple === undefined ? "—" : `${row.multiple}（${platformName(row.multiplePlatform)}）`, notes,
  ];
}

const tableRow = (cells) => `| ${cells.join(" | ")} |`;

function extraLines(row, options) {
  const lines = [];
  for (const post of row.posts) {
    const name = `${platformName(post.platform)} ${cell(post.title) || post.externalId}`;
    if (options.detail && post.detail) {
      const kept = Object.entries(post.detail.retention ?? {}).sort(([a], [b]) => a.slice(1) - b.slice(1))
        .map(([key, value]) => `${key.slice(1)} 秒 ${percent(value)}`);
      if (kept.length) lines.push(`- ${name} · 留存：${kept.join("，")}`);
      for (const source of post.detail.sources ?? []) {
        lines.push(`- ${name} · 来源「${cell(source.source)}」：曝光 ${amount(source.impressions)}，点击率 ${percent(source.ctr)}，人均观看 ${amount(source.avg_view_seconds)} 秒`);
      }
    }
    if (options.comments && post.comments) {
      for (const comment of post.comments.comments) {
        lines.push(`- ${name} · 评论 ${JSON.stringify(comment.text)}（赞 ${amount(comment.likes)}，${feedbackTime(comment.at)}）`);
      }
    }
  }
  return lines.length ? ["", `「${cell(row.title)}」`, ...lines] : [];
}

function table(rows, report) {
  const { options, accounts } = report;
  const head = ["标题", ...(options.by ? [{ platform: "平台", language: "语言", format: "画幅" }[options.by]] : []), ...columns];
  const lines = [tableRow(head), tableRow(head.map(() => "---"))];
  for (const row of rows) {
    if (!options.by) lines.push(tableRow([cell(row.title), ...values(row, rowNotes(row.posts, accounts))]));
    else for (const part of row.breakdown) {
      const own = row.posts.filter(({ externalId }) => part.posts.includes(externalId));
      lines.push(tableRow([cell(row.title), cell(part.label), ...values(part, rowNotes(own, accounts))]));
    }
  }
  if (options.detail || options.comments) lines.push(...rows.flatMap((row) => extraLines(row, options)));
  return lines;
}

export function formatFeedback(report) {
  const { episodes, accounts, ranking, options } = report;
  const lines = report.notice ? [report.notice] : [];
  if (!episodes.length) lines.push(ranking?.unranked ? "这些作品都没有这项指标，排不了。" : "这个范围里还没有作品数据。");
  else if (ranking?.top || ranking?.bottom) {
    for (const [side, label] of [["top", "前"], ["bottom", "后"]]) {
      if (!ranking[side]) continue;
      const rows = ranking[side].map((key) => episodes.find((row) => row.key === key));
      lines.push(`按 ${ranking.sort} 排的${label} ${rows.length}`, ...table(rows, report), "");
    }
  } else if (options.group && !ranking) {
    const known = episodes.filter(({ workKey }) => workKey);
    const single = episodes.filter(({ workKey }) => !workKey);
    if (known.length) lines.push(...table(known, report), "");
    if (single.length) lines.push("没对上期的作品（按单条列）", ...table(single, report));
  } else lines.push(...table(episodes, report));
  if (ranking?.unranked) lines.push(`另有 ${ranking.unranked} 行没有 ${ranking.sort}，没参与排序。`);
  if (episodes.length) lines.push("涨粉、播放是各平台相加；倍数取各平台里最高的那个。— 表示平台没给这项。");
  if (accounts.length) {
    lines.push("各平台数据时间：" + accounts.map((account) => `${accountLabel(account, accounts)} ${stoppedNote(account) || feedbackTime(account.lastCollectedAt)}`).join(" · "));
  }
  return lines;
}
