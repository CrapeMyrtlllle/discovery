#!/usr/bin/env bash
# 選手コメントの速報だけを1回取って live-data に載せる（2026/12/01 段5。速報の取得を Cloudflare Workers へ移したあとの形）
# Pages リポジトリの .github/scripts/live_comments_once.sh に置き、.github/workflows/live-results.yml が1日3回ほど呼ぶ。
# 元は AI作業場\自動化スクリプト\live\live_comments_once.sh。
# - 取る時刻・取り方は live_comments.py のまま（7:05・10:05・15:15 を過ぎてまだ取っていない回だけ取る。それ以外はすぐ終わる）。
# - 今日開催の場は、Worker（discovery-live）の results_今日.json を読む（live-data の速報はもう更新されないため）。
# - 載せ方は live_loop.sh の push_data と同じ（live-data を履歴なしの1コミットで置き換える）。
# 前の形（1分おきのループ）に戻すときは、yml の呼び先を live_loop.sh に戻す。
set -u
DATA_BRANCH=live-data
WORKER=https://discovery-live.crapemyrtlllle.workers.dev/live/
git config user.name "live-results"
git config user.email "live-results@localhost.invalid"

# live-data の今の中身(前の回のコメントと、取った回の記録)から始める
if git fetch -q --depth=1 origin "${DATA_BRANCH}" 2>/dev/null; then
  rm -rf /tmp/ld_prev && mkdir -p /tmp/ld_prev
  if git --work-tree=/tmp/ld_prev checkout -q FETCH_HEAD -- live 2>/dev/null; then cp -r /tmp/ld_prev/live/. live/; fi
  git reset -q
fi
mkdir -p live
# 今日の速報(開催の場)を Worker から
TODAY=$(TZ=Asia/Tokyo date +%Y%m%d)
if curl -fsS -A "Mozilla/5.0 (Discovery live_comments_once)" "${WORKER}results_${TODAY}.json?t=$(date +%s)" -o /tmp/res.json; then
  mv /tmp/res.json "live/results_${TODAY}.json"
else
  echo "Worker から今日の速報を読めませんでした（live-data のものを使います）"
fi
python3 -c "import requests" 2>/dev/null || pip install -q requests >/dev/null 2>&1 || echo "requests を入れられませんでした"
python3 .github/scripts/live_comments.py --out . || echo "選手コメントの取得に失敗しました"

idx=/tmp/ld.idx
rm -f "$idx"
GIT_INDEX_FILE="$idx" git add -A live
tree=$(GIT_INDEX_FILE="$idx" git write-tree)
commit=$(git commit-tree "$tree" -m "選手コメント $(TZ=Asia/Tokyo date '+%Y-%m-%d %H:%M:%S')")
if git push -q -f origin "${commit}:refs/heads/${DATA_BRANCH}"; then echo "live-data に載せました"; else echo "live-data に載せられませんでした"; fi
