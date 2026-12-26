import { createHash } from "node:crypto";
import { canonicalFeedbackId } from "./feedback-client.mjs";
import { escapeHtml, loginStyleHash, page } from "./login-page.mjs";
import { cloudRoutes } from "./transport.mjs";

export const adminFeedbackPath = "/admin/feedback";
export const accountFeedbackPath = "/account/feedback";

const style = `
.feedback { max-width: 1080px; gap: 26px; }
.feedback > *, #feedback > *, .board > * { min-width: 0; }
.feedback h2, .feedback h3 { margin: 0; }
.feedback h2 { font-size: 18px; }
.feedback h3 { font-size: 15px; }
.feedback nav, .actions, .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; }
.feedback nav { padding-bottom: 14px; border-bottom: 1px solid var(--line); }
.feedback nav a, .feedback nav [aria-current] { display: inline-flex; align-items: center; height: 34px; font-size: 14px; }
.feedback [aria-current] { font-weight: 600; }
.identity { margin-left: auto; overflow-wrap: anywhere; }
#feedback, .section { display: grid; gap: 12px; }
#feedback { gap: 24px; }
.mine, .detail { width: 100%; max-width: 680px; margin: 0 auto; }
.board { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 18px; align-items: start; }
.board h2 { border-bottom: 1px solid var(--line); padding-bottom: 6px; font-size: 15px; }
.item { display: grid; gap: 3px; padding: 10px 12px; border: 1px solid var(--line); background: var(--paper);
  border-radius: 8px; text-decoration: none; overflow-wrap: anywhere; min-height: 34px; }
.item:hover { border-color: var(--ink-muted); }
.mine .items, details .items { border-top: 1px solid var(--line); }
.mine .item, details .item { border: 0; border-bottom: 1px solid var(--line); border-radius: 0; background: none; }
.mine .item:hover, details .item:hover { background: var(--paper); text-decoration: underline; }
.mine .item-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.meta, .muted { color: var(--ink-muted); font-size: 13px; }
.meta { overflow-wrap: anywhere; }
.feedback-number { overflow-wrap: anywhere; }
.feedback-number-id { white-space: nowrap; }
#feedback[data-admin=true] .feedback-number-prefix { user-select: none; }
.pill { width: fit-content; border: 1px solid var(--line); border-radius: 999px; padding: 0 9px; font-size: 13px; }
.warning { border-color: #e6c84f; background: #fff8dc; color: #6b5d1c; }
.good { border-color: var(--success-line); background: var(--success-bg); color: var(--success); }
.note { padding: 12px 16px; border: 1px solid var(--line); border-radius: 8px; }
.note.warning { border-color: #e6c84f; }
.note.good { border-color: var(--success-line); }
.detail h1, .plain, .timeline { overflow-wrap: anywhere; white-space: pre-wrap; }
.timeline { margin: 0; padding-left: 22px; }
.timeline li + li { margin-top: 6px; }
.photos { display: flex; flex-wrap: wrap; gap: 12px; }
.photos img { display: block; max-width: 100%; max-height: 200px; object-fit: contain; border: 1px solid var(--line); border-radius: 8px; }
.steps { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
.steps span { border-top: 3px solid var(--line); padding-top: 6px; }
.steps .reached { border-color: var(--ink); }
summary { cursor: pointer; min-height: 34px; padding-block: 5px; }
.feedback button { min-height: 38px; font-size: 14px; }
.feedback button:disabled { opacity: .6; cursor: wait; }
.feedback form { border: 0; border-top: 1px solid var(--line); border-radius: 0; background: none; padding: 14px 0 0; }
.feedback input, .feedback textarea { font: inherit; color: inherit; max-width: 100%; }
.feedback textarea, .feedback input[type=text] {
  width: 100%; border: 1px solid var(--control); border-radius: 8px; background: var(--paper); padding: 7px 10px; min-height: 38px;
}
.feedback textarea { min-height: 80px; resize: vertical; }
.feedback input[type=file] { display: block; min-height: 38px; }
.feedback input[type=file]::file-selector-button { font: inherit; min-height: 34px; }
.feedback label { display: grid; gap: 3px; min-width: 0; font-size: 14px; }
.feedback fieldset { min-width: 0; border: 0; margin: 0; padding: 0; display: grid; gap: 6px; }
.feedback legend { margin-bottom: 6px; }
.feedback .part { display: grid; grid-template-columns: 90px minmax(0, 1fr); align-items: center; gap: 10px; }
.feedback .part label { display: flex; align-items: center; gap: 8px; min-height: 34px; }
.feedback [hidden] { display: none; }
.empty { padding: 36px 0; text-align: center; }
@media (max-width: 760px) {
  body { padding: 16px; }
  .board { grid-template-columns: 1fr; }
  .identity { margin-left: 0; }
}
@media (prefers-color-scheme: dark) {
  .warning { background: #2e2a17; color: #f3dd85; }
}
`;

