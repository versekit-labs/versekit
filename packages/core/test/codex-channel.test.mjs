// ACC-harness-route-09：默认通道、返工切换与独立验收。
// 全部离线：假 codex / 假 claude / 假 orca / 假 agentctl，不联网、不花 token、不碰 ~/.codex 与 ~/.claude。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, existsSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';

const posixOnly = process.platform === "win32" && "requires the Unix Orca shell scripts and executable shims";

const ROOT = resolve(import.meta.dirname, '../../..');
const CYCLE_SH = join(ROOT, 'bin/cycle.sh');

function sandbox({ codex = 'ok' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'codexch-'));
  for (const d of ['state', 'locks', 'home', 'bin']) mkdirSync(join(dir, d));
  const exe = (name, body) => { writeFileSync(join(dir, 'bin', name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(dir, 'bin', name), 0o755); };
  // worker-channel 通过相邻路径调用 dsh-model.sh，在同一沙箱提供替身以隔离探测和缓存。
  copyFileSync(join(ROOT, 'bin/worker-channel.sh'), join(dir, 'bin', 'worker-channel.sh'));
  exe('dsh-model.sh', `
if [[ ",$FIXTURE_DSH_CHANNEL," == *,volc,* ]] && [ -n "$ARKCLI_CODING_PLAN_API_KEY" ]; then
  echo volc
elif [[ ",$FIXTURE_DSH_CHANNEL," == *,qwen,* ]] && [ -n "$QWEN_TOKEN_PLAN_CN_API_KEY" ]; then
  echo qwen
else
  echo 'dsh-model: volc 不可用：HTTP 429（限流或额度用尽）' >&2
  echo 'dsh-model: qwen 不可用：HTTP 403' >&2
  echo 'dsh-model: 火山与千问都不可用，本轮不派工' >&2
  exit 1
fi`);
  exe('opencode', 'exit 99');
  // 假 claude：任何探测或启动都留痕。
  exe('claude', `echo "$*" >> "${dir}/claude.calls"; echo '{"is_error":false,"result":"ok"}'`);
  if (codex !== 'missing') {
    exe('codex', `echo "$*" >> "${dir}/codex.calls"
if [ "$1 $2" = "login status" ]; then
  ${codex === 'loggedout' ? 'echo "Not logged in"; exit 1' : 'echo "Logged in using ChatGPT"; exit 0'}
fi
exit 99`);
  }
  return dir;
}
const envFor = (dir, extra = {}) => ({
  ...process.env, HOME: join(dir, 'home'),
  // 只留系统基本目录 + 沙箱 bin：保证「PATH 里没有 codex」是真的。
  PATH: `${join(dir, 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin:${dirname(process.execPath)}`,
  STATE_DIR: join(dir, 'state'), LOCK_DIR: join(dir, 'locks'),
  CODEX_BIN: 'codex', AGY_BIN: 'agy', CLAUDE_PROBE: '1', IMPL_CHANNEL: '', IMPL_MODEL: '', FIXTURE_DSH_CHANNEL: '', ARKCLI_CODING_PLAN_API_KEY: 'fixture', QWEN_TOKEN_PLAN_CN_API_KEY: 'fixture', ...extra,
});
const channel = (dir, args, extra) => spawnSync('bash', [join(dir, 'bin', 'worker-channel.sh'), ...args],
  { encoding: 'utf8', env: envFor(dir, extra) });
const calls = (dir, f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');

test('codex-01：model:codex → codex|gpt-6.2-sol，不调用 claude、不跑 codex exec', { skip: posixOnly }, () => {
  const dir = sandbox();
  const r = channel(dir, ['--role', 'engineer', '--labels', 'model:codex,s:ready']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), /^codex\|gpt-6\.2-sol\|issue 带 model:codex label → Codex$/);
  assert.equal(calls(dir, 'claude.calls'), '');
  assert.equal(calls(dir, 'codex.calls').trim(), 'login status'); // 只有登录状态，没有 exec
});

