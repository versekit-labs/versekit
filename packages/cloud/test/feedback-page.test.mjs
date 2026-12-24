import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openControlStore } from "../src/control-store.mjs";
import { feedbackPolicyVersion } from "../src/feedback-api.mjs";
import { callFeedback } from "../src/feedback-client.mjs";
import { accountFeedbackPath, adminFeedbackPath } from "../src/feedback-page.mjs";
import { createCloudServer, sessionCookieName } from "../src/server.mjs";
import { cloudRoute } from "../src/transport.mjs";
import { close, listen } from "./fake-google.mjs";
import { demoPng } from "./feedback-image-fixture.mjs";

test("反馈页按会话授权，使用现有命令，且只有反馈页放行同源请求和图片", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hifabu-feedback-page-"));
  const listener = createServer();
  const origin = await listen(listener);
  const server = createCloudServer({
    origin, dataDir: dir, feedbackPolicyVersion, ownerEmail: "owner@example.test",
    google: { clientId: "local-demo", clientSecret: "local-demo",
      endpoints: { authorizationUrl: origin + "/authorize", tokenUrl: origin + "/token", keysUrl: origin + "/keys", issuers: [origin] } },
  });
  listener.on("request", (...args) => server.emit("request", ...args));
  const store = openControlStore(join(dir, "control.db"));
  t.after(async () => {
    store.close();
    await close(listener);
    server.emit("close");
    rmSync(dir, { recursive: true, force: true });
  });
  function identity(subject) {
    const { token } = store.signIn({ provider: "google", subject, email: subject + "@example.test" });
    return { Cookie: sessionCookieName + "=" + token };
  }
  const owner = identity("owner");
  const alice = identity("alice");
  const bob = identity("bob");
  const get = (path, headers) => fetch(origin + path, { headers, redirect: "manual" });
  const call = (name, args, headers = alice, bytes) => callFeedback(origin, name, args, headers, bytes);
  const png = demoPng();

  const feedback = await call("feedback.submit", {
    clientId: "demo-page", body: "<script>demoUnsafe()</script> https://example.test", policyVersion: feedbackPolicyVersion, expectedImages: 1,
  });
  const { id } = feedback;
  assert.equal(id, "F-1");
  await call("feedback.image.upload", {
    id, requestId: "demo-page", position: 1, mediaType: "image/png", policyVersion: feedbackPolicyVersion,
  }, alice, png);

  for (const headers of [undefined, alice]) {
    assert.equal((await get(adminFeedbackPath, headers)).status, 403);
    await assert.rejects(call("feedback.admin.show", { id }, headers ?? {}), { status: 403 });
  }
  const loggedOut = await get(accountFeedbackPath);
  assert.equal(loggedOut.status, 303);
  assert.equal(loggedOut.headers.get("location"), "/login");

  for (const [path, headers] of [[adminFeedbackPath, owner], [accountFeedbackPath, alice]]) {
    const response = await get(path + "?id=" + encodeURIComponent(id), headers);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const csp = response.headers.get("content-security-policy");
    assert.match(csp, /img-src 'self'; connect-src 'self'/);
    assert.match(csp, /default-src 'none'/);
    const html = await response.text();
    assert.doesNotMatch(html, /demoUnsafe|<script src=|unsafe-inline/);
    for (const [, tag, source] of html.matchAll(/<(script|style)>([\s\S]*?)<\/\1>/g)) {
      assert.ok(csp.includes("'sha256-" + createHash("sha256").update(source).digest("base64") + "'"), tag);
    }
  }
  const account = await get("/account", alice);
  assert.doesNotMatch(account.headers.get("content-security-policy"), /connect-src|img-src/);
  assert.ok((await account.text()).includes('href="' + accountFeedbackPath + '"'));
  assert.ok((await (await get("/admin", owner)).text()).includes('href="' + adminFeedbackPath + '"'));

  const unknownId = "unknown";
  const foreignPage = await get(accountFeedbackPath + "?id=" + encodeURIComponent(id), bob);
  const unknownPage = await get(accountFeedbackPath + "?id=" + unknownId, bob);
  assert.equal(await foreignPage.text(), await unknownPage.text());
  const show = (id) => get(cloudRoute("feedback.show", { id }).path, bob);
  assert.deepEqual(await (await show(id)).json(), await (await show(unknownId)).json());

  const { path: image } = cloudRoute("feedback.image.get", { id, clientId: feedback.images[0].clientId });
  for (const headers of [alice, owner]) {
    const response = await get(image, headers);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  }
  assert.equal((await get(image, bob)).status, 404);
  assert.equal((await get(image)).status, 401);

  const { path, method } = cloudRoute("feedback.admin.move", { id });
  const crossSite = await fetch(origin + path, { method, headers: { ...owner, Origin: "https://example.test", "Content-Type": "application/json" },
    body: JSON.stringify({ status: "scheduled", revision: 1, evidence: { basis: "演示依据" } }) });
  assert.equal(crossSite.status, 403);
  assert.equal((await call("feedback.show", { id })).status, "received");
});
