#!/usr/bin/env bash
# 选 worker 的通道与模型（ACC-harness-route-09）。
# 输出单行 <通道>|<模型>|<原因>，通道为 codex / antigravity / volc / qwen。
# 退出码 1 时不派工，stderr 写明原因。
# 用法：bin/worker-channel.sh --role engineer|rework|acceptance [--labels a,b] [--round N]
#        [--previous-agent AGENT] [--previous-model MODEL]
#        [--replacing-agent AGENT] [--avoid-agents a,b]
# CODEX_BIN / AGY_BIN 覆盖探测命令，CODEX_MODEL / NEON_MODEL 覆盖模型。
# STATE_DIR 指定冷却记录目录（默认 ~/.orca/versekit-state）。
# STATE_DIR/codex-self-accept 限期允许 Codex 验收 Codex 的单（ACC-harness-route-10），
# 格式同冷却文件：到期 epoch 秒<TAB>到期时间文本。只在独立通道都不可用时生效。
# IMPL_CHANNEL=dsh 强制实现或返工用 DeepSeek。

set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"

ROLE=""
LABELS=""
ROUND=""
PREVIOUS_AGENT=""
PREVIOUS_MODEL=""
REPLACING_AGENT=""
AVOID_AGENTS=""
STARTUP_RETRY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --role) ROLE="${2:-}"; shift 2 ;;
    --labels) LABELS="${2:-}"; shift 2 ;;
    --round) ROUND="${2:-}"; shift 2 ;;
    --previous-agent) PREVIOUS_AGENT="${2:-}"; shift 2 ;;
    --previous-model) PREVIOUS_MODEL="${2:-}"; shift 2 ;;
    --replacing-agent) REPLACING_AGENT="${2:-}"; shift 2 ;;
    --avoid-agents) AVOID_AGENTS="${2:-}"; shift 2 ;;
    --startup-retry) STARTUP_RETRY=1; shift ;;
    --no-probe|--force-probe) shift ;; # 兼容旧调用参数
    *) printf 'worker-channel: 未知参数 %s\n' "$1" >&2; exit 1 ;;
  esac
done

[ -n "$ROLE" ] || { printf 'worker-channel: 需要 --role engineer|rework|acceptance\n' >&2; exit 1; }

STATE_DIR="${STATE_DIR:-$HOME/.orca/versekit-state}"
mkdir -p "$STATE_DIR" 2>/dev/null || true
has_label() {
  [[ ",${LABELS}," == *",$1,"* ]]
}

add_reason() {
  REASON="${REASON:+${REASON}，}$1"
}

# Neon（agy）探测：只读冷却文件与 command -v。0 = 可用；1 = 不可用（原因在 NEON_REASON）。
AGY_BIN="${AGY_BIN:-agy}"
NEON_MODEL="${NEON_MODEL:-gemini-4-neon-high}"
NEON_REASON=""
probe_neon() {
  NEON_REASON=""
  local ex="$STATE_DIR/neon-exhausted" until_ts until_text
  if [ -s "$ex" ]; then
    IFS=$'\t' read -r until_ts until_text < "$ex" || true
    case "$until_ts" in
      ''|*[!0-9]*) ;;
      *)
        if [ "$until_ts" -gt "$(date +%s)" ]; then
          NEON_REASON="Neon 额度用完，到 ${until_text:-?} 为止"
          return 1
        fi
        ;;
    esac
  fi
  if ! command -v "$AGY_BIN" >/dev/null 2>&1; then
    NEON_REASON="找不到 ${AGY_BIN} 命令"
    return 1
  fi
  return 0
}