test('CODEX_MODEL 可改，探测只查登录状态', { skip: posixOnly }, () => {
  const dir = sandbox();
  const r = channel(dir, ['--role', 'engineer', '--labels', 'model:codex'], { CODEX_MODEL: 'gpt-x' });
  assert.match(r.stdout, /^codex\|gpt-x\|/);
  assert.equal(calls(dir, 'codex.calls').trim(), 'login status');
});

// ---- cycle.sh：原生启动把 codex 展开成 --agent codex --model <CODEX_MODEL> ----
function fnSource(name) {
  const lines = readFileSync(CYCLE_SH, 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith(`${name}() {`));
  assert.notEqual(start, -1, `bin/cycle.sh 里找不到 ${name}()`);
  const end = lines.findIndex((l, i) => i > start && l === '}');
  return lines.slice(start, end + 1).join('\n');
}

function dispatchWith(dir, labels, round = '', extra = {}) {
  writeFileSync(join(dir, 'bin', 'orca'), `#!/usr/bin/env bash
echo "$*" >> "${dir}/orca.calls"
echo '{"ok":true,"result":{"dispatchId":"ctx_fake"}}'
`);
  chmodSync(join(dir, 'bin', 'orca'), 0o755);
  const script = [
    'set -uo pipefail',
    `cd "${ROOT}"`,
    `STATE_DIR="${join(dir, 'state')}"; NATIVE_AGENTS=1; WORKER_AGENT=""; WORKER_RETRIES=0; RUN_ID=run_fake; SENDER=term_fake`,
    'log() { printf "%s\\n" "$*"; }',
    ...['logerr', 'role_label', 'jpick', 'receipt_fields', 'retry_backoff', 'choose_worker_channel', 'terminal_field', 'ensure_terminal', 'worker_start_with_retry'].map(fnSource),
    `handle=$(ensure_terminal engineer /wt "worker: #1" "" lane-1 "${labels}" "${round}") || { echo "ENSURE_FAIL"; exit 3; }`,
    'echo "HANDLE=$handle"',
    'echo "REASON=$(terminal_field lane-1 reason)"',
    'worker_start_with_retry task_1 "$handle" /wt',
  ].join('\n');
  return spawnSync('bash', ['-c', script], { encoding: 'utf8', env: envFor(dir, extra) });
}

// ---- coordinator-loop：Codex worker 屏幕出现用量上限 ----
function loopSandbox(limitText, channelName = 'codex') {
  const dir = sandbox();
  const { state } = { state: join(dir, 'state') };
  writeFileSync(join(dir, 'run-id'), 'run_fake');
  writeFileSync(join(dir, 'cycle.sh'), `#!/usr/bin/env bash\necho called >> "${dir}/cycle.calls"\nexit 0\n`);
  chmodSync(join(dir, 'cycle.sh'), 0o755);
  writeFileSync(join(dir, 'agentctl.mjs'), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(join(dir, 'agentctl.calls'))}, process.argv.slice(2).join(' ') + '\\n');\n`);
  writeFileSync(join(dir, 'bin', 'orca'), `#!/usr/bin/env bash
D="${dir}"
case "$2" in
  check)
    n=$(cat "$D/checks" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$D/checks"
    sleep 0.2; if [ "$n" -gt 3 ]; then echo '{"ok":true,"result":{"cancelled":true}}'; exit 0; fi
    echo '{"ok":true,"result":{"messages":[]}}' ;;
  worker-list)
    if [ -f "$D/stop.calls" ]; then echo '{"ok":true,"result":{"workers":[]}}'; exit 0; fi
    echo '{"ok":true,"result":{"workers":[{"dispatchId":"ctx_cdx","terminalState":"active","resource":{"worktreeId":"x::/w/cycle-issue-259-1"},"projection":{}}]}}' ;;
  worker-stop) echo "$*" >> "$D/stop.calls"; echo '{"ok":true}' ;;
  worker-read)
    cat "$D/read.json" ;;
