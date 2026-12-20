// ACC-harness-route-08：默认通道、返工切换与独立验收。
// 全部离线：假 codex / 假 claude / 假 orca / 假 agentctl，不联网、不花 token、不碰 ~/.codex 与 ~/.claude。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, existsSync, readFileSync, copyFileSync } from 'node:fs';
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
  exit 1
fi`);
  // 假 claude：被调用就留痕；codex 通道全程不该调用它。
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
  CLAUDE_PROBE: '0', FIXTURE_DSH_CHANNEL: '', ARKCLI_CODING_PLAN_API_KEY: 'fixture', QWEN_TOKEN_PLAN_CN_API_KEY: 'fixture', ...extra,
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

test('route-08(a)：实现和首轮返工默认先用 Codex，设计单先用 Neon', { skip: posixOnly }, () => {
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

test('route-08(a)：Codex 缺失、未登录或冷却时先试 Neon，再兜底 Sonnet', { skip: posixOnly }, () => {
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
    const fallback = channel(dir, ['--role', 'rework', '--round', '1']);
    assert.match(fallback.stdout, /^claude\|sonnet\|.*Neon 额度用完.*改派 Sonnet/);
    assert.match(fallback.stdout, reason);
    if (codex === 'loggedout') assert.equal(calls(dir, 'codex.calls').trim(), 'login status\nlogin status');
    if (codex === 'ok') {
      assert.equal(calls(dir, 'codex.calls'), '');
      cooldown(dir, 'codex', -5);
      assert.match(channel(dir, ['--role', 'engineer']).stdout, /^codex\|/);
    }
  }
});

test('route-08(a)：Neon 缺失或冷却时先试 Codex，再兜底 Sonnet', { skip: posixOnly }, () => {
  const dir = sandbox();
  const design = ['--labels', 'model:neon'];
  assert.match(channel(dir, ['--role', 'engineer', ...design]).stdout, /^codex\|gpt-6\.2-sol\|.*找不到 agy 命令.*改派 Codex/);
  withAgy(dir);
  cooldown(dir, 'neon');
  const rework = ['--role', 'rework', '--round', '1', ...design];
  assert.match(channel(dir, rework).stdout, /^codex\|gpt-6\.2-sol\|.*Neon 额度用完.*改派 Codex/);
  cooldown(dir, 'codex');
  assert.match(channel(dir, rework).stdout, /^claude\|sonnet\|.*改派 Sonnet/);
  cooldown(dir, 'neon', -5);
  assert.match(channel(dir, rework).stdout, /^antigravity\|/);
});

test('route-08(b)：返工第 2 轮起按上一轮实际通道双向切换，切换不了才用 Sonnet', { skip: posixOnly }, () => {
  const dir = sandbox();
  withAgy(dir);
  const rework = (round, previous, labels = '') => channel(dir, ['--role', 'rework', '--round', round,
    '--previous-agent', previous, '--labels', labels]).stdout;
  // 实际交活的通道可能与原 label 所选的通道不同。
  assert.match(rework('2', 'codex', 'model:neon'), /^antigravity\|.*上一轮用 Codex → 换 Neon/);
  assert.match(rework('3', 'antigravity'), /^codex\|.*上一轮用 Neon → 换 Codex/);
  assert.match(rework('2', ''), /^antigravity\|/);
  assert.match(rework('2', '', 'model:neon'), /^codex\|/);
  cooldown(dir, 'neon');
  assert.match(rework('2', 'codex'), /^claude\|sonnet\|.*Neon 额度用完.*改派 Sonnet/);
  cooldown(dir, 'neon', -5);
  cooldown(dir, 'codex');
  assert.match(rework('3', 'antigravity'), /^claude\|sonnet\|.*Codex 额度用完.*改派 Sonnet/);
});

test('route-08(d)：验收 DeepSeek → Neon → Codex → Sonnet，跳过实际交活模型', { skip: posixOnly }, () => {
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
  assert.match(review(['--previous-agent', 'codex']).stdout, /^claude\|sonnet\|.*实现方使用 Codex/);
  cooldown(dir, 'codex');
  assert.match(review().stdout, /^claude\|sonnet\|.*Codex 额度用完/);
  const blocked = review(['--previous-agent', 'claude', '--previous-model', 'sonnet']);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, '');
  assert.match(blocked.stderr, /Sonnet 与实现方相同，本轮不派验收/);
  assert.match(review(['--previous-agent', 'claude', '--previous-model', 'opus']).stdout, /^claude\|sonnet\|/);
  assert.equal(calls(dir, 'agy.calls'), '');
});

test('route-08(c)：在跑的验收改派也排除实际交活模型', { skip: posixOnly }, () => {
  const dir = sandbox();
  withAgy(dir);
  const retry = (replacing, previous, model = '') => channel(dir, ['--role', 'acceptance',
    '--replacing-agent', replacing, '--previous-agent', previous, '--previous-model', model]);
  assert.match(retry('codex', 'claude', 'sonnet').stdout, /^antigravity\|/);
  assert.match(retry('antigravity', 'claude', 'sonnet').stdout, /^codex\|/);
  assert.match(retry('codex', 'antigravity').stdout, /^claude\|sonnet\|.*实现方使用 Neon/);
  assert.match(retry('antigravity', 'codex').stdout, /^claude\|sonnet\|.*实现方使用 Codex/);
  cooldown(dir, 'codex');
  const blocked = retry('antigravity', 'claude', 'sonnet');
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /Codex 额度用完.*Sonnet 与实现方相同，本轮不派验收/);
});

test('route-08(e)：显式 Sonnet、Opus、DeepSeek 与覆盖参数行为一致', { skip: posixOnly }, () => {
  const dir = sandbox();
  withAgy(dir);
  assert.match(channel(dir, ['--role', 'engineer', '--labels', 'model:sonnet']).stdout, /^claude\|sonnet\|.*model:sonnet/);
  assert.match(channel(dir, ['--role', 'rework', '--round', '2', '--labels', 'model:sonnet']).stdout, /^claude\|sonnet\|/);
  assert.match(channel(dir, ['--role', 'engineer', '--labels', 'model:sonnet,model:opus']).stdout, /^claude\|opus\|/);
  assert.match(channel(dir, ['--role', 'engineer', '--labels', 'model:neon,model:opus']).stdout, /^claude\|opus\|/);
  const dsh = ['--labels', 'model:deepseek'];
  assert.match(channel(dir, ['--role', 'engineer', ...dsh], { FIXTURE_DSH_CHANNEL: 'volc' }).stdout, /^volc\|deepseek-v4\.1-flash\|/);
  assert.match(channel(dir, ['--role', 'rework', '--round', '1', ...dsh], { FIXTURE_DSH_CHANNEL: 'qwen' }).stdout, /^qwen\|deepseek-v4\.1-flash-1017\|/);
  assert.match(channel(dir, ['--role', 'rework', '--round', '2', ...dsh]).stdout, /^claude\|sonnet\|.*DeepSeek 第 2 轮/);
  assert.equal(channel(dir, ['--role', 'engineer', ...dsh]).status, 1);
  assert.match(channel(dir, ['--role', 'engineer'], { IMPL_MODEL: 'sonnet' }).stdout, /^claude\|sonnet\|.*IMPL_MODEL=sonnet/);
  assert.match(channel(dir, ['--role', 'engineer'], { IMPL_CHANNEL: 'dsh', FIXTURE_DSH_CHANNEL: 'volc' }).stdout, /^volc\|.*IMPL_CHANNEL=dsh/);
  assert.equal(calls(dir, 'codex.calls'), '');
  assert.equal(calls(dir, 'agy.calls'), '');
});
