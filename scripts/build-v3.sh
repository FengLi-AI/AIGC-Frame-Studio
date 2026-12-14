#!/usr/bin/env bash
# Build the v3 preview front end and/or the native launcher without touching the
# active dist, previous packages, the runtime DB or its secrets.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
mode="${1:---all}"
case "$mode" in
    --web-only|--launcher-only|--all) ;;
    *) printf '%s\n' "用法: scripts/build-v3.sh [--web-only | --launcher-only | --all]" >&2; exit 2 ;;
esac
cd "$root"
mkdir -p storage/ui-builds
stage="$(mktemp -d "$root/storage/.v30-build.XXXXXXXX")"
cleanup_build_stage() {
    # A failed rollback must keep the old package for manual recovery.
    if [[ ! -d "$stage/previous" ]]; then rm -rf -- "$stage"; fi
}
trap cleanup_build_stage EXIT
install_package() {
    local source="$1" target="$2"
    if [[ -e "$target" ]]; then mv "$target" "$stage/previous"; fi
    if ! mv "$source" "$target"; then
        if [[ -d "$stage/previous" ]]; then mv "$stage/previous" "$target"; fi
        return 1
    fi
    if [[ -d "$stage/previous" ]]; then rm -rf -- "$stage/previous"; fi
}
if [[ "$mode" != --web-only ]]; then
    # A launcher in another checkout cannot be overwritten on a first install here.
    if [[ -d "$root/Frame Studio.app" ]] && /usr/bin/pgrep -f '^.*/Frame Studio[.]app/Contents/MacOS/Frame Studio$' >/dev/null; then
        printf '%s\n' '请先退出启动器窗口，或用 --web-only 只更新前端包。' >&2
        exit 1
    fi
    bundle="$stage/Frame Studio.app"
    mkdir -p "$bundle/Contents/MacOS"
    cp scripts/LauncherInfo.plist "$bundle/Contents/Info.plist"
    /usr/bin/plutil -lint "$bundle/Contents/Info.plist"
    MACOSX_DEPLOYMENT_TARGET=12.0 xcrun swiftc -O -framework Cocoa scripts/launcher.swift -o "$bundle/Contents/MacOS/Frame Studio"
    /usr/bin/codesign --force --sign - "$bundle"
    /usr/bin/codesign --verify --deep --strict "$bundle"
fi
if [[ "$mode" != --launcher-only ]]; then
    (
        cd frontend
        if [[ ! -x node_modules/.bin/vite ]]; then npm ci --no-audit --no-fund; fi
        npm run typecheck
        npm run build -- --outDir "$stage/v30" --emptyOutDir
    )
    grep -q 'name="aigc-interface" content="v30"' "$stage/v30/index.html"
    install_package "$stage/v30" storage/ui-builds/v30
    printf '%s\n' "已更新 storage/ui-builds/v30，切换到 v3.0 或重新启动后生效。"
fi
if [[ "$mode" != --web-only ]]; then
    install_package "$bundle" "$root/Frame Studio.app"
    printf '%s\n' "已安装 $root/Frame Studio.app"
fi
