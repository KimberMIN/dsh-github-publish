#!/bin/sh
set -eu

API_BASE="${GITHUB_API_BASE:-https://api.github.com}"

if [ -z "$(git config --get-all credential.helper 2>/dev/null || true)" ]; then
  printf '未配置 Git 凭证管理器，无法安全保存令牌。\n请先配置（macOS 通常已自带）：git config --global credential.helper osxkeychain\n' >&2
  exit 1
fi

printf '创建令牌：https://github.com/settings/tokens/new?scopes=repo&description=DSH%%20GitHub%%20Publish\n'
printf '所需权限：经典 PAT 勾选 repo；细粒度 PAT 需要 Administration（或 Repository creation）写权限，以及 Contents 写权限。\n'

if [ -t 0 ]; then
  printf 'GitHub Personal Access Token: '
  stty -echo
  trap 'stty echo' EXIT HUP INT TERM
  IFS= read -r TOKEN
  stty echo
  trap - EXIT HUP INT TERM
  printf '\n'
else
  IFS= read -r TOKEN
fi

if [ -z "${TOKEN:-}" ]; then
  printf '未输入令牌，已取消。\n' >&2
  exit 1
fi

RESP_FILE="$(mktemp "${TMPDIR:-/tmp}/dsh-github-token.XXXXXX")"
cleanup() {
  rm -f "$RESP_FILE"
}
trap cleanup EXIT HUP INT TERM

CODE="$(curl -sS -o "$RESP_FILE" -w '%{http_code}' --max-time 20 \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Accept: application/vnd.github+json' \
  -H 'User-Agent: dsh-github-publish' \
  -H 'X-GitHub-Api-Version: 2022-11-28' \
  "$API_BASE/user" || true)"
LOGIN="$(sed -n 's/.*"login"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$RESP_FILE" | head -n 1)"

if [ "$CODE" != "200" ] || [ -z "$LOGIN" ]; then
  printf '令牌验证失败（HTTP %s）。请确认令牌未过期并具有所需权限；旧凭证未被改动。\n' "${CODE:-无响应}" >&2
  exit 1
fi

OLD_CRED="$(printf 'protocol=https\nhost=github.com\n\n' | GIT_TERMINAL_PROMPT=0 git credential fill 2>/dev/null || true)"
OLD_USER="$(printf '%s\n' "$OLD_CRED" | sed -n 's/^username=//p' | head -n 1)"
OLD_PASS="$(printf '%s\n' "$OLD_CRED" | sed -n 's/^password=//p' | head -n 1)"

restore_old() {
  if [ -n "${OLD_PASS:-}" ]; then
    printf 'protocol=https\nhost=github.com\nusername=%s\npassword=%s\n\n' "${OLD_USER:-}" "$OLD_PASS" | git credential approve >/dev/null 2>&1 || true
  fi
}

if ! printf 'protocol=https\nhost=github.com\nusername=%s\npassword=%s\n\n' "$LOGIN" "$TOKEN" | git credential approve; then
  restore_old
  printf '保存失败：Git 凭证管理器拒绝了写入。旧凭证已尝试保留。\n' >&2
  exit 1
fi

CHECK="$(printf 'protocol=https\nhost=github.com\nusername=%s\n' "$LOGIN" | GIT_TERMINAL_PROMPT=0 git credential fill 2>/dev/null || true)"
CHECK_PASS="$(printf '%s\n' "$CHECK" | sed -n 's/^password=//p' | head -n 1)"
if [ "$CHECK_PASS" != "$TOKEN" ]; then
  restore_old
  printf '保存后回读校验失败：令牌没有进入 Git 凭证管理器。旧凭证已尝试保留。\n' >&2
  exit 1
fi

if [ -n "${OLD_PASS:-}" ] && [ "${OLD_USER:-}" != "$LOGIN" ]; then
  printf 'protocol=https\nhost=github.com\nusername=%s\npassword=%s\n\n' "${OLD_USER:-}" "$OLD_PASS" | git credential reject >/dev/null 2>&1 || true
fi

EFFECTIVE="$(printf 'protocol=https\nhost=github.com\n\n' | GIT_TERMINAL_PROMPT=0 git credential fill 2>/dev/null || true)"
EFFECTIVE_PASS="$(printf '%s\n' "$EFFECTIVE" | sed -n 's/^password=//p' | head -n 1)"
EFFECTIVE_USER="$(printf '%s\n' "$EFFECTIVE" | sed -n 's/^username=//p' | head -n 1)"
if [ "$EFFECTIVE_PASS" != "$TOKEN" ]; then
  restore_old
  printf '凭证已保存，但 Git 默认读取到的仍是其他账号（%s）。旧凭证已尝试恢复；请先清理该主机的旧凭据后重试。\n' "${EFFECTIVE_USER:-未知}" >&2
  exit 1
fi

printf '已为 %s 保存 GitHub 凭证并通过回读校验；上传时会再检查仓库创建与推送权限。\n' "$LOGIN"
