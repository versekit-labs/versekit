#!/usr/bin/env bash
# 选 dsh worker 用哪条模型通道：火山 V4.1 Flash 优先，不可用就切千问 V4.1 Flash。
#
# 角色分工（issue #87 / ACC-harness-claude-02）：
#   - 验收 worker **始终**用这个脚本选的 DeepSeek 通道，绝不选 claude；
#   - 实现 / 返工 worker 默认 claude，只有 claude 不可用或显式 IMPL_CHANNEL=dsh 时才回退到这里。
#   通道/模型的完整选路在 bin/worker-channel.sh，本脚本只管 DeepSeek 的 volc→qwen 兜底。
#
# 输出（stdout）：`volc` 或 `qwen`。退出码 1 = 两条都不可用（stderr 说清原因）。
#
# 为什么要探测而不是等 dsh 自己失败：dsh 的 retryPolicy 只在同一个 provider 内重试，
# 额度用尽（429/403）时不会换 provider，worker 会卡住重试——静默失败。
# 所以派工前先用 1 token 的请求探一下，不可用就换通道。
#
# 结果缓存 5 分钟（DSH_MODEL_TTL_S），避免每次派工都探。
# 已知边界：只管"派工那一刻"。worker 跑到一半额度用尽，这里看不到——
# 那一类由协调器在 worker-read 里确认后手动写下面的「火山用尽」记录（docs/COORDINATOR.md §3「额度用尽（手动）」；
# 原来由已删除的 coordinator-loop.sh 自动写）。
#
# 火山额度用尽（ACC-harness-model-07 / ACC-flowops-04）：探测返回 AccountQuotaExceeded 和恢复时间时，
# 自动写入 $STATE_DIR/volc-exhausted（到期 epoch 秒<TAB>到期时间文本）。如果探测仍返回 200，
# 协调器也可以手动写。记录有效期间跳过火山，改 ~/.zshrc 后重新探测，到期后恢复火山优先。
#
# 用法：bin/dsh-model.sh [--force]     # --force 忽略缓存

set +x
set -uo pipefail
STATE_DIR="${STATE_DIR:-$HOME/.orca/versekit-state}"
TTL="${DSH_MODEL_TTL_S:-300}"
CACHE="$STATE_DIR/dsh-model.choice"
EXHAUSTED="$STATE_DIR/volc-exhausted"
ZSHRC="$HOME/.zshrc"
mkdir -p "$STATE_DIR"

# bash 3.2 的 -nt 只比较到秒，同一秒内改 key 也要使旧状态失效。
file_stamp() {
  local stamp epoch
  stamp=$(stat -L -c '%Y %y' "$1" 2>/dev/null || stat -L -f '%Fm' "$1" 2>/dev/null) || return 1
  epoch=${stamp%%[ .]*}
  printf '%020d%s\n' "$epoch" "${stamp#"$epoch"}"
}

# 从 ~/.zshrc 的 export 行取密钥。
# 为什么要读它：automation / launchd 不经登录 shell，环境里没有用户交互终端 export 的
# 变量，于是"火山明明可用"却被判成不可用，每轮都白降到千问。这里只解析目标变量的
# 那几行，不 source 整个文件（不执行用户 shell 配置，避免副作用）。
# 值只在内存里传递，不打印、不写文件。
key_from_zshrc() {
  local name="$1" line val
  [ -r "$ZSHRC" ] || return 0
  # 同一个变量可能被改过多次，取最后一条赋值。
  line=$(grep -E "^[[:space:]]*(export[[:space:]]+)?${name}=" "$ZSHRC" 2>/dev/null | tail -1) || return 0
  val=${line#*=}
  # 支持三种写法：KEY="x"、KEY='x'、KEY=x（行尾可带注释）。
  case "$val" in
    \"*) val=${val#\"}; val=${val%%\"*} ;;
    \'*) val=${val#\'}; val=${val%%\'*} ;;
    *)   val=$(printf '%s' "$val" | sed -E 's/[[:space:]]+#.*$//; s/[[:space:]]+$//') ;;
  esac
  # 命令替换/变量引用不能安全求值（也不该在这里 eval 用户的任意命令），当作没有。
  case "$val" in
    *'$('*|*'`'*|'$'*) return 0 ;;
  esac
  printf '%s' "$val"
}

