#!/usr/bin/env bash
set -euo pipefail
# Finder supplies a minimal PATH to .command launchers.
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
case "${1:-}" in
    ""|--setup-only) ;;
    *) echo "用法  bash scripts/start.sh [--setup-only]" >&2; exit 2 ;;
esac
root="$(cd "$(dirname "$0")/.." && pwd)"
backend="$root/backend"
venv="$backend/.venv"
port="${AIGC_PORT:-8000}"
if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]] || (( port > 65535 )); then
    echo "AIGC_PORT 需要是 1 到 65535 之间的端口号。" >&2
    exit 2
fi
url="http://127.0.0.1:$port"

if [[ ! -x "$venv/bin/python" ]]; then
    py=""
    for candidate in python3 python3.12 python3.11 python3.13 python3.10 python3.14 /opt/homebrew/bin/python3.11; do
        if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
            py="$candidate"
            break
        fi
    done
    if [[ -z "$py" ]]; then
        echo "需要 Python 3.10 或更高版本。"
        exit 1
    fi
    "$py" -m venv "$venv"
fi
python="$venv/bin/python"
if [[ ! -f "$venv/.aigc-requirements" ]] || ! cmp -s "$backend/requirements.txt" "$venv/.aigc-requirements"; then
    "$python" -m pip install -r "$backend/requirements.txt"
    cp "$backend/requirements.txt" "$venv/.aigc-requirements"
fi

# Build before importing FastAPI so new checkouts serve the workspace on
# one port. Never replace an existing bundle selected by the native launcher.
if [[ ! -f "$root/frontend/dist/index.html" && -f "$root/frontend/package.json" ]]; then
    if ! command -v npm >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 20 ? 1 : 0)' 2>/dev/null; then
        echo "首次构建需要 Node.js 和 npm，建议安装 Node.js 22 或更高版本。" >&2
        exit 1
    fi
    (
        cd "$root/frontend"
        if [[ ! -x node_modules/.bin/vite ]]; then npm ci --no-audit --no-fund; fi
        npm run build
    )
fi
if [[ "${1:-}" == "--setup-only" ]]; then
    echo "依赖和前端已准备就绪。"
    exit 0
fi

api_pid=""
cleanup() {
    if [[ -n "$api_pid" ]]; then kill "$api_pid" 2>/dev/null || true; fi
    wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

wait_ready() {
    local endpoint="$1" pid="$2"
    for ((attempt=0; attempt<100; attempt++)); do
        if ! kill -0 "$pid" 2>/dev/null; then return 1; fi
        if curl --noproxy '*' -fsS --max-time 1 "$endpoint" >/dev/null 2>&1; then return 0; fi
        sleep 0.15
    done
    echo "服务未能按时启动，请查看上方日志。" >&2
    return 1
}

cd "$backend"
"$python" -m uvicorn app.main:app --host 127.0.0.1 --port "$port" &
api_pid=$!
wait_ready "$url/api/v1/health" "$api_pid"
page="$url/docs"
if [[ -f "$root/frontend/dist/index.html" ]]; then
    page="$url/"
fi
echo "已启动 $page"
if [[ "${AIGC_NO_BROWSER:-0}" != 1 ]]; then
    if command -v open >/dev/null; then open "$page"; elif command -v xdg-open >/dev/null; then xdg-open "$page"; fi
fi
wait "$api_pid"