# Codex 探测：0 = 可用；1 = 不可用（原因在 CODEX_REASON）。不花 token：不跑 codex exec。
CODEX_BIN="${CODEX_BIN:-codex}"
CODEX_MODEL="${CODEX_MODEL:-gpt-6.2-sol}"
CODEX_REASON=""
probe_codex() {
  CODEX_REASON=""
  local ex="$STATE_DIR/codex-exhausted" until_ts until_text now out rc
  now=$(date +%s)
  if [ -s "$ex" ]; then
    IFS=$'\t' read -r until_ts until_text < "$ex" || true
    case "$until_ts" in
      ''|*[!0-9]*) ;;
      *)
        if [ "$until_ts" -gt "$now" ]; then
          CODEX_REASON="Codex 额度用完，到 ${until_text:-?} 为止"
          return 1
        fi
        ;;
    esac
  fi
  if ! command -v "$CODEX_BIN" >/dev/null 2>&1; then
    CODEX_REASON="找不到 ${CODEX_BIN} 命令"
    return 1
  fi
  rc=0
  out=$("$CODEX_BIN" login status 2>&1) || rc=$?
  if [ "$rc" -ne 0 ] || printf '%s' "$out" | grep -qiE 'not logged in|logged out|no (credentials|auth)'; then
    CODEX_REASON="Codex 未登录"
    return 1
  fi
  return 0
}

# 限期例外：0 = 期限内；1 = 没开、已到期或内容无法识别。到期时间文本在 SELF_ACCEPT_UNTIL。
SELF_ACCEPT_UNTIL=""
self_accept_open() {
  local file="$STATE_DIR/codex-self-accept" until_ts until_text
  [ -s "$file" ] || return 1
  IFS=$'\t' read -r until_ts until_text < "$file" || true
  case "$until_ts" in ''|*[!0-9]*) return 1 ;; esac
  [ "$until_ts" -gt "$(date +%s)" ] || return 1
  SELF_ACCEPT_UNTIL="${until_text:-$until_ts}"
}

# 用现有 DeepSeek 选路：volc 优先，qwen 兜底。结果写 DSH_CHANNEL / DSH_MODEL，探测失败的原因写 DSH_REASON。
DSH_CHANNEL=""
DSH_MODEL=""
DSH_REASON=""
dsh_choice() {
  local ch out rc=0
  DSH_REASON=""
  # dsh-model.sh 最后一行才是选中的通道，前面的探测说明照旧转到 stderr。
  out=$("$HERE/dsh-model.sh" 2>&1) || rc=$?
  if [ "$rc" -ne 0 ]; then
    [ -z "$out" ] || printf '%s\n' "$out" >&2
    # 派工只读 stdout 的原因，所以把两条通道各自的失败原因并成一行；「|」是输出分隔符，要去掉。
    DSH_REASON=$(printf '%s\n' "$out" | grep -E '不可用：|额度用尽' | sed -e 's/^dsh-model: //' -e 's/|/ /g' |
      awk '{ printf "%s%s", (NR > 1 ? "；" : ""), $0 }')
    return 1
  fi
  ch=${out##*$'\n'}
  [ "$ch" = "$out" ] || printf '%s\n' "${out%$'\n'*}" >&2
  case "$ch" in
    volc) DSH_MODEL="deepseek-v4.1-flash" ;;
    qwen) DSH_MODEL="deepseek-v4.1-flash-1017" ;;
    *) printf 'worker-channel: dsh-model.sh 返回未知通道 %s\n' "$ch" >&2; return 1 ;;
  esac
  DSH_CHANNEL="$ch"
  return 0
}

case "$ROLE" in
  engineer|rework|acceptance) ;;
  *) printf 'worker-channel: 未知角色 %s（只支持 engineer / rework / acceptance）\n' "$ROLE" >&2; exit 1 ;;
esac

REASON=""
for label in model:sonnet model:opus; do
  if has_label "$label"; then add_reason "该 label 已停用（${label}）"; fi
done

PREFERRED=(codex antigravity opencode)
ACTION="改派"
PRIMARY="默认先用 Codex"
if has_label model:neon; then
  PREFERRED=(antigravity codex opencode)
  PRIMARY="issue 带 model:neon label → Neon（agy）"
