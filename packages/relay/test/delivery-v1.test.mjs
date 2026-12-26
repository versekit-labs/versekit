import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deliverySchema, validateDeliveryV1 } from "../src/delivery-v1.mjs";

const docs = readFileSync(new URL("../../../docs/delivery-interface.md", import.meta.url), "utf8");
const publicSchema = JSON.parse(readFileSync(new URL("../../../schemas/delivery-v1.json", import.meta.url), "utf8"));

test("ACC-covers-01: v1 accepts an optional map of known cover ratios", () => {
  const file = { name: "video.mp4", sha256: "a".repeat(64), size: 123 };
  const covers = {
    "3:4": { ...file, name: "zh-3x4.jpg", size: 1 },
    "9:16": { ...file, name: "zh-9x16.jpg", size: 1 },
  };
  const cut = { title: "中文竖屏", video: file, cover: covers["3:4"], covers };
  const envelope = { schema: "hifabu.delivery/1", work: { key: "test/1", title: "作品" }, cuts: [cut],
    target: { group: "账号组" }, from: { client: "test" } };
  assert.doesNotThrow(() => validateDeliveryV1(envelope));
  for (const invalid of [{ "7:5": file }, {}, { "3:4": "cover.png" }, { "9:16": { name: "cover.png" } }]) {
    assert.throws(() => validateDeliveryV1({ ...envelope, cuts: [{ ...cut, covers: invalid }] }), { code: "invalid_manifest" });
  }
});
const examples = [...docs.matchAll(/```json\n([\s\S]+?)\n```/g)].map((match) => JSON.parse(match[1])).filter((example) => Object.hasOwn(example, "schema"));

test("ACC-aigc-01: AI 声明可省略，填写时只接受布尔值", () => {
  for (const ai_generated of [true, false]) {
    assert.doesNotThrow(() => validateDeliveryV1({ ...examples[0], work: { ...examples[0].work, ai_generated } }));
  }
  for (const ai_generated of ["false", null, 0]) {
    assert.throws(() => validateDeliveryV1({ ...examples[0], work: { ...examples[0].work, ai_generated } }),
      { code: "invalid_manifest", message: /work\.ai_generated/ });
  }
});

test("ACC-iface-01 JSON Schema 接受文档里的全部清单示例，拒绝缺目标组、坏哈希和未知主版本", () => {
  assert.deepEqual(deliverySchema, publicSchema, "发布机和中转部署使用与公开文件相同的规则");
  assert.equal(examples.length, 2);
  for (const example of examples) {
    assert.doesNotThrow(() => validateDeliveryV1(example));
    const noGroup = structuredClone(example);
    delete noGroup.target.group;
    assert.throws(() => validateDeliveryV1(noGroup), { code: "invalid_manifest", message: /target\.group/ });
    const badSha = structuredClone(example);
    badSha.cuts[0].video.sha256 = "g".repeat(64);
    assert.throws(() => validateDeliveryV1(badSha), { code: "invalid_manifest", message: /sha256/ });
    assert.throws(() => validateDeliveryV1({ ...example, schema: "hifabu.delivery/2" }), { code: "schema_unsupported" });
  }
});

test("ACC-plugin-fb-06: validates per-cut targets, language and distinct titles", () => {
  const changeCut = (changes) => ({
    ...examples[0], cuts: [{ ...examples[0].cuts[0], ...changes }, examples[0].cuts[1]],
  });
  for (const [changes, field] of [
    [{ platforms: [] }, /platforms/],
    [{ platforms: ["youtube", "youtube"] }, /platforms/],
    [{ platforms: ["unknown"] }, /platforms\[0\]/],
    [{ language: " " }, /language/],
    [{ title: " 英文横屏 " }, /title.*重复/],
  ]) assert.throws(() => validateDeliveryV1(changeCut(changes)), { code: "invalid_manifest", message: field });
  const missingTitle = changeCut({});
  delete missingTitle.cuts[0].title;
  assert.throws(() => validateDeliveryV1(missingTitle), { code: "invalid_manifest", message: /cuts\[0\]\.title/ });
  assert.throws(() => validateDeliveryV1(missingTitle, { legacyTitles: true }), { code: "invalid_manifest" });
  const old = { ...examples[1], cuts: [examples[1].cuts[0], examples[1].cuts[0]] };
  assert.doesNotThrow(() => validateDeliveryV1(old, { legacyTitles: true }));
});

test("ACC-publish-at-01: publish_at accepts valid zoned times only for recognized destinations", () => {
  const source = examples[1];
  const manifest = (publish_at, platforms = ["bilibili"]) => ({
    ...source, cuts: [{ ...source.cuts[0], title: "时间校验片", platforms, publish_at }],
  });
  for (const at of ["2028-02-29T20:00:00+08:00", "2026-03-01T20:00Z", "2026-03-01T20:05:59.5-05:00"]) {
    assert.doesNotThrow(() => validateDeliveryV1(manifest({ bilibili: at })));
  }
  for (const at of ["2026-02-30T20:00:00+08:00", "2026-02-29T20:00Z", "2026-03-01T20:00",
    "2026-03-01T24:00Z", "2026-03-01T20:00+08:60", "/local/time", null]) {
    assert.throws(() => validateDeliveryV1(manifest({ bilibili: at })),
      { code: "invalid_publish_at", message: /时间校验片.*bilibili/ });
  }
  for (const platform of ["youtube", "unknown"]) {
    assert.throws(() => validateDeliveryV1(manifest({ [platform]: "2026-03-01T20:00Z" })),
      { code: "invalid_publish_at", message: new RegExp(`时间校验片.*${platform}`) });
  }
});
