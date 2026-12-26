import { SAMPLE_REQUESTS } from "../../../core/src/samples.mjs";

// The release no longer asks for Bilibili or Douyin samples, but their adapters can
// still take them. Tests of that ability supply the former release entries.
export const ADAPTER_SAMPLE_REQUESTS = Object.freeze({
  ...SAMPLE_REQUESTS,
  bilibili: Object.freeze({
    page: "https://member.bilibili.com/platform/data-up/video",
    latestPost: true,
    hosts: Object.freeze(["member.bilibili.com", "api.bilibili.com"]),
    purpose: "要补 B 站的完播率和涨粉，需要最近一条作品的数据样本。",
  }),
  douyin: Object.freeze({
    page: "https://creator.douyin.com/creator-micro/content/manage",
    hosts: Object.freeze(["creator.douyin.com"]),
    purpose: "要补抖音作品的播放和互动数据，需要一份数据样本。",
  }),
});