elif has_label model:deepseek; then
  PREFERRED=(opencode)
  PRIMARY="issue 带 model:deepseek label → DeepSeek"
elif has_label model:codex; then
  PRIMARY="issue 带 model:codex label → Codex"
fi

late_rework=0
if [ "$ROLE" = "rework" ] && [[ "$ROUND" =~ ^[0-9]+$ ]] && [ "$ROUND" -ge 2 ]; then
  late_rework=1
fi
if [ "$ROLE" = "acceptance" ]; then
  # 旧任务缺少交活记录时，按仍有效的显式 label 推断。
  if [ -z "$PREVIOUS_AGENT$PREVIOUS_MODEL" ]; then
    if has_label model:neon; then
      PREVIOUS_AGENT="antigravity"
    elif has_label model:deepseek; then
      PREVIOUS_AGENT="opencode"
    elif has_label model:codex; then
      PREVIOUS_AGENT="codex"
    fi
  fi
  PREFERRED=(opencode antigravity codex)
  PRIMARY="验收优先 DeepSeek"
  ACTION="验收改用"
elif [ "$late_rework" -eq 1 ]; then
  # 读不到上一轮的交活记录时按 label 推断，换模型和兜底用同一个结果。
  last_agent="${PREVIOUS_AGENT:-${PREFERRED[0]}}"
  case "$last_agent" in
    codex) PREFERRED=(antigravity); PRIMARY="返工第 ${ROUND} 轮，上一轮用 Codex → 换 Neon" ;;
    antigravity) PREFERRED=(codex); PRIMARY="返工第 ${ROUND} 轮，上一轮用 Neon → 换 Codex" ;;
    *) PREFERRED=(codex antigravity); PRIMARY="返工第 ${ROUND} 轮，换 Codex 或 Neon" ;;
  esac
  if ! has_label model:deepseek && [ "$PREVIOUS_AGENT" != "opencode" ]; then
    PREFERRED+=(opencode)
  fi
  # 换不了模型时仍由上一轮的通道返工，不让单子停到额度恢复（ACC-harness-route-11）。
  case "$last_agent" in codex|antigravity) PREFERRED+=("$last_agent") ;; esac
fi

unavailable_reason="额度不可用"
if [ "$STARTUP_RETRY" -eq 1 ]; then
  unavailable_reason="启动不可用"
  if [ "$ROLE" != "acceptance" ] && { [ "$late_rework" -eq 1 ] || has_label model:deepseek || [ "${IMPL_CHANNEL:-}" = "dsh" ]; }; then
    # 保留返工换模型和显式 DeepSeek 的候选限制，跳过已经启动失败的通道。
    REPLACING_AGENT=""
  fi
fi

case "$REPLACING_AGENT" in
  codex) PREFERRED=(antigravity opencode); add_reason "Codex ${unavailable_reason}" ;;
  antigravity) PREFERRED=(codex opencode); add_reason "Neon ${unavailable_reason}" ;;
  opencode)
    if [ "$ROLE" = "acceptance" ]; then
      PREFERRED=(antigravity codex)
    else
      PREFERRED=(opencode codex antigravity)
    fi
    add_reason "DeepSeek ${unavailable_reason}"
    ;;
  '')
    if [ "$ROLE" != "acceptance" ]; then
      case "${IMPL_MODEL:-}" in
        sonnet|opus) add_reason "IMPL_MODEL=${IMPL_MODEL} 已停用" ;;
        '') ;;
        *) printf 'worker-channel: 未知 IMPL_MODEL %s\n' "$IMPL_MODEL" >&2; exit 1 ;;
      esac
      case "${IMPL_CHANNEL:-}" in
        dsh) PREFERRED=(opencode); PRIMARY="IMPL_CHANNEL=dsh 强制" ;;
        claude) add_reason "IMPL_CHANNEL=claude 已停用" ;;
        '') ;;
        *) printf 'worker-channel: 未知 IMPL_CHANNEL %s\n' "$IMPL_CHANNEL" >&2; exit 1 ;;
      esac
    fi
    add_reason "$PRIMARY"
    ;;
  *) printf 'worker-channel: 未知改派来源 %s\n' "$REPLACING_AGENT" >&2; exit 1 ;;
