import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const policy = readFileSync(new URL("../../../site/privacy/index.html", import.meta.url), "utf8");
const deployGuide = readFileSync(new URL("../../../docs/deploy-cloud.md", import.meta.url), "utf8");

test("ACC-userfb-privacy-01: both languages explain how feedback is handled", () => {
  const sections = policy.match(/<section id="user-feedback"[^>]*>([\s\S]*?)<div lang="zh">([\s\S]*?)<\/div>\s*<\/section>/);
  assert.ok(sections, "Expected English and Chinese text in the feedback section");
  const [, english, chinese] = sections;
  const disclosures = [
    [/text and screenshots.*plugin version, operating system and Hifabu account email address/, /文字和截图.*插件版本、操作系统和 Hifabu 账号邮箱/],
    [/investigate reported problems, understand feature requests/, /排查问题、了解功能需求/],
    [/Only authorized people at Hifabu review your feedback/, /只由 Hifabu 授权的人员查看/],
    [/do not send feedback to AI models.*update this policy.*confirm again/, /不会把反馈交给 AI 模型.*更新隐私政策.*重新告知并得到你的确认/],
    [/servers in Asia.*private storage.*excluded from daily backups/, /位于亚洲的 Hifabu 服务器.*私有存储.*不进入每日备份/],
    [/earlier of 90 days.*one year after submission.*even if your feedback is still open/, /处理完 90 天后.*自提交起满 1 年.*以先到的时间为准.*尚未处理完/],
    [/withdraw feedback before it is scheduled.*delete your text and screenshots.*immediately stops access/, /排期前你可以撤回反馈.*排期后你可以删除原文和截图.*立即停止访问/],
    [/delete your account, we delete your feedback material/, /删除账号时，我们会删除反馈材料/],
    [/public issue.*rewritten description.*feedback reference number.*original text, screenshots, email address, private links and credentials stay private/, /公开问题单.*重新表述的问题和反馈号.*原文、截图、邮箱、私有链接和凭据不会公开/],
  ];
  for (const [englishDisclosure, chineseDisclosure] of disclosures) {
    assert.match(english, englishDisclosure);
    assert.match(chinese, chineseDisclosure);
  }
});

test("ACC-userfb-privacy-02: the source exposes a unique version tied to the effective date", () => {
  const markers = policy.match(/<meta\b[^>]*\bname="feedback-policy-version"[^>]*>/g);
  assert.equal(markers?.length, 1, "Expected exactly one feedback policy version");
  const [marker] = markers;
  assert.ok(policy.slice(0, policy.indexOf("</head>")).includes(marker));
  const version = marker.match(/^<meta name="feedback-policy-version" content="(\d{4}-\d{2}-\d{2})\.[1-9]\d*">$/);
  assert.ok(version, "Expected the documented YYYY-MM-DD.N version format");
  const [, effectiveDate] = version;
  const date = new Date(`${effectiveDate}T00:00:00Z`);
  assert.equal(date.toISOString().slice(0, 10), effectiveDate);
  const englishDate = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(date);
  const chineseDate = `${date.getUTCFullYear()} 年 ${date.getUTCMonth() + 1} 月 ${date.getUTCDate()} 日`;
  assert.ok(policy.includes(`Effective <time datetime="${effectiveDate}">${englishDate}</time>`));
  assert.ok(policy.includes(`<time datetime="${effectiveDate}">${chineseDate}</time>起生效`));
  assert.ok(deployGuide.includes(marker), "The rollout guide must show the marker used by the page");
});

test("ACC-userfb-privacy-02: the previous account deletion and backup promises remain visible", () => {
  assert.match(policy, /Delete your account.*within 30 days of receiving your request.*old relay server.*within 30 days after your account is deleted.*backups for up to 14 more days/);
  assert.match(policy, /删除账号.*收到请求后，我们会在 30 天内删除.*旧传片服务器上的剩余文件将在 30 天内删除.*备份中的账号数据最多再保留 14 天/);
});