const routes = Object.fromEntries(cloudRoutes.filter(({ command }) => command.startsWith("feedback."))
  .map(({ command, method, path }) => [command, { method, path }]));

// Runs in the page. All material read from the commands is rendered as text nodes.
function runFeedbackPage(routes, canonicalFeedbackId) {
  const root = document.getElementById("feedback");
  const admin = root.dataset.admin === "true";
  const policyVersion = root.dataset.policy;
  const base = location.pathname;
  const query = new URLSearchParams(location.search);
  const requestedId = query.get("id");
  const id = requestedId === null ? null : canonicalFeedbackId(requestedId) ?? "!";
  if (requestedId !== id) {
    query.set("id", id);
    history.replaceState(history.state, "", base + "?" + query + location.hash);
  }
  const command = admin ? "feedback.admin." : "feedback.";
  const labels = { received: "已收到", needs_info: "需要补充", scheduled: "已排期", in_progress: "处理中", released: "已发布", declined: "暂不做" };
  const parts = { plugin: "插件", executor: "发布机", website: "网站" };
  const guide = "在 Claude 里说「提个问题」就能提，可以附截图。";
  const entries = new Map();
  let adminSummaries;
  let offset = 0;

  function el(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    node.append(...children.flat().filter((child) => child != null));
    return node;
  }

  const p = (value, className = "") => el("p", { class: className }, value);
  const button = (label, click, className = "") => {
    const node = el("button", { type: "button", class: className }, label);
    node.addEventListener("click", click);
    return node;
  };
  const link = (label, href, className = "link-text") => el("a", { href, class: className }, label);
  const format = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
  const time = (value) => el("time", { datetime: new Date(value).toISOString() }, format.format(value));
  const presentTitle = ({ body, id }) => {
    const line = body?.trim().split(/\r?\n/)[0];
    const chars = line ? [...line] : [];
    return chars.length > 48 ? chars.slice(0, 48).join("") + "…" : line || id;
  };

  function feedbackNumber({ id, displayId = id }, compact) {
    const suffix = "-" + id;
    const prefix = displayId.endsWith(suffix) ? displayId.slice(0, -suffix.length) : "";
    const chars = [...prefix];
    const name = compact && chars.length > 14 ? chars.slice(0, 13).join("") + "…" : prefix;
    return el("span", { class: "feedback-number", "data-feedback-id": id, ...(compact && { title: displayId }) },
      name ? el("span", { class: "feedback-number-prefix" }, name) : null,
      name ? el("wbr") : null,
      el("span", { class: "feedback-number-id" },
        name ? el("span", { class: "feedback-number-prefix" }, "-") : null, id));
  }

  if (admin) document.addEventListener("copy", (event) => {
    const selected = window.getSelection();
    if (!selected || selected.isCollapsed || !event.clipboardData) return;
    const anchor = selected.anchorNode;
    const element = anchor?.nodeType === 1 ? anchor : anchor?.parentElement;
    const number = element?.closest("[data-feedback-id]");
    if (!number?.contains(selected.focusNode)) return;
    event.clipboardData.setData("text/plain", number.dataset.feedbackId);
    event.preventDefault();
  });
  const status = (item) => labels[item.status];
  const question = (item) => item.messages.find(({ sender, round }) => sender === "owner" && round === item.activeRound)?.body;
  const instructions = (components) => Object.entries(parts).flatMap(([key, label]) => {
    const version = components?.[key];
    if (!version) return [];
    if (key === "website") return ["网站已更新，刷新就能用"];
    return [label + " " + version + " 起可用" + (key === "executor" ? "，在发布机上更新" : "")];
  });

  function route(name, fields = {}) {
    const args = { ...fields };
    const { method, path } = routes[name];
    return { method, args, path: path.replace(/:([A-Za-z]+)/g, (_, key) => {
      const value = args[key];
      delete args[key];
      return encodeURIComponent(value);
    }) };
  }

  async function call(name, fields, file) {
    const { method, args, path } = route(name, fields);
    const query = method === "GET" || file ? new URLSearchParams(args).toString() : "";
    let response;
    let result;
    try {
      response = await fetch(path + (query ? "?" + query : ""), {
        method, mode: "same-origin", redirect: "error", cache: "no-store",
        signal: AbortSignal.timeout(file ? 25000 : 12000),
        ...(method === "POST" && {
          body: file ?? JSON.stringify(args),
          headers: { "Content-Type": file ? file.type : "application/json" },
        }),
      });
      result = await response.json();
    } catch {
      throw new Error("服务器没有回应，请再试一次。");
    }
    if (!response.ok) throw Object.assign(new Error(result.message), { status: response.status, code: result.error_code });
    return result;
  }

  function itemLink(item) {
    const title = presentTitle(item);
    const adminStatus = { received: item.supplemented ? "对方已补充" : "新收到", needs_info: "等对方补充" };
    const tip = !admin && (item.status === "needs_info" ? question(item) :
      item.status === "released" ? instructions(item.releasedComponents).join("；") :
      item.status === "declined" ? item.declineReason :
      item.status === "received" ? "已收到，看过后会在这里更新" : "");
    const description = admin ? [
      el("span", {}, title), el("span", { class: "meta" },
        el("span", {}, feedbackNumber(item, true), " · " + (adminStatus[item.status] ?? status(item)))),
    ] : [
      el("span", { class: "item-title" }, el("span", {}, title), statusPill(item)),
      el("span", { class: "meta" }, feedbackNumber(item, true)), tip && p(tip, "muted plain"),
    ];
    return link(description.filter(Boolean), base + "?id=" + encodeURIComponent(item.id), "item");
  }

  function statusPill(item) {
    const tone = { needs_info: " warning", released: " good" }[item.status] ?? "";
    return el("span", { class: "pill" + tone }, status(item));
  }

  function renderList() {
    const items = [...(adminSummaries ?? entries).values()];
    if (!items.length && offset === null) {
      root.replaceChildren(el("h1", {}, admin ? "还没有反馈" : "我的反馈"),
        el("div", { class: "empty section" }, admin ? p("用户在 Claude 里说「提个问题」就会到这里。")
          : [p("你还没提过反馈。"), p("用插件时遇到问题，在 Claude 里说「提个问题」，可以附截图。", "muted")]));
      return;
    }
    const matching = (...statuses) => items.filter((item) => statuses.includes(item.status));
    const cards = (records) => records.filter(({ id }) => entries.has(id)).map(({ id }) => itemLink(entries.get(id)));
    const section = (label, records) => {
      const visible = cards(records);
      return el("section", { class: "section" }, el("h2", {}, label),
        visible.length ? el("div", { class: admin ? "section" : "items" }, visible) :
          p(records.length ? "加载更多反馈后可查看" : "没有", "muted"));
    };
    if (admin) {
      const fresh = matching("received");
      const first = [...fresh.filter((item) => item.supplemented), ...fresh.filter((item) => !item.supplemented), ...matching("needs_info")];
      const declined = matching("declined");
      root.replaceChildren(el("div", { class: "section" },
        el("h1", {}, fresh.length ? "有 " + fresh.length + " 条新反馈" : "没有新反馈"),
        p("点开一条，决定做不做。你改的状态，对方马上能看到。", "muted")),
      el("div", { class: "board" }, section("新收到、待补充 " + first.length, first),
        section("在做 " + matching("scheduled", "in_progress").length, matching("scheduled", "in_progress")),
        section("已发布 " + matching("released").length, matching("released"))),
      ...(declined.length ? [el("details", {}, el("summary", {}, "暂不做 " + declined.length),
        el("div", { class: "items" }, cards(declined.filter(({ id }) => entries.has(id))),
          ...(declined.some(({ id }) => !entries.has(id)) ? [p("加载更多反馈后可查看", "muted")] : [])))] : []));
    } else {
      const asked = matching("needs_info");
      const other = items.filter((item) => item.status !== "needs_info");
      root.replaceChildren(el("div", { class: "section" }, el("h1", {}, "我的反馈"), p(guide, "muted")),
        ...(asked.length ? [section("需要你补充", asked)] : []),
        ...(other.length ? [section(asked.length ? "其他" : "全部", other)] : []));
    }
    if (offset !== null) root.append(el("div", {}, button("加载更多反馈", loadList, "link-secondary")));
  }

  async function adminListPage() {
    if (!adminSummaries) {
      const records = new Map();
      let nextOffset = 0;
      do {
        const result = await call(command + "list", { limit: 100, offset: nextOffset });
        for (const item of result.feedback) records.set(item.id, item);
        nextOffset = result.nextOffset;
      } while (nextOffset !== null);
      // Load returned supplements first even when they are older than the first page.
      const sorted = [...records.values()].sort((left, right) => Number(right.supplemented) - Number(left.supplemented));
      adminSummaries = new Map(sorted.map((item) => [item.id, item]));
    }
    const pending = [...adminSummaries.values()].filter(({ id }) => !entries.has(id));
    return { feedback: pending.slice(0, 24), nextOffset: pending.length > 24 ? offset + 24 : null };
  }

  async function loadList(event) {
    if (event) event.currentTarget.disabled = true;
    try {
      const result = await (admin ? adminListPage() : call(command + "list", { limit: 24, offset }));
      const details = await Promise.all(result.feedback.map((item) =>
        call(command + "show", { id: item.id }).catch((error) => {
          if (error.status !== 404) throw error;
          return null;
        })));
      for (const [index, item] of details.entries()) {
        if (item) {
          entries.set(item.id, item);
          adminSummaries?.set(item.id, item);
        } else {
          adminSummaries?.delete(result.feedback[index].id);
        }
      }
      offset = result.nextOffset;
      renderList();
    } catch (error) {
      showReadError("没读到反馈", error, loadList, () => entries.size && renderList());
    }
  }

  function showReadError(title, error, retry, restore = () => {}) {
    restore();
    if (!root.querySelector("h1") || !entries.size) root.replaceChildren(el("h1", {}, title));
    root.querySelector(".read-error")?.remove();
    const message = el("div", { class: "section read-error", role: "alert" },
      p(error.status === 404 ? "这条反馈不存在。" : error.message, "message"));
    if (error.status === 401) message.append(link("登录", "/login"));
    else if (error.status !== 404) message.append(el("div", {}, button("再试一次", retry, "link-secondary")));
    if (id !== null) message.append(link(admin ? "返回" : "返回我的反馈", base));
    const more = [...root.querySelectorAll("button")].find((node) => node.textContent === "加载更多反馈");
    if (more) more.disabled = true;
    root.append(message);
  }

  function textField(label, name, limit, tag = "textarea", required = true) {
    const input = el(tag, { name, maxlength: limit, ...(required && { required: "" }), ...(tag === "input" && { type: "text" }) });
    return el("label", {}, label, input);
  }

  function form(label, fields, submit, cancel) {
    const error = p("", "message");
    error.setAttribute("role", "alert");
    error.hidden = true;
    const save = el("button", { type: "submit" }, label);
    const actions = el("div", { class: "actions" }, save);
    if (cancel) actions.append(button(cancel.label, cancel.run, "link-text"));
    const inputs = el("fieldset", {}, fields, actions);
    const node = el("form", {}, inputs, error);
    node.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(node);
      inputs.disabled = true;
      error.hidden = true;
      try {
        await submit(values);
      } catch (failure) {
        error.hidden = false;
        error.replaceChildren(failure.code === "feedback_state_conflict" ? "这条反馈已更新，请刷新后再操作。" : failure.message);
        if (failure.code === "feedback_state_conflict") {
          error.append(" ", link("刷新", location.pathname + location.search));
          save.disabled = true;
        }
      } finally {
        inputs.disabled = false;
      }
    });
    return node;
  }

  function focusFirst(node) {
    node.querySelector("textarea, input, button")?.focus();
  }

  function canUndo(item) {
    const undone = new Set(item.events.map(({ undoesEventId }) => undoesEventId));
    const previous = item.events.findLast((entry) => entry.kind === "progress" && !undone.has(entry.id));
    return previous?.toStatus === item.status;
  }

  function adminControls(item) {
    const target = el("div");
    const args = { id: item.id, revision: item.revision };
    const move = (status, evidence) => call(command + "move", { ...args, status, ...(evidence && { evidence }) });
    const refresh = async (operation, message) => {
      await operation;
      await loadDetail(message);
    };
    const actions = el("div", { class: "actions" });
    let triggered;
    const cancel = { label: "取消", run() { target.replaceChildren(actions); triggered?.focus(); } };
    function action(label, fields, submit, className = "", submitLabel = label) {
      actions.append(button(label, (event) => {
        triggered = event.currentTarget;
        const editor = form(submitLabel, fields(), submit, cancel);
        target.replaceChildren(editor);
        focusFirst(editor);
      }, className));
    }
    const nonblank = (value, prompt) => {
      if (!value?.trim()) throw new Error(prompt);
      return value.trim();
    };
    if (item.status === "received" || item.status === "needs_info") {
      action(item.status === "received" ? "排进开发" : "不等了，排进开发", () => [
        textField("依据", "basis", 1000), p("写问题单号，或一句为什么现在做。只有你能看到。", "muted"),
      ], (values) => refresh(move("scheduled", { basis: nonblank(values.get("basis"), "请填写工单号或排期依据。") }), "已排进开发"),
      item.status === "received" ? "" : "link-secondary", "排进开发");
    }
    if (item.status === "received" && item.body !== null) {
      action("问提交的人", () => [textField("想问什么", "body", 4000),
        p("对方在「我的反馈」里会看到，补充以后这条会回到最前面。", "muted")],
      (values) => refresh(call(command + "ask", { ...args, body: nonblank(values.get("body"), "请填写想问的问题。") }), "已问提交的人"),
      "link-secondary", "发给对方");
    }
    if (item.status === "scheduled") {
      target.append(form("开始做了", [], () => refresh(move("in_progress"), "已开始做了")));
    }
    if (item.status === "in_progress") {
      action("标为已发布", () => [
        el("fieldset", {}, el("legend", {}, "改了哪些地方，从哪个版本起能用"),
          Object.entries(parts).map(([key, label]) => el("div", { class: "part" },
            el("label", {}, el("input", { type: "checkbox", name: key }), label),
            textField(label + (key === "website" ? "上线时间" : "版本号"), key + "Version", 1000, "input", false)))),
        textField("怎么确认能用的", "confirmation", 1000),
        p("用户拿得到才算发布，只合并了代码不算。对方会看到版本和更新办法，看不到你怎么确认的。", "muted"),
      ], (values) => {
        const selected = Object.keys(parts).filter((key) => values.has(key));
        if (!selected.length) throw new Error("至少选一个地方，并写上版本或上线时间。");
        const components = Object.fromEntries(selected.map((key) => [key,
          nonblank(values.get(key + "Version"), "请填写" + parts[key] + "版本或上线时间。")]));
        const confirmation = nonblank(values.get("confirmation"), "请填写怎么确认能用的。");
        return refresh(move("released", { components, confirmation }), "已标为发布，对方能看到怎么更新");
      });
    }
    if (["received", "needs_info", "scheduled", "in_progress"].includes(item.status)) {
      action("不做", () => [textField("不做的原因", "reason", 1000), p("对方会原样看到这句话。", "muted")],
        (values) => refresh(move("declined", { reason: nonblank(values.get("reason"), "请填写不做的原因。") }), "原因已告诉对方"),
        "link-secondary", "不做，告诉对方");
    }
    if (canUndo(item)) {
      action("改回上一步", () => [textField("为什么改回", "reason", 1000),
        p("只有你能看到。对方看到的状态会一起改回。", "muted")],
      (values) => refresh(call(command + "undo", { ...args, reason: nonblank(values.get("reason"), "请填写改回原因。") }),
        "已改回，对方看到的状态也改了"), "link-text");
    }
    const defaultView = [...target.children, actions];
    cancel.run = () => { target.replaceChildren(...defaultView); triggered?.focus(); };
    target.append(actions);
    return target;
  }

  async function upload(item, request, position, file) {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("请选择 PNG、JPEG 或 WebP 截图。");
    return call("feedback.image.upload", {
      id: item.id, requestId: request.requestId, position, policyVersion,
      ...(request.round != null && { round: request.round }),
    }, file);
  }

  const fileInput = (multiple) => el("input", {
    type: "file", name: "images", accept: "image/png,image/jpeg,image/webp", ...(multiple ? { multiple: "" } : { required: "" }),
  });

  function replyForm(item) {
    const prompt = "会发给 Hifabu，由 Hifabu 的人查看。截图最多 3 张，发之前看看里面有没有不想给人看的内容。";
    let requestId;
    const editor = form("发送补充", [
      textField("你的补充", "body", 4000, "textarea", false), el("label", {}, "加一张截图", fileInput(true)), p(prompt, "muted"),
    ], async (values) => {
      const files = values.getAll("images").filter((file) => file.name);
      const body = values.get("body").trim();
      if (!body && !files.length) throw new Error("请写下补充内容或添加截图。");
      const reserved = (item.imageRequests ?? []).filter(({ round }) => round !== item.activeRound)
        .reduce((count, request) => count + request.images.length, 0);
      if (files.length > 3 - reserved) throw new Error("这条反馈最多能附 3 张截图，请减少所选截图。");
      requestId ??= crypto.randomUUID();
      const receipt = await call(command + "reply", {
        id: item.id, revision: item.revision, round: item.activeRound, clientId: requestId, body,
        policyVersion, expectedImages: files.length,
      });
      const failures = [];
      for (const [index, file] of files.entries()) {
        if (receipt.images[index].status === "received") continue;
        try {
          await upload(item, { requestId, round: item.activeRound }, index + 1, file);
        } catch (error) {
          failures.push("截图 " + (index + 1) + "（" + file.name + "）没传上。" + error.message);
        }
      }
      await loadDetail(failures.length ? failures.join(" ") : "补充已发送", failures.length > 0);
    });
    editor.addEventListener("input", () => { requestId = undefined; });
    return editor;
  }

  function materials(item) {
    const heading = el("h2", {}, admin ? "用户原话" : "你提的内容");
    const section = el("section", { class: "section" }, heading);
    if (item.body === null) {
      section.append(p("原文和截图已删除。", "muted"));
      return section;
    }
    section.append(p(item.body, "plain"));
    const environment = item.environment;
    if (environment) section.append(p([
      environment.pluginVersion && "插件 " + environment.pluginVersion, environment.os,
    ].filter(Boolean).join(" · "), "muted plain"));
    for (const message of item.messages.filter(({ sender, round }) => admin || sender === "submitter" || round !== item.activeRound)) {
      if (!message.body) continue;
      section.append(el("div", { class: "section" },
        el("div", { class: "meta" }, message.sender === "owner" ? "想问什么" : admin ? "对方已补充" : "你的补充", time(message.createdAt)),
        p(message.body, "plain")));
    }
    for (const request of item.imageRequests ?? []) {
      const photos = el("div", { class: "photos" });
      const title = request.round == null ? "原反馈截图" : "补充截图";
      for (const image of request.images) {
        const label = title + " " + image.position;
        if (image.status === "received") {
          const { path } = route("feedback.image.get", { id: item.id, clientId: image.clientId });
          const img = el("img", { src: path, alt: label, loading: "lazy" });
          img.addEventListener("error", () => { img.replaceWith(p(label + "没读到，请刷新重试。", "muted")); });
          photos.append(link(img, path, "photo"));
        } else {
          const missing = el("div", { class: "section" }, p(label + "没传上。" + (image.message ?? ""), "muted"));
          if (!admin && policyVersion) {
            missing.append(el("details", {}, el("summary", {}, "补传" + label), form("上传截图", [
              el("label", {}, "选择截图", fileInput(false)),
              p("会发给 Hifabu，由 Hifabu 的人查看。发之前看看截图里面有没有不想给人看的内容。", "muted"),
            ], async (values) => {
              await upload(item, request, image.position, values.get("images"));
              await loadDetail("截图已上传");
            })));
          }
          photos.append(missing);
        }
      }
      section.append(photos);
    }
    return section;
  }

  function timeline(item) {
    return el("section", { class: "section" }, el("h2", {}, "经过"), el("ol", { class: "timeline" },
      item.events.map((event) => {
        const evidence = event.evidence;
        const label = {
          submitted: "提交", replied: "对方已补充", progress_undone: "改回上一步",
          erased: "原文和截图已删除", expired: "原文和截图已到期",
        }[event.kind] ?? status({ status: event.toStatus }) ?? "更新反馈";
        const note = [evidence?.basis, evidence?.reason, ...instructions(evidence?.components), evidence?.confirmation].filter(Boolean).join("；");
        return el("li", {}, time(event.at), " " + label + (note ? " · " + note : ""));
      })));
  }

  function privacyControls(item) {
    const withdraw = ["received", "needs_info"].includes(item.status);
    if (!withdraw && item.body === null) return null;
    const label = withdraw ? "撤回这条反馈" : "删掉原文和截图";
    const target = el("div");
    const open = button(label, () => {
      const editor = form(withdraw ? "撤回并删除" : label, [
        p(withdraw ? "撤回后不再处理，原文和截图会删掉，不能恢复。" :
          "原文和截图会删掉，不能恢复。处理照常进行，进度还能在这里看。"),
      ], async () => {
        await call(command + (withdraw ? "withdraw" : "erase"), { id: item.id, ...(withdraw && { revision: item.revision }) });
        if (withdraw) location.assign(base);
        else await loadDetail("原文和截图已删除。");
      }, { label: withdraw ? "不撤回" : "不删", run() { target.replaceChildren(open); open.focus(); } });
      target.replaceChildren(editor);
      editor.querySelector(".link-text").focus();
    }, "link-text");
    target.append(open);
    return target;
  }

  function mineProgress(item) {
    const stages = ["received", "scheduled", "in_progress", "released"];
    const index = stages.indexOf(item.status === "needs_info" ? "received" : item.status);
    const notes = [];
    if (index >= 0) notes.push(el("div", { class: "steps", "aria-label": "处理进度" }, stages.map((stage, step) =>
      el("span", { class: "muted" + (step <= index ? " reached" : ""), ...(step === index && { "aria-current": "step" }) }, labels[stage]))));
    if (question(item)) notes.push(p(question(item), "note warning plain"),
      policyVersion ? replyForm(item) : p("暂时不能发送补充，请稍后再试。", "muted"));
    if (item.status === "released") notes.push(el("div", { class: "note good section" },
      p("已经修好。"), instructions(item.releasedComponents).map((text) => p(text + "。", "plain"))),
    p("还是不行的话，在 Claude 里再提一条，写上 " + item.id + "。", "muted"));
    if (item.status === "declined") notes.push(p("这次先不做。" + (item.declineReason ?? ""), "note plain"));
    return notes;
  }

  async function loadDetail(message, failed = false) {
    try {
      const item = await call(command + "show", { id });
      const alert = typeof message === "string" ? el("p", { role: failed ? "alert" : "status", class: failed ? "message" : "note good", tabindex: "-1" }, message) : null;
      const title = el("h1", {}, presentTitle(item));
      root.classList.add("detail");
      root.replaceChildren(el("div", {}, link(admin ? "返回" : "返回我的反馈", base)),
        el("div", { class: "section" }, title, el("div", { class: "meta" },
          statusPill(item), feedbackNumber(item, false), el("span", {}, time(item.submittedAt), " 提交"),
          ...(admin && item.supplemented ? [el("span", {}, "对方已补充")] : []))),
        ...[alert, ...(admin ? [adminControls(item), materials(item), timeline(item)] :
          [...mineProgress(item), materials(item), privacyControls(item)])].filter(Boolean));
      alert?.focus();
    } catch (error) {
      showReadError(error.status === 404 ? "这条反馈不存在" : "没读到反馈", error, loadDetail);
    }
  }

  // Recheck access after history navigation restores a page with old material.
  window.addEventListener("pageshow", ({ persisted }) => {
    if (persisted) {
      root.replaceChildren();
      location.reload();
    }
  });
  if (id === null) loadList();
  else loadDetail();
}