esac

acceptance_deepseek() {
  case "${PREVIOUS_MODEL##*/}" in
    deepseek-v4.1-flash) ARKCLI_CODING_PLAN_API_KEY='' dsh_choice ;;
    deepseek-v4.1-flash-1017) QWEN_TOKEN_PLAN_CN_API_KEY='' dsh_choice ;;
    '') [ "$PREVIOUS_AGENT" != "opencode" ] && dsh_choice ;;
    *) dsh_choice ;;
  esac
}

self_accept_candidate=0
fallback=0
[ -z "$REPLACING_AGENT" ] || fallback=1
for candidate in "${PREFERRED[@]}"; do
  case "$candidate" in
    codex) name="Codex"; ch="codex"; model="$CODEX_MODEL" ;;
    antigravity) name="Neon"; ch="antigravity"; model="$NEON_MODEL" ;;
    opencode) name="DeepSeek" ;;
  esac
  if [ "$late_rework" -eq 1 ] && [ -z "$REPLACING_AGENT" ] && [ "$candidate" = "$PREVIOUS_AGENT" ] && has_label model:deepseek; then
    add_reason "DeepSeek 不选（model:deepseek 的单第 2 轮返工起只用 Codex 或 Neon）"
  fi
  if [[ ",${AVOID_AGENTS}," == *",${candidate},"* ]]; then
    add_reason "本轮停用 ${name}"
  elif [ "$ROLE" = "acceptance" ] && [ "$candidate" != "opencode" ] &&
       { [ "$candidate" = "$PREVIOUS_AGENT" ] || [ "${model##*/}" = "${PREVIOUS_MODEL##*/}" ]; }; then
    add_reason "实现方使用 ${name}"
    [ "$candidate" != "codex" ] || self_accept_candidate=1
  else
    case "$candidate" in
      codex) probe_codex; available=$?; failure="$CODEX_REASON" ;;
      antigravity) probe_neon; available=$?; failure="$NEON_REASON" ;;
      opencode)
        if ! command -v opencode >/dev/null 2>&1; then
          available=1
          failure="找不到 opencode 命令"
        else
          if [ "$ROLE" = "acceptance" ]; then acceptance_deepseek; else dsh_choice; fi
          available=$?
          failure="没有独立且可用的 DeepSeek 候选通道${DSH_REASON:+：$DSH_REASON}"
          ch="$DSH_CHANNEL"; model="$DSH_MODEL"
        fi
        ;;
    esac
    if [ "$available" -eq 0 ]; then
      if [ "$fallback" -eq 1 ]; then REASON="${REASON} → ${ACTION} ${name}"; fi
      printf '%s|%s|%s\n' "$ch" "$model" "$REASON"
      exit 0
    fi
    add_reason "${name} 不可用（${failure}）"
  fi
  fallback=1
done

# 走到这里说明独立通道都不可用。只有 Codex 因「实现方使用 Codex」被跳过时才看限期例外。
if [ "$self_accept_candidate" -eq 1 ] && self_accept_open; then
  if probe_codex; then
    printf 'codex|%s|%s → 限期由另一个 Codex 会话验收，到 %s 为止\n' "$CODEX_MODEL" "$REASON" "$SELF_ACCEPT_UNTIL"
    exit 0
  fi
  add_reason "Codex 不可用（${CODEX_REASON}）"
fi

printf 'worker-channel: 没有可用的非 Claude 通道（%s），本轮不派工\n' "$REASON" >&2
exit 1
