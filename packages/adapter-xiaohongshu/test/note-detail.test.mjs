import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseNoteDetail } from "../src/index.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/note-base.json", import.meta.url)));

test("ACC-bi-11 详情按百分数归一化，字段名和指标值分开返回", () => {
  assert.deepEqual(parseNoteDetail(fixture.twoSeconds), {
    fields: ["exit_view2s_rate", "finish5s_rate", "full_view_rate", "increase_fans_count", "read_count"],
    metrics: { exit_2s_rate: 35.2 / 100, finish_5s_rate: 0.625, finish_rate: 0.008, fans_delta: 12 },
  });
});

test("ACC-bi-11 只有 3 秒或同时有 2 秒、3 秒时各存可用的键", () => {
  assert.deepEqual(parseNoteDetail(fixture.threeSeconds).metrics, { exit_3s_rate: 0.405 });
  assert.deepEqual(parseNoteDetail(fixture.both).metrics, { exit_2s_rate: 0, exit_3s_rate: 1 });
  assert.deepEqual(parseNoteDetail({ success: true, data: { exit_before_30s: 20, exit_view2s_rate: -1, full_view_rate: 150 } }).metrics, {});
  assert.equal(parseNoteDetail({ success: false, data: { exit_view2s_rate: 20 } }), null);
});
