/* versekit 全站外壳（v2）：侧栏导航与账号组切换只有这一份。
 *
 * 页面只写导航骨架（四个链接，用来在没有 JS 时也能点）和 <body data-page="today">，
 * 这里补三件事：当前页高亮、待办数、账号组切换。
 *
 * 账号组从 /api/bootstrap 来，切换走命令 `group.use`（POST /api/groups/current），
 * 不写 localStorage：换一台浏览器打开还是同一个组，页面记的和 CLI 记的不会不一样。
 */
(function () {
  // 顺序与 docs/design 一致：今天 → 作品 → 数据 → 系统（design:check 会比对）。
  const NAV = [
    { key: "today", href: "/today", label: "今天" },
    { key: "works", href: "/works", label: "作品" },
    { key: "data", href: "/data", label: "数据" },
    { key: "system", href: "/system", label: "系统" },
  ];

  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const el = (html) => {
    const t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  };

  function pageKey() {
    const key = document.body.dataset.page || "today";
    return NAV.some((item) => item.key === key) ? key : "today";
  }

  /** 导航高亮以页面为准，HTML 里的 aria-current 只是无 JS 时的兜底。 */
  function markCurrent(nav) {
    const key = pageKey();
    for (const item of NAV) {
      const link = nav.querySelector(`a.nv[data-key="${item.key}"]`);
      if (!link) continue;
      if (item.key === key) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  }

  function fillTodo(nav, count) {
    const badge = nav.querySelector("[data-todo]");
    if (!badge) return;
    const n = Number(count) || 0;
    badge.textContent = String(n);
    badge.hidden = !n;
  }

  const countTodo = (today) => (today?.awaiting?.length ?? 0) + (today?.problems?.length ?? 0);
  const todoUpdates = typeof window.BroadcastChannel === "function" ? new window.BroadcastChannel("vk-today") : null;

  async function refreshTodo(today, { notify = false } = {}) {
    if (notify) todoUpdates?.postMessage("changed");
    const nav = document.querySelector("nav.nav");
    if (!nav || !window.VK) return;
    try {
      fillTodo(nav, countTodo(today ?? await window.VK.today()));
    } catch {
      // 暂时读不到时保留上次的数字。
    }
  }
  if (todoUpdates) todoUpdates.onmessage = () => { void refreshTodo(); };

  let outsideGroupListener = null;

  /**
   * 账号组切换（ACC-layout-02）：收起时显示当前组名和「N 个账号」，
   * 展开后在菜单里直接完成切换、改名和新建（点了入口直接能输入名字）。
   */
  function renderGroupSwitch(nav, groups, current) {
    nav.querySelector(".grp, .grp-empty")?.remove();
    if (outsideGroupListener) {
      document.removeEventListener("click", outsideGroupListener);
      outsideGroupListener = null;
    }
    const countAccounts = (groupId) =>
      window.VK.snapshot()?.accounts?.filter((account) => account.groupId === groupId).length ?? 0;

    const summaryHtml = current
      ? `<summary aria-label="账号组：${esc(current.name)}，点开切换"><span><b>${esc(current.name)}</b><small>${countAccounts(current.id)} 个账号</small></span></summary>`
      : `<summary aria-label="还没有账号组，点开新建"><span><b>还没有账号组</b><small>点这里新建</small></span></summary>`;
    const box = el(`<details class="grp">${summaryHtml}<div class="menu"></div></details>`);
    const menu = box.querySelector(".menu");

    let mode = null; // null | "add" | "rename"
    let renameId = null;
    let busy = false;
    let errorText = "";

    const focusName = (select = false) => {
      const input = menu.querySelector('input[name="name"]');
      if (!input) return;
      input.focus();
      if (select) input.select?.();
    };

    const drawMenu = () => {
      const rows = groups.map((group) => {
        const isCurrent = current && group.id === current.id;
        if (box.open && mode === "rename" && renameId === group.id) {
          return `<form class="grp-form" data-group-form="rename" data-group-id="${esc(group.id)}">` +
            `<input type="text" name="name" value="${esc(group.name)}" placeholder="账号组名" aria-label="账号组新名字" autocomplete="off"${busy ? " disabled" : ""}>` +
            `<div class="grp-err" role="alert"${errorText ? "" : " hidden"}>${esc(errorText)}</div>` +
            `<div class="grp-acts"><button type="submit" class="btn pri"${busy ? " disabled" : ""}>${busy ? "保存中…" : "保存"}</button>` +
            `<button type="button" class="btn" data-group-cancel${busy ? " disabled" : ""}>取消</button></div></form>`;
        }
        return `<div class="grp-row">` +
          `<button type="button" class="grp-pick" data-group="${esc(group.id)}"${isCurrent ? ' aria-current="true"' : ""}>` +
          `<span><b>${esc(group.name)}</b><small>${countAccounts(group.id)} 个账号</small></span>${isCurrent ? '<i class="tick">当前</i>' : ""}</button>` +
          `<button type="button" class="grp-edit" data-group-rename="${esc(group.id)}" aria-label="改名 ${esc(group.name)}">改名</button></div>`;
      }).join("");

      const addBlock = box.open && mode === "add"
        ? `<form class="grp-form" data-group-form="add">` +
          `<input type="text" name="name" value="" placeholder="账号组名" aria-label="新账号组名" autocomplete="off"${busy ? " disabled" : ""}>` +
          `<div class="grp-err" role="alert"${errorText ? "" : " hidden"}>${esc(errorText)}</div>` +
          `<div class="grp-acts"><button type="submit" class="btn pri"${busy ? " disabled" : ""}>${busy ? "新建中…" : "新建"}</button>` +
          `${current ? `<button type="button" class="btn" data-group-cancel${busy ? " disabled" : ""}>取消</button>` : ""}</div></form>`
        : `<button type="button" class="btn" data-group-add>新建账号组</button>`;

      menu.innerHTML = rows + addBlock;
    };

    const showFormError = (msg) => {
      errorText = msg;
      const errEl = menu.querySelector(".grp-err");
      if (errEl) {
        errEl.textContent = msg;
        errEl.hidden = !msg;
      }
      for (const ctl of menu.querySelectorAll("input, button")) ctl.disabled = false;
      const submitBtn = menu.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.textContent = mode === "rename" ? "保存" : "新建";
      focusName(false);
    };

    drawMenu();

    box.addEventListener("toggle", () => {
      if (box.open) {
        if (!current) {
          mode = "add";
          renameId = null;
          errorText = "";
          drawMenu();
          focusName(false);
        }
      } else {
        mode = null;
        renameId = null;
        busy = false;
        errorText = "";
        drawMenu();
      }
    });

    box.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (mode && current) {
        event.preventDefault();
        mode = null;
        renameId = null;
        errorText = "";
        drawMenu();
      } else if (box.open) {
        box.open = false;
      }
    });

    menu.addEventListener("click", async (event) => {
      if (busy) return;
      // 下面三个按钮会重画菜单，被点的按钮随即脱离 DOM；再冒泡到 document 会被当成点了菜单外面而收起。
      if (event.target.closest("[data-group-add], [data-group-rename], [data-group-cancel]")) event.stopPropagation();
      const addBtn = event.target.closest("[data-group-add]");
      if (addBtn) {
        event.preventDefault();
        mode = "add";
        renameId = null;
        errorText = "";
        box.open = true;
        drawMenu();
        focusName(false);
        return;
      }
      const renameBtn = event.target.closest("[data-group-rename]");
      if (renameBtn) {
        event.preventDefault();
        mode = "rename";
        renameId = renameBtn.dataset.groupRename;
        errorText = "";
        box.open = true;
        drawMenu();
        focusName(true);
        return;
      }
      if (event.target.closest("[data-group-cancel]")) {
        event.preventDefault();
        mode = null;
        renameId = null;
        errorText = "";
        drawMenu();
        return;
      }
      const pick = event.target.closest("[data-group]");
      if (!pick) return;
      event.preventDefault();
      const id = pick.dataset.group;
      box.open = false;
      if (id === window.VK.current()?.id) return;
      try {
        await window.VK.useGroup(id);
        location.reload();
      } catch (err) {
        toast(`没切过去：${err.message}`);
      }
    });

    menu.addEventListener("submit", async (event) => {
      const form = event.target.closest("form[data-group-form]");
      if (!form || busy) return;
      event.preventDefault();
      const kind = form.dataset.groupForm;
      const input = form.querySelector('input[name="name"]');
      const name = (input?.value ?? "").trim();
      if (!name) {
        showFormError(kind === "rename" ? "组名不能为空" : "请填写账号组名称");
        return;
      }
      if (kind === "rename") {
        const id = form.dataset.groupId;
        const target = groups.find((g) => g.id === id);
        if (target && name === target.name) {
          mode = null;
          renameId = null;
          errorText = "";
          drawMenu();
          return;
        }
        busy = true;
        errorText = "";
        for (const ctl of form.querySelectorAll("input, button")) ctl.disabled = true;
        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn) submitBtn.textContent = "保存中…";
        try {
          await window.VK.renameGroup(id, name);
          busy = false;
          box.open = false;
          toast("已改名");
          location.reload();
        } catch (err) {
          busy = false;
          showFormError(err.message || "没改成功");
        }
        return;
      }
      busy = true;
      errorText = "";
      for (const ctl of form.querySelectorAll("input, button")) ctl.disabled = true;
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.textContent = "新建中…";
      try {
        await window.VK.addGroup(name);
        busy = false;
        box.open = false;
        location.reload();
      } catch (err) {
        busy = false;
        showFormError(err.message || "没新建成功");
      }
    });

    outsideGroupListener = (event) => {
      if (!box.contains(event.target)) box.open = false;
    };
    document.addEventListener("click", outsideGroupListener);
    nav.querySelector(".brand")?.after(box);
  }

  /** 判断是否有可安装的新版本（与系统页同口径：update.status 的 lastCheck）。 */
  function updateAvailable(u) {
    const check = u?.lastCheck?.latestVersion ? u.lastCheck : null;
    return Boolean(check && !check.up_to_date && check.latestVersion !== u.version && !u?.inProgress);
  }

  /** 只数确实要重新登录的号：登录过期、快过期，或登到了别的号。超过一天没检查（待确认）、没连上、被平台限制都不算。 */
  function needsRelogin(a) {
    const state = a.displayState ?? a.state;
    const expired = state === "expired" && (a.last_ok_at !== null || Boolean(a.credential_ref));
    return Boolean(a.identityConflict) || state === "expiring" || expired;
  }

  /** 侧栏底部常驻一行灰色小字：城市和 IP（ACC-layout-09，所有者 12-02 定）。 */
  function egressLine(machine) {
    const e = machine?.egress;
    if (!e) return "";
    if (e.place) {
      const text = `${e.place}${e.ip ? ` · ${e.ip}` : ""}`;
      return `<div class="loc nw" title="${esc(text)}">${esc(text)}</div>`;
    }
    return `<div class="loc nw" title="${esc(e.note ?? "")}">出口位置：查不到</div>`;
  }

  /**
   * 侧栏底部（ACC-layout-09）：
   * 常驻城市和 IP；正常时不标状态，只在三种情况与发布机不在线时在上面各加一行可点提示直达系统页对应位置。
   */
  async function renderHealth(nav, current) {
    let accounts = [];
    let failed = null;
    let machine = null; // 与系统页「发布机」同源：GET /api/machine（machine.status）
    let update = null;  // 与系统页「版本」同源：GET /api/update（update.status）
    const [accRes, machRes, updRes] = await Promise.all([
      current
        ? window.VK.groupAccounts(current.id).then((value) => ({ ok: true, value }), (err) => ({ ok: false, err }))
        : Promise.resolve({ ok: true, value: [] }),
      window.VK.request(`/api/machine${current ? `?group=${encodeURIComponent(current.id)}` : ""}`).catch(() => null),
      window.VK.request("/api/update").catch(() => null),
    ]);
    if (accRes.ok) accounts = accRes.value ?? [];
    else failed = accRes.err;
    machine = machRes;
    update = updRes;

    const reloginCount = accounts.filter(needsRelogin).length;
    const hasUpdate = updateAvailable(update);
    const lines = [
      ...(failed
        ? [`<div class="nw"><span class="dot bad"></span>读不到账号状态</div>`]
        : reloginCount > 0
          ? [`<a class="nw" href="/system#tab=accounts" data-health-link="accounts"><span class="dot bad"></span><span>${reloginCount} 个账号要重新登录</span></a>`]
          : []),
      ...(machine?.egress?.pausedCount
        ? [`<a class="nw" href="/system#tab=devices" data-health-link="devices"><span class="dot wait"></span><span>位置变了，暂停发布</span></a>`]
        : []),
      ...(hasUpdate
        ? [`<a class="nw" href="/system#tab=devices" data-health-link="devices"><span class="dot wait"></span><span>有新版本</span></a>`]
        : []),
      ...(machine?.online
        ? []
        : [`<a class="nw" href="/system#tab=devices" data-health-link="devices"><span class="dot bad"></span><span>${machine ? "发布机不在线" : "读不到发布机状态"}</span></a>`]),
    ];
    const loc = egressLine(machine);
    if (loc) lines.push(loc);

    nav.querySelector(".health")?.remove();
    if (!lines.length) return;
    const health = el(`<div class="health" data-health></div>`);
    health.innerHTML = lines.join("");
    health.addEventListener("click", (event) => {
      const link = event.target.closest("a[data-health-link]");
      if (!link || pageKey() !== "system") return;
      const tab = link.dataset.healthLink;
      const btn = document.querySelector(`[data-tab="${tab}"]`);
      if (!btn) return;
      event.preventDefault();
      btn.click();
      btn.scrollIntoView?.({ block: "nearest" });
    });
    nav.append(health);
  }

  let toastTimer = null;
  function toast(message) {
    let box = document.querySelector(".toast");
    if (!box) {
      box = el(`<div class="toast" role="status"></div>`);
      document.body.append(box);
    }
    box.textContent = message;
    box.classList.add("on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove("on"), 2600);
  }

  async function render() {

    const nav = document.querySelector("nav.nav");
    if (!nav) return;
    if (!nav.querySelector(".brand")) return; // 不是 v2 页面骨架，不碰
    markCurrent(nav);

    // 无 JS 时导航仍可用：这里只把 href 换成干净 URL，页面本身仍按文件名可达。
    for (const item of NAV) {
      const link = nav.querySelector(`a.nv[data-key="${item.key}"]`);
      if (link) link.setAttribute("href", item.href);
    }

    const VK = window.VK;
    if (!VK) return;
    await retryRead(() => VK.ready());
    const current = VK.current();
    const groups = VK.groups();

    // 待办数来自 today：等确认的成片 + 出了问题的就是当前组今天要做的事。
    let today = null;
    try {
      today = await VK.today();
    } catch {
      today = null;
    }

    renderGroupSwitch(nav, groups, current);
    fillTodo(nav, countTodo(today));
    await renderHealth(nav, current);
  }

  /** 页面改了账号（登录成功、接入、重新登录）后调用：侧栏账号组计数与底部提示重新读一遍。 */
  async function refreshHealth() {
    const nav = document.querySelector("nav.nav");
    if (!nav || !window.VK) return;
    await window.VK.bootstrap({ force: true }).catch(() => {});
    const current = window.VK.current();
    renderGroupSwitch(nav, window.VK.groups(), current);
    await renderHealth(nav, current);
  }

  /* 发布机换了版本后，已打开的页面跟着换新（ACC-update-07）。
   * 每个页面记下载入时 /api/stream 推来的提交号；变了就：没有编辑中的内容 → 刷新一次；
   * 有未保存的输入 → 只在顶部提示，不动输入。提交号来自服务端 buildInfo()，这里不另造。 */
  function hasUnsavedInput() {
    for (const f of document.querySelectorAll("input, textarea, select, [contenteditable='true']")) {
      if (f.closest("[data-no-dirty]")) continue;
      if (f.isContentEditable && f.tagName !== "INPUT" && f.tagName !== "TEXTAREA") {
        if (f.textContent.trim()) return true;
        continue;
      }
      const type = (f.type || "").toLowerCase();
      if (["hidden", "button", "submit", "reset"].includes(type)) continue;
      if (type === "checkbox" || type === "radio") {
        if (f.checked !== f.defaultChecked) return true;
      } else if (f.tagName === "SELECT") {
        if ([...f.options].some((o) => o.selected !== o.defaultSelected)) return true;
      } else if (f.value !== f.defaultValue) return true;
    }
    return false;
  }

  function showUpdateBanner(version) {
    if (document.querySelector("[data-update-banner]")) return;
    const bar = el(
      `<div data-update-banner role="status" style="position:sticky;top:0;z-index:50;display:flex;gap:12px;align-items:center;justify-content:center;padding:8px 16px;background:#fff6dd;color:#4a3b00;border-bottom:1px solid #e6cf85;font-size:14px">` +
        `<span>发布机已更新到 ${esc(version)}，刷新后能用上新功能</span><button type="button" data-update-reload style="min-height:32px;padding:0 12px">刷新</button></div>`,
    );
    bar.querySelector("[data-update-reload]").addEventListener("click", () => location.reload());
    document.body.prepend(bar);
  }

  /** 收到一帧推送：第一帧记基线，之后提交号变了才动作。导出给测试用。 */
  function makeBuildWatcher({ reload = () => location.reload(), banner = showUpdateBanner, dirty = hasUnsavedInput } = {}) {
    let baseline = null;
    let done = false;
    return (build) => {
      const commit = build?.commit;
      if (!commit || done) return;
      if (baseline === null) {
        baseline = commit;
        return;
      }
      if (commit === baseline) return;
      if (dirty()) {
        banner(build.version ?? commit.slice(0, 7));
        return; // 有输入时每帧都可能再来，banner 自己去重；用户处理完输入后仍可点「刷新」
      }
      done = true;
      reload();
    };
  }

  const streamListeners = new Set();
  let latestFrame;

  function subscribeStream(listener) {
    streamListeners.add(listener);
    if (latestFrame) listener(latestFrame);
    return () => streamListeners.delete(listener);
  }

  function watchStream() {
    if (typeof EventSource === "undefined") return;
    const es = new EventSource("/api/stream");
    es.onmessage = (e) => {
      let frame;
      try {
        frame = JSON.parse(e.data);
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object") return;
      latestFrame = frame;
      for (const listener of streamListeners) listener(frame);
    };
  }

  function watchPublishes({ displayed, refresh, editing = () => false }) {
    const canDraw = () => !editing() && !hasUnsavedInput();
    let seen = new Map();
    let lastTotals;
    let pending = false;
    let reading = false;
    return subscribeStream(async ({ publishes, status }) => {
      if (!Array.isArray(publishes)) return;
      const next = new Map(publishes.map(({ id, state, updated_at }) => [id, JSON.stringify([state, updated_at])]));
      const totals = status?.publishes && JSON.stringify(status.publishes);
      // 终态总数的变化也能让早于最近 20 条的稿重新读到结果。
      if (lastTotals && totals && totals !== lastTotals) pending = true;
      lastTotals = totals;
      // 第一帧也可能比初次读取新。帧只含最近 20 条（含其他组），同一条信号只消费一次。
      if (!pending) {
        const drawn = new Map(displayed().map((p) => [p.publishId ?? p.id, p.state]));
        pending = publishes.some(({ id, state }) =>
          next.get(id) !== seen.get(id) && (seen.has(id) || drawn.get(id) !== state));
      }
      seen = next;
      if (!pending || reading || !canDraw()) return;
      pending = false;
      reading = true;
      try {
        if (await refresh(canDraw) === false) pending = true;
      } catch {
        // 读取没成功。下一帧仍有机会补上这次刷新。
        pending = true;
      } finally {
        reading = false;
      }
    });
  }

  async function retryRead(read, onRetry = () => {}) {
    let started;
    for (;;) {
      try {
        return await read();
      } catch {
        started ??= Date.now();
        onRetry(Date.now() - started >= 60_000);
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  }

  function showReconnect(main, title, waitingLong) {
    const text = "发布机没响应，正在重连…" + (waitingLong ? "重新打开 Hifabu 应用试试。" : "");
    const current = main.querySelector("[data-reconnecting]");
    if (current) {
      if (current.textContent !== text) current.textContent = text;
      return;
    }
    main.innerHTML = `<div class="hd"><h1>${esc(title)}</h1></div><div class="panel empty" role="status" data-reconnecting>${text}</div>`;
  }

  function init() {
    const onBuild = makeBuildWatcher();
    subscribeStream(({ build }) => onBuild(build));
    watchStream();
    void render();
  }

  window.VKShell = { render, NAV, toast, pageKey, refreshHealth, refreshTodo, makeBuildWatcher, hasUnsavedInput, subscribeStream, watchPublishes, retryRead, showReconnect };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