esac
`);
  chmodSync(join(dir, 'bin', 'orca'), 0o755);
  writeFileSync(join(dir, 'read.json'), JSON.stringify({ ok: true, result: { terminal: { tail: ['working...', limitText] }, cursor: 'c' } }));
  writeFileSync(join(state, 'dispatch-ctx_cdx.json'), JSON.stringify({ issue: 259, role: 'engineer', pull: '', files: [], channel: channelName }));
  return dir;
}
const loop = (dir) => spawnSync('bash', [join(ROOT, 'bin/coordinator-loop.sh')], {
  cwd: ROOT, encoding: 'utf8', timeout: 60000,
  env: envFor(dir, { RUN_FILE: join(dir, 'run-id'), CYCLE_BIN: join(dir, 'cycle.sh'), AGENTCTL_BIN: join(dir, 'agentctl.mjs'),
    CYCLE_LOG: join(dir, 'cycle.log'), COORD_STATE_DIR: join(dir, 'coord'), COORD_WAIT_MS: '100' }),
});

// ---- ACC-harness-codex-06：Codex 任务书写明 GitHub 交付物允许执行 ----
function renderSpecs(channel) {
  const script = [
    'set -uo pipefail',
    ...['claude_task_constraints', 'codex_github_note', 'engineer_spec', 'rework_spec'].map(fnSource),
    `engineer_spec 1 t /wt 1 br body ${channel}`,
    'echo "=====REWORK====="',
    `rework_spec 1 t 5 br 2 http://c cbody /wt body ${channel}`,
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