# 取密钥：比较环境与 ~/.zshrc 的赋值，找不到再读 dsh 自己的凭据文件。
# 千问的 key 只存在后者——dsh 能用它，探测脚本也必须能用，否则"备用通道"形同虚设。
# 只在内存里用，绝不打印。refs 里是 uuid 形状的值说明它指向别处的存储，这里解不开，当作没有。
get_key() {
  local env="$1" v rc_key
  v="${!env:-}"
  # 显式设置为空表示调用方要求停用该通道。
  if [ -n "${!env+x}" ] && [ -z "$v" ]; then return 0; fi
  rc_key=${2-$(key_from_zshrc "$env")}
  if [ -n "$rc_key" ] && [ "$rc_key" != "$v" ]; then
    if [ -n "$v" ]; then
      echo "dsh-model: $env 环境里的 key 和 ~/.zshrc 不一样，用 ~/.zshrc 的" >&2
    fi
    v="$rc_key"
  fi
  if [ -z "$v" ] && [ -f "$HOME/.dsh/.credentials.yaml" ]; then
    v=$(sed -n "s/^  $env: *//p" "$HOME/.dsh/.credentials.yaml" | head -1 | tr -d "\"' ")
    case "$v" in *-*-*-*-*) [ "${#v}" -eq 36 ] && v="" ;; esac
  fi
  printf '%s' "$v"
}

zshrc_stamp=$(file_stamp "$ZSHRC")
volc_rc_key=$(key_from_zshrc ARKCLI_CODING_PLAN_API_KEY)
volc_key=$(get_key ARKCLI_CODING_PLAN_API_KEY "$volc_rc_key")
fresh_after="$zshrc_stamp"
if [ -n "$volc_rc_key" ] && [ -n "${ARKCLI_CODING_PLAN_API_KEY:-}" ] && [ "$volc_key" != "$ARKCLI_CODING_PLAN_API_KEY" ]; then
  # 升级后也要跳过旧探测器用环境 key 产生的记录。
  script_stamp=$(file_stamp "$0")
  if [[ "$script_stamp" > "$fresh_after" ]]; then fresh_after="$script_stamp"; fi
fi

# 火山用尽记录：过期、凭据更新或内容损坏时恢复探测。
VOLC_SKIP=0
VOLC_UNTIL_TEXT=""
if [ -f "$EXHAUSTED" ]; then
  IFS=$'\t' read -r until VOLC_UNTIL_TEXT < "$EXHAUSTED" || true
  case "${until:-}" in ''|*[!0-9]*) until=0 ;; esac
  if [[ "$fresh_after" > "$(file_stamp "$EXHAUSTED")" ]] || [ "$(date +%s)" -ge "$until" ]; then
    rm -f "$EXHAUSTED" "$CACHE"
  else
    VOLC_SKIP=1
  fi
fi

