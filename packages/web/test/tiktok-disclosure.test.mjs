import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../public/panel.js", import.meta.url), "utf8");

function render(publish = {}) {
  const window = { VK: {}, addEventListener() {} };
  const document = { addEventListener() {} };
  const MutationObserver = class { observe() {} };
  vm.runInNewContext(source, { window, document, MutationObserver });
  const panel = window.VKPanel({});
  window.__vkTk.creators.set("p1", { privacyLevelOptions: ["SELF_ONLY", "PUBLIC_TO_EVERYONE"] });
  return panel.tkHtml({
    id: "p1", platform: "tiktok-api", state: "pending_confirm", title: "演示作品", ...publish,
  }, { id: "w1", ai_generated: false });
}

test("默认关闭商业披露，Post 上方有中英文音乐使用声明", () => {
  const html = render();
  assert.match(html, /role="switch" data-tk-tg="commercial">/);
  assert.match(html, /data-tk-disclosure hidden/);
  assert.match(html, /<option value="" selected>请选择/);
  assert.match(html, /By posting, you agree to TikTok's <a [^>]*music-usage-confirmation\/en[^>]*>Music Usage Confirmation<\/a>/);
  assert.match(html, /发布即表示你同意 TikTok 的《音乐使用确认》。/);
  assert.ok(html.indexOf("Music Usage Confirmation") < html.indexOf("data-tk-post"));
  assert.doesNotMatch(html, /Branded Content Policy/);
});

test("恢复保存的披露，付费合作连同音乐使用声明一起显示", () => {
  for (const organic of [false, true]) {
    const html = render({ tiktok: {
      commercial_content: true, brand_organic_toggle: organic, brand_content_toggle: true,
      privacy_level: "PUBLIC_TO_EVERYONE", caption: "保存的文案",
    } });
    assert.match(html, /data-tk-tg="commercial" checked/);
    assert.match(html, /data-tk-tg="brandContent" checked/);
    assert.match(html, /value="PUBLIC_TO_EVERYONE" selected/);
    assert.match(html, /保存的文案/);
    assert.match(html, /bc-policy\/en[^>]*>Branded Content Policy<\/a> and <a [^>]*music-usage-confirmation\/en[^>]*>Music Usage Confirmation<\/a>/);
  }
  assert.doesNotMatch(render({ tiktok: { commercial_content: true, brand_organic_toggle: true } }), /Branded Content Policy/);
});

test("直发队列立即说明处理要几分钟，草稿箱保留自己的状态说明", () => {
  for (const state of ["queued", "auto_running"]) {
    assert.match(render({ state, mode: "auto" }), /TikTok 处理视频需要几分钟/);
  }
  assert.doesNotMatch(render({ state: "queued", mode: "draft" }), /TikTok 处理视频需要几分钟/);
});

test("ACC-publish-at-06 TikTok 官方接口的确认区显示顺延时间和原定时间", () => {
  const originalAt = new Date(2027, 0, 5, 20, 0).getTime();
  const scheduledAt = new Date(2027, 0, 5, 20, 10).getTime();
  const shifted = { originalAt, scheduledAt, shifted: true };
  assert.match(render(shifted), /建议发布时间 [^<]*20:10（原定[^<]*20:00，已顺延）/);
  assert.doesNotMatch(render({ scheduledAt }), /原定/);
  assert.doesNotMatch(render({ ...shifted, state: "queued", mode: "auto" }), /原定/);
});