// ---- ACC-harness-route-01 / 03：默认 Codex、model:sonnet、model:neon ----
function withAgy(dir) {
  writeFileSync(join(dir, 'bin', 'agy'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/agy.calls"\nexit 0\n`);
  chmodSync(join(dir, 'bin', 'agy'), 0o755);
}

function cooldown(dir, agent, seconds = 3600) {
  writeFileSync(join(dir, 'state', `${agent}-exhausted`),
    `${Math.floor(Date.now() / 1000) + seconds}\t2099-01-01 00:00:00\n`);
}

test('route-09(a)：实现和首轮返工默认先用 Codex，设计单先用 Neon', { skip: posixOnly }, () => {
  const dir = sandbox();
  withAgy(dir);
  for (const args of [['--role', 'engineer'], ['--role', 'rework', '--round', '1']]) {
    for (const labels of ['', 's:ready', 'model:codex']) {
      assert.match(channel(dir, [...args, '--labels', labels]).stdout, /^codex\|gpt-6\.2-sol\|/, labels);
    }
  }
  const design = ['--labels', 'model:neon'];
  assert.match(channel(dir, ['--role', 'engineer', ...design]).stdout, /^antigravity\|gemini-4-neon-high\|issue 带 model:neon label/);
  assert.match(channel(dir, ['--role', 'rework', '--round', '1', ...design]).stdout, /^antigravity\|/);
  assert.match(channel(dir, ['--role', 'engineer', ...design], { NEON_MODEL: 'neon-x' }).stdout, /^antigravity\|neon-x\|/);
  assert.equal(calls(dir, 'agy.calls'), '');
  assert.equal(calls(dir, 'claude.calls'), '');
  assert.doesNotMatch(calls(dir, 'codex.calls'), /exec/);
});

test('route-09(a)：Codex 缺失、未登录或冷却时先试 Neon，再兜底 DeepSeek', { skip: posixOnly }, () => {
  for (const [codex, reason] of [
    ['missing', /找不到 codex 命令/], ['loggedout', /Codex 未登录/], ['ok', /Codex 额度用完，到 2099-01-01 00:00:00 为止/],
  ]) {
    const dir = sandbox({ codex });
    withAgy(dir);
    if (codex === 'ok') cooldown(dir, 'codex');
    const initial = channel(dir, ['--role', 'engineer']);
    assert.match(initial.stdout, /^antigravity\|gemini-4-neon-high\|.*改派 Neon/);
    assert.match(initial.stdout, reason);
    cooldown(dir, 'neon');
    const fallback = channel(dir, ['--role', 'rework', '--round', '1'], { FIXTURE_DSH_CHANNEL: 'volc' });
    assert.match(fallback.stdout, /^volc\|deepseek-v4.1-flash\|.*Neon 额度用完.*改派 DeepSeek/);
    assert.match(fallback.stdout, reason);
    if (codex === 'loggedout') assert.equal(calls(dir, 'codex.calls').trim(), 'login status\nlogin status');
    if (codex === 'ok') {
      assert.equal(calls(dir, 'codex.calls'), '');
      cooldown(dir, 'codex', -5);
      assert.match(channel(dir, ['--role', 'engineer']).stdout, /^codex\|/);
    }
  }
});

test('route-09(a)：Neon 缺失或冷却时先试 Codex，再兜底 DeepSeek', { skip: posixOnly }, () => {
  const dir = sandbox();
  const design = ['--labels', 'model:neon'];
  assert.match(channel(dir, ['--role', 'engineer', ...design]).stdout, /^codex\|gpt-6\.2-sol\|.*找不到 agy 命令.*改派 Codex/);
  withAgy(dir);
  cooldown(dir, 'neon');
  const rework = ['--role', 'rework', '--round', '1', ...design];
  assert.match(channel(dir, rework).stdout, /^codex\|gpt-6\.2-sol\|.*Neon 额度用完.*改派 Codex/);
  cooldown(dir, 'codex');
  assert.match(channel(dir, rework, { FIXTURE_DSH_CHANNEL: 'qwen' }).stdout, /^qwen\|.*改派 DeepSeek/);
  cooldown(dir, 'neon', -5);
  assert.match(channel(dir, rework).stdout, /^antigravity\|/);
});

test('route-09(b)：返工第 2 轮起按上一轮实际通道双向切换，切换不了才用 DeepSeek', { skip: posixOnly }, () => {
  const dir = sandbox();
  withAgy(dir);
  const rework = (round, previous, labels = '') => channel(dir, ['--role', 'rework', '--round', round,
    '--previous-agent', previous, '--labels', labels], { FIXTURE_DSH_CHANNEL: 'volc' }).stdout;
  // 实际交活的通道可能与原 label 所选的通道不同。
  assert.match(rework('2', 'codex', 'model:neon'), /^antigravity\|.*上一轮用 Codex → 换 Neon/);
  assert.match(rework('3', 'antigravity'), /^codex\|.*上一轮用 Neon → 换 Codex/);
  assert.match(rework('2', ''), /^antigravity\|/);
  assert.match(rework('2', '', 'model:neon'), /^codex\|/);
  cooldown(dir, 'neon');
  assert.match(rework('2', 'codex'), /^volc\|deepseek-v4.1-flash\|.*Neon 额度用完.*改派 DeepSeek/);
  cooldown(dir, 'neon', -5);
  cooldown(dir, 'codex');
  assert.match(rework('3', 'antigravity'), /^volc\|deepseek-v4.1-flash\|.*Codex 额度用完.*改派 DeepSeek/);
});

test('route-11：换不了模型时由上一轮的通道返工，它也不可用才停派', { skip: posixOnly }, () => {
  const dir = sandbox();
  withAgy(dir);
  const rework = (previous, extra = [], env) => channel(dir, ['--role', 'rework', '--round', '2', '--previous-agent', previous, ...extra], env);
  cooldown(dir, 'neon');
  assert.match(rework('codex').stdout, /^codex\|gpt-6\.2-sol\|.*Neon 额度用完.*DeepSeek 不可用（.*volc 不可用：HTTP 429.*qwen 不可用：HTTP 403）.*改派 Codex\n$/);
  assert.match(rework('codex', ['--labels', 'model:deepseek']).stdout, /^codex\|.*Neon 额度用完.*DeepSeek 不选（model:deepseek .*只用 Codex 或 Neon）.*改派 Codex\n$/);
  assert.match(rework('codex', [], { FIXTURE_DSH_CHANNEL: 'volc' }).stdout, /^volc\|/);
  // 没有交活记录时按 label 推断上一轮的通道，同样兜底。
  assert.match(rework('', ['--labels', 'model:codex']).stdout, /^codex\|.*Neon 额度用完.*DeepSeek 不可用.*改派 Codex\n$/);
  assert.match(rework('').stdout, /^codex\|/);
  const avoided = rework('codex', ['--avoid-agents', 'codex']);
  assert.equal(avoided.status, 1);
  assert.equal(avoided.stdout, '');
  cooldown(dir, 'codex');
  const none = rework('codex');
  assert.equal(none.status, 1);
  assert.match(none.stderr, /没有可用的非 Claude 通道.*Codex 额度用完/);
  cooldown(dir, 'neon', -5);
  assert.match(rework('antigravity').stdout, /^antigravity\|.*Codex 额度用完.*DeepSeek 不可用（.*HTTP 403）.*改派 Neon\n$/);
  assert.match(rework('', ['--labels', 'model:neon']).stdout, /^antigravity\|.*改派 Neon\n$/);

  // 上一轮的通道未登录（Codex）或命令缺失（Neon）时也不选它。
  const loggedOut = sandbox({ codex: 'loggedout' });
  for (const [previous, reason] of [['codex', /找不到 agy 命令.*Codex 未登录/], ['antigravity', /Codex 未登录.*找不到 agy 命令/]]) {
    const r = channel(loggedOut, ['--role', 'rework', '--round', '2', '--previous-agent', previous]);
    assert.equal(r.status, 1, previous);
    assert.equal(r.stdout, '', previous);
    assert.match(r.stderr, reason);
  }
});

test('route-09(d)：验收 DeepSeek → Neon → Codex，跳过实际交活模型', { skip: posixOnly }, () => {
  const dir = sandbox();
  withAgy(dir);
  const both = { FIXTURE_DSH_CHANNEL: 'volc,qwen' };
  const review = (args = [], env) => channel(dir, ['--role', 'acceptance', ...args], env);
  assert.match(review([], both).stdout, /^volc\|deepseek-v4\.1-flash\|/);
  assert.match(review(['--previous-agent', 'opencode', '--previous-model', 'volc/deepseek-v4.1-flash'], both).stdout, /^qwen\|deepseek-v4\.1-flash-1017\|/);
  assert.match(review(['--previous-agent', 'opencode', '--previous-model', 'deepseek-v4.1-flash-1017'], both).stdout, /^volc\|deepseek-v4\.1-flash\|/);
  assert.match(review(['--previous-agent', 'opencode', '--previous-model', 'deepseek-v4.1-flash'], { FIXTURE_DSH_CHANNEL: 'volc' }).stdout, /^antigravity\|/);
  assert.match(review().stdout, /^antigravity\|gemini-4-neon-high\|.*验收改用 Neon/);
  assert.match(review(['--previous-agent', 'antigravity']).stdout, /^codex\|gpt-6\.2-sol\|.*实现方使用 Neon/);
  assert.match(review(['--labels', 'model:neon', '--previous-agent', 'codex']).stdout, /^antigravity\|/);
  assert.match(review(['--labels', 'model:neon']).stdout, /^codex\|/);
  cooldown(dir, 'neon');
  assert.match(review().stdout, /^codex\|.*Neon 额度用完/);
  const independent = review(['--previous-agent', 'codex']);
  assert.equal(independent.status, 1);
  assert.match(independent.stderr, /实现方使用 Codex/);
  cooldown(dir, 'codex');
  const blocked = review(['--previous-agent', 'claude', '--previous-model', 'sonnet']);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, '');
  assert.match(blocked.stderr, /没有可用的非 Claude 通道.*Codex 额度用完/);
  assert.match(review(['--previous-agent', 'claude', '--previous-model', 'opus'], both).stdout, /^volc\|/);
  assert.equal(calls(dir, 'agy.calls'), '');
});

test('route-10：限期内独立通道都不可用时，才让 Codex 验收 Codex 的单', { skip: posixOnly }, () => {
  const dir = sandbox();
  withAgy(dir);
  const review = (args = ['--previous-agent', 'codex'], env) => channel(dir, ['--role', 'acceptance', ...args], env);
  const allow = (content) => writeFileSync(join(dir, 'state', 'codex-self-accept'), content);
  const now = Math.floor(Date.now() / 1000);
  const open = `${now + 3600}\t2026-12-28 01:20:38\n`;

  // 有独立通道时，例外不起作用。
  allow(open);
  assert.match(review().stdout, /^antigravity\|/);
  assert.match(review(undefined, { FIXTURE_DSH_CHANNEL: 'volc' }).stdout, /^volc\|/);

  cooldown(dir, 'neon');
  assert.match(review().stdout, /^codex\|gpt-6\.2-sol\|.*实现方使用 Codex.*限期由另一个 Codex 会话验收，到 2026-12-28 01:20:38 为止/);
  assert.match(review(['--labels', 'model:codex']).stdout, /^codex\|.*限期由另一个 Codex 会话验收/);
  assert.match(review(undefined, { FIXTURE_DSH_CHANNEL: 'volc' }).stdout, /^volc\|/);

  // 只放行 Codex：Neon 实现的单照常由 Codex 验收，不带例外说明。
  assert.doesNotMatch(review(['--previous-agent', 'antigravity']).stdout, /限期/);
  // 本轮停用或正在改派离开 Codex 时不绕回 Codex。
  assert.equal(review(['--previous-agent', 'codex', '--avoid-agents', 'codex']).status, 1);
  assert.equal(review(['--previous-agent', 'codex', '--replacing-agent', 'codex']).status, 1);

  // 到期、内容无法识别、文件为空：恢复原规则。
  for (const content of [`${now - 5}\t已到期\n`, 'forever\n', '']) {
    allow(content);
    const closed = review();
    assert.equal(closed.status, 1, content);
    assert.match(closed.stderr, /实现方使用 Codex/);
  }

  allow(open);
  cooldown(dir, 'codex');
  const exhausted = review();
  assert.equal(exhausted.status, 1);
  assert.match(exhausted.stderr, /Codex 额度用完/);

  // Codex 未登录：期限内也不放行。
  const loggedOut = sandbox({ codex: 'loggedout' });
  withAgy(loggedOut);
  cooldown(loggedOut, 'neon');
  writeFileSync(join(loggedOut, 'state', 'codex-self-accept'), open);
  const blocked = channel(loggedOut, ['--role', 'acceptance', '--previous-agent', 'codex']);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, '');
  assert.match(blocked.stderr, /实现方使用 Codex.*Codex 未登录/);
});

