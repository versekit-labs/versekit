// 离线模拟站 + stub driver：不开 Chrome、不联网，按页面函数的名字接管 `tab.eval / point / waitFor`。
//
// 页面函数（src/page.mjs）是顶层具名函数，真跑时被序列化送进 Chrome；这里不序列化，而是用 `fn.name`
// 找到对应的模拟行为。模拟的页面结构、文案与 fixtures/*.html 一致（test 里另有一条静态检查钉住两边没有跑偏）。
// 时间是假的：sleep 只推进 clock，视频「上传」在 clock 到点后才算完成，所以测试瞬间跑完、结果可复现。
//
// faults 是故意造的故障，每一种对应一条验收口径里的失败路径。

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import * as page from "../src/page.mjs";

const PATH = {
  upload: "/creator-micro/content/upload",
  publish: "/creator-micro/content/post/video",
  manage: "/creator-micro/content/manage",
  home: "/creator-micro/home",
  login: "/login",
};
const COVER_SAMPLE = { ratio: 2 / 3, pixels: [240, 125, 40, 255] };
const FIRST_FRAME_SAMPLE = { ratio: 2 / 3, pixels: [32, 64, 220, 255] };

export function createSim({ clockStart = Date.now(), evidenceDir, faults = {} } = {}) {
  const clock = { t: clockStart };
  const site = {
    path: "/",
    works: [],
    worksOpen: false,
    form: null,
    modal: null,
    pendingCover: null,
    coverUploadedAt: null,
    coverClosedAt: null,
    coverDoneClicks: [],
    uploadedAt: null,
    uploadedFile: null,
    published: false,
    log: [],
    opened: 0,
    closed: 0,
    faults: { ...faults },
    shots: [],
  };
  const log = (s) => site.log.push(s);
  const mode = () => site.faults.mode ?? "ok";

  const sleep = async (ms) => {
    clock.t += ms;
  };
  const now = () => clock.t;

  const goto = (url) => {
    const u = new URL(url);
    log(`goto ${u.pathname}`);
    site.path = mode() === "login" && u.pathname !== PATH.login ? PATH.login : u.pathname;
    if (site.path === PATH.manage) site.worksOpen = site.faults.noWorksTab === true;
    if (site.path === PATH.upload) {
      site.form = { title: "", desc: "", coverSrc: site.faults.coverRequired ? "" : "data:default", selected: false, focus: null };
      site.modal = null;
      site.pendingCover = null;
    }
  };

  const riskHere = () => {
    const f = site.faults;
    if (site.path === PATH.upload && f.riskOn === "upload") return true;
    if (site.path === PATH.manage && f.riskOn === "manage") return true;
    if (site.path === PATH.home && mode() === "risk") return true;
    if (site.path === PATH.publish && f.riskOn === "publish" && site.published) return true;
    if (site.path === PATH.publish && f.riskOn === "publish-page") return true;
    return false;
  };

  const uploadDone = () => site.uploadedAt != null && clock.t >= site.uploadedAt + (site.faults.uploadMs ?? 30e3);
  const hasDescriptionEditor = () => site.path === PATH.publish && !site.faults.noDescriptionEditor;
  const modalPreview = () => site.modal?.file && clock.t >= site.modal.previewAt ? `file:${site.modal.file}` : "data:old-preview";
  const dismiss = (control) => {
    log(`dismiss cover: ${control}`);
    if (site.faults.coverDismissWith === control) site.modal = null;
  };
  const closeWithCover = () => {
    const source = site.faults.coverFirstFrame ? "data:first-frame" : site.faults.reencodedCover ? "data:reencoded-cover" : modalPreview();
    site.pendingCover = { source, at: clock.t + (site.faults.formCoverDelay ?? 0) };
    site.coverClosedAt = clock.t;
    site.modal = null;
  };

  // 每个页面函数一个模拟实现；键 = 函数名。
  const evalTable = {
    loginShown: () => site.path === PATH.login,
    riskText: () => (riskHere() ? "滑块" : ""),
    pageText: () => `内容管理 ${site.path === PATH.manage && site.worksOpen ? site.works.map((work) => work.title).join("\n") : ""}`,
    uploadInputReady: () => site.path === PATH.upload && site.faults.noUploadInput !== true,
    onPublishPage: () => site.path === PATH.publish,
    uploadState: () => (site.path !== PATH.publish ? "" : site.faults.uploadFail ? "failed" : uploadDone() ? "done" : ""),
    uploadProgressText: () => site.faults.uploadProgressText?.(clock.t - site.uploadedAt) ?? "上传中",
    titleInputReady: () => site.path === PATH.publish && site.faults.noTitleInput !== true,
    titleValue: () => (site.path === PATH.publish ? site.form.title : null),
    titleEmpty: () => site.form.title === "",
    descriptionEditor: (action) => {
      const present = hasDescriptionEditor();
      if (action === "evidence") {
        return {
          editorCount: present ? 1 : 0,
          editors: present ? [{ visible: true, description: true }] : [],
          outerHTML: present ? '<div class="zone-container" contenteditable="true"></div>' : null,
          truncated: false,
        };
      }
      if (!present) return null;
      return action === "ready" ? true : site.form.desc;
    },
    removeOverlays: () => 0,
    scrollWorks: () => {},
    coverImageSrc: () => {
      if (site.pendingCover && clock.t >= site.pendingCover.at) {
        site.form.coverSrc = site.pendingCover.source;
        site.pendingCover = null;
      }
      return site.form.coverSrc;
    },
    coverModalOpen: () => Boolean(site.modal),
    coverModalGone: () => !site.modal,
    coverEditorState: ({ doneTexts, previousSources } = {}) => {
      if (!site.modal) return doneTexts ? { closed: true } : null;
      const source = modalPreview();
      if (!doneTexts) return { sources: [source], dom: '<div class="dy-creator-content-modal">封面预览</div>' };
      if (clock.t < site.modal.readyAt || clock.t < site.modal.processingUntil || previousSources.includes(source)) return null;
      return { sources: [source] };
    },
    coverImageSample: ({ encoded, source }) => encoded || source?.startsWith("file:") || source === "data:reencoded-cover"
      ? COVER_SAMPLE : FIRST_FRAME_SAMPLE,
    textVisible: () => false,
    publishOutcome: () => site.path === PATH.manage || (site.published && site.faults.toastOnly === true),
    publishedWork: (title, at) => {
      const works = site.works.filter((work) => work.title.startsWith(title) && work.at >= at);
      return site.path === PATH.manage && site.worksOpen && works.length === 1 ? { id: works[0].id, url: `https://sim.local/video/${works[0].id}` } : null;
    },
    homeState: () => (site.path === PATH.login ? "login" : mode() === "limited" ? "limited" : mode() === "risk" ? "risk" : site.faults.homeBlank ? "" : "ready"),
  };

  // point() 返回元素的「身份」，click() 按身份执行点击。找不到返回 null。
  const pointTable = {
    findLeaf: (texts) => {
      if (page.T.coverEdit.includes(texts[0])) return site.path === PATH.publish && site.faults.noCoverEntry !== true ? "coverEdit" : null;
      if (page.T.coverPortrait.includes(texts[0])) return site.modal ? "portraitTab" : null;
      return null;
    },
    findWorksTab: () => site.path === PATH.manage && !site.faults.noWorksTab ? "worksTab" : null,
    findTitleInput: () => (site.path === PATH.publish ? "title" : null),
    descriptionEditor: () => (hasDescriptionEditor() ? "desc" : null),
    findCoverArea: () => (site.path === PATH.publish && site.faults.noCoverEntry !== true ? "coverArea" : null),
    findCoverControl: ({ texts, icon }) => {
      if (!site.modal) return null;
      if (texts.includes("完成")) return clock.t >= site.modal.readyAt ? "coverDone" : null;
      if (texts.includes("确定")) return site.modal.awaitingConfirmation ? "confirm" : null;
      if (icon) return "coverCloseIcon";
      if (site.faults.coverIconOnly) return null;
      return texts.includes("取消") ? "coverCancel" : "coverClose";
    },
    findModalButton: () => null,
    findRecommendCover: () => (site.faults.coverRequired ? "recommend" : null),
    findButton: (texts) => {
      if (site.path !== PATH.publish) return null;
      if (texts.includes("发布")) return site.faults.noPublishButton ? null : "publish";
      return null;
    },
  };

  const clickTable = {
    worksTab: () => {
      site.worksOpen = true;
      log("open works");
    },
    coverEdit: () => {
      site.modal = { file: null, readyAt: Infinity, previewAt: Infinity, processingUntil: Infinity };
      log("open cover modal");
    },
    coverArea: () => clickTable.coverEdit(),
    portraitTab: () => {},
    title: () => {
      site.form.focus = "title";
    },
    desc: () => {
      site.form.focus = "desc";
    },
    coverDone: () => {
      if (!site.modal || site.modal.file == null || clock.t < site.modal.readyAt) return;
      log("cover done");
      site.coverDoneClicks.push(clock.t);
      if (site.faults.coverNeverCloses || site.coverDoneClicks.length <= (site.faults.ignoredCoverClicks ?? 0)) return;
      if (modalPreview() === "data:old-preview" || clock.t < site.modal.processingUntil) return;
      if (site.faults.coverNeedsConfirm) site.modal.awaitingConfirmation = true;
      else closeWithCover();
    },
    confirm: () => {
      log("confirm");
      closeWithCover();
    },
    coverCancel: () => dismiss("cancel"),
    coverClose: () => dismiss("close"),
    coverCloseIcon: () => dismiss("icon"),
    recommend: () => {
      log("recommend cover");
      site.form.coverSrc = "data:recommended";
    },
    publish: () => {
      site.published = true;
      log("click PUBLISH");
      if (site.faults.riskOn === "publish" || site.faults.publishTimeout) return;
      if (!site.faults.dropWork) {
        site.works.unshift({ title: site.form.title, body: site.form.desc, at: clock.t, id: String(clock.t) });
      }
      if (!site.faults.toastOnly) site.path = PATH.manage;
    },
  };

  function makeTab({ count = true } = {}) {
    if (count) site.opened += 1;
    const tab = {
      send: async (method) => {
        log(`cdp ${method}`);
      },
      goto: async (url) => goto(url),
      url: async () => `https://sim.local${site.path}`,
      eval: async (fn, ...args) => {
        const impl = evalTable[fn.name];
        if (!impl) throw new Error(`模拟页没有实现页面函数 ${fn.name}`);
        return impl(...args);
      },
      waitFor: async (fn, args = [], options = {}) => {
        if (!Array.isArray(args)) {
          options = args ?? {};
          args = [];
        }
        const { timeout = 30e3, every = 500, what = "页面元素" } = options;
        const end = clock.t + timeout;
        for (;;) {
          const v = await tab.eval(fn, ...args).catch(() => false);
          if (v) return v;
          if (clock.t > end) throw new Error(`等不到${what}`);
          clock.t += every;
        }
      },
      point: async (find, arg) => {
        const impl = pointTable[find.name];
        if (!impl) throw new Error(`模拟页没有实现查找函数 ${find.name}`);
        const id = impl(arg);
        return id ? { id } : null;
      },
      click: async (p) => {
        if (!p?.id) throw new TypeError("click 需要 point() 的结果");
        clickTable[p.id]();
        if (p.id === "publish") await site.faults.afterPublishClick?.();
      },
      type: async (text) => {
        const f = site.form.focus;
        if (f === "title") site.form.title += String(text).slice(0, site.faults.titleMax ?? Infinity);
        else if (f === "desc") {
          if (site.faults.dropTopics && /^#/.test(text)) return;
          site.form.desc += text;
        }
        log(`type ${f}`);
      },
      key: async (key) => {
        if (key === "Escape" && site.modal) dismiss("escape");
        if (key === "Enter" && site.form.focus === "desc") site.form.desc += "\n";
        if (key === "Backspace" && site.form.selected) {
          if (site.form.focus === "title") site.form.title = "";
          if (site.form.focus === "desc") site.form.desc = "";
          site.form.selected = false;
        }
      },
      selectAll: async () => {
        site.form.selected = true;
      },
      clear: async (assertEmpty, { args = [] } = {}) => {
        await tab.selectAll();
        await tab.key("Backspace");
        if (!assertEmpty) return;
        const remaining = await tab.eval(assertEmpty, ...args);
        if (remaining !== true && remaining !== "") throw new Error("清空失败");
      },
      upload: async (expr, files) => {
        if (expr === page.UPLOAD_INPUT_EXPR) {
          site.uploadedFile = files[0];
          site.uploadedAt = clock.t;
          log("upload video");
          goto(`https://sim.local${PATH.publish}`);
        } else if (expr === page.COVER_INPUT_EXPR) {
          site.coverUploadedAt = clock.t;
          site.modal.file = files[0];
          site.modal.readyAt = clock.t + (site.faults.coverButtonDelay ?? 0);
          site.modal.previewAt = clock.t + (site.faults.modalPreviewDelay ?? 1000);
          site.modal.processingUntil = clock.t + (site.faults.coverProcessingDelay ?? 0);
          log("upload cover");
        } else throw new Error("未知的上传控件表达式");
      },
      screenshot: async () => Buffer.from("simulated-screenshot"),
      close: async () => {
        site.closed += 1;
      },
    };
    return tab;
  }

  const driver = {
    sleep,
    openAccount: async ({ accountId }) => {
      if (site.faults.openFails) throw new Error("Chrome 起不来");
      log(`openAccount ${accountId}`);
      return makeTab();
    },
    /** 只查找、不新建：模拟「用户已经打开的登录窗口」。windowOpen=false 就是窗口不在。不计入 site.opened。 */
    findOpenTab: async () => (site.windowOpen === false ? null : makeTab({ count: false })),
    evidencePath: (accountId, tag) => {
      const dir = join(evidenceDir, accountId);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${tag}-${site.shots.length + 1}.png`);
      site.shots.push(path);
      return path;
    },
    browserReady: () => null,
  };

  return { site, driver, clock, sleep, now, goto };
}

