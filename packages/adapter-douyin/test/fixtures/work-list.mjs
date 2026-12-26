// 按取样确认过的字段名编的数据，不是任何真实账号的响应。
const created = (iso) => Math.floor(Date.parse(iso) / 1000);

export const work = (id, iso, extra = {}) => ({
  aweme_id: id,
  item_title: `标题 ${id.slice(-2)}`,
  desc: `标题 ${id.slice(-2)} #话题`,
  create_time: created(iso),
  statistics: { play_count: 120, digg_count: 12, comment_count: 3, share_count: 2, collect_count: 5, forward_count: 1 },
  ...extra,
});

export const workPage = (items, { hasMore = false, cursor = 0 } = {}) =>
  ({ status_code: 0, has_more: hasMore, max_cursor: cursor, aweme_list: items });

/** 假浏览器：按顺序回放作品列表响应，记下做过什么。任何点击、按键、发请求都会让测试失败。 */
export function fakeSite({ responses = [], state = null, signedOut = false } = {}) {
  const site = { responses, state, signedOut, opened: [], gotos: [], scrolls: 0, served: 0, screenshots: 0, evidence: null };
  const forbidden = (name) => () => { throw new Error(`作品列表采集不该调用 ${name}`); };
  site.driver = {
    sleep: async () => {},
    browserReady: () => null,
    evidencePath: () => site.evidence,
    findOpenTab: async () => null,
    async openAccount(options) {
      site.opened.push(options);
      return {
        click: forbidden("click"), key: forbidden("key"), type: forbidden("type"), focus: forbidden("focus"),
        async goto(url) { site.gotos.push(url); },
        async eval(fn) {
          if (fn.name === "loginShown") return site.signedOut;
          if (fn.name === "listPageState") return site.state;
          if (fn.name === "scrollWorks") return void site.scrolls++;
          throw new Error(`没料到的页面函数 ${fn.name}`);
        },
        async collectJson(match, run, { until }) {
          await run();
          const next = site.responses[site.served++];
          const url = "https://creator.douyin.com/janus/douyin/creator/pc/work_list?max_cursor=0";
          if (!match.test(url)) throw new Error("匹配不到作品列表请求");
          const found = next ? [{ url, status: next.httpStatus ?? 200, body: next.body ?? next }] : [];
          await until(found);
          return found;
        },
        async screenshot() { site.screenshots++; return Buffer.from("png"); },
        async close() {},
      };
    },
  };
  return site;
}