test('route-09(c)：在跑的验收改派也排除实际交活模型', { skip: posixOnly }, () => {
  const dir = sandbox();
  withAgy(dir);
  const retry = (replacing, previous, model = '', env) => channel(dir, ['--role', 'acceptance',
    '--replacing-agent', replacing, '--previous-agent', previous, '--previous-model', model], env);
  assert.match(retry('codex', 'claude', 'sonnet').stdout, /^antigravity\|/);
  assert.match(retry('antigravity', 'claude', 'sonnet').stdout, /^codex\|/);
  assert.match(retry('codex', 'antigravity', '', { FIXTURE_DSH_CHANNEL: 'qwen' }).stdout, /^qwen\|.*实现方使用 Neon/);
  assert.match(retry('antigravity', 'codex', '', { FIXTURE_DSH_CHANNEL: 'volc' }).stdout, /^volc\|.*实现方使用 Codex/);
  cooldown(dir, 'codex');
  const blocked = retry('antigravity', 'opencode', 'deepseek-v4.1-flash', { FIXTURE_DSH_CHANNEL: 'volc' });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /没有可用的非 Claude 通道.*Codex 额度用完/);
});

test('route-09(b)：已停用的 label 或覆盖会记日志，DeepSeek 显式路由仍可用', { skip: posixOnly }, () => {
  const dir = sandbox();
  withAgy(dir);
  assert.match(channel(dir, ['--role', 'engineer', '--labels', 'model:sonnet']).stdout, /^codex\|.*该 label 已停用（model:sonnet）/);
  assert.match(channel(dir, ['--role', 'rework', '--round', '2', '--labels', 'model:sonnet']).stdout, /^antigravity\|/);
  assert.match(channel(dir, ['--role', 'engineer', '--labels', 'model:sonnet,model:opus']).stdout, /^codex\|.*该 label 已停用（model:opus）/);
  assert.match(channel(dir, ['--role', 'engineer', '--labels', 'model:neon,model:opus']).stdout, /^antigravity\|.*该 label 已停用（model:opus）/);
  const dsh = ['--labels', 'model:deepseek'];
  assert.match(channel(dir, ['--role', 'engineer', ...dsh], { FIXTURE_DSH_CHANNEL: 'volc' }).stdout, /^volc\|deepseek-v4.1-flash\|/);
  assert.match(channel(dir, ['--role', 'rework', '--round', '1', ...dsh], { FIXTURE_DSH_CHANNEL: 'qwen' }).stdout, /^qwen\|deepseek-v4.1-flash-1017\|/);
  assert.match(channel(dir, ['--role', 'rework', '--round', '2', ...dsh]).stdout, /^codex\|.*返工第 2 轮/);
  assert.equal(channel(dir, ['--role', 'engineer', ...dsh]).status, 1);
  assert.match(channel(dir, ['--role', 'engineer'], { IMPL_MODEL: 'sonnet', IMPL_CHANNEL: 'claude' }).stdout, /^codex\|.*IMPL_MODEL=sonnet 已停用.*IMPL_CHANNEL=claude 已停用/);
  assert.match(channel(dir, ['--role', 'engineer'], { IMPL_CHANNEL: 'dsh', FIXTURE_DSH_CHANNEL: 'volc' }).stdout, /^volc\|.*IMPL_CHANNEL=dsh/);
  cooldown(dir, 'codex');
  cooldown(dir, 'neon');
  const late = channel(dir, ['--role', 'rework', '--round', '2', ...dsh], { FIXTURE_DSH_CHANNEL: 'volc,qwen' });
  assert.equal(late.status, 1);
  assert.equal(late.stdout, '');
  assert.match(late.stderr, /没有可用的非 Claude 通道.*Codex 额度用完.*Neon 额度用完/);
  assert.equal(calls(dir, 'claude.calls'), '');
  assert.equal(calls(dir, 'agy.calls'), '');
});

