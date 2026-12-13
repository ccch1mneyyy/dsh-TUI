#!/bin/sh
# dsh-TUI 一键安装（npm 版）。
# 走官方 dsh CLI 的 profile 插件机制：`add` 自动初始化 profile（首层
# dsh-base），pnpm 安装后按 dsh.bundle.patch 元数据把本包追加为 bundle
# 层；本包的 patch 会一并 insert 工作状态行（dsh-working-activity，作为
# npm 依赖自动带入），一条命令全部就绪。
# 无需 DSH 源码快照，无需 workspace 链接。
set -eu

if ! command -v dsh >/dev/null 2>&1; then
  echo "未检测到 dsh CLI。先安装官方客户端：" >&2
  echo "  npm install -g @deepseek-ai/dsh" >&2
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "未检测到 pnpm。dsh plugin 把安装转发给 pnpm，请先安装：" >&2
  echo "  npm install -g pnpm   （或启用 corepack：corepack enable pnpm）" >&2
  exit 1
fi

pnpm_version=$(pnpm --version 2>/dev/null) || pnpm_version=''
# Consumer prerequisite, independent of the repository's development pin.
# Shell builtins only: standalone dsh/pnpm need not expose a node executable.
# Match the launcher's trim-then-first-line probe; never echo wrapper output.
pnpm_supported() {
  pnpm_core=${1#"${1%%[![:space:]]*}"}
  pnpm_core=${pnpm_core%"${pnpm_core##*[![:space:]]}"}
  pnpm_core=${pnpm_core%%'
'*}
  pnpm_core=${pnpm_core%%"$(printf '\r')"*}
  pnpm_core=${pnpm_core#v}
  case "$pnpm_core" in
    *+*)
      pnpm_suffix=${pnpm_core#*+}
      pnpm_core=${pnpm_core%%+*}
      case "$pnpm_suffix" in ''|*[!0-9A-Za-z.-]*|.*|*..*|*.) return 1 ;; esac
      ;;
  esac
  case "$pnpm_core" in
    *-*)
      pnpm_suffix=${pnpm_core#*-}
      pnpm_core=${pnpm_core%%-*}
      case "$pnpm_suffix" in ''|*[!0-9A-Za-z.-]*|.*|*..*|*.) return 1 ;; esac
      ;;
  esac
  case "$pnpm_core" in *[!0-9.]*|.*|*..*|*.) return 1 ;; esac
  case "$pnpm_core" in *.*.*) ;; *) return 1 ;; esac
  case "${pnpm_core#*.}" in *.*.*) return 1 ;; esac
  pnpm_major=${pnpm_core%%.*}
  pnpm_major=${pnpm_major#"${pnpm_major%%[!0]*}"}
  # At least two decimal digits after leading zeros means major >= 10.
  [ "${#pnpm_major}" -ge 2 ]
}
if ! LC_ALL=C pnpm_supported "$pnpm_version"; then
  echo "无法确认 pnpm 满足安装要求（10 或更高）。请先升级：" >&2
  echo "  npm install -g pnpm" >&2
  exit 1
fi

dsh plugin --profile dsh-tui add @deepseek-harness-tui/dsh-tui
echo
echo "安装完成。启动：dsh --profile dsh-tui"
echo "Windows 也可以用仓库根目录的 dsh-tui.cmd（--resume 恢复上次会话）。"
echo
echo "注意：不要再对同一 profile 单独 add dsh-working-activity——它已随"
echo "dsh-tui 的补丁层自动挂载，重复 add 会产生重复行。想调参（如"
echo "publishIntervalMs）在 \$DSH_HOME/profiles/dsh-tui/cordis.patch.yml 按 id 覆盖："
echo "  - id: working-activity"
echo "    config:"
echo "      publishIntervalMs: 500"