# 用尽期间或显式停用通道时，探测结果不能与常规派工共用缓存。
use_cache=1
if [ "${ARKCLI_CODING_PLAN_API_KEY-unset}" = "" ] || [ "${QWEN_TOKEN_PLAN_CN_API_KEY-unset}" = "" ]; then use_cache=0; fi
if [ "$use_cache" = 1 ] && [ "$VOLC_SKIP" = 0 ] && [ "${1:-}" != "--force" ] && [ -f "$CACHE" ]; then
  cache_stamp=$(file_stamp "$CACHE")
  if [ -n "$cache_stamp" ] && ! [[ "$fresh_after" > "$cache_stamp" ]]; then
    age=$(( $(date +%s) - 10#${cache_stamp%%[ .]*} ))
    if [ "$age" -lt "$TTL" ]; then cat "$CACHE"; exit 0; fi
  fi
fi

# 只取火山错误中的恢复时间，响应正文和密钥都留在进程内存。
record_volc_reset() {
  local reset pending
  reset=$(printf '%s' "$1" | node -e '
    const { readFileSync } = require("node:fs");
    let error;
    try {
      const response = JSON.parse(readFileSync(0, "utf8"));
      error = response?.error ?? response;
    } catch { process.exit(0); }
    if (error?.code !== "AccountQuotaExceeded") process.exit(0);
    const time = /It will reset at\s+(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(\s*(?:Z|[+-]\d{2}:?\d{2}|UTC|GMT))?(?=$|[\s.。])/i.exec(error.message);
    if (!time) process.exit(0);
    const zone = (time[3] ?? "").trim().replace(/^(?:UTC|GMT)$/i, "Z");
    const ms = Date.parse(`${time[1]}T${time[2]}${zone}`);
    if (ms > Date.now()) process.stdout.write(`${Math.floor(ms / 1000)}\t${time[0].replace(/^It will reset at\s+/i, "").replace(/\s+/g, " ")}`);
  ' 2>/dev/null) || return 1
  [ -n "$reset" ] || return 1
  [ "$zshrc_stamp" = "$(file_stamp "$ZSHRC")" ] || return 1
  pending=$(mktemp "$STATE_DIR/volc-exhausted.XXXXXX") || return 1
  if ! printf '%s\n' "$reset" > "$pending" || ! mv -f "$pending" "$EXHAUSTED"; then
    rm -f "$pending"
    echo "dsh-model: 写入火山额度恢复时间失败" >&2
    return 1
  fi
  rm -f "$CACHE"
  VOLC_SKIP=1
}

# probe <name> <baseURL> <key-env> <model> → 0 可用；非 0 = 不可用，原因写 stderr。
probe() {
  local name="$1" url="$2" keyenv="$3" model="$4" key code response
  if [ "$name" = volc ]; then key="$volc_key"; else key=$(get_key "$keyenv"); fi
  if [ -z "$key" ]; then echo "dsh-model: $name 不可用：没有可用的 $keyenv 密钥" >&2; return 2; fi
  # 超时/5xx 是偶发的网络或服务抖动，重试一次再下结论；401/403/429 是确定的"不能用"，不重试。
  local attempt
  for attempt in 1 2; do
    if response=$(printf 'Authorization: Bearer %s\n' "$key" | curl --disable -s -w '\n%{http_code}' --max-time 20 \
      -H @- -H 'Content-Type: application/json' \
      -d "{\"model\":\"$model\",\"max_tokens\":1,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}" \
      "$url/chat/completions" 2>/dev/null); then
      code=${response##*$'\n'}
    else
      code=000
    fi
    case "$code" in 000|5??) [ "$attempt" = 1 ] && { sleep 2; continue; } ;; esac
    break
  done
  case "$code" in
    2??) return 0 ;;
    429) echo "dsh-model: $name 不可用：HTTP 429（限流或额度用尽）" >&2
         if [ "$name" = volc ] && record_volc_reset "${response%$'\n'*}"; then
           echo "dsh-model: 已记录火山额度恢复时间" >&2
         fi ;;
    000) echo "dsh-model: $name 不可用：网络不通或超时" >&2 ;;
    *)   echo "dsh-model: $name 不可用：HTTP $code" >&2 ;;
  esac
  return 1
}

choice=""
if [ "$VOLC_SKIP" = 1 ]; then
  echo "dsh-model: 火山额度用尽（到 ${VOLC_UNTIL_TEXT:-?} 为止），跳过火山，直接选千问" >&2
  if probe qwen "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1" QWEN_TOKEN_PLAN_CN_API_KEY deepseek-v4.1-flash-1017; then
    choice=qwen
  fi
elif probe volc "https://ark.cn-beijing.volces.com/api/coding/v3" ARKCLI_CODING_PLAN_API_KEY deepseek-v4.1-flash; then
  choice=volc
elif probe qwen "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1" QWEN_TOKEN_PLAN_CN_API_KEY deepseek-v4.1-flash-1017; then
  choice=qwen
  echo "dsh-model: 火山不可用，已切到千问备用通道" >&2
fi

if [ -z "$choice" ]; then echo "dsh-model: 火山与千问都不可用，本轮不派工" >&2; exit 1; fi
# 用尽期间不写缓存：否则到期后最多还要等一个 TTL 才恢复火山。
if [ "$VOLC_SKIP" = 1 ] || [ "$use_cache" = 0 ] || [ "$zshrc_stamp" != "$(file_stamp "$ZSHRC")" ]; then
  printf '%s\n' "$choice"
  exit 0
fi
printf '%s\n' "$choice" | tee "$CACHE"
