import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { createCloudServer } from "../../cloud/src/server.mjs";
import { createMachineSigner } from "../../cloud/src/machine-token.mjs";
import { createRelayServer } from "../../relay/src/server.mjs";
import { renderNginx } from "../../../deploy/hifabu/render-nginx.mjs";
import { verifyDeployment } from "../../../deploy/hifabu/verify.mjs";
import { CLOUD_COMMANDS } from "../src/commands.mjs";

const posixKeyFile = process.platform === "win32" && "requires the cloud signing-key loader with POSIX 0600 permissions";

const posixOnly = process.platform === "win32" && "executes a Linux systemd deployment script with /bin/bash";

const hifabu = new URL("../../../deploy/hifabu/", import.meta.url);
const relayConfig = fileURLToPath(new URL("../../../deploy/volc1/configure-hifabu.mjs", import.meta.url));
const asset = (name) => fileURLToPath(new URL(name, hifabu));
const read = (name) => readFileSync(asset(name), "utf8");
const publicOrigin = "https://hifabu.com";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "hifabu-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function newSigner() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  return { pem, signer: createMachineSigner(pem) };
}

test("ACC-deploy-cloud-01 / ACC-win-09 nginx 管理账号路由和 PowerShell 下载，重复渲染结果一致", () => {
  const snippet = read("nginx-account.conf.snippet");
  const staticSite = "server {\n    listen 127.0.0.1:8081;\n    root /var/www/hifabu;\n    location / { try_files $uri $uri/ =404; }\n}\n";
  const rendered = renderNginx(staticSite, snippet);
  assert.equal(renderNginx(rendered, snippet), rendered);
  assert.equal(rendered.replace(/    # >>> Hifabu[\s\S]*?    # <<< Hifabu[^\n]*\n/, ""), staticSite);
  assert.throws(() => renderNginx(staticSite.replace("127.0.0.1:", ""), snippet), /监听/);
  assert.throws(() => renderNginx(staticSite + staticSite, snippet), /server/);
  assert.throws(() => renderNginx(rendered.replace("# <<< Hifabu", "# missing"), snippet), /标记/);

  const routes = [...rendered.matchAll(/^\s*location ~ (\^.+\$) \{/gm)].map(([, pattern]) => new RegExp(pattern));
  const exact = [...rendered.matchAll(/^\s*location = (\/\S+) \{/gm)].map(([, path]) => path);
  const isProxied = (path) => routes.some((route) => route.test(path)) || exact.includes(path);
  const commandPath = (cmd) => cmd.http.path.replace(/:\w+/g, "test-id");
  for (const path of ["/login", "/login/google/callback", "/account", "/admin", "/link",
    "/.well-known/hifabu-machine-key.pem", "/account/feedback", "/admin/feedback"]) {
    assert.ok(isProxied(path), path);
  }
  for (const cmd of CLOUD_COMMANDS) {
    assert.equal(isProxied(commandPath(cmd)), !cmd.cli.loopbackOnly, cmd.name);
  }
  for (const path of ["/", "/download/index.html", "/privacy/", "/admin.html", "/login/other",
    "/api/anything-else", "/api/devices/test-id/unrelated", "/api/devices/inbox/unrelated", "/.well-known/another.pem",
    "/api/samples/push/other", "/api/admin/relay-cleanup/test-id/unrelated", "/api/admin/samples",
    "/account/feedback/", "/admin/feedback/other", "/api/feedback/test-id/other",
    "/api/feedback/test-id/images/test-id/other", "/api/admin/feedback/test-id/other",
    "/api/admin/feedback/test-id/images", "/api/admin/feedback/test-id/move/other"]) {
    assert.ok(!isProxied(path), path);
  }
  const uploadPath = "/api/feedback/test-id/images";
  const matchingUploadBlocks = [...rendered.matchAll(/^\s*location ~ (\^.+\$) \{([^}]+)\}/gm)]
    .filter(([, pattern]) => new RegExp(pattern).test(uploadPath));
  assert.equal(matchingUploadBlocks.length, 1);
  const [, , upload] = matchingUploadBlocks[0];
  for (const directive of ["client_max_body_size 4m;", "client_body_timeout 15s;", "proxy_send_timeout 15s;",
    "proxy_read_timeout 15s;", "proxy_http_version 1.1;", "proxy_request_buffering off;",
    "proxy_pass http://127.0.0.1:8791;", "access_log off;"]) {
    assert.ok(upload.includes(directive), directive);
  }
  assert.match(snippet, /location = \/api\/samples\/push \{[^}]*client_max_body_size 2m;[^}]*proxy_pass http:\/\/127\.0\.0\.1:8791;/);
  assert.match(snippet, /proxy_pass http:\/\/127\.0\.0\.1:8791;/);
  assert.match(rendered, /location ~ \\\.ps1\$ \{\s*types \{ \}\s*default_type "text\/plain; charset=utf-8";\s*try_files \$uri =404;/);
});

test("ACC-deploy-cloud-01 systemd 与环境模板覆盖现有服务配置", () => {
  const unit = read("hifabu-cloud.service");
  assert.match(unit, /^User=hifabu-cloud$/m);
  assert.match(unit, /^EnvironmentFile=\/etc\/hifabu-cloud\/cloud\.env$/m);
  assert.match(unit, /^ExecStart=.*\/packages\/cloud\/src\/serve\.mjs$/m);
  assert.match(unit, /^StateDirectoryMode=0700$/m);
  const serve = readFileSync(new URL("../../cloud/src/serve.mjs", import.meta.url), "utf8");
  const expected = [...new Set(serve.match(/HIFABU_[A-Z_]+/g))].sort();
  const template = read("cloud.env.example");
  assert.deepEqual([...template.matchAll(/^(HIFABU_[A-Z_]+)=/gm)].map(([, name]) => name).sort(), expected);
  assert.match(template, /^HIFABU_RELAY_URL=$/m);
  assert.match(template, /^HIFABU_GOOGLE_CLIENT_ID=877087769526-u44jrpc2fie2p3meh6s6b2oto8cuqrv0\.apps\.googleusercontent\.com$/m);
  assert.match(template, /^HIFABU_GOOGLE_CLIENT_SECRET=$/m);
});

test("ACC-cloud-12 备份 timer 每日补跑，独立放行备份库目录", () => {
  const backup = read("hifabu-cloud-backup.service");
  assert.match(backup, /^Type=oneshot$/m);
  assert.match(backup, /^User=hifabu-cloud$/m);
  assert.match(backup, /^ExecStart=.*\/packages\/cloud\/src\/cli\.mjs backup create$/m);
  assert.match(backup, /^ProtectSystem=strict$/m);
  assert.match(backup, /^StateDirectory=hifabu-cloud hifabu-cloud-backups$/m);
  assert.match(backup, /^StateDirectoryMode=0700$/m);
  assert.match(backup, /^UMask=0077$/m);
  const timer = read("hifabu-cloud-backup.timer");
  assert.match(timer, /^OnCalendar=\*-\*-\* 03:15:00 UTC$/m);
  assert.match(timer, /^AccuracySec=1s$/m);
  assert.doesNotMatch(timer, /^RandomizedDelaySec=/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
  assert.match(read("deploy.sh"), /^systemctl enable --now "\$BACKUP_TIMER"$/m);
});

test("ACC-deploy-cloud-02 dry-run 可从空目录运行，只执行本地预览命令", { skip: posixOnly }, (t) => {
  const dir = temp(t);
  symlinkSync("/bin/cat", join(dir, "cat"));
  symlinkSync("/usr/bin/dirname", join(dir, "dirname"));
  const result = spawnSync("/bin/bash", [asset("deploy.sh"), "--dry-run"], {
    cwd: dir, env: { PATH: dir }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(readdirSync(dir).sort(), ["cat", "dirname"]);
  for (const item of ["/etc/hifabu-cloud/cloud.env", "machine-signing-key.pem", "read -rs", "openssl genpkey",
    "/etc/nginx/conf.d/hifabu.conf", "nginx -t", "systemctl reload nginx", "systemctl restart hifabu-cloud.service",
    "https://assurelane.ai/", publicOrigin + "/download/install.ps1", publicOrigin + "/login/google/callback", asset("cloud.env.example"),
    "systemctl enable --now hifabu-cloud-backup.timer", asset("hifabu-cloud-backup.service"),
    asset("hifabu-cloud-backup.timer"), "/var/lib/hifabu-cloud-backups"]) {
    assert.ok(result.stdout.includes(item), item);
  }
});

test("ACC-deploy-cloud-02 部署后自检使用本地账号服务，收到 Google 跳转时不跟随", { skip: posixKeyFile }, async (t) => {
  const dir = temp(t);
  const { pem, signer } = newSigner();
  const keyPath = join(dir, "signing.pem");
  writeFileSync(keyPath, pem, { mode: 0o600 });
  const cloud = createCloudServer({
    origin: publicOrigin, dataDir: dir, signingKeyFile: keyPath,
    google: { clientId: "offline-client", clientSecret: "offline-test-only" },
  });
  await new Promise((resolve) => cloud.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => cloud.close(resolve)));
  const local = `http://127.0.0.1:${cloud.address().port}`;
  const seen = [];
  const latestPath = publicOrigin + "/download/latest.json";
  const installers = [publicOrigin + "/download/install.ps1", publicOrigin + "/download/0.3.0/install.ps1"];
  const request = (url, options) => {
    assert.equal(options.redirect, "manual");
    seen.push(url);
    if (url === "https://assurelane.ai/" || url === publicOrigin + "/") return Promise.resolve(new Response("home"));
    if (url === latestPath) return Promise.resolve(Response.json({ version: "0.3.0" }));
    if (installers.includes(url)) {
      assert.equal(options.method, "HEAD");
      return Promise.resolve(new Response(null, { headers: { "Content-Type": "text/plain; charset=utf-8" } }));
    }
    const { pathname } = new URL(url);
    if (pathname.startsWith("/api/admin/samples/")) return Promise.resolve(new Response("Not found", { status: 404 }));
    return fetch(local + pathname, options);
  };
  await verifyDeployment(signer.publicPem, request);
  assert.deepEqual(seen, ["https://assurelane.ai/", publicOrigin + "/", installers[0], latestPath, installers[1],
    ...["/.well-known/hifabu-machine-key.pem", "/login", "/login/google", "/api/devices/link/demo/decision",
      "/api/stats/push", "/api/stats/query", "/account/feedback", "/admin/feedback", "/api/feedback",
      "/api/feedback", "/api/feedback/demo/images", "/api/admin/feedback",
      "/api/admin/samples/demo", "/api/admin/samples/demo/example"].map((path) => publicOrigin + path)]);
  for (const path of installers) {
    for (const headers of [{}, { "Content-Type": "application/octet-stream" }, { "Content-Type": "text/plain; charset=gbk" }]) {
      const wrongType = (url, options) => url === path ?
        Promise.resolve(new Response(null, { headers })) : request(url, options);
      await assert.rejects(verifyDeployment(signer.publicPem, wrongType), /Content-Type.*text\/plain; charset=utf-8/);
    }
  }
  await assert.rejects(verifyDeployment(newSigner().signer.publicPem, request), /公钥/);
  const wrongCallback = (url, options) => url.endsWith("/login/google") ?
    Promise.resolve(new Response(null, { status: 303, headers: { Location: "https://accounts.google.com/?redirect_uri=https://example.test/" } })) :
    request(url, options);
  await assert.rejects(verifyDeployment(signer.publicPem, wrongCallback), /回调/);
  const missingUpload = (url, options) => url.endsWith("/api/feedback/demo/images") ?
    Promise.resolve(new Response(null, { status: 404 })) : request(url, options);
  await assert.rejects(verifyDeployment(signer.publicPem, missingUpload), /images 返回 404/);
  const exposedSamples = (url, options) => url.includes("/api/admin/samples/") ?
    Promise.resolve(Response.json({ error_code: "samples_not_found" }, { status: 404 })) : request(url, options);
  await assert.rejects(verifyDeployment(signer.publicPem, exposedSamples), /样本管理仅限本机/);
});

test("ACC-deploy-cloud-03 中转合并配置后同时接受两种令牌和账号控制签名", { skip: posixKeyFile }, async (t) => {
  const dir = temp(t);
  const { signer } = newSigner();
  const key = join(dir, "key.pem");
  const configFile = join(dir, "config.json");
  writeFileSync(key, signer.publicPem);
  const initial = { unrelated: "keep", relay: { port: 8790, push_token: "test-push", pull_token: "test-pull" } };
  const save = (data) => writeFileSync(configFile, JSON.stringify(data));
  const configure = (keyPath = key) => spawnSync(process.execPath, [relayConfig, configFile, keyPath], { encoding: "utf8" });
  save(initial);
  assert.equal(configure().status, 0);
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const relay = config.relay;
  assert.deepEqual(config, { ...initial, relay: { ...initial.relay, machine_public_key_file: key, allow_legacy_tokens: true } });
  assert.equal(statSync(configFile).mode & 0o777, 0o600);
  assert.equal(configure().status, 0);
  assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), config);
  save({ ...config, relay: { ...relay, allow_legacy_tokens: false } });
  assert.equal(configure().status, 0);
  assert.equal(JSON.parse(readFileSync(configFile, "utf8")).relay.allow_legacy_tokens, false);
  const invalidKey = join(dir, "wrong.pem");
  writeFileSync(invalidKey, newSigner().pem);
  assert.notEqual(configure(invalidKey).status, 0);
  assert.equal(JSON.parse(readFileSync(configFile, "utf8")).relay.machine_public_key_file, key);

  const server = createRelayServer({
    dataDir: join(dir, "deliveries"),
    machinePublicKey: readFileSync(relay.machine_public_key_file, "utf8"),
    allowLegacyTokens: relay.allow_legacy_tokens, pushToken: relay.push_token, pullToken: relay.pull_token,
  });
  const port = await server.listen({ port: 0 });
  t.after(() => server.close());
  const get = (path, token) => fetch(`http://127.0.0.1:${port}/v1${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const userId = "01HF7YAT00A000000000000001";
  const { machineToken } = signer.issue({
    userId, deviceId: "01HF7YAT00A000000000000002", role: "maker", relayEnabled: true, capacityBytes: 1024,
  });
  for (const [token, role] of [[relay.push_token, "push"], [relay.pull_token, "pull"], [machineToken, "push"]]) {
    const response = await get("/ping", token);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).role, role);
  }
  const control = `/control/accounts/${userId}`;
  assert.equal((await get(control, machineToken)).status, 401);
  const response = await get(control, signer.relayControl("GET", userId));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).usedBytes, 0);
});


test("ACC-cloud-11 发布机切到直接传片后隐藏旧中转提醒", () => {
  const page = readFileSync(new URL("../../web/public/system.html", import.meta.url), "utf8");
  const script = page.slice(page.indexOf("  const directTransferOnly ="), page.indexOf("  // ── Hifabu 账号："));
  const ui = {
    cloud: { loggedIn: true, relayEnabled: true },
    relay: {
      configured: true, connection: "error", lastError: { message: "中转连不上" },
      waitingForPublisherUpdateCount: 1,
      failures: [{ title: "旧失败投递", message: "上传失败" }],
      waiting: [{ id: "1", title: "旧待处理投递", errorCode: "delivery_group_empty", action: {} }],
    },
  };
  const view = runInNewContext(`${script}
({
    rows: () => [relayRows(), receiveNotice(), relayFailureRows(), relayWaitingRows()].join(""),
    waitingForPublisherUpdate,
  })`, {
    ui, esc: String, whenText: String, B: () => "", notice: (_tone, content) => content,
  });
  assert.match(view.rows(), /发布机暂时收不到新内容/);
  assert.match(view.rows(), /旧失败投递/);
  assert.match(view.rows(), /旧待处理投递/);
  assert.equal(view.waitingForPublisherUpdate(), 1);
  ui.cloud.relayEnabled = false;
  assert.equal(view.waitingForPublisherUpdate(), 0);
  assert.equal(view.rows(), "<span>两台电脑都装上 Tailscale、登录同一个 Hifabu 账号，就能直接传。</span>");
});
