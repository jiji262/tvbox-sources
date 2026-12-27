#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  source)
    inputs=(sources.json scripts/health .github/workflows/source-health.yml)
    outputs=(generated/sources.json generated/health.json)
    message="chore(sources): 更新定时检测后的可用配置"
    ;;
  live)
    inputs=(live scripts/live scripts/health/http.mjs .github/workflows/live-health.yml)
    outputs=(generated/live.m3u generated/live-health.json)
    message="chore(live): 更新定时清洗后的可用直播源"
    ;;
  *) echo "用法: bash scripts/publish-health.sh source|live" >&2; exit 2 ;;
esac

# 两份产物属于同一次检测。即使 Git 能自动合并，也不能混用不同轮次的数据。
rebase_snapshot() {
  local parent tip=$1
  parent=$(git rev-parse HEAD^)
  if [[ "$tip" == "$parent" ]]; then return 0; fi
  if ! git merge-base --is-ancestor "$parent" "$tip"; then
    echo "main 历史已分叉，停止发布" >&2
    exit 1
  fi
  if ! git diff --name-only --exit-code "$parent" "$tip" -- "${inputs[@]}" "${outputs[@]}" scripts/publish-health.sh; then
    echo "检测依据或产物已更新，拒绝发布过期结果" >&2
    exit 1
  fi
  git rebase --onto "$tip" "$parent"
}

git add -- "${outputs[@]}"
if git diff --cached --quiet -- "${outputs[@]}"; then exit 0; fi
# 身份取自仓库拥有者，fork 里的自动提交才不会署成原仓库的人。
git config user.name "$GITHUB_REPOSITORY_OWNER"
git config user.email "${GITHUB_REPOSITORY_OWNER_ID}+${GITHUB_REPOSITORY_OWNER}@users.noreply.github.com"
git commit --only -m "$message" -- "${outputs[@]}"

# 只重放本轮的一个提交。检测可以并行，main 始终按快进方式更新。
readonly max_attempts=3
last_tip=""
for ((attempt=1; attempt<=max_attempts; attempt++)); do
  git fetch --no-tags origin refs/heads/main
  tip=$(git rev-parse FETCH_HEAD)
  if [[ "$tip" == "$last_tip" ]]; then
    echo "推送失败后 main 未前进，停止重试" >&2
    exit 1
  fi
  if git merge-base --is-ancestor HEAD "$tip"; then exit 0; fi
  rebase_snapshot "$tip"
  if git push origin HEAD:main; then exit 0; fi
  last_tip=$tip
done
echo "连续 $max_attempts 次推送 main 失败" >&2
exit 1
