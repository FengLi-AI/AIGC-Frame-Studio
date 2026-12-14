#!/usr/bin/env bash
set -euo pipefail
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
cd "$(dirname "$0")"
port=8030
url="http://127.0.0.1:$port"
python="$PWD/backend/.venv/bin/python"
is_up(){
    curl --noproxy '*' --silent --fail --max-time 1 -D - -o /dev/null "$url/api/v1/health" | grep -iq '^x-frame-lab: agent'
}
show_canvas(){
    local target
    target=$(curl --noproxy '*' -fsS "$url/api/v1/projects" | "$python" -c 'import sys,json; p=json.load(sys.stdin)["data"]; print("canvas/"+p[0]["id"] if p else "projects")')
    local page="$url/?assistant=1#/$target"
    echo "画布设计助手已就绪  $page"
    echo "当前是隔离的测试工作区。Dify 对话真实调用，生图仅模拟。"
    if [[ "${AIGC_NO_BROWSER:-0}" != 1 ]]; then
        if command -v open >/dev/null; then open "$page"
        elif command -v xdg-open >/dev/null; then xdg-open "$page"; fi
    fi
}
if is_up; then show_canvas; exit 0; fi
if curl --noproxy '*' -s --max-time 1 -o /dev/null "$url"; then
    echo "本机端口 $port 已被其他程序占用，请关闭冲突程序再重新打开。"
    exit 1
fi
if [[ ! -x "$python" ]] || ! cmp -s backend/requirements.txt backend/.venv/.aigc-requirements; then
    bash scripts/start.sh --setup-only
fi
if [[ ! -x frontend/node_modules/.bin/vite ]]; then npm --prefix frontend ci --no-audit --no-fund; fi
npm --prefix frontend run build -- --outDir ../storage/agent-lab/ui --emptyOutDir
"$python" -m uvicorn agent_lab:app --app-dir scripts --host 127.0.0.1 --port "$port" --header 'X-Frame-Lab:agent' --no-access-log &
service=$!
cleanup(){
    if kill -0 "$service" 2>/dev/null; then kill "$service" 2>/dev/null || true; fi
    wait "$service" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for ((i=0; i<100; i++)); do
    if is_up; then
        show_canvas
        echo "保持此窗口开启。按 Control+C 停止测试服务。"
        wait "$service"
        exit 0
    fi
    kill -0 "$service" 2>/dev/null || exit 1
    sleep 0.15
done
echo '服务启动超时，请检查启动日志。'
exit 1