const script = "(" + runFeedbackPage.toString() + ")(" + JSON.stringify(routes) + ", " + canonicalFeedbackId.toString() + ");";
const hash = (source) => createHash("sha256").update(source).digest("base64");
export const feedbackPageCsp = [
  "default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
  "style-src 'sha256-" + loginStyleHash + "' 'sha256-" + hash(style) + "'",
  "script-src 'sha256-" + hash(script) + "'", "img-src 'self'", "connect-src 'self'",
].join("; ");

export function feedbackPage({ admin, session, policyVersion }) {
  const title = admin ? "反馈" : "我的反馈";
  const header = '<nav aria-label="Hifabu"><strong>Hifabu</strong><a href="/account">我的 Hifabu</a>' +
    (admin ? '<a href="/admin">管理</a>' : '') + '<span aria-current="page">' + title + '</span>' +
    '<span class="identity muted">' + escapeHtml(admin ? "所有者" : session.email) + '</span></nav>';
  return page(title, '<div id="feedback" class="' + (admin ? '' : 'mine') + '" data-admin="' + admin +
    '" data-policy="' + escapeHtml(policyVersion ?? "") + '"><h1>' + title +
    '</h1><p role="status">正在读取反馈…</p><noscript>请启用 JavaScript 来查看反馈。</noscript></div>',
  { header, extraStyle: style, mainClass: "feedback", script });
}
