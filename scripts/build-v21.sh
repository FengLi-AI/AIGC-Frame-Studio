#!/usr/bin/env bash
# Preserve the previous build command without replacing a user's v2.1 package.
set -euo pipefail
printf '%s\n' '当前源码为 v3.0 预览版，构建将写入独立的 v30 目录。构建 v2.1 请使用 release/v2.1 分支。'
exec bash "$(dirname "$0")/build-v3.sh" "$@"