test('ACC-harness-route-09(f)：遍历角色、标签、轮次和通道可用性，永远不输出 Claude 通道', { skip: posixOnly }, (t) => {
  const dir = sandbox();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  withAgy(dir);
  const roles = [['engineer', ''], ['rework', '1'], ['rework', '2'], ['rework', '3'], ['acceptance', '']];
  const labels = ['', 'model:codex', 'model:neon', 'model:deepseek', 'model:sonnet', 'model:opus'];
  for (const codex of [true, false]) {
    cooldown(dir, 'codex', codex ? -5 : 3600);
    for (const neon of [true, false]) {
      cooldown(dir, 'neon', neon ? -5 : 3600);
      for (const deepSeek of ['', 'volc', 'qwen', 'volc,qwen']) {
        for (const [role, round] of roles) {
          for (const label of labels) {
            const context = JSON.stringify({ role, round, label, codex, neon, deepSeek });
            const result = channel(dir, ['--role', role, '--round', round, '--labels', label], { FIXTURE_DSH_CHANNEL: deepSeek });
            if (result.status === 0) {
              assert.match(result.stdout, /^(codex|antigravity|volc|qwen)\|[^|]+\|[^|]+\n$/, context);
            } else {
              assert.equal(result.status, 1, context);
              assert.equal(result.stdout, '', context);
              assert.match(result.stderr, /没有可用的非 Claude 通道/, context);
            }
          }
        }
      }
    }
  }
  assert.equal(calls(dir, 'claude.calls'), '');
});
