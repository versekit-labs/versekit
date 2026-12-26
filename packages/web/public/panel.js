/* 成片面板（今天页与作品详情页共用，只有这一份）。
 *
 * 确认这支成片的平台稿、改标题与时间、切换语言版本、查看成片步骤。
 * 页面持有 state，面板通过 bind 提供的回调刷新数据和处理操作。
 * 依赖 api.js（window.VK）。
 */
window.VKPanel = function createPanel(state) {
  const VK = window.VK;
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  // 封面不入库，占位图与设计稿一致（docs/design/app.js 的 BLANK）：页面不因为缺图坏掉。
  const BLANK = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#dcdcd8"/><path d="M290 200l80 40-80 40z" fill="#9a9a95"/></svg>');
  /**
   * 封面（ACC-v3-fid-03）：用这支成片的第一个语言版本。入库不生成缩略图，所以视频直接取第一帧
   * （video + #t=0.1，只读元数据），图片素材退到 <img>，都读不到才用占位。没有版本 id 就是占位。
   */
  // 入库封面优先（ACC-v3-fid-10）：有封面才请求 /media/<id>?cover=1。
  // /api/works 已经说了没有封面（cover: null）的版本直接用首帧，不再去请求、也就没有 404。
  // 没人告诉过的（比如成片详情里没带 cover 字段的）仍先试封面，404 再退回首帧。
  const noCover = (window.__vkNoCover ??= new Set());
  if (VK.works && !VK.works.__vkNote) {
    const orig = VK.works;
    VK.works = async (...a) => {
      const d = await orig(...a);
      for (const w of d?.works ?? []) if (w.coverVersionId) (w.cover ? noCover.delete(w.coverVersionId) : noCover.add(w.coverVersionId));
      return d;
    };
    VK.works.__vkNote = true;
  }
  const frameCover = (versionId, w, h) => `<video class="cv" src="${esc(VK.media(versionId))}#t=0.1" muted playsinline preload="metadata" tabindex="-1" aria-hidden="true" width="${w}" height="${h}" data-cover="${esc(versionId)}"></video>`;
  const cover = (versionId, w, h) => !versionId
    ? `<img class="cv" src="${BLANK}" width="${w}" height="${h}" alt="">`
    : noCover.has(versionId)
      ? frameCover(versionId, w, h)
      : `<img class="cv" src="${esc(VK.media(versionId))}?cover=1" width="${w}" height="${h}" alt="" data-cover-try="${esc(versionId)}">`;
  // 没有入库封面（/media?cover=1 回 404）：退回首帧。
  const toFrame = (img) => {
    const tpl = document.createElement("template");
    tpl.innerHTML = frameCover(img.dataset.coverTry, img.width, img.height);
    const v = tpl.content.firstElementChild;
    v.className = img.className;
    img.replaceWith(v);
  };
  if (!window.__vkCoverBig) {
    window.__vkCoverBig = true;
    // 封面大图：页面里的浮层，点空白或按 Esc 关，不跳转（ACC-cover-03）。
    const close = () => document.querySelector?.("[data-cover-overlay]")?.remove();
    document.addEventListener("click", (e) => {
      const t = e.target?.closest?.("[data-cover-big]");
      if (t) {
        close();
        const o = document.createElement("div");
        o.setAttribute("data-cover-overlay", "");
        o.setAttribute("role", "dialog");
        o.setAttribute("aria-label", "封面大图");
        o.innerHTML = `<img src="${esc(t.dataset.coverBig)}" alt="封面大图">`;
        document.body.appendChild(o);
      } else if (e.target?.closest?.("[data-cover-overlay]")) close();
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  }
  if (!window.__vkCover) {
    window.__vkCover = true;
    // error 不冒泡，用捕获：视频读不了 → 试图片 → 再不行才占位。
    document.addEventListener("error", (e) => {
      const t = e.target;
      if (t?.matches?.("img[data-cover-try]")) toFrame(t);
      else if (t?.matches?.("video[data-cut-thumb]")) {
        if (t.closest(".cut-th")) { t.remove(); return; }
        const img = document.createElement("img");
        img.className = "cut-img"; img.alt = ""; img.src = BLANK;
        t.replaceWith(img);
      } else if (t?.matches?.("video[data-cover]")) {
        const img = document.createElement("img");
        img.className = t.className; img.width = t.width; img.height = t.height; img.alt = "";
        img.dataset.coverImg = t.dataset.cover; img.src = t.currentSrc.split("#")[0] || t.src.split("#")[0];
        t.replaceWith(img);
      } else if (t?.matches?.("img[data-cover-img]")) {
        t.removeAttribute("data-cover-img");
        t.src = BLANK;
      }
    }, true);
    // 成片视频读到元数据后：标题旁写时长，竖版的视频框高 360（ACC-v3-fid-06）；作品页成片条也同步时长和横竖比例。
    document.addEventListener("loadedmetadata", (e) => {
      const v = e.target;
      if (v?.matches?.("video[data-cut-thumb]")) {
        const box = v.closest(".cut-th");
        if (box && v.videoWidth && v.videoHeight) {
          box.classList.toggle("v", v.videoHeight > v.videoWidth);
          box.classList.toggle("h", v.videoWidth >= v.videoHeight);
        }
        if (Number.isFinite(v.duration)) {
          const sec = Math.round(v.duration);
          const text = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
          const dur = document.querySelector(`[data-cut-dur="${CSS.escape(v.dataset.cutThumb)}"]`);
          if (dur) dur.textContent = text;
        }
        return;
      }
      if (!v?.matches?.("video[data-media]")) return;
      const box = v.closest(".cp, .viewer");
      if (!box) return;
      if (v.videoHeight > v.videoWidth) box.classList.add("vert");
      const rt = box.querySelector("[data-cover-ratio]");
      if (rt) rt.textContent = coverRatioNote(rt.dataset.cw, rt.dataset.ch, v.videoWidth, v.videoHeight);
      const dur = box.querySelector("[data-dur]");
      if (dur && Number.isFinite(v.duration)) {
        const sec = Math.round(v.duration);
        dur.textContent = `${dur.dataset.sep ? " · " : ""}${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
      }
    }, true);
  }
  // 平台元数据：[显示名, 样式类名, 标志文件名]；标志文件都在 packages/web/public/logos/（ACC-layout-01）。
  const PF = {
    xiaohongshu: ["小红书", "xhs", "xiaohongshu"],
    douyin: ["抖音", "dy", "douyin"],
    shipinhao: ["视频号", "sph", "shipinhao"],
    bilibili: ["B站", "bili", "bilibili"],
    tiktok: ["TikTok", "tk", "tiktok"],
    "tiktok-api": ["TikTok", "tk", "tiktok"],
    youtube: ["YouTube", "yt", "youtube"],
    web: ["官网", "web", "web"],
    gongzhonghao: ["公众号", "mp", "gongzhonghao"],
  };
  const pfMeta = (key) => PF[key] ?? [String(key ?? "平台"), "web", "web"];
  const logoUrl = (f) => `/logos/${f}.svg`;
  // state：""=已发布/默认（品牌色），"off"=还没发（灰色标志），"err"=出了问题（红底白标志）；tip 给读屏和悬停。
  const pfBadge = (key, state = "", tip = "") => {
    const [name, cls, file] = pfMeta(key);
    const label = tip ? `${name}：${tip}` : name;
    const classes = ["pf", cls, state].filter(Boolean).join(" ");
    return `<span class="${classes}" data-logo="${file}" style="--logo:url(${logoUrl(file)})" title="${esc(label)}" role="img" aria-label="${esc(label)}"></span>`;
  };
  const pfName = (key) => pfMeta(key)[0];
  // TikTok 官方接口单独确认，隐私级别由人选择（#173）。
  const PER_ITEM = new Set(["tiktok-api"]);
  // 平台行的顺序与设计稿一致；不在表里的平台排在后面。
  const ORDER = ["xiaohongshu", "douyin", "shipinhao", "bilibili", "tiktok", "tiktok-api", "youtube", "web", "gongzhonghao"];
  const orderOf = (platform) => {
    const i = ORDER.indexOf(platform);
    return i === -1 ? ORDER.length : i;
  };

  const WD = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const pad2 = (n) => String(n).padStart(2, "0");
  const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

  /** 时间只说人话：今天 / 明天 / 昨天 / 11-17 周二，再带时分。 */
  function when(ms) {
    if (ms == null) return { day: "—", t: "", text: "还没定时间" };
    const d = new Date(Number(ms));
    const today0 = new Date();
    const days = Math.round((new Date(dayKey(d)) - new Date(dayKey(today0))) / 864e5);
    const t = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const day = days === 0 ? "今天" : days === 1 ? "明天" : days === -1 ? "昨天"
      : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${WD[d.getDay()]}`;
    return { day, t, text: `${day} ${t}` };
  }

  /** 有人定过时间（交片时指定，或在 Hifabu 里选的）才显示发布时间；来源由发布机给，页面不推断（ACC-user-time-01）。 */
  const timeSet = (p) => !(p.timeSource === "system" && ["pending_confirm", "skipped"].includes(p.state));
  const planAt = (p) => (timeSet(p) ? p.scheduledAt ?? null : null);

  /**
   * 选时间的小窗：日历改时间和确认前选时间共用（ACC-cal-edit-05、ACC-user-time-02）。
   * onSubmit 收到钟面原样（夏令时里不存在的钟点由发布机判断），或没动过的预填时刻 at。
   */
  function timePopup({ heading, who, at, label, save = "保存", busyText = "正在保存", box = null, onSubmit }) {
    const day = dayKey(new Date(at)), clock = when(at).t;
    const el = document.createElement("form");
    el.className = "tp";
    el.noValidate = true;
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", label);
    el.innerHTML = `<h2>${esc(heading)}</h2><p class="who">${esc(who)}</p><div class="f"><label>日期<input type="date" name="d" min="${dayKey(new Date())}" value="${day}" required data-no-dirty></label><label>时间<input type="time" name="t" value="${clock}" step="60" required data-no-dirty></label></div><div class="er" role="alert"></div><div class="acts"><button type="button" class="btn" data-ex>取消</button><button type="submit" class="btn pri">${save}</button></div>`;
    document.body.append(el);
    const date = el.querySelector("[name=d]"), time = el.querySelector("[name=t]"), button = el.querySelector(".pri");
    date.value = day;
    time.value = clock;
    if (box) {
      const height = el.offsetHeight;
      el.style.left = `${Math.max(8, Math.min(box.left, document.documentElement.clientWidth - 308))}px`;
      const above = box.bottom + 6 + height > window.innerHeight && box.top > height + 6;
      el.style.top = `${(above ? box.top - 6 - height : box.bottom + 6) + window.scrollY}px`;
    }
    time.focus({ preventScroll: true });
    const pop = {
      el, suggested: null, waiting: null, working: false,
      busy(on) {
        pop.working = on;
        button.disabled = on;
        button.textContent = on ? busyText : save;
      },
      error(text, { suggested = null, label: use = "" } = {}) {
        pop.busy(false);
        pop.suggested = suggested;
        if (text) time.setAttribute("aria-invalid", "true");
        else time.removeAttribute("aria-invalid");
        el.querySelector(".er").innerHTML = text
          ? `<p class="err">${esc(text)}</p>${suggested == null ? "" : `<button type="button" class="use" data-use>${esc(use)}</button>`}`
          : "";
        if (text) (suggested == null ? time : el.querySelector("[data-use]")).focus();
      },
      /** 填上建议的时间，返回它。 */
      useSuggested() {
        date.value = dayKey(new Date(pop.suggested));
        time.value = when(pop.suggested).t;
        return pop.suggested;
      },
      /** 焦点留在小窗里。 */
      trap(e) {
        const items = [...el.querySelectorAll("input, button:not(:disabled)")];
        const [head, tail] = [items[0], items.at(-1)];
        if (!e.shiftKey && document.activeElement === tail) { e.preventDefault(); head.focus(); }
        else if (e.shiftKey && document.activeElement === head) { e.preventDefault(); tail.focus(); }
      },
    };
    el.addEventListener("input", () => { if (!pop.working && !pop.waiting) pop.error(null); });
    el.addEventListener("submit", (e) => {
      e.preventDefault();
      if (pop.working || pop.waiting) return;
      if (!date.value || !time.value) return pop.error("日期和时间都要填。");
      onSubmit(`${date.value}T${time.value.slice(0, 5)}`);
    });
    return pop;
  }

  // 这几种拒绝留在小窗里重新选；其余的（稿子变了、账号被封）关掉小窗，重读页面。
  const PICK_AGAIN = new Set(["E_TIME_PAST", "E_TIME_NONEXISTENT", "E_TIMEZONE_MISMATCH", "plan_daily_cap", "plan_min_gap", "confirm_split", "time_not_chosen"]);
  let choosing = null;

  /** 这一批里有没人定过时间的稿，按时间发之前要先选时间。 */
  const needsTime = (rows) => rows.some((p) => !timeSet(p));
  /** 看过的核对标记；有一条没带（旧数据）就不给，由发布机按原来的规则处理。 */
  const seenOf = (rows) => (rows.length && rows.every((p) => p.seen) ? rows.map((p) => p.seen) : null);
  /** 点一次「按时间发」带上几支成片的，一起提交：看过之后任何一条变了，这几支都不确认（ACC-user-time-02）。一支的照旧按成片确认，返回 null。 */
  const approveTogether = async (mode, rows, cutCount) => {
    const seen = mode !== "now" && cutCount > 1 ? seenOf(rows) : null;
    return seen ? VK.approveAt({ seen }) : null;
  };

  /**
   * 确认前选时间（ACC-user-time-02）：没人定过时间的共用一个时间，定过的保持各自的时间。
   * 点确认才提交，取消什么都不变。done(result, error)：确认上了，或稿子变了要重读。
   */
  function chooseTime({ title, rows, publishId = null, anchor = null, done }) {
    if (actionBlocked()) return;
    choosing?.close(false);
    const unset = rows.filter((p) => !timeSet(p)), fixed = rows.filter(timeSet);
    const at = Math.max(Date.now() + 60e3, ...unset.map((p) => p.suggestedAt ?? 0));
    const names = (list) => [...new Set(list.map((p) => pfName(p.platform)))].join("、");
    const keep = fixed.map((p) => `${pfName(p.platform)} ${when(p.scheduledAt).text}`).join("、");
    const shown = `${dayKey(new Date(at))}T${when(at).t}`;
    const send = async (to) => {
      pop.error(null);
      pop.busy(true);
      setActionBusy(true);
      // 没动过预填的时间，就交那个时刻本身；动过的交钟面。
      const time = typeof to === "number" ? { at: to } : to === shown ? { at } : { time: to };
      let result, error;
      try {
        result = await VK.approveAt({ ...(publishId ? { publishId } : {}), seen: seenOf(rows), ...time, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
      } catch (err) {
        error = err;
      }
      setActionBusy(false);
      pop.busy(false);
      if (error && (!error.code || PICK_AGAIN.has(error.code))) {
        const next = error.code === "confirm_split" ? null : error.suggestedAt ?? null;
        return pop.error(error.message || "没成功", { suggested: next, label: next == null ? "" : `改到最近可用时间（${when(next).text}）` });
      }
      pop.close(false);
      done(result, error);
    };
    const pop = timePopup({
      heading: title, at, label: "选发布时间", save: "确认", busyText: "正在确认", box: anchor?.getBoundingClientRect?.() ?? null, onSubmit: send,
      who: `${names(unset)}还没定时间，先填了建议的时间。确认后${unset.length > 1 ? "都" : ""}按下面这个时间发。${keep ? `已经定过时间的不变：${keep}。` : ""}`,
    });
    const outside = (e) => { if (!pop.working && !pop.el.contains(e.target)) pop.close(false); };
    const keys = (e) => {
      if (e.key === "Escape" && !pop.working) pop.close(true);
      if (e.key === "Tab") pop.trap(e);
    };
    pop.close = (focus) => {
      pop.el.remove();
      document.removeEventListener("click", outside);
      document.removeEventListener("keydown", keys);
      choosing = null;
      if (focus) anchor?.focus?.({ preventScroll: true });
    };
    pop.el.addEventListener("click", (e) => {
      if (pop.working) return;
      if (e.target.closest("[data-ex]")) pop.close(true);
      else if (e.target.closest("[data-use]")) send(pop.useSuggested());
    });
    document.addEventListener("keydown", keys);
    // 打开小窗的这一下点击还在往上冒，等它过去再听外面的点击。
    setTimeout(() => { if (choosing === pop) document.addEventListener("click", outside); }, 0);
    choosing = pop;
  }

  const fmt = (n) => (n == null ? "—" : Number(n).toLocaleString("en-US"));
  const ratioText = (x) => (x == null ? "—" : `${x >= 10 ? Number(x).toFixed(0) : Number(x).toFixed(1)} 倍`);
  const ratioCls = (x) => (x == null ? "" : x >= 2 ? "up" : x <= 0.5 ? "dn" : "");


  // 正文与话题：展开看；为空就明说「没有正文」「没有话题」，不阻止确认（ACC-v2-copy-04）。
  // 状态词与 docs/design/app.js 的 detHtml / editFields 逐句一致。
  const COVER_SRC = { platform: "单独的一张", version: "跟成片", platform_default: "平台默认" };
  const detCover = (p) => {
    // 一支成片有多张封面时，每个 slot 一项（ACC-covers-07）；老服务只给 cover 就按一张写。
    if (Array.isArray(p.covers) && p.covers.length) {
      const items = p.covers.map((c) => `<div class="cvdet" data-cover-slot="${esc(c.slot)}">${c.url ? `<img src="${esc(c.url)}" alt="${esc(pfName(p.platform))}的 ${esc(c.slot)} 封面" height="64">` : ""}` +
        `<span class="cvsrc">${esc(c.slot)} · ${COVER_SRC[c.source] ?? "平台默认"}${c.reason ? ` · ${esc(c.reason)}` : ""}</span></div>`).join("");
      return `<div class="dl"><span class="k">封面</span><div class="bd cvlist">${items}</div></div>`;
    }
    return !p.cover ? "" :
    `<div class="dl"><span class="k">封面</span><div class="bd cvdet">${p.cover.url ? `<img src="${esc(p.cover.url)}" alt="${esc(pfName(p.platform))}的封面" height="64">` : ""}` +
    `<span class="cvsrc">${COVER_SRC[p.cover.source] ?? "平台默认"}${p.cover.source === "platform_default" && p.cover.reason ? ` · ${esc(p.cover.reason)}` : ""}</span></div></div>`;
  };
  const detHtml = (p) =>
    `<div class="pdet"><div class="dl"><span class="k">正文</span><div class="bd">${p.body ? esc(p.body) : '<span class="none">没有正文</span>'}</div></div>` +
    `<div class="dl"><span class="k">话题</span>${(p.tags ?? []).length
      ? `<div class="tags">${p.tags.map((t) => `<span class="tag">#${esc(t)}</span>`).join("")}</div>`
      : '<div class="bd"><span class="none">没有话题</span></div>'}</div>${detCover(p)}</div>`;
  const isOpen = (id) => Boolean(state.opened?.has(id));
  const isCopyBlocker = (b) => b.code === "copy_too_long" || b.code === "preflight_failed";
  const hardBlockers = (p) => (p?.blockers ?? []).filter((b) => b.blocksConfirm !== false);
  const loginAdvisory = (p) => (p.blockers ?? []).find((b) => b.blocksConfirm === false && ["account_logged_out", "account_expired"].includes(b.code));
  const loginAccountId = (p) => p.reloginAccountId ?? loginAdvisory(p)?.accountId;
  const reloginText = (platform) => `已确认，等你重新登录${pfName(platform)}后发`;
  const reloginLink = (accountId, cls = "link") => accountId
    ? `<a class="${cls}" href="system.html#tab=accounts&account=${encodeURIComponent(accountId)}">重新登录</a>` : "";
  const pendingLoginHtml = (p) => `<span class="sub">可以先确认，重新登录${esc(pfName(p.platform))}后发</span> ${reloginLink(loginAccountId(p))}`;
  const reconfirmReason = (p) => p.state === "pending_confirm"
    ? p.reconfirmReason ?? (p.error?.code === "missed_while_logged_out" ? p.error.message : "") : "";
  /** 一条平台稿的问题和动作：文案超限「改短」打开这个平台的编辑；账号问题到系统页的账号（ACC-confirm-fb-05）。 */
  const blockerHtml = (p) => {
    const blockers = hardBlockers(p);
    const firstCopyBlocker = blockers.find(isCopyBlocker);
    return blockers.map((b) => {
      const text = `<span class="why">${esc(b.message)}</span>`;
      if (p.platform !== "tiktok-api" && isCopyBlocker(b) && b !== firstCopyBlocker) return text;
      if (isCopyBlocker(b)) {
        return p.platform === "tiktok-api" ? `${text} <span class="sub">在下面的说明里改短</span>`
          : `${text} <button class="link" type="button" data-ed="fix" data-arg="${esc(p.id)}" data-field="${esc(b.field ?? "title")}">${esc(b.nextStep)}</button>`;
      }
      if (b.accountId && b.code !== "account_banned") return `${text} <a class="link" href="system.html#tab=accounts&account=${encodeURIComponent(b.accountId)}">${esc(b.nextStep)}</a>`;
      return `${text} <span class="sub">${esc(b.nextStep)}</span>`;
    }).join(" · ");
  };

  /**
   * 点了现在发却被平台规则挡住：时间格写「现在发不了：」加原因，后面跟「按这个时间发」。
   * 原因里挡住它的那一条（作品名、成片名）可以点，跳到那支成片（ACC-confirm-fb-08/12）。
   */
  const nowBlocked = (p) => p?.state === "pending_confirm" && !blocked(p) && Boolean(p.nowBlock?.reason);
  /** 「按这个时间发」。没人定过时间的，把时间和核对标记放在按钮上，点了先出选时间的小窗。 */
  const slotButton = (p, cls) => `<button class="${cls}" type="button" data-slot-publish="${esc(p.id)}"${timeSet(p) ? "" : ` data-slot-at="${esc(p.nowBlock.nextAt)}" data-slot-seen="${esc(p.seen)}" data-slot-platform="${esc(p.platform)}"`}>按这个时间发</button>`;
  const nowBlockHtml = (p) => {
    const b = p.nowBlock;
    let text = esc(b.reason);
    const by = b.by;
    if (by?.label && by.workId) {
      const href = `/work?id=${encodeURIComponent(by.workId)}${by.cutId ? `&cut=${encodeURIComponent(by.cutId)}` : ""}`;
      text = text.replace(esc(by.label), `<a class="link" href="${esc(href)}">${esc(by.label)}</a>`);
    }
    const act = b.nextAt != null ? ` ${slotButton(p, "link")}` : "";
    return `<span class="why">${b.immediate === false ? "不能按这个时间发" : "现在发不了"}：${text}</span>${act}`;
  };

  const pending = (cut) => (cut?.publishes ?? []).filter((p) => p.state === "pending_confirm");
  // 阻断由后端现算。重新登录的提醒照常展示，确认按钮仍可用。
  const blocked = (p) => hardBlockers(p).length > 0;
  const batchOf = (cut) => pending(cut).filter((p) => !PER_ITEM.has(p.platform) && !blocked(p));
  const blockedBatchOf = (cut) => pending(cut).filter((p) => !PER_ITEM.has(p.platform) && blocked(p));
  const soloOf = (cut) => (cut?.publishes ?? []).filter((p) => PER_ITEM.has(p.platform) && !["published", "published_limited"].includes(p.state));
  const cutHasPending = (cut) => pending(cut).length > 0;
  const canDrop = (p) => ["failed", "blocked", "expired"].includes(p.state);
  const forcedPrivate = (p) => p.state === "published_limited" && p.error?.code === "visibility_forced_private";
  const resultUnconfirmed = (p) => p.state === "notify_pending" && p.error?.code === "result_unconfirmed";
  const reviewMessage = "可能已经发出去了，结果没确认到";
  const reviewTitle = (p) => p.platform === "shipinhao" ? "结果待确认" : reviewMessage;
  function reviewReason(p) {
    if (p.platform === "shipinhao") return "请到视频号助手「内容管理 → 视频」核对。";
    const first = String(p.error?.message ?? "").split(/\r?\n/, 1)[0].trim();
    const reason = first.replace(/^已点击发布、未确认结果，请到笔记管理核对(?:（[^）]*）)?：\s*/, "");
    return [...reason].slice(0, 60).join("");
  }
  const needsAttention = (p) => resultUnconfirmed(p) || (canDrop(p) && !p.coveredBy) || (forcedPrivate(p) && p.ackedAt == null);
  const reviewsOf = (work) => (work?.cuts ?? []).flatMap((c) => c.publishes ?? []).filter(resultUnconfirmed);
  const reviewText = (n) => n ? `${n} 条要你核对` : "";
  const dropMessage = (p, cutTitle) => `已不发：${pfName(p.platform)} · ${cutTitle}。记录留在作品页`;
  const openPublished = (url, label = "打开这条") => /^https?:\/\//i.test(url ?? "")
    ? `<a class="btn" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : "";
  const publishedLinkLabel = (p, fallback) => p.platform === "shipinhao" ? "到视频号助手查看" : fallback;
  const studioLabel = "去 YouTube Studio 改成公开";
  const studioHome = "https://studio.youtube.com";
  function studioVideo(url) {
    if (!url) return null;
    try {
      const video = new URL(url);
      if (!["https:", "http:"].includes(video.protocol)) return null;
      const [, route, id] = video.pathname.split("/");
      let videoId;
      if (video.hostname === "youtu.be") videoId = route;
      else if (["www.youtube.com", "youtube.com", "m.youtube.com"].includes(video.hostname)) {
        videoId = route === "watch" ? video.searchParams.get("v") : route === "shorts" ? id : null;
      } else if (video.origin === studioHome && route === "video") videoId = id;
      return /^[\w-]+$/.test(videoId ?? "") ? `${studioHome}/video/${videoId}/edit` : null;
    } catch {
      return null;
    }
  }
  const markPublic = (id, visibility) => `<button class="link" type="button" data-ack="${esc(id)}">我已改成${visibility === "friends" ? "不公开" : "公开"}</button>`;
  const directPublicPlatform = (p) => ["douyin", "shipinhao"].includes(p.platform);
  const legacyDirectDraft = (p) => directPublicPlatform(p) && p.state === "draft_pending";
  const legacyDraftNote = (p) => `这条是之前送进${pfName(p.platform)}草稿箱的，在手机上发，或者在这里取消。`;
  const draftsOf = (work) => (work?.cuts ?? []).flatMap((c) => c.publishes ?? []).filter((p) => p.state === "draft_pending");
  function draftText(drafts, short = false) {
    const legacy = drafts.filter(legacyDirectDraft);
    const others = drafts.length - legacy.length;
    return [
      ...["douyin", "shipinhao"].map((platform) => {
        const count = legacy.filter((p) => p.platform === platform).length;
        return count && `${count} 条${pfName(platform)}旧草稿`;
      }),
      others && (short ? `${others} 条去手机上发` : `${others} 条已送到草稿箱，去手机上发`),
    ].filter(Boolean).join(" · ");
  }

  /** 今天页作品卡右上角的进度：待确认与已送出的草稿分开数。 */
  function progressText(work) {
    const cuts = work?.cuts ?? [];
    const left = cuts.filter(cutHasPending);
    const total = cuts.reduce((n, c) => n + pending(c).length, 0);
    const drafts = draftsOf(work);
    const review = reviewText(reviewsOf(work).length);
    const bits = [];
    if (left.length) {
      const multi = cuts.length > 1;
      const done = cuts.length - left.length;
      bits.push(multi ? `${done} / ${cuts.length} 支成片已处理，还有 ${total} 条等你` : `${total} 条等你确认`);
    }
    if (drafts.length) bits.push(draftText(drafts));
    if (review) bits.push(review);
    return bits.length ? bits.join(" · ") : "都处理完了";
  }

  function mediaBox(cut, label = cut.title) {
    const versions = cut.versions ?? [];
    const chosen = versions.find((v) => v.id === state.ver.get(cut.id)) ?? versions[0] ?? null;
    if (!chosen) return fallback(label, "这支成片还没有可播放的语言版本");
    // #t=0.1：先解出一帧当封面用，否则 video 在用户点播放前是一块黑。
    const src = `${VK.media(chosen.id)}#t=0.1`;
    // 选中版本有封面就带 poster，没点播放前看到的是封面；切语言重画时跟着换（ACC-cover-02）。
    const poster = chosen.cover ? ` poster="${esc(chosen.cover)}"` : "";
    return `<video controls preload="metadata" src="${src}"${poster} data-media="1" data-label="${esc(label)}"></video>`;
  }

  // ── 封面一行（ACC-cover-03/04）：这支用哪张封面发，写在确认之前 ──────────────────
  const GCD = (a, b) => (b ? GCD(b, a % b) : a);
  const COMMON = [[16, 9], [9, 16], [4, 3], [3, 4], [1, 1], [3, 2], [2, 3], [21, 9]];
  const ratioLabel = (w, h) => {
    const r = w / h;
    const hit = COMMON.find(([a, b]) => Math.abs(a / b - r) / r < 0.02);
    if (hit) return `${hit[0]}:${hit[1]}`;
    const g = GCD(w, h);
    return w / g <= 30 && h / g <= 30 ? `${w / g}:${h / g}` : `${r.toFixed(2)}:1`;
  };
  /** 封面和视频宽高比相差超过 10% 时的一句话；读不到宽高就没有（ACC-cover-07）。 */
  const coverRatioNote = (cw, ch, vw, vh) => {
    const [a, b, c, d] = [cw, ch, vw, vh].map(Number);
    if (![a, b, c, d].every((x) => Number.isFinite(x) && x > 0)) return "";
    return Math.abs(a / b - c / d) / (c / d) > 0.1 ? `封面是 ${ratioLabel(a, b)}，视频是 ${ratioLabel(c, d)}，平台可能会裁切` : "";
  };
  const chosenVersion = (cut) => (cut.versions ?? []).find((v) => v.id === state.ver.get(cut.id)) ?? (cut.versions ?? [])[0] ?? null;
  // TikTok 官方接口和网页版是两个出口，封面文案里要分开写（ACC-cover-03）。
  const coverName = (p) => (p.platform === "tiktok-api" ? "TikTok 官方接口" : pfName(p.platform));
  const names = (list) => [...new Set(list.map(coverName))].join("、");

  // 多张封面：按（比例，文件）去重并排放，每张下面写比例和用它的平台；设不上的 slot 写在说明里（ACC-covers-07）。
  function coversRow(cut, live) {
    const groups = new Map();
    const notes = [];
    for (const p of live) {
      for (const c of p.covers) {
        if (c.url) {
          const key = c.source === "platform" ? c.url : c.slot;
          const g = groups.get(key) ?? { slot: c.slot, url: c.url, plats: [] };
          g.plats.push(p); groups.set(key, g);
        }
        if (c.reason && !notes.includes(c.reason)) notes.push(c.reason);
      }
    }
    const thumbs = [...groups.values()].map((g) =>
      `<figure class="cvfig" data-cover-slot="${esc(g.slot)}"><button class="cvthumb" type="button" data-cover-big="${esc(g.url)}" aria-label="看 ${esc(g.slot)} 封面大图"><img src="${esc(g.url)}" alt="${esc(g.slot)} 封面" height="96"></button>` +
      `<figcaption>${esc(g.slot)} · ${esc(names(g.plats))}</figcaption></figure>`).join("");
    const v = chosenVersion(cut);
    const first = thumbs ? "" : v ? `<span class="cvthumb frame"><video src="${esc(VK.media(v.id))}#t=0.1" muted playsinline preload="metadata" tabindex="-1" aria-hidden="true" height="96"></video><span class="cvtag">首帧</span></span>` : "";
    const head = thumbs ? `封面 · 发布时用这${groups.size > 1 ? ` ${groups.size} 张` : "张"}` : "封面 · 没有交封面";
    const lines = notes.filter((n) => n !== "没有交封面").map((n) => `<div class="cvln">${esc(n)}</div>`).join("");
    const failed = (cut.publishes ?? []).filter((p) => p.coverWarning?.message)
      .map((p) => `<div class="cvbad" role="alert">${esc(coverName(p))} ${esc(p.coverWarning.message)}</div>`).join("");
    return `<div class="cvrow cvmulti" data-cover-row><div class="cvfigs">${thumbs}${first}</div><div class="cvtx"><b>${head}</b>${lines || (thumbs ? "" : '<div class="cvln">各平台用自己的默认封面（通常是视频里的一帧）</div>')}${failed}</div></div>`;
  }

  function coverRow(cut) {
    const v = chosenVersion(cut);
    if (!v) return "";
    const multi = (cut.publishes ?? []).filter((p) => !["skipped", "canceled"].includes(p.state) && Array.isArray(p.covers) && p.covers.length);
    if (multi.length) return coversRow(cut, multi);
    const live = (cut.publishes ?? []).filter((p) => !["skipped", "canceled"].includes(p.state) && p.cover);
    const by = (src) => live.filter((p) => p.cover.source === src);
    const own = by("platform");
    const sentence = [];
    if (v.cover) {
      const same = by("version");
      if (same.length) sentence.push(`${esc(names(same))}用它`);
    }
    if (own.length) {
      const seen = new Set();
      sentence.push(own.filter((p) => !seen.has(p.platform) && seen.add(p.platform))
        .map((p) => `<span class="cvown" title="${esc(p.cover.url ?? "")}">${esc(coverName(p))}用单独的一张</span>`).join("、"));
    }
    const cant = by("platform_default").filter((p) => v.cover || p.cover.reason !== "没有交封面");
    if (cant.length) sentence.push(`${esc(names(cant))}${cant.every((p) => /不能传封面/.test(p.cover.reason ?? "")) ? "不能传封面，" : ""}用平台从视频里选的一帧`);
    // 已发出但封面没设上：平台和原因写成红字（ACC-cover-04）。
    const failed = (cut.publishes ?? []).filter((p) => p.coverWarning?.message)
      .map((p) => `<div class="cvbad" role="alert">${esc(coverName(p))} ${esc(p.coverWarning.message)}</div>`).join("");
    const head = v.cover ? "封面 · 发布时用这张" : "封面 · 没有交封面";
    const lead = v.cover ? sentence.join("；")
      : `没有交封面 · 各平台用自己的默认封面（通常是视频里的一帧）${own.length ? "；" + sentence.join("；") : ""}`;
    const thumb = v.cover
      ? `<button class="cvthumb" type="button" data-cover-big="${esc(v.cover)}" aria-label="看封面大图"><img src="${esc(v.cover)}" alt="封面" height="96"></button>`
      : `<span class="cvthumb frame"><video src="${esc(VK.media(v.id))}#t=0.1" muted playsinline preload="metadata" tabindex="-1" aria-hidden="true" height="96"></video><span class="cvtag">首帧</span></span>`;
    const ratio = v.cover && v.coverWidth && v.coverHeight ? `<div class="sub cvratio" data-cover-ratio data-cw="${esc(v.coverWidth)}" data-ch="${esc(v.coverHeight)}"></div>` : "";
    return `<div class="cvrow" data-cover-row>${thumb}<div class="cvtx"><b>${head}</b>` +
      `<div class="cvln">${lead}</div>${ratio}` +
      `${v.cover ? `<button class="link" type="button" data-cover-big="${esc(v.cover)}">看大图</button>` : ""}${failed}</div></div>`;
  }

  function fallback(label, why) {
    return `<div class="media-fallback"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg><div class="m1">${esc(label)}</div><div class="m2">${esc(why)}</div></div>`;
  }

  // 现在发的平台稿确认后，开始时间就是确认那一刻：已经到点的 queued 说「正在发」（ACC-v3-time-07）。
  const sendingNow = (p) => p.state === "queued" && !p.waitingForLogin && p.scheduledAt != null && p.scheduledAt <= Date.now();
  const withdraw = (id) => `<button class="link" type="button" data-withdraw="${esc(id)}">不发了</button>`;

  const skipButton = (p, label = "不发") => `<button class="link" type="button" data-skip-pub="${esc(p.id)}">${label}</button>`;
  const skippedRow = (p) => `<span class="sub">不发 · <button class="link" type="button" data-unskip-pub="${esc(p.id)}">恢复</button></span>`;
  const canceledRow = (p) => `<span class="sub">不发了${p.restorable
    ? ` · <button class="link" type="button" data-restore-pub="${esc(p.id ?? p.publishId)}">恢复</button>` : ""}</span>`;
  const settleWorkButton = (workId, { inMenu = true } = {}) =>
    `<button class="${inMenu ? "more-item" : "btn"}" type="button" data-settle-work="${esc(workId)}">都处理完了</button>`;

  async function settleWork(workId) {
    const { canceled, editsCleared, running } = await VK.settleWork(workId);
    const count = canceled.length + editsCleared.length;
    window.VKShell?.toast([
      `已收起 ${count} 条，作品页里可以逐条恢复`,
      ...new Set(running.map((row) => row.message)),
    ].join("。"));
  }

  const duplicateNotes = (p) => (p.notes ?? []).filter((n) => n.code === "duplicate_pending");
  const duplicateHint = (p, hasCopyFix = false) => duplicateNotes(p).map((n) =>
    `<div class="sub" style="grid-column:1/-1;overflow-wrap:anywhere">${esc(n.message)}${hasCopyFix ? "" : " " + skipButton(p, "这条不发")}</div>`).join("");

  function rowState(p, hasCopyFix) {
    if (isEditable(p)) {
      const visibility = directPublicPlatform(p) && p.state === "pending_confirm" ? '<span class="sub">公开发布</span> ' : "";
      if (hasCopyFix) return `<span>${visibility}${skipButton(p)}</span>`;
      const edit = `<button class="link" type="button" data-ed="start" data-arg="${esc(p.id)}" aria-label="改${esc(pfName(p.platform))}的内容或时间">改</button>`;
      return p.state === "pending_confirm" ? `<span>${visibility}${edit} ${skipButton(p)}</span>` : `<span>${edit} ${withdraw(p.id)}</span>`;
    }
    if (p.state === "queued") return `<span>${p.waitingForLogin ? "" : `<span class="st sched">${sendingNow(p) ? "正在发" : "已确认"}</span> `}${withdraw(p.id)}</span>`;
    if (["auto_running", "draft_running"].includes(p.state)) return '<span class="st sched">正在发，停不下来了</span>';
    if (p.state === "notify_pending") return `<span class="st wait">${resultUnconfirmed(p) ? "结果待确认" : "待人工确认"}</span>`;
    if (legacyDirectDraft(p)) return `<span class="st wait">${esc(pfName(p.platform))}旧草稿</span>`;
    if (p.state === "draft_pending") return '<span class="st wait">已送到草稿箱，去手机上发</span>';
    if (p.state === "skipped") return skippedRow(p);
    if (p.state === "canceled") return canceledRow(p);
    if (canDrop(p)) return p.coveredBy ? '<span class="st">已用另一支发</span>' : '<span class="st bad">出了问题</span>';
    // 已发布的行自己写结果：和这个账号平时比的倍数；满 24 小时但基线不足写「还没法比」。
    const q = p.multiple;
    if (q != null) return `<span class="st pub res"><span class="x ${ratioCls(q)}">${ratioText(q)}</span></span>`;
    if ("multiple" in p) return `<span class="st pub res" title="${esc(p.reason ?? "")}">还没法比</span>`;
    return '<span class="st pub">已发布</span>';
  }

  // ── 改内容（ACC-v3-edit-03/04/05/08、ACC-v3-time-04）──────────────────────────────
  // 面板的一个状态：上面通用文案，下面每个平台一行、点开单独写；底栏取消 / 保存。
  // 状态在 state.ed 里（页面重画不丢）；打字只更新会变的地方（sync），不重画，免得输入框丢焦点。
  // 一次提交走 cut.edit（带 rev）；这里不自己判平台规则，后端说了算，只把原因和最近能排的时间原地写出来。
  const FIELDS = [["title", "标题"], ["body", "正文"], ["tags", "话题"]];
  const YOUTUBE_VISIBILITY = { public: "公开", friends: "不公开（有链接的人能看）", private: "私享（只有你）" };
  const youtubeVisibility = (p) => p.platform === "youtube" ? p.visibility ?? "public" : undefined;
  const tagList = (text) => VK.parseTags(text);
  const tagStr = (tags) => (tags ?? []).map((t) => "#" + t).join(" ");
  const sameField = (f, a, b) => (f === "tags" ? tagList(a).join() === tagList(b).join() : String(a ?? "") === String(b ?? ""));
  const nChars = (t) => [...String(t ?? "")].length;
  // 按时间发的、还没发的才能改：待确认，或已确认且还没到点（现在发的已经到点，不能改）。TikTok 官方接口有自己的设置面板。
  const isEditable = (p) => p.platform !== "tiktok-api" && (p.state === "pending_confirm" || (p.state === "queued" && (p.platform === "youtube" || p.scheduledAt > Date.now())));
  const editableOf = (cut) => (cut?.publishes ?? []).filter(isEditable);
  let ctx = null;
  const reviews = new Map();
  const reviewButton = (action, label, className = "btn") => `<button class="${className}" type="button" data-review-action="${action}">${label}</button>`;

  function reviewActions(p, { compact = false, historyItem = "" } = {}) {
    const id = p.id ?? p.publishId;
    const review = reviews.get(id);
    const cancel = reviewButton("cancel", "算了", "link");
    const cls = compact ? "btn sm" : "btn";
    let content;
    if (review?.stage === "confirm") {
      content = `<form data-review-form style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">` +
        (p.platform === "shipinhao" ? "" : `<label>作品链接（选填） <input type="text" inputmode="url" name="url" value="${esc(review.url ?? "")}"></label>`) +
        `<button class="${cls}" type="submit">记为已发出</button>${cancel}</form>`;
    } else if (review?.stage === "checking") {
      content = '<div role="status">正在核对发布结果…</div>';
    } else if (review?.stage === "retry") {
      content = `<div role="status">${esc(review.message)}</div>${reviewButton("resend", "重发", cls)}${cancel}`;
    } else if (compact) {
      content = reviewButton("confirm", "已经发出去了", cls) + reviewButton("retry", "没发出去，重发", cls) +
        `<details class="more-menu"><summary class="more" aria-label="更多：${historyItem ? "看经过、" : ""}不发了">⋯</summary>` +
        `<div class="more-pop">${historyItem}${reviewButton("drop", "不发了", "more-item")}</div></details>`;
    } else {
      content = reviewButton("confirm", "已经发出去了") + reviewButton("retry", "没发出去，重发") + reviewButton("drop", "不发了");
    }
    return `<div data-review-id="${esc(id)}" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${content}</div>`;
  }

  function bindReview() {
    const focusReview = (id, selector) => {
      const root = `[data-review-id="${CSS.escape(id)}"]`;
      const target = document.querySelector(`${root} ${selector}`) ??
        (selector === "input" ? document.querySelector(`${root} [type=submit]`) : null);
      target?.scrollIntoView({ block: "center" });
      target?.focus({ preventScroll: true });
    };
    document.addEventListener("click", async (event) => {
      const target = event.target.closest?.("[data-review-action],[data-withdraw]");
      if (!target || !ctx || guard()) return;
      const { reviewAction, withdraw: queuedId } = target.dataset;
      if (queuedId) {
        await ctx.act(() => VK.dropPublish(queuedId), "已撤回，不会发出");
        return;
      }
      const id = target.closest("[data-review-id]").dataset.reviewId;
      if (reviewAction === "cancel" || reviewAction === "confirm") {
        if (reviewAction === "confirm") reviews.set(id, { stage: "confirm" });
        else reviews.delete(id);
        ctx.render();
        focusReview(id, reviewAction === "confirm" ? "input" : "[data-review-action=confirm]");
      } else if (reviewAction === "drop") {
        await ctx.act(() => VK.dropPublish(id), "已记为不发了");
        reviews.delete(id);
      } else {
        await ctx.act(async () => {
          reviews.set(id, { stage: "checking" });
          ctx.render();
          try {
            const response = await VK.retryPublish(id, { again: reviewAction === "resend" });
            if (response.requiresConfirmation) reviews.set(id, { stage: "retry", message: response.message });
            else window.VKShell?.toast(response.message ?? "正在重试");
          } finally {
            if (reviews.get(id)?.stage === "checking") reviews.delete(id);
          }
        });
        if (reviews.get(id)?.stage === "retry") focusReview(id, "[data-review-action=resend]");
      }
    });
    document.addEventListener("submit", async (event) => {
      const form = event.target.closest?.("[data-review-form]");
      if (!form || !ctx) return;
      event.preventDefault();
      const id = form.closest("[data-review-id]").dataset.reviewId;
      const url = form.elements.url?.value.trim();
      await ctx.act(async () => {
        await VK.request(`/api/publishes/${encodeURIComponent(id)}/confirm`, { method: "POST", body: url ? { url } : {} });
        reviews.delete(id);
      }, "已记为已发出");
    });
    document.addEventListener("input", (event) => {
      const form = event.target.closest?.("[data-review-form]");
      const review = form && reviews.get(form.closest("[data-review-id]").dataset.reviewId);
      if (review) review.url = event.target.value;
    });
  }

  let actionBusy = false;
  const actionWait = "等上一个操作完成";

  function actionContent(html) {
    return `<div class="sub" data-action-status role="status" style="position:sticky;top:0;z-index:2;background:var(--bg)"${actionBusy ? "" : " hidden"}>${actionWait}</div>` +
      `<fieldset data-action-controls style="min-inline-size:0;border:0"${actionBusy ? " disabled" : ""}>${html}</fieldset>`;
  }

  function setActionBusy(busy) {
    actionBusy = busy;
    const controls = ctx?.main?.querySelector("[data-action-controls]");
    const status = ctx?.main?.querySelector("[data-action-status]");
    if (controls) controls.disabled = busy;
    if (status) status.hidden = !busy;
  }

  function actionBlocked() {
    if (!actionBusy) return false;
    window.VKShell?.toast(actionWait);
    return true;
  }
  // 出口位置变了、暂停发布的平台（ACC-v3-egress-05）：来自 /api/egress，读不到就当没有暂停（页面上系统页会说明）。
  let pausedPf = new Set();
  const pausedOf = (list) => list.filter((p) => pausedPf.has(p.platform));
  function loadPaused() {
    const g = VK.current?.();
    VK.request(`/api/egress${g ? `?group=${encodeURIComponent(g.id)}` : ""}`)
      .then((d) => {
        const next = new Set((d.paused ?? []).map((a) => a.platform));
        if ([...next].sort().join() !== [...pausedPf].sort().join()) { pausedPf = next; ctx?.render(); }
      })
      .catch(() => {});
  }

  /** 一份文案放进某平台超限吗：规则同后端 copyViolations，数字只来自 work.show 给的 copyLimit。 */
  function violationsOf(limit, c) {
    if (!limit) return [];
    const out = [];
    const title = String(c.title ?? "");
    const body = String(c.body ?? "");
    const tags = c.tags ?? [];
    if (limit.title != null && nChars(title) > limit.title) out.push({ field: "title", text: `${limit.label}的标题最多 ${limit.title} 字，现在 ${nChars(title)} 字。` });
    if (limit.body != null && nChars(body) > limit.body) out.push({ field: "body", text: `${limit.label}的正文最多 ${limit.body} 字，现在 ${nChars(body)} 字。` });
    if (limit.tags?.max != null && tags.length > limit.tags.max) out.push({ field: "tags", text: `${limit.label}的话题最多 ${limit.tags.max} 个，现在 ${tags.length} 个。` });
    if (limit.tags?.each != null) {
      const long = tags.filter((t) => nChars(t) > limit.tags.each);
      if (long.length) out.push({ field: "tags", text: `${limit.label}每个话题最多 ${limit.tags.each} 字，超限的有：${long.join("、")}。` });
    }
    if (limit.combined != null) {
      const total = nChars([title, body, tags.length ? tags.map((t) => "#" + t).join(" ") : ""].filter(Boolean).join("\n"));
      if (total > limit.combined) out.push({ field: "body", text: `${limit.label}的文案（标题、正文、话题合计）最多 ${limit.combined} 字，现在 ${total} 字。` });
    }
    return out;
  }

  function makeEdit(work, cut, focusId) {
    const rows = editableOf(cut);
    if (!rows.length) return;
    const versions = cut.versions ?? [];
    const focus = focusId ? rows.find((p) => p.id === focusId) : null;
    const chosen = state.ver.get(cut.id) ?? versions[0]?.id;
    const vid = focus?.versionId ?? (rows.some((p) => p.versionId === chosen) ? chosen : rows[0].versionId);
    const common = {};
    for (const v of versions) {
      if (!rows.some((p) => p.versionId === v.id)) continue;
      const g = v.generic ?? {};
      common[v.id] = { title: g.title || cut.title, body: g.body ?? "", tags: tagStr(g.tags) };
    }
    const pubs = new Map(rows.map((p) => {
      const own = {};
      for (const f of p.ownFields ?? []) own[f] = f === "tags" ? tagStr(p.tags) : p[f] ?? "";
      return [p.id, { p, own, ownWas: new Set(p.ownFields ?? []), at: planAt(p), atText: planAt(p) == null ? "" : VK.toLocalStamp(planAt(p)), visibility: youtubeVisibility(p) }];
    }));
    return {
      cutId: cut.id, workId: work.id, rev: cut.rev ?? 0, vid, open: new Set(focus ? [focus.id] : []), ask: false,
      common, base: JSON.parse(JSON.stringify(common)), versions, pubs, srv: new Map(), timeErr: new Map(),
      conflicts: new Map(), error: "",
    };
  }

  function startEdit(work, cut, focusId) {
    const ed = makeEdit(work, cut, focusId);
    if (ed) state.ed = ed;
  }

  const edOf = (cutId) => (state.ed && state.ed.cutId === cutId ? state.ed : null);
  const val = (ed, id, f) => ed.pubs.get(id).own[f] ?? ed.common[ed.pubs.get(id).p.versionId]?.[f] ?? "";
  const verOf = (ed, vid) => ed.versions.find((v) => v.id === vid);
  const langOf = (ed, vid) => verOf(ed, vid)?.language ?? "";
  const ownBase = (d, f) => d.ownWas.has(f) ? (f === "tags" ? tagStr(d.p.tags) : d.p[f] ?? "") : undefined;
  const sameOwn = (f, a, b) => (a == null) === (b == null) && sameField(f, a, b);
  const conflictKey = (vid, id, f) => JSON.stringify([vid, id, f]);

  /** 这次动了几处：通用文案的字段、各平台单独写的字段（含改回跟通用）、时间。 */
  function dirtyCount(ed) {
    let n = 0;
    for (const [vid, c] of Object.entries(ed.common)) for (const [f] of FIELDS) if (!sameField(f, c[f], ed.base[vid][f])) n++;
    for (const d of ed.pubs.values()) {
      for (const [f] of FIELDS) if (!sameOwn(f, d.own[f], ownBase(d, f))) n++;
      if (d.at !== planAt(d.p)) n++;
      if (d.visibility !== youtubeVisibility(d.p)) n++;
    }
    return n;
  }

  /**
   * 当场能判的问题，只看这次动过的字段：入库时就有的问题不拦无关的保存（ACC-v3-edit-08）。
   * 平台规则（每日上限、最小间隔、时间已过）只有后端知道：保存被拒时写进 srv / timeErr，在原地显示。
   */
  function errorsOf(ed) {
    const out = [...ed.conflicts.values()];
    for (const [vid, c] of Object.entries(ed.common)) if (!c.title.trim()) out.push({ kind: "empty", vid });
    for (const [id, d] of ed.pubs) {
      const p = d.p;
      const vid = p.versionId;
      const name = pfName(p.platform);
      if (d.own.title != null && !d.own.title.trim()) out.push({ kind: "own", id, vid, field: "title", text: `${name}的标题不能是空的。` });
      const limit = verOf(ed, vid)?.copyLimit?.[p.platform];
      const copy = { title: val(ed, id, "title").trim(), body: val(ed, id, "body").trim(), tags: tagList(val(ed, id, "tags")) };
      const had = violationsOf(limit, { title: p.title, body: p.body, tags: p.tags }).map((v) => v.text);
      for (const v of violationsOf(limit, copy)) {
        if (had.includes(v.text)) continue;
        if (d.own[v.field] != null) out.push({ kind: "own", id, vid, field: v.field, text: v.text });
        else out.push({ kind: "generic", id, vid, field: v.field, text: v.text });
      }
      if (ed.timeErr.has(id)) out.push({ kind: "time", id, vid, ...ed.timeErr.get(id) });
      for (const text of ed.srv.get(id) ?? []) out.push({ kind: "srv", id, vid, text });
    }
    return out;
  }

  const sumOf = (d) => {
    const own = FIELDS.filter(([f]) => d.own[f] != null).map(([, n]) => n);
    return own.length ? `${own.join("、")}是单独写的` : "和通用一样";
  };

  function editHtml(work, cut) {
    const ed = state.ed;
    const one = work.cuts.length === 1;
    // 成片名和作品标题一样时，副标题换成序号，不把标题再写一遍（ACC-layout-03）。
    const cutName = String(cut.title ?? "").trim() === String(work.title ?? "").trim()
      ? `成片 ${work.cuts.findIndex((c) => c.id === cut.id) + 1}` : cut.title;
    const langs = ed.versions.filter((v) => ed.common[v.id]);
    const cm = ed.common[ed.vid];
    const ids = [...ed.pubs.keys()].filter((id) => ed.pubs.get(id).p.versionId === ed.vid).sort((a, b) => orderOf(ed.pubs.get(a).p.platform) - orderOf(ed.pubs.get(b).p.platform));
    const field = (id, f, areaAttr) => (f === "body"
      ? `<textarea ${areaAttr}>${esc(val(ed, id, f))}</textarea>`
      : `<input type="text" ${areaAttr} value="${esc(val(ed, id, f))}">`);
    const rows = ids.map((id) => {
      const d = ed.pubs.get(id);
      const p = d.p;
      const name = pfName(p.platform);
      const open = ed.open.has(id);
      const visibilityField = p.platform === "youtube"
        ? `<div class="fl"><label class="lab" for="p-${esc(id)}-visibility">谁能看到</label></div>` +
          `<select class="yt-visibility" id="p-${esc(id)}-visibility" data-edf="visibility" data-id="${esc(id)}">${Object.entries(YOUTUBE_VISIBILITY).map(([value, label]) =>
            `<option value="${value}"${value === d.visibility ? " selected" : ""}>${label}</option>`).join("")}</select>` +
          `<div data-viserr="${esc(id)}"></div>`
        : "";
      const body = open
        ? `<div class="eb">${FIELDS.map(([f, n]) => `<div class="fl"><label class="lab" for="p-${esc(id)}-${f}">${n}</label><span class="fs" data-fs="${esc(id)}:${f}"></span>` +
            `<button class="link" type="button" data-ed="follow" data-arg="${esc(id)}:${f}">改回跟通用</button></div>` +
            field(id, f, `id="p-${esc(id)}-${f}"${d.own[f] != null ? "" : ' class="fol"'} data-edf="p" data-id="${esc(id)}" data-f="${f}" aria-label="${esc(name)} ${n}"`) +
            `<div data-perr="${esc(id)}:${f}"></div>`).join("")}` +
          `<div class="fl"><label class="lab" for="p-${esc(id)}-at">按时间发的话，什么时候发</label></div>` +
          `<div class="tmr"><input type="datetime-local" id="p-${esc(id)}-at" data-edf="at" data-id="${esc(id)}" value="${esc(d.atText)}"><span class="sub" data-trel="${esc(id)}"></span></div>` +
          `<div data-terr="${esc(id)}"></div>${visibilityField}</div>`
        : "";
      return `<div class="erow"><button class="eh" type="button" data-ed="open" data-arg="${esc(id)}" aria-expanded="${open}">${pfBadge(p.platform)}<span class="nm">${esc(name)}</span>` +
        `<span class="sm" data-sum="${esc(id)}"></span><span class="tm" data-tsum="${esc(id)}"></span></button>${body}</div>`;
    }).join("");
    return `<section class="cp" aria-label="改内容" data-ed-root>` +
      `<div class="cph"><h3>改内容</h3><span class="sub">${one ? "" : esc(cutName)}<span data-dur${one ? "" : ' data-sep="1"'}></span></span>` +
      (langs.length > 1 ? `<span class="seg" role="group" aria-label="改哪个语言版本的文案">${langs.map((v) => `<button type="button" data-ed="lang" data-arg="${esc(v.id)}" aria-pressed="${v.id === ed.vid}">${esc(v.language)}</button>`).join("")}</span>` : "") + `</div>` +
      `<div class="edc"><div class="edt"><h2>通用文案${langs.length > 1 ? " · " + esc(langOf(ed, ed.vid)) : ""}</h2><span class="sub" data-folnote></span></div>` +
      FIELDS.map(([f, n]) => `<label class="lab" for="c-${f}">${n}${f === "tags" ? "（用空格分开）" : ""}</label>` +
        (f === "body" ? `<textarea id="c-${f}" data-edf="c" data-f="${f}">${esc(cm[f])}</textarea>` : `<input type="text" id="c-${f}" data-edf="c" data-f="${f}" value="${esc(cm[f])}">`) +
        `<div data-cerr="${f}"></div>`).join("") + `</div>` +
      `<h2 class="edh2">各平台 · 想让某个平台不一样，点开单独写</h2><div class="rows">${rows}</div>` +
      `<p class="sub" style="margin:8px 0 0">现在发还是按时间发，在确认时选。这里只改时间。</p>` +
      `<div class="cfoot" data-efoot></div></section>`;
  }

  function conflictHtml(ed, id, field) {
    const key = conflictKey(ed.vid, id, field);
    const conflict = ed.conflicts.get(key);
    if (!conflict) return "";
    const choice = (action, label) => `<button class="link" type="button" data-ed="${action}" data-arg="${esc(key)}">${label}</button>`;
    return `<div class="err" style="white-space:pre-wrap;overflow-wrap:anywhere">这里刚在别处改成了「${esc(conflict.shown || "空白")}」 ` +
      choice("keep-mine", "用我的") + " " + choice("use-theirs", "用它的") + "</div>";
  }

  /** 打字时只更新会变的地方，不重画。 */
  function sync() {
    const ed = state.ed;
    const root = document.querySelector("[data-ed-root]");
    if (!ed || !root) return;
    const q = (sel) => root.querySelector(sel);
    const ids = [...ed.pubs.keys()].filter((id) => ed.pubs.get(id).p.versionId === ed.vid);
    const names = (xs) => xs.map((id) => pfName(ed.pubs.get(id).p.platform)).join("、");
    const errs = errorsOf(ed);
    const followAll = ids.filter((id) => !FIELDS.some(([f]) => ed.pubs.get(id).own[f] != null));
    const someOwn = ids.filter((id) => !followAll.includes(id));
    q("[data-folnote]").textContent = [followAll.length && `${names(followAll)}跟通用走，改这里会一起变`, someOwn.length && `${names(someOwn)}有单独写的，那部分不会变`].filter(Boolean).join("；");
    // 通用字段下面：标题不能空；超过某个跟通用的平台的限制时，说是哪个平台、限多少、现在多少，并给「给<平台>单独写一个」。
    for (const [f] of FIELDS) {
      const box = q(`[data-cerr="${f}"]`);
      const mine = errs.filter((e) => e.vid === ed.vid && ((e.kind === "empty" && f === "title") || (e.kind === "generic" && e.field === f)));
      box.innerHTML = mine.map((e) => e.kind === "empty"
        ? '<div class="err">通用标题不能是空的。</div>'
        : `<div class="err">${esc(e.text)}<button class="link" type="button" data-ed="own" data-arg="${esc(e.id)}:${f}">给${esc(pfName(ed.pubs.get(e.id).p.platform))}单独写一个</button></div>`).join("") + conflictHtml(ed, null, f);
    }
    for (const id of ids) {
      const d = ed.pubs.get(id);
      const mine = errs.filter((e) => e.id === id);
      const sm = q(`[data-sum="${CSS.escape(id)}"]`);
      sm.textContent = sumOf(d);
      sm.classList.toggle("own", FIELDS.some(([f]) => d.own[f] != null));
      const ts = q(`[data-tsum="${CSS.escape(id)}"]`);
      ts.textContent = mine.length ? "有要处理的" : d.at == null ? "还没定时间" : when(d.at).text;
      ts.classList.toggle("bad", mine.length > 0);
      ts.classList.toggle("unset", !mine.length && d.at == null);
      if (!ed.open.has(id)) continue;
      for (const [f] of FIELDS) {
        const own = d.own[f] != null;
        const fs = q(`[data-fs="${CSS.escape(id)}:${f}"]`);
        fs.textContent = own ? "单独写的" : "跟通用";
        fs.classList.toggle("own", own);
        q(`[data-ed="follow"][data-arg="${CSS.escape(id)}:${f}"]`).hidden = !own;
        const inp = q(`[data-edf="p"][data-id="${CSS.escape(id)}"][data-f="${f}"]`);
        inp.classList.toggle("fol", !own);
        if (!own && document.activeElement !== inp) inp.value = val(ed, id, f);
        q(`[data-perr="${CSS.escape(id)}:${f}"]`).innerHTML = mine.filter((e) => (e.kind === "own" && e.field === f)).map((e) => `<div class="err">${esc(e.text)}</div>`).join("") + conflictHtml(ed, id, f);
      }
      const rel = q(`[data-trel="${CSS.escape(id)}"]`);
      if (rel) rel.textContent = d.at != null ? when(d.at).text : "";
      q(`[data-terr="${CSS.escape(id)}"]`).innerHTML = mine.filter((e) => e.kind === "time" || e.kind === "srv").map((e) => e.kind === "time"
        ? `<div class="err">${esc(e.text)}${e.use != null ? `<button class="link" type="button" data-ed="use" data-arg="${esc(id)}">用这个时间</button>` : ""}</div>`
        : `<div class="err">${esc(e.text)}</div>`).join("") + conflictHtml(ed, id, "at");
      if (d.p.platform === "youtube") q(`[data-viserr="${CSS.escape(id)}"]`).innerHTML = conflictHtml(ed, id, "visibility");
    }
    for (const b of root.querySelectorAll('[data-ed="lang"]')) {
      const k = errs.filter((e) => e.vid === b.dataset.arg).length;
      const v = verOf(ed, b.dataset.arg);
      b.textContent = v.language + (k ? ` · ${k} 处要处理` : "");
    }
    const n = dirtyCount(ed);
    const { platforms, generics } = payloadOf(ed);
    const timing = [];
    let needsConfirmation = false;
    for (const [id, d] of ed.pubs) {
      const at = platforms[id]?.at;
      if (d.p.state === "queued" && at != null) timing.push(`${pfName(d.p.platform)}改到${when(at).text}，不用再确认`);
      if (d.p.state === "pending_confirm" && (platforms[id] ||
          generics.some((g) => g.vid === d.p.versionId && Object.keys(g.generic).some((field) => d.own[field] == null)))) {
        needsConfirmation = true;
      }
    }
    const note = timing.map((message) => `${message}。`).join("") + (needsConfirmation ? "待确认的稿保存后还要你确认才会发。" : "");
    const foot = q("[data-efoot]");
    const error = ed.error ? `<p class="err" data-edit-error role="status" style="flex:1 1 100%;overflow-wrap:anywhere">${esc(ed.error)}</p>` : "";
    foot.innerHTML = error + (ed.ask
      ? `<span class="ask">放弃这 ${n} 处改动？</span><button class="btn" type="button" data-ed="keep">接着改</button><button class="btn" type="button" data-ed="drop">放弃改动</button>`
      : `<span class="hint">${errs.length ? `<span class="err">还有 ${errs.length} 处要先处理。<button class="link" type="button" data-ed="goerr">带我去</button></span>` : n ? `改了 ${n} 处。${esc(note)}` : "还没有改动。"}</span>` +
        `<button class="link" type="button" data-ed="cancel">取消</button><button class="btn pri lg" type="button" data-ed="save" ${!n || errs.length || ed.saving ? "disabled" : ""}>${ed.saving ? "正在保存…" : "保存改动"}</button>`);
  }

  /** 要退出编辑：没改过直接退；改过了在底栏就地问（接着改 / 放弃改动）。 */
  function cancelEdit() {
    const ed = state.ed;
    if (!ed || actionBlocked()) return;
    if (dirtyCount(ed)) { ed.ask = true; sync(); root()?.querySelector("[data-efoot]")?.scrollIntoView({ block: "nearest" }); }
    else { state.ed = null; ctx?.render(); }
  }
  const root = () => document.querySelector("[data-ed-root]");

  /** 改到一半要去别处（点别的成片）：先问，不静默丢。返回 true 表示已拦下。 */
  function guard() {
    if (actionBlocked()) return true;
    const ed = state.ed;
    if (!ed || !dirtyCount(ed)) { state.ed = null; return false; }
    ed.ask = true;
    ctx?.render();
    root()?.querySelector("[data-efoot]")?.scrollIntoView({ block: "nearest" });
    return true;
  }

  /** 把这次的改动整理成 cut.edit 的参数：只传动过的字段；通用文案按语言版本分开（后端一次改一个语言版本）。 */
  function payloadOf(ed) {
    const platforms = {};
    for (const [id, d] of ed.pubs) {
      const spec = {};
      for (const [f] of FIELDS) if (!sameOwn(f, d.own[f], ownBase(d, f))) {
        spec[f] = d.own[f] == null ? null : f === "tags" ? tagList(d.own[f]) : d.own[f];
      }
      if (d.at !== planAt(d.p) && d.at != null) spec.at = d.at;
      if (d.visibility !== youtubeVisibility(d.p)) spec.visibility = d.visibility;
      if (Object.keys(spec).length) platforms[id] = spec;
    }
    const generics = [];
    for (const [vid, c] of Object.entries(ed.common)) {
      const g = {};
      for (const [f] of FIELDS) if (!sameField(f, c[f], ed.base[vid][f])) g[f] = f === "tags" ? tagList(c[f]) : c[f];
      if (Object.keys(g).length) generics.push({ vid, language: langOf(ed, vid), generic: g });
    }
    return { platforms, generics };
  }

  async function rebaseEdit(ed) {
    const { work } = await VK.work(ed.workId);
    const cut = work.cuts.find((c) => c.id === ed.cutId);
    const latest = cut && makeEdit(work, cut);
    if (!latest) throw new Error("这支成片的状态已变，暂时不能再改。");
    if (latest.common[ed.vid]) latest.vid = ed.vid;
    latest.open = new Set([...ed.open].filter((id) => latest.pubs.has(id)));
    const addConflict = (vid, id, field, shown, useTheirs) => {
      latest.conflicts.set(conflictKey(vid, id, field), { kind: "conflict", vid, id, field, shown, useTheirs });
      if (id) latest.open.add(id);
    };
    const { platforms, generics } = payloadOf(ed);
    for (const { vid, generic } of generics) {
      const draft = latest.common[vid];
      if (!draft) throw new Error("要改的语言版本已变，请核对最新的成片。");
      for (const f of Object.keys(generic)) {
        const mine = ed.common[vid][f];
        const theirs = draft[f];
        if (!sameField(f, theirs, ed.base[vid][f]) && !sameField(f, theirs, mine)) {
          addConflict(vid, null, f, theirs, () => { draft[f] = theirs; });
        }
        draft[f] = mine;
      }
    }
    for (const [id, spec] of Object.entries(platforms)) {
      const draft = latest.pubs.get(id);
      const prev = ed.pubs.get(id);
      if (!draft) throw new Error(`${pfName(prev.p.platform)}这条的状态已变，暂时不能再改。`);
      for (const f of Object.keys(spec)) {
        if (f === "at") {
          const theirs = draft.at;
          const theirText = draft.atText;
          if (theirs !== planAt(prev.p) && theirs !== prev.at) {
            addConflict(draft.p.versionId, id, f, theirText || "还没定时间", () => { draft.at = theirs; draft.atText = theirText; });
          }
          draft.at = prev.at; draft.atText = prev.atText;
          continue;
        }
        if (f === "visibility") {
          const theirs = draft.visibility;
          if (theirs !== youtubeVisibility(prev.p) && theirs !== prev.visibility) {
            addConflict(draft.p.versionId, id, f, YOUTUBE_VISIBILITY[theirs], () => { draft.visibility = theirs; });
          }
          draft.visibility = prev.visibility;
          continue;
        }
        const mine = prev.own[f];
        const theirs = draft.own[f];
        if (!sameOwn(f, theirs, ownBase(prev, f)) && !sameOwn(f, theirs, mine)) {
          const shown = theirs ?? `跟通用：${latest.base[draft.p.versionId]?.[f] || "空白"}`;
          addConflict(draft.p.versionId, id, f, shown, () => {
            if (theirs == null) delete draft.own[f];
            else draft.own[f] = theirs;
          });
        }
        if (mine == null) delete draft.own[f];
        else draft.own[f] = mine;
      }
    }
    ctx?.acceptLatest?.(work);
    return latest;
  }

  async function saveEdit() {
    let ed = state.ed;
    if (!ed || actionBlocked() || errorsOf(ed).length || !dirtyCount(ed)) return;
    const n = dirtyCount(ed);
    let pending = payloadOf(ed);
    const initialGenerics = pending.generics;
    setActionBusy(true);
    ed.error = ""; ed.saving = true; sync();
    let saved = 0;
    let rebased = false;
    try {
      while (true) {
        // 一次写一个语言版本。平台稿的改动与当前语言一起提交，已存的部分更新编辑基线。
        const { platforms, generics } = pending;
        const first = generics[0];
        if (!first && !Object.keys(platforms).length) {
          if (!saved && !rebased) throw new Error("请填写要保存的发布时间。");
          break;
        }
        let res;
        try {
          res = await VK.editCut(ed.cutId, { rev: ed.rev, language: first?.language, generic: first?.generic, platforms });
        } catch (err) {
          if (err.code !== "E_REV_CONFLICT" || rebased) throw err;
          rebased = true;
          ed = state.ed = await rebaseEdit(ed);
          ed.saving = true;
          if (ed.conflicts.size) {
            ed.vid = ed.conflicts.values().next().value.vid;
            ed.error = `${saved ? "前面的改动已保存，还有改动没保存" : "还没保存"}：请为有冲突的字段选择要用的内容。`;
            return;
          }
          if (errorsOf(ed).length) throw new Error("最新内容与这次的改动合在一起后有问题，请检查标出的字段。");
          pending = payloadOf(ed);
          continue;
        }
        saved++;
        ed.rev = res.rev;
        pending = { platforms: {}, generics: generics.slice(1) };
        if (first) for (const f of Object.keys(first.generic)) ed.base[first.vid][f] = ed.common[first.vid][f];
        for (const p of res.publishes ?? []) {
          const d = ed.pubs.get(p.publishId);
          if (!d) continue;
          d.p = { ...d.p, ...p };
          d.ownWas = new Set(p.ownFields ?? []);
          if (Object.hasOwn(platforms, p.publishId)) {
            d.own = Object.fromEntries([...d.ownWas].map((f) => [f, ownBase(d, f)]));
            d.at = planAt(d.p);
            d.atText = d.at == null ? "" : VK.toLocalStamp(d.at);
            d.visibility = youtubeVisibility(d.p);
          }
        }
      }
      const kept = [...ed.pubs.values()].filter((d) => initialGenerics.some((g) => g.vid === d.p.versionId) && d.ownWas.size).map((d) => pfName(d.p.platform));
      state.ed = null;
      window.VKShell?.toast(kept.length ? `改好了。${[...new Set(kept)].join("、")}有单独写的，那部分没变` : `改好了 ${n} 处`);
      try {
        await ctx?.reload();
      } catch (err) {
        state.ed = ed;
        ed.error = `改动已保存，但没能刷新：${err.message || "请刷新页面再看。"}`;
      }
    } catch (err) {
      const reason = err.code === "E_REV_CONFLICT" ? "这支成片又在别处改了，请再点一次「保存改动」。" : err.message || "请再试一次。";
      ed.error = `${saved ? "只存上了一部分" : "没保存成功"}：${reason}`;
      if ((err.code === "E_TIME_PAST" || err.code === "plan_daily_cap" || err.code === "plan_min_gap") && err.publishId && ed.pubs.has(err.publishId)) {
        ed.timeErr.set(err.publishId, { text: err.message, use: err.suggestedAt ?? null });
        ed.open.add(err.publishId);
        ed.vid = ed.pubs.get(err.publishId).p.versionId;
      } else if (Array.isArray(err.problems) && err.problems.length) {
        for (const pr of err.problems) {
          if (!ed.pubs.has(pr.publishId)) continue;
          ed.srv.set(pr.publishId, [...(ed.srv.get(pr.publishId) ?? []), pr.message]);
          ed.open.add(pr.publishId);
        }
        ed.vid = ed.pubs.get(err.problems[0].publishId)?.p.versionId ?? ed.vid;
      }
    } finally {
      setActionBusy(false);
      if (state.ed) {
        ed.saving = false;
        ctx?.render();
      }
    }
  }

  function editClick(el) {
    if (actionBlocked()) return;
    const ed = state.ed;
    const d = el.dataset;
    const redraw = () => ctx?.render();
    const cutForArg = (cur, arg) => (arg && cur?.work?.cuts?.find((c) => c.publishes?.some((p) => p.id === arg))) || cur?.cut || null;
    if (d.ed === "start") {
      const cur = ctx?.current();
      const targetCut = cutForArg(cur, d.arg);
      if (!targetCut) return;
      if (state.ed && dirtyCount(state.ed) && state.ed.cutId !== targetCut.id) return void guard();
      startEdit(cur.work, targetCut, d.arg || null);
      redraw();
      document.querySelector(d.arg ? `[data-ed="open"][data-arg="${CSS.escape(d.arg)}"]` : '[data-edf="c"][data-f="title"]')?.focus();
      return;
    }
    if (d.ed === "fix") {
      const f = d.field || "title";
      const cur = ctx?.current();
      const targetCut = cutForArg(cur, d.arg);
      if (!targetCut) return;
      if (state.ed && dirtyCount(state.ed) && state.ed.cutId !== targetCut.id) return void guard();
      startEdit(cur.work, targetCut, d.arg);
      const e2 = state.ed;
      const entry = e2?.pubs.get(d.arg);
      if (entry && entry.own[f] == null) {
        const value = f === "tags" ? tagStr(entry.p.tags) : entry.p[f];
        entry.own[f] = value ?? "";
      }
      redraw();
      document.querySelector(`[data-edf="p"][data-id="${CSS.escape(d.arg)}"][data-f="${CSS.escape(f)}"]`)?.focus();
      return;
    }
    if (d.ed === "confirm") {
      // 两个按钮各自就是一次确认：「现在发」立刻开始，「按时间发」按各行的时间（ACC-confirm-fb-07）。
      const mode = d.arg === "now" ? "now" : "scheduled";
      if (ctx?.confirm) { ctx.confirm(mode, el); return; }
      const cur = ctx?.current();
      if (!cur?.cut) return;
      const batch = batchOf(cur.cut);
      const confirm = (chosen, error) => ctx.act(async () => {
        if (error) throw error;
        const res = chosen ?? await VK.approveCut(cur.cut.id, mode, seenOf(batch));
        const held = res.held ?? [];
        // 暂停期间确认：不说「现在开始发」，说其中几条等位置处理完再发（ACC-v3-egress-05）。
        const waitN = pausedOf(batchOf(cur.cut)).length;
        // 提示条只是提醒；原因同时留在被挡住的那一行上，刷新后还在（ACC-confirm-fb-08）。
        const heldLines = held.map((h) => `${pfName(h.platform)} ${mode === "now" ? "现在发不了" : "不能按这个时间发"}：${h.reason}`);
        const skippedBlocked = res.blocked ?? [];
        const blockedNote = skippedBlocked.length && (res.message ?? [`已确认 ${res.approved?.length ?? 0} 条`,
          ...skippedBlocked.map((b) => `${pfName(b.platform)}：${b.reason}，没带上`)].join("；"));
        const loginLines = [...new Set((res.approved ?? []).filter((p) => p.waitingForLogin).map((p) => reloginText(p.platform)))];
        if (heldLines.length || blockedNote || loginLines.length) window.VKShell?.toast([blockedNote, ...heldLines, ...loginLines].filter(Boolean).join("；"));
        else if (waitN) window.VKShell?.toast(`已确认，其中 ${waitN} 条等位置处理完再发`);
        else if (mode === "now") window.VKShell?.toast("已确认，现在开始发");
        else window.VKShell?.toast("已确认，会按时间发");
      }, null, { advance: true });
      if (mode === "scheduled" && needsTime(batch)) chooseTime({ title: cur.work?.title ?? cur.cut.title, rows: batch, anchor: el, done: confirm });
      else confirm();
      return;
    }
    if (!ed) return;
    switch (d.ed) {
      case "lang": ed.vid = d.arg; break;
      case "open": ed.open.has(d.arg) ? ed.open.delete(d.arg) : ed.open.add(d.arg); break;
      case "follow": { const [id, f] = d.arg.split(":"); delete ed.pubs.get(id).own[f]; ed.srv.delete(id); break; }
      case "own": {
        const [id, f] = d.arg.split(":");
        ed.pubs.get(id).own[f] = ed.common[ed.pubs.get(id).p.versionId][f];
        ed.open.add(id);
        redraw();
        document.querySelector(`[data-edf="p"][data-id="${CSS.escape(id)}"][data-f="${f}"]`)?.focus();
        sync();
        return;
      }
      case "use": { const e = ed.timeErr.get(d.arg); if (e?.use != null) { const x = ed.pubs.get(d.arg); x.at = e.use; x.atText = VK.toLocalStamp(e.use); ed.timeErr.delete(d.arg); } break; }
      case "keep-mine":
      case "use-theirs": {
        const conflict = ed.conflicts.get(d.arg);
        if (d.ed === "use-theirs") conflict?.useTheirs();
        ed.conflicts.delete(d.arg);
        if (!ed.conflicts.size) ed.error = "";
        break;
      }
      case "goerr": {
        const e = errorsOf(ed)[0];
        if (!e) return;
        ed.vid = e.vid;
        if (e.id) ed.open.add(e.id);
        redraw();
        const target = e.id == null || e.kind === "generic"
          ? document.querySelector(`[data-edf="c"][data-f="${e.field ?? "title"}"]`)
          : document.querySelector(`[data-ed="open"][data-arg="${CSS.escape(e.id)}"]`);
        target?.scrollIntoView({ block: "center" });
        target?.focus();
        return;
      }
      case "cancel": return void cancelEdit();
      case "keep": ed.ask = false; break;
      case "drop": state.ed = null; window.VKShell?.toast("已放弃未保存的改动"); break;
      case "save": return void saveEdit();
      default: return;
    }
    redraw();
  }

  function bindEdit() {
    document.addEventListener("click", (e) => {
      const restore = e.target.closest?.("[data-restore-pub]");
      if (restore && ctx) {
        ctx.act(() => VK.restorePublish(restore.dataset.restorePub), "已恢复为待确认", { keepCut: true });
        return;
      }
      const choice = e.target.closest?.("[data-skip-pub],[data-unskip-pub]");
      if (choice && ctx) {
        const { skipPub, unskipPub } = choice.dataset;
        ctx.act(() => skipPub ? VK.skipPublish(skipPub) : VK.unskipPublish(unskipPub), null, { keepCut: true });
        return;
      }
      const el = e.target.closest?.("[data-ed]");
      if (el) editClick(el);
      // 点击时由确认命令重算时段，沿用实际排上的时间报回执（ACC-flowfix-03）。
      const slot = e.target.closest?.("[data-slot-publish]");
      if (slot && ctx) {
        const { slotPublish: publishId, slotAt, slotSeen: seen, slotPlatform: platform } = slot.dataset;
        const placed = (chosen, error) => ctx.act(async () => {
          if (error) throw error;
          const { approved: [item] } = chosen ?? await VK.request("/api/publishes/approve", {
            method: "POST", body: { publishId, when: "next_available" },
          });
          window.VKShell?.toast(item.waitingForLogin ? reloginText(item.platform) : `已排到 ${when(item.scheduledAt).text}`);
        }, null, { advance: true });
        // 没人定过时间的先选时间再确认，不直接排上（ACC-user-time-02）。
        if (seen) chooseTime({ title: `${pfName(platform)} · 按这个时间发`, publishId, anchor: slot, done: placed, rows: [{ platform, state: "pending_confirm", timeSource: "system", suggestedAt: Number(slotAt), seen }] });
        else placed();
        return;
      }
      // 「补上」：调已有的 plan apply，只建缺的；成功后重新读，这一行变成平台稿行（ACC-confirm-fb-04）。
      const miss = e.target.closest?.("[data-miss]");
      if (miss && ctx) {
        const { miss: accountId, cut } = miss.dataset;
        ctx.act(async () => {
          const r = await VK.applyPlan(cut, [accountId]);
          if (!r.created?.length) throw new Error(r.rejected?.[0]?.reason ?? "没有补上");
        }, "补上了，这条平台稿等你确认");
      }
    });
    document.addEventListener("input", (e) => {
      const ed = state.ed;
      const t = e.target;
      const kind = t?.dataset?.edf;
      if (!ed || !kind || actionBusy) return;
      if (kind === "c") ed.common[ed.vid][t.dataset.f] = t.value;
      else if (kind === "p") { ed.pubs.get(t.dataset.id).own[t.dataset.f] = t.value; ed.srv.delete(t.dataset.id); }
      else if (kind === "visibility") ed.pubs.get(t.dataset.id).visibility = t.value;
      else if (kind === "at") {
        const x = ed.pubs.get(t.dataset.id);
        const ms = t.value ? VK.fromLocalStamp(t.value) : null;
        x.atText = t.value;
        x.at = Number.isFinite(ms) ? ms : null;
        ed.timeErr.delete(t.dataset.id);
      }
      ed.ask = false;
      sync();
    });
    // Esc 等于取消，焦点在哪都有效。
    document.addEventListener("keydown", (e) => {
      if (state.ed && e.key === "Escape" && root()) { e.preventDefault(); cancelEdit(); }
    });
    // 关页面或跳走前浏览器拦一下。
    window.addEventListener("beforeunload", (e) => {
      if (state.ed && dirtyCount(state.ed)) { e.preventDefault(); e.returnValue = ""; }
    });
    // 页面重画后把底栏和各处提示补上（重画只出骨架）。
    new MutationObserver(() => { if (state.ed && root() && !root().dataset.synced) { root().dataset.synced = "1"; sync(); } }).observe(document.documentElement, { childList: true, subtree: true });
  }
  state.ed = state.ed ?? null;
  bindEdit();
  bindReview();

  // 两个按钮各自就是一次确认，与作品页顶部确认条共用（ACC-confirm-fb-07 / ACC-v3-fid-05）。
  const confirmButtons = ({ count, disabled = false, skipAttrs = "", skipLabel = "先不发", scheduledClass = "btn" }) => {
    const nowText = count === 1 ? "现在发" : `现在发这 ${count} 条`;
    return `<button class="link" type="button" ${skipAttrs}>${esc(skipLabel)}</button>` +
      `<button class="${scheduledClass}" type="button" data-ed="confirm" data-arg="scheduled"${disabled ? " disabled" : ""}>按时间发</button>` +
      `<button class="btn pri lg" type="button" data-ed="confirm" data-arg="now"${disabled ? " disabled" : ""}>${nowText}</button>`;
  };

  function confirmPanel(work, cut) {
    if (!cut) return "";
    if (edOf(cut.id)) return editHtml(work, cut);
    const versions = cut.versions ?? [];
    const showVers = versions.length > 1;
    const solo = soloOf(cut).sort((a, b) => orderOf(a.platform) - orderOf(b.platform));
    const rest = cut.publishes.filter((p) => !solo.includes(p)).sort((a, b) => orderOf(a.platform) - orderOf(b.platform));
    const batch = batchOf(cut);
    const one = work.cuts.length === 1;
    const allSkipped = cut.publishes.some((p) => p.state === "skipped") && pending(cut).length === 0;
    const confirmed = cut.publishes.filter((p) => p.state === "queued").length;
    const confirmedAt = cut.publishes.filter((p) => p.state === "queued" && !p.waitingForLogin && !sendingNow(p)).length;
    const waitingForLogin = cut.publishes.filter((p) => p.waitingForLogin).length;
    const anyOpen = pending(cut).length > 0;
    const editable = editableOf(cut);

    const rows = rest.map((p) => {
      const isPub = ["published", "published_limited"].includes(p.state);
      const w = when(isPub && p.publishedAt != null ? p.publishedAt : planAt(p));
      const name = pfName(p.platform);
      const bad = canDrop(p) && !p.coveredBy;
      const missed = reconfirmReason(p);
      const late = p.shifted && p.state === "pending_confirm" && !missed ? `<span class="sub"> · 原定${esc(when(p.originalAt).text)}，已顺延</span>` : "";
      const nowCol = sendingNow(p);
      const stopped = pausedPf.has(p.platform) && ["pending_confirm", "queued"].includes(p.state);
      const tm = stopped ? "暂停中" : nowCol ? "现在发" : w.text;
      const probs = p.state === "pending_confirm" && blocked(p);
      const hasCopyFix = probs && p.blockers.some(isCopyBlocker);
      // 带问题的行：时间格换成问题和动作，不再显示时间（ACC-confirm-fb-05）。
      const timeCell = p.waitingForLogin
        ? `<span class="tm pbk">${esc(reloginText(p.platform))} ${reloginLink(loginAccountId(p))}</span>`
        : probs
        ? `<span class="tm pbk" role="alert">${blockerHtml(p)}</span>`
        : nowBlocked(p)
          ? `<span class="tm pbk" role="alert">${nowBlockHtml(p)}</span>`
          : `<span class="tm${!nowCol && planAt(p) == null && !isPub ? " unset" : ""}">${esc(tm)}</span>`;
      return `<div class="prow ${p.state === "skipped" ? "off" : ""} ${bad || probs || nowBlocked(p) ? "bad" : ""}">${pfBadge(p.platform, bad || probs || nowBlocked(p) ? "err" : ["published", "published_limited"].includes(p.state) ? "" : "off")}` +
        `<span class="nm">${esc(name)}</span>` +
        `<button class="ti tog" type="button" data-more="${esc(p.id)}" aria-expanded="${isOpen(p.id)}" title="${esc(p.title)}">${esc(p.title)}${late}</button>` +
        `${timeCell}${rowState(p, hasCopyFix)}${duplicateHint(p, hasCopyFix)}` +
        (loginAdvisory(p) ? `<div class="sub" style="grid-column:1/-1">${pendingLoginHtml(p)}</div>` : "") +
        (missed ? `<div class="sub" style="grid-column:1/-1">${esc(missed)}</div>` : "") +
        (resultUnconfirmed(p) ? `<div class="sub" style="grid-column:1/-1"><p>${reviewTitle(p)}</p>${reviewActions(p)}</div>` : "") +
        (legacyDirectDraft(p) ? `<div class="sub" style="grid-column:1/-1">${esc(legacyDraftNote(p))} <button class="btn" type="button" data-drop="${esc(p.id)}">取消</button></div>` : "") +
        `${isOpen(p.id) ? detHtml(p) : ""}</div>`;
    }).join("");
    // 没生成平台稿的账号各占一行，灰一档；入库时没生成的带「补上」（ACC-confirm-fb-04）。
    const missRows = (cut.missing ?? []).map((m) =>
      `<div class="prow off miss">${pfBadge(m.platform, "off")}<span class="nm">${esc(pfName(m.platform))}</span>` +
      `<span class="ti">${esc(String(m.reason ?? "").replace(/^[^·]*·\s*/, ""))}</span>` +
      `${m.canApply ? `<button class="btn" type="button" data-miss="${esc(m.accountId)}" data-cut="${esc(cut.id)}">补上</button>` : ""}</div>`).join("");

    const soloBlocks = solo.map((p) => tkHtml(p, work)).join("");

    const stoppedBatch = pausedOf([...batch, ...solo.filter((p) => p.state === "pending_confirm")]);
    const stopNote = stoppedBatch.length ? `${[...new Set(stoppedBatch.map((p) => pfName(p.platform)))].join("、")}的出口位置变了，先暂停发布：确认后会等位置处理完再发。` : "";
    const confirmedPaused = pausedOf(cut.publishes.filter((p) => p.state === "queued" && !p.waitingForLogin)).length;
    const confirmedNote = [
      waitingForLogin ? `${waitingForLogin} 条等重新登录后发` : "",
      confirmedPaused ? `${confirmedPaused} 条等位置处理完再发` : "",
    ].filter(Boolean).join("，");
    // 底栏条数只算能确认的。被排除的平台只在这里汇总，具体原因留在行上。
    const heldBack = [...blockedBatchOf(cut), ...solo.filter((p) => p.state === "pending_confirm" && blocked(p))];
    const heldNote = heldBack.length ? `有 ${heldBack.length} 条要先改才能发：${[...new Set(heldBack.map((p) => pfName(p.platform)))].join("、")}` : "";
    const repeated = [...new Set(pending(cut).filter((p) => duplicateNotes(p).length).map((p) => pfName(p.platform)))];
    const repeats = repeated.length ? `<span class="hint" role="status">${repeated.map((name) => `${esc(name)}会发两条同一个作品`).join("。")}</span>` : "";
    // 底栏：这支先不发（链接）、按时间发（次按钮）、现在发这 N 条（主按钮）。一条时不带条数（ACC-confirm-fb-07）。
    const foot = (batch.length || blockedBatchOf(cut).length)
      ? `<div class="cfoot">${heldNote ? `<span class="hint pbk-note" role="status">${esc(heldNote)}</span>` : ""}${repeats}<span class="hint">${stopNote ? esc(stopNote) : "「现在发」确认后马上开始发；「按时间发」确认之后才排进发布，没确认的到时间也不会发。"}</span>` +
        `${confirmButtons({ count: batch.length, disabled: !batch.length, skipAttrs: `data-skip="${esc(cut.id)}"`, skipLabel: one ? "先不发" : "这支先不发" })}</div>`
      : allSkipped
        ? `<div class="cfoot"><div class="done-note">这支先不发。以后可以在作品里再确认。</div></div>`
        : confirmed
          ? `<div class="cfoot"><div class="done-note">${one ? "" : esc(cut.title) + "的 "}${confirmed} 条已确认，${confirmedNote ? `其中 ${confirmedNote}` : confirmedAt ? "会按时间发" : "正在发"}。</div></div>`
          : repeats ? `<div class="cfoot">${repeats}</div>` : "";

    return `<section class="cp" aria-label="${esc(cut.title)}">` +
      `<div class="cph"><h3>${esc(cut.title)}</h3><span class="sub" data-dur></span>` +
      `<span class="vers">${showVers ? versions.map((v) => `<button class="btn" type="button" data-ver="${esc(cut.id)}:${esc(v.id)}" aria-pressed="${(state.ver.get(cut.id) ?? versions[0].id) === v.id}">${esc(v.language)}</button>`).join("") : ""}` +
      `${editable.length ? '<button class="btn edit" type="button" data-ed="start" data-arg="">改内容</button>' : ""}</span></div>` +
      mediaBox(cut) + coverRow(cut) +
      (anyOpen ? `<div class="ai">${work.ai_generated === false ? "" : "AI 生成的内容，每个平台都会按要求标注。"}标题、正文、话题和时间是建议，想改再改。</div>` : "") +
      `<div class="rows">${rows}${missRows}</div>${soloBlocks}${foot}</section>`;
  }

  // ── TikTok 官方接口：发布设置面板（审核演示，#173）─────────────────────────────
  // 和提交给 TikTok 审核的说明逐句一致：隐私级别来自 creator_info、不预选、没选不能发；
  // 评论 / 合拍 / 拼接默认全关，creator_info 不允许的置灰；文案可改；AI 生成标记可见；
  // 两个按钮 Post / Send to TikTok drafts；发完显示进度与结果；不加水印。
  // 设置存在这条平台稿上（publish.edit），页面刷新也不丢；这里的 store 只存还没提交的草稿输入。
  const TK = (window.__vkTk = window.__vkTk || { pubs: new Map(), accounts: null, creators: new Map(), bound: false });
  const PRIVACY_LABEL = {
    SELF_ONLY: "仅自己可见", PUBLIC_TO_EVERYONE: "所有人可见",
    MUTUAL_FOLLOW_FRIENDS: "互相关注的朋友", FOLLOWER_OF_CREATOR: "我的粉丝",
  };
  const TK_RUNNING = new Set(["queued", "auto_running", "draft_running"]);
  const TK_DONE = new Set(["published", "published_limited", "draft_pending", "failed", "blocked", "expired", "notify_pending", "skipped", "canceled"]);
  const TK_DISCLOSURE_REQUIRED = "开启商业内容后，请至少选择自有品牌或付费合作。";
  const TK_BRANDED_PRIVATE = "付费合作不能设为仅自己可见。";
  const TK_PROCESSING = "TikTok 处理视频需要几分钟，处理完成后才会显示在你的主页上。";
  const tkOf = (id, saved = {}) => {
    if (!TK.pubs.has(id)) TK.pubs.set(id, {
      privacy: saved.privacy_level ?? "",
      comment: saved.allow_comment === true, duet: saved.allow_duet === true, stitch: saved.allow_stitch === true,
      commercial: saved.commercial_content === true,
      brandOrganic: saved.commercial_content === true && saved.brand_organic_toggle === true,
      brandContent: saved.commercial_content === true && saved.brand_content_toggle === true,
      caption: saved.caption ?? null, busy: false, live: null, msg: "", workId: null, polling: false,
    });
    return TK.pubs.get(id);
  };

  function tkAgreement(paid) {
    const music = '<a class="link" href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noopener">Music Usage Confirmation</a>';
    const policy = '<a class="link" href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noopener">Branded Content Policy</a>';
    return `<div lang="en">By posting, you agree to TikTok's ${paid ? `${policy} and ` : ""}${music}${paid ? "." : ""}</div>` +
      `<div>发布即表示你同意 TikTok 的${paid ? "《品牌内容政策》和" : ""}《音乐使用确认》。</div>`;
  }

  function tkDisclosureProblem(t) {
    if (!t.commercial) return "";
    if (!t.brandOrganic && !t.brandContent) return TK_DISCLOSURE_REQUIRED;
    return t.brandContent && t.privacy === "SELF_ONLY" ? TK_BRANDED_PRIVATE : "";
  }

  const findTkAccount = (accounts, handle) => accounts.find((a) => a.platform === "tiktok-api" && a.handle === handle);

  async function tkAccountOf(p) {
    if (!TK.accounts) TK.accounts = (await VK.request("/api/accounts")).accounts ?? [];
    return findTkAccount(TK.accounts, p.handle) ?? null;
  }

  function tkStatus(p, t) {
    const state = TK_DONE.has(p.state) ? p.state : t.live?.state ?? p.state;
    const err = t.live?.error ?? p.error;
    if (state === "queued" && (t.live?.waitingForLogin ?? p.waitingForLogin)) {
      return ["", esc(reloginText("tiktok")), `${reloginLink(t.live?.accountId ?? loginAccountId(p))} ${withdraw(p.id)}`];
    }
    if (state === "published" || state === "published_limited") {
      const url = t.live?.url ?? p.url;
      return ["done", "已发布到 TikTok。", url ? `<a class="link" href="${esc(url)}" target="_blank" rel="noopener">打开这条视频</a>` : ""];
    }
    if (state === "draft_pending") return ["done", "已送到 TikTok 草稿箱。", "打开 TikTok App → 收件箱，在 App 里编辑并发布；这还不算已发布。"];
    if (TK_RUNNING.has(state) && t.waitingLong) return ["run", "还在处理，TikTok 有时要十几分钟，好了会在这里更新", state === "queued" ? withdraw(p.id) : ""];
    const processing = (t.live?.mode ?? p.mode) === "draft" ? "" : TK_PROCESSING;
    if (state === "queued") return ["run", "已确认，排队中，马上开始上传…", [processing, withdraw(p.id)].filter(Boolean).join(" ")];
    if (state === "auto_running" || state === "draft_running") return ["run", "正在发，停不下来了", processing];
    if (p.coveredBy && canDrop({ state })) return ["", "已用另一支发", ""];
    if (["failed", "blocked", "expired"].includes(state)) return ["bad", "没发出去。", esc(err?.message ?? "原因还没记下来；在作品页能看到经过")];
    if (resultUnconfirmed({ state, error: err })) return ["bad", reviewMessage, reviewActions(p)];
    if (state === "notify_pending") return ["bad", "需要你处理，没有自动发。", esc(err?.message ?? "")];
    if (state === "skipped") return ["", skippedRow(p), ""];
    if (state === "canceled") return ["", canceledRow(p), ""];
    return null;
  }

  function tkHtml(p, work) {
    const t = tkOf(p.id, p.tiktok);
    t.workId = work.id;
    if (t.caption == null) t.caption = p.title ?? "";
    if (p.state === "canceled" || (p.state === "pending_confirm" && (t.live?.state === "canceled" || reconfirmReason(p)))) t.live = null;
    if (!t.polling && TK_RUNNING.has(p.state)) t.live = { state: p.state, mode: p.mode, error: p.error, url: p.url, waitingForLogin: Boolean(p.waitingForLogin), accountId: loginAccountId(p) };
    const status = tkStatus(p, t);
    const account = findTkAccount(VK.snapshot?.()?.accounts ?? [], p.handle);
    const name = account ? account.platform_name || account.display_name : p.accountName;
    const head = `<div class="sh">${pfBadge("tiktok")}TikTok${name ? ` · ${esc(name)}` : ""}</div>`;
    if (status) {
      const [cls, line, more] = status;
      return `<div class="solo tkset ${cls}"${p.state === "skipped" ? ' style="background:var(--hover);border-color:var(--line)"' : ""} data-tk="${esc(p.id)}" data-handle="${esc(p.handle)}">${head}` +
        `<div class="tk-res ${cls}" role="status" aria-live="polite"><b>${line}</b>${more ? `<div class="tk-more">${more}</div>` : ""}` +
        `${cls === "run" ? '<div class="tk-bar" aria-hidden="true"><i></i></div>' : ""}</div></div>`;
    }
    const c = TK.creators.get(p.id) ?? null;
    const tkProb = blocked(p) ? `<div class="pbk" role="alert">${blockerHtml(p)}</div>` : "";
    const login = loginAdvisory(p) ? `<div class="tk-note">${pendingLoginHtml(p)}</div>` : "";
    const missed = reconfirmReason(p);
    const schedule = p.state === "pending_confirm" && p.shifted
      ? `<div class="tk-note">建议发布时间 ${esc(when(p.scheduledAt).text)}（原定${esc(when(p.originalAt).text)}，已顺延）</div>` : "";
    return `<div class="solo tkset" data-tk="${esc(p.id)}" data-handle="${esc(p.handle)}" data-account-id="${esc(loginAccountId(p))}"${blocked(p) ? " data-tk-blocked" : ""}>${head}${tkProb}${duplicateHint(p)}${login}${missed ? `<div class="tk-note">${esc(missed)}</div>` : ""}${schedule}` +
      `<div class="tk-note">发之前由你来选：隐私级别、谁能互动、文案。没选隐私级别不能 Post。</div>` +
      `<div class="tk-grid" data-tk-form>${tkForm(p, t, c)}</div>` +
      (work.ai_generated === false ? "" : `<div class="tk-ai"><b>AI 生成</b><span>这支视频是 AI 生成的，发布时会带 TikTok 的 AI 生成标记（is_aigc）。</span></div>`) +
      `<div class="tk-wm">不加水印。</div>` +
      `<div class="tk-note" data-tk-agreement="${t.commercial && t.brandContent}">${tkAgreement(t.commercial && t.brandContent)}</div>` +
      `<div class="acts"><button class="btn" type="button" data-tk-post="${esc(p.id)}" aria-describedby="tk-why-${esc(p.id)}" disabled>Post</button>` +
      `<button class="btn" type="button" data-tk-draft="${esc(p.id)}" disabled>Send to TikTok drafts</button>` +
      `${skipButton(p)}<span class="tk-why" id="tk-why-${esc(p.id)}" data-tk-why role="status"></span></div>` +
      `<div class="tk-res" data-tk-msg role="status" aria-live="polite">${esc(t.msg)}</div></div>`;
  }

  /** 表单：选项与开关是否允许只来自 creator_info；还没拿到时显示读取中，按钮不可用。 */
  function tkForm(p, t, c) {
    if (!c) return `<div class="tk-load">正在向 TikTok 读取这个账号现在能选的设置…</div>`;
    if (c.error) return `<div class="tk-load bad">读不到 TikTok 的发布设置：${esc(c.error)}${/重新登录|授权|connect/i.test(c.error) ? ' <a class="link" href="/system.html">去系统页重新连接</a>' : ""}</div>`;
    const opts = (c.privacyLevelOptions ?? []).map((v) =>
      `<option value="${esc(v)}"${t.privacy === v ? " selected" : ""}>${esc(v)}${PRIVACY_LABEL[v] ? " · " + esc(PRIVACY_LABEL[v]) : ""}</option>`).join("");
    const tog = (key, label, off) =>
      `<label class="tk-tg${off ? " off" : ""}"><input type="checkbox" data-tk-tg="${key}"${t[key] && !off ? " checked" : ""}${off ? " disabled" : ""}>` +
      `<span>${label}${off ? '<em>TikTok 对这个账号不允许</em>' : ""}</span></label>`;
    return `<label class="tk-f"><span class="tk-l">隐私级别</span>` +
      `<select class="tk-sel" data-tk-privacy aria-label="隐私级别"><option value=""${t.privacy ? "" : " selected"}>请选择…</option>${opts}</select></label>` +
      `<fieldset class="tk-f"><legend class="tk-l">允许其他人</legend><div class="tk-tgs">` +
      tog("comment", "评论", c.commentDisabled) + tog("duet", "合拍（Duet）", c.duetDisabled) + tog("stitch", "拼接（Stitch）", c.stitchDisabled) +
      `</div></fieldset>` +
      `<label class="tk-f wide"><span class="tk-l">文案</span><textarea class="tk-ta" data-tk-caption rows="2" maxlength="2200" aria-label="文案">${esc(t.caption)}</textarea></label>` +
      `<fieldset class="tk-f wide"><legend class="tk-l">商业内容披露</legend>` +
      `<label class="tk-tg"><input type="checkbox" role="switch" data-tk-tg="commercial"${t.commercial ? " checked" : ""}><span>商业内容</span></label>` +
      `<div data-tk-disclosure${t.commercial ? "" : " hidden"}><div class="tk-tgs">` +
      tog("brandOrganic", "自有品牌（Your brand）", false) + tog("brandContent", "付费合作（Branded content）", false) +
      `</div><div class="tk-meta" data-tk-private-note role="status" hidden>${TK_BRANDED_PRIVATE}</div>` +
      `<div class="tk-meta" data-tk-label role="status"></div></div></fieldset>` +
      (c.maxVideoPostDurationSec ? `<div class="tk-meta wide">这个账号一条最长 ${esc(c.maxVideoPostDurationSec)} 秒。</div>` : "");
  }

  function tkSync(box) {
    const id = box.dataset.tk;
    const t = tkOf(id);
    const post = box.querySelector("[data-tk-post]");
    const draft = box.querySelector("[data-tk-draft]");
    const why = box.querySelector("[data-tk-why]");
    if (!post) return;
    const c = TK.creators.get(id);
    const ready = Boolean(c && !c.error);
    const options = c?.privacyLevelOptions ?? [];
    const disclosureProblem = tkDisclosureProblem(t);
    const reason = disclosureProblem || (!options.includes(t.privacy) ? "先选隐私级别，没选不能 Post" : "");
    const blocked = box.hasAttribute("data-tk-blocked");
    post.disabled = t.busy || !ready || blocked || Boolean(reason);
    draft.disabled = t.busy || !ready || blocked;
    why.textContent = ready && !t.busy ? reason : "";
    why.dataset.errorCode = ready && !t.busy && disclosureProblem ? "platform_reject" : "";
    if (!ready) return;

    const paid = t.commercial && t.brandContent;
    box.querySelector("[data-tk-disclosure]").hidden = !t.commercial;
    const privateOption = box.querySelector('[data-tk-privacy] option[value="SELF_ONLY"]');
    if (privateOption) privateOption.disabled = paid;
    const branded = box.querySelector('[data-tk-tg="brandContent"]');
    const privateOnly = options.length > 0 && options.every((value) => value === "SELF_ONLY");
    const privateBlocked = t.privacy === "SELF_ONLY" || privateOnly;
    branded.disabled = privateBlocked;
    branded.closest("label").classList.toggle("off", branded.disabled);
    box.querySelector("[data-tk-private-note]").hidden = !(privateBlocked || (paid && privateOption));
    box.querySelector("[data-tk-label]").textContent = paid ? "TikTok 会标为 Paid partnership（付费合作）。"
      : t.commercial && t.brandOrganic ? "TikTok 会标为 Promotional content（推广内容）。" : "";
    const agreement = box.querySelector("[data-tk-agreement]");
    if (agreement.dataset.tkAgreement !== String(paid)) {
      agreement.innerHTML = tkAgreement(paid);
      agreement.dataset.tkAgreement = String(paid);
    }
  }

  async function tkLoadCreator(box) {
    const id = box.dataset.tk;
    if (TK.creators.has(id)) return;
    try {
      const acc = await tkAccountOf({ handle: box.dataset.handle });
      if (!acc) throw new Error("没找到这个 TikTok 账号，先在系统页 Connect TikTok");
      const c = await VK.request(`/api/accounts/${encodeURIComponent(acc.id)}/creator`);
      TK.creators.set(id, { ...c, accountId: acc.id });
    } catch (err) {
      TK.creators.set(id, { error: err.message || "没成功" });
    }
    // 等待期间页面可能已重画：按 id 重新找当前的盒子。
    const now = document.querySelector(`[data-tk="${CSS.escape(id)}"]`);
    const form = now?.querySelector("[data-tk-form]");
    if (form) form.innerHTML = tkForm({ id }, tkOf(id), TK.creators.get(id));
    if (now) tkSync(now);
  }

  async function tkPoll(id) {
    const t = tkOf(id);
    if (t.polling || !t.workId) return;
    const started = Date.now();
    t.polling = true;
    try {
      for (;;) {
        // 暂时读不到进度时保留现有状态，等下一次查询。
        const work = await VK.work(t.workId).catch(() => null);
        const row = work?.work?.cuts?.flatMap((cut) => cut.publishes).find((p) => p.id === id);
        if (row && reconfirmReason(row)) return;
        const live = row && (TK_RUNNING.has(row.state) || TK_DONE.has(row.state))
          ? { state: row.state, mode: row.mode, error: row.error, url: row.url, waitingForLogin: Boolean(row.waitingForLogin), accountId: loginAccountId(row) } : t.live;
        const finished = TK_DONE.has(live?.state);
        const elapsed = Date.now() - started;
        const waitingLong = !finished && elapsed >= 600_000;
        const changed = waitingLong !== Boolean(t.waitingLong) || JSON.stringify(live) !== JSON.stringify(t.live);
        t.live = live;
        t.waitingLong = waitingLong;
        if (changed) tkRedraw(id);
        if (finished) return;
        await new Promise((resolve) => setTimeout(resolve, elapsed >= 240_000 ? 10_000 : 1200));
      }
    } finally {
      t.polling = false;
    }
  }

  function tkRedraw(id) {
    const box = document.querySelector(`[data-tk="${CSS.escape(id)}"]`);
    if (!box) return;
    const t = tkOf(id);
    const pub = { id, handle: box.dataset.handle, state: "pending_confirm", title: t.caption, error: null };
    const status = tkStatus(pub, t);
    if (!status) return;
    const [cls, line, more] = status;
    box.className = `solo tkset ${cls}`;
    box.querySelectorAll(":scope > :not(.sh)").forEach((n) => n.remove());
    box.insertAdjacentHTML("beforeend",
      `<div class="tk-res ${cls}" role="status" aria-live="polite"><b>${line}</b>${more ? `<div class="tk-more">${more}</div>` : ""}` +
      `${cls === "run" ? '<div class="tk-bar" aria-hidden="true"><i></i></div>' : ""}</div>`);
  }

  async function tkSubmit(id, { draft }) {
    const box = document.querySelector(`[data-tk="${CSS.escape(id)}"]`);
    const t = tkOf(id);
    if (!box || t.busy || actionBlocked()) return;
    const msg = box.querySelector("[data-tk-msg]");
    const say = (text, code = "") => {
      t.msg = text;
      if (msg) {
        msg.textContent = text;
        msg.dataset.errorCode = code;
      }
    };
    if (box.querySelector(draft ? "[data-tk-draft]" : "[data-tk-post]")?.disabled) return;
    setActionBusy(true);
    t.busy = true; tkSync(box); say(draft ? "正在送到 TikTok 草稿箱…" : `正在提交。 ${TK_PROCESSING}`);
    try {
      const body = { publishId: id, comment: t.comment, duet: t.duet, stitch: t.stitch, caption: t.caption, draft };
      if (!draft) Object.assign(body, { privacy: t.privacy, commercial: t.commercial, brandOrganic: t.brandOrganic, brandContent: t.brandContent });
      await VK.request(`/api/publishes/${encodeURIComponent(id)}/edit`, { method: "POST", body });
      const result = await VK.request(`/api/publishes/${encodeURIComponent(id)}/now`, { method: "POST", body: { publishId: id } });
      t.live = { state: "queued", mode: draft ? "draft" : "auto", error: null, url: null, waitingForLogin: Boolean(result.waitingForLogin), accountId: box.dataset.accountId };
      tkRedraw(id);
      tkPoll(id);
    } catch (err) {
      say(err.code === "platform_reject" ? err.message : `没成功：${err.message}`, err.code);
    } finally {
      t.busy = false;
      setActionBusy(false);
      const b = document.querySelector(`[data-tk="${CSS.escape(id)}"]`);
      if (b) tkSync(b);
    }
  }

  function tkHydrate(root) {
    for (const box of root.querySelectorAll?.("[data-tk]:not([data-tk-ready])") ?? []) {
      box.dataset.tkReady = "1";
      const t = tkOf(box.dataset.tk);
      if (box.querySelector("[data-tk-form]")) { tkLoadCreator(box); tkSync(box); }
      else if (t.live && TK_RUNNING.has(t.live.state)) tkPoll(box.dataset.tk);
    }
  }

  if (!TK.bound) {
    TK.bound = true;
    document.addEventListener("click", (e) => {
      const post = e.target.closest("[data-tk-post]");
      if (post) return void tkSubmit(post.dataset.tkPost, { draft: false });
      const draft = e.target.closest("[data-tk-draft]");
      if (draft) tkSubmit(draft.dataset.tkDraft, { draft: true });
    });
    document.addEventListener("change", (e) => {
      const box = e.target.closest?.("[data-tk]");
      if (!box) return;
      const t = tkOf(box.dataset.tk);
      if (e.target.matches("[data-tk-privacy]")) t.privacy = e.target.value;
      else if (e.target.matches("[data-tk-tg]")) t[e.target.dataset.tkTg] = e.target.checked;
      if (e.target.matches('[data-tk-tg="commercial"]') && !t.commercial) {
        t.brandOrganic = false;
        t.brandContent = false;
        for (const key of ["brandOrganic", "brandContent"]) box.querySelector(`[data-tk-tg="${key}"]`).checked = false;
      }
      tkSync(box);
    });
    document.addEventListener("input", (e) => {
      if (e.target.matches?.("[data-tk-caption]")) tkOf(e.target.closest("[data-tk]").dataset.tk).caption = e.target.value;
    });
    new MutationObserver((records) => {
      for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) { if (n.matches?.("[data-tk]")) tkHydrate(n.parentNode); else tkHydrate(n); }
    }).observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener("DOMContentLoaded", () => tkHydrate(document));
  }

  function cutSteps(work, curId) {
    if (work.cuts.length < 2) return "";
    return `<div class="steps">${work.cuts.map((c) => {
      const n = pending(c).length;
      const drafts = draftText(draftsOf({ cuts: [c] }), true);
      const conf = c.publishes.filter((p) => p.state === "queued").length;
      const review = reviewText(c.publishes.filter(resultUnconfirmed).length);
      const bad = c.publishes.filter((p) => !resultUnconfirmed(p) && needsAttention(p)).length;
      const skipped = c.publishes.some((p) => p.state === "skipped") && !n;
      const canceled = c.publishes.every((p) => p.state === "canceled");
      // 没有平台稿的成片不是「已发布」：和页头的「还没有平台稿」同一句（ACC-v3-fid-12）。
      const problem = bad ? `有 ${bad} 条出了问题` : "";
      const todo = bad && !review ? problem : [problem, n && `${n} 条等你确认`, drafts, review].filter(Boolean).join(" · ");
      const [cls, txt] = !c.publishes.length ? ["", c.status?.label ?? "还没有平台稿"] : todo ? [bad ? "bad" : "wait", todo] : skipped ? ["", "先不发"] : conf ? ["sched", "已确认，等时间"] : canceled ? ["", "不发了"] : c.publishes.every((p) => p.coveredBy) ? ["", "已用另一支发"] : ["pub", "已发布"];
      if (c.versions?.length && !c.versions.some((v) => v.cover)) noCover.add(c.versions[0].id); // 没有入库封面：直接用首帧，不请求 ?cover=1
      return `<button class="step" type="button" data-cut="${esc(c.id)}" aria-current="${c.id === curId}">${cover((c.versions?.find((v) => v.cover) ?? c.versions?.[0])?.id, 44, 44)}<span><b>${esc(c.title)}</b><span class="st ${cls}">${txt}</span></span></button>`;
    }).join("")}</div>`;
  }

  return {
    bind: (c) => { ctx = c; loadPaused(); }, refreshPaused: loadPaused, isPaused: (platform) => pausedPf.has(platform), pausedOf, guard, startEdit,
    actionContent, actionBlocked, setActionBusy,
    esc, BLANK, cover, ORDER, orderOf, PER_ITEM, pfBadge, pfName, when, fmt, ratioText, ratioCls, WD,
    pending, batchOf, blockedBatchOf, slotButton, timeSet, planAt, timePopup, chooseTime, needsTime, seenOf, approveTogether, soloOf, cutHasPending, draftsOf, draftText, directPublicPlatform, legacyDirectDraft, legacyDraftNote,
    resultUnconfirmed, reviewTitle, reviewMessage, reviewReason, reviewActions, reviewsOf, reviewText, progressText, fallback, confirmButtons, confirmPanel, editHtml, tkHtml, mediaBox, chosenVersion, cutSteps,
    blocked, blockerHtml, isCopyBlocker, hardBlockers, loginAdvisory, loginAccountId, pendingLoginHtml, reconfirmReason,
    nowBlocked, nowBlockHtml, sendingNow, isEditable, editableOf, withdraw, skipButton, skippedRow, canceledRow, duplicateNotes, duplicateHint,
    canDrop, forcedPrivate, needsAttention, dropMessage, openPublished, publishedLinkLabel, studioLabel, studioHome, studioVideo, markPublic, coverRatioNote, coverRow, detHtml,
    reloginText, reloginLink, settleWorkButton, settleWork,
  };
};
