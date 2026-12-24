import { readFileSync } from "node:fs";

export const TIKTOK_CONTENT = "/tiktokstudio/content";
export const TIKTOK_LIST = "/api/post/item_list/";
export const XHS_CONTENT = "/statistics/data-analysis";
export const XHS_LIST = "/api/galaxy/creator/datacenter/note/analyze/list";
export const XHS_DETAIL = "/api/galaxy/creator/datacenter/note/base";
const XHS_DETAIL_PAGE = "/statistics/note-detail";
const noteDetails = JSON.parse(readFileSync(new URL("../../../adapter-xiaohongshu/test/fixtures/note-base.json", import.meta.url)));

const studio = `<!doctype html><meta charset="utf-8"><title>TikTok Studio</title>
<main style="height: 300px; overflow: auto">
  <p style="height: 1000px"></p><a href="/video/7000000000000000001">First video</a>
</main>
<script>
  const request = (page) => fetch("${TIKTOK_LIST}?page=" + page);
  request(1);
  document.querySelector("main").addEventListener("scroll", () => request(2), { once: true });
</script>`;

const mouseDiagnostics = `
  for (const type of ["mousedown", "click"]) {
    document.addEventListener(type, (event) => {
      console.debug("vk-list-mouse", JSON.stringify({
        type, point: [event.clientX, event.clientY],
        target: event.target.outerHTML?.slice(0, 250), trusted: event.isTrusted,
        paints: performance.getEntriesByType("paint").map(({ name, startTime }) => [name, startTime]),
        visibility: document.visibilityState,
      }));
    }, true);
  }
`;

const dashboard = `<!doctype html><meta charset="utf-8"><title>数据看板</title>
<button type="button" aria-label="下一页">›</button>
<script>
  ${mouseDiagnostics}
  const request = (page) => fetch("${XHS_LIST}?type=0&page_size=10&page_num=" + page);
  request(1);
  document.querySelector("button").addEventListener("click", () => request(2), { once: true });
</script>`;

const firstTime = 1764800000;
const item = (suffix, seconds, fields = {}) => ({ id: `700000000000000000${suffix}`, createTime: firstTime + seconds, ...fields });
const pinned = item(1, -2000, { isTop: 1 });
const studioItems = [
  [pinned, item(2, 100, { desc: "Studio 视频", author: { uniqueId: "fixture" }, video: { duration: 30, cover: "https://example.invalid/tiktok.jpg" }, stats: { playCount: "1.2K", diggCount: 0 } }), item(3, -5)],
  [pinned, item(4, -10), item(5, -20)],
];

const note = (suffix, seconds, fields = {}) => ({
  noteId: `aaaaaaaaaaaaaaaaaaaaaa${String(suffix).padStart(2, "0")}`,
  title: "同名笔记",
  publish_time: firstTime + seconds,
  ...fields,
});
const notes = [
  Array.from({ length: 10 }, (_, i) => note(i, 100 - i, {
    ...(i === 0 ? { is_top: 1, publish_time: firstTime - 4000, read_count: "19", like_count: 0, coverClickRate: "24%", cover_url: "https://example.invalid/xhs.jpg" } : {}),
    ...(i === 1 ? { read_count: 99 } : {}),
  })),
  [note(10, -100)],
];

function detailDashboard() {
  const anchors = notes[0].slice(0, 2)
    .map(({ noteId }) => `<a href="${XHS_DETAIL_PAGE}?note_id=${noteId}" target="_blank">数据详情</a>`).join("");
  const { noteId } = notes[1][0];
  return `<!doctype html><meta charset="utf-8"><title>数据看板</title>
  <section id="entries">${anchors}</section>
  <button id="next" type="button" aria-label="下一页">›</button>
  <script>
    ${mouseDiagnostics}
    const request = (page) => fetch("${XHS_LIST}?type=0&page_size=10&page_num=" + page);
    request(1);
    document.querySelector("#next").addEventListener("click", () => {
      document.querySelector("#entries").innerHTML = '<div data-note-id="${noteId}"><button>查看数据</button></div>';
      document.querySelector("#entries button").addEventListener("click", () => fetch("${XHS_DETAIL}?note_id=${noteId}"));
      request(2);
    }, { once: true });
  </script>`;
}

export function fixtureResponse(url, mode) {
  if (url.pathname === TIKTOK_CONTENT) return { html: studio };
  if (url.pathname === XHS_CONTENT) {
    if (mode === "login" || mode === "operation-frequency-login") return { redirect: "/login" };
    if (mode === "challenge") return { html: "<h1>安全验证</h1>" };
    if (mode === "operation-frequency-page") return { html: "<h1>操作频繁，请稍后再试</h1>" };
    if (mode === "slider-page") return { html: "<h1>请向右滑动滑块完成拼图</h1>" };
    if (mode === "captcha-page") return { html: "<h1>请输入验证码</h1>" };
    if (mode?.startsWith("detail")) return { html: detailDashboard() };
    return { html: dashboard };
  }
  if (url.pathname === XHS_DETAIL_PAGE) {
    const noteId = url.searchParams.get("note_id");
    if (mode === "detail-captcha") return { html: "<h1>请输入验证码</h1>" };
    if (mode === "detail-slider") return { html: "<h1>请滑动滑块完成验证</h1>" };
    if (mode === "detail-risk-page") return { redirect: "/challenge" };
    return { html: `<!doctype html><script>fetch(${JSON.stringify(`${XHS_DETAIL}?note_id=${noteId}`)})</script>` };
  }
  if (url.pathname === "/challenge") return { html: "<h1>风控拦截</h1>" };
  if (url.pathname === XHS_DETAIL) {
    const detail = url.searchParams.get("note_id");
    if (mode === "detail-frequency") return { detail, json: { success: false, msg: "操作频繁" } };
    if (mode === "detail-http-risk") return { detail, status: 429, html: "Rate limited" };
    const sample = detail === notes[0][0].noteId ? "twoSeconds" : detail === notes[0][1].noteId ? "threeSeconds" : "both";
    return { detail, json: noteDetails[sample] };
  }
  if (url.pathname === "/login") {
    if (mode === "operation-frequency-login") return { html: "<h1>操作频繁，请稍后再试</h1>" };
    return { html: "<h1>Fixture 登录窗口</h1><p>请输入验证码</p><button>获取验证码</button>" };
  }
  if (url.pathname === TIKTOK_LIST) {
    const page = Number(url.searchParams.get("page"));
    if (mode === "http-risk") return { page, status: 429, html: "Rate limited" };
    if (mode === "operation-frequency-studio") return { page, json: { status_code: 8, status_msg: "操作频繁" } };
    return { page, json: { statusCode: 0, data: { item_list: studioItems[page - 1], has_more: true } } };
  }
  if (url.pathname === XHS_LIST) {
    const page = Number(url.searchParams.get("page_num"));
    if (mode === "operation-frequency-dashboard") return { page, json: { success: false, msg: "操作频繁，请稍后再试" } };
    if (mode === "operation-too-frequent") return { page, json: { success: false, message: "", msg: "操作太频繁" } };
    if (mode === "later-risk" && page === 2) return { page, status: 471, html: "Verify to continue" };
    if (mode === "hold" && page === 2) return { page, hold: true };
    return { page, json: { success: true, data: { note_infos: notes[page - 1], total: 11 } } };
  }
  return { status: 404, html: "" };
}

export const SINCE = firstTime * 1000;
