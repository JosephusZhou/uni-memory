#!/usr/bin/env bash
# uni-memory CLI 引导安装脚本（macOS / Linux，bash 3.2+）
#
# 用法：
#   远程安装：curl -fsSL https://raw.githubusercontent.com/JosephusZhou/uni-memory/main/install.sh | bash
#   本地安装：bash install.sh [--link]
#
# 可选环境变量：
#   UNI_MEMORY_REPO     Git 仓库地址（默认 https://github.com/JosephusZhou/uni-memory.git）
#   UNI_MEMORY_REF      分支或标签（默认 main）
#   UNI_MEMORY_HOME     CLI 安装目录（默认 ~/.local/share/uni-memory）
#   UNI_MEMORY_BIN_DIR  可执行软链目录（默认 ~/.local/bin）

set -euo pipefail

REPO="${UNI_MEMORY_REPO:-https://github.com/JosephusZhou/uni-memory.git}"
REF="${UNI_MEMORY_REF:-main}"
INSTALL_HOME="${UNI_MEMORY_HOME:-$HOME/.local/share/uni-memory}"
BIN_DIR="${UNI_MEMORY_BIN_DIR:-$HOME/.local/bin}"
LINK_LOCAL=0

for arg in "$@"; do
  case "$arg" in
    --link) LINK_LOCAL=1 ;;
    -h|--help)
      sed -n '2,12p' "$0" 2>/dev/null || echo "用法：bash install.sh [--link]"
      exit 0
      ;;
    *) echo "✖ 未知参数：$arg" >&2; exit 2 ;;
  esac
done

die() { printf '✖ %s\n' "$*" >&2; exit 1; }

# 1. 检查 Node.js >= 18
command -v node >/dev/null 2>&1 || die "未找到 node，请先安装 Node.js >= 18"
NODE_MAJOR=$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 18 ]; then
  die "需要 Node.js >= 18，当前版本：$(node -v 2>/dev/null || echo unknown)"
fi

# 2. 判断首次安装还是升级（决定结尾给 install -g 还是 update -g）
PREV_VERSION=""
if [ -x "$BIN_DIR/uni-memory" ]; then
  PREV_VERSION=$("$BIN_DIR/uni-memory" --version 2>/dev/null | head -n 1 || true)
fi
if [ -z "$PREV_VERSION" ] && [ -f "$INSTALL_HOME/package.json" ]; then
  PREV_VERSION=$(node -p "require('$INSTALL_HOME/package.json').version" 2>/dev/null || true)
fi
# 已接入过全局 Agent（全局技能真源存在）才算“需要刷新”，否则仍要 install -g
WIRED=0
[ -d "$HOME/.agents/skills/uni-memory" ] && WIRED=1

# 3. 判断是本地源码目录运行，还是管道/远程运行
LOCAL_SRC=""
if [ "${UNI_MEMORY_REMOTE:-0}" != "1" ] && [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  _dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
  if [ -f "$_dir/bin/uni-memory.mjs" ] && [ -f "$_dir/package.json" ]; then
    LOCAL_SRC="$_dir"
  fi
fi

TARGET_DIR=""
if [ -n "$LOCAL_SRC" ]; then
  if [ "$LINK_LOCAL" = "1" ]; then
    TARGET_DIR="$LOCAL_SRC"
    echo "→ 开发链接模式，直接使用本地源码目录：$TARGET_DIR"
  else
    _dest_real=$(cd "$INSTALL_HOME" 2>/dev/null && pwd -P || true)
    if [ "$_dest_real" = "$LOCAL_SRC" ]; then
      TARGET_DIR="$LOCAL_SRC"
      echo "→ 目标目录与本地源码相同，跳过复制：$TARGET_DIR"
    else
      mkdir -p "$(dirname "$INSTALL_HOME")"
      _tmp="${INSTALL_HOME}.tmp.$$"
      rm -rf "$_tmp"
      mkdir -p "$_tmp"
      for _item in package.json bin src skill assets install.sh install.ps1 README.md; do
        [ -e "$LOCAL_SRC/$_item" ] && cp -R "$LOCAL_SRC/$_item" "$_tmp/$_item"
      done
      rm -rf "$INSTALL_HOME"
      mv "$_tmp" "$INSTALL_HOME"
      TARGET_DIR="$INSTALL_HOME"
      echo "→ 已从本地源码安装到 $TARGET_DIR"
    fi
  fi
else
  command -v git >/dev/null 2>&1 || die "远程安装需要 git，请先安装 git"
  if [ -d "$INSTALL_HOME/.git" ]; then
    echo "→ 更新已有安装：$INSTALL_HOME ($REF)"
    git -C "$INSTALL_HOME" fetch --tags --prune origin
    git -C "$INSTALL_HOME" fetch --depth 1 origin "$REF" 2>/dev/null || true
    if git -C "$INSTALL_HOME" show-ref --verify --quiet "refs/remotes/origin/$REF"; then
      git -C "$INSTALL_HOME" checkout -B "$REF" "origin/$REF"
    else
      git -C "$INSTALL_HOME" checkout "$REF"
    fi
    if git -C "$INSTALL_HOME" symbolic-ref -q HEAD >/dev/null 2>&1; then
      git -C "$INSTALL_HOME" pull --ff-only origin "$REF"
    fi
  else
    echo "→ 克隆 $REPO ($REF) 到 $INSTALL_HOME"
    mkdir -p "$(dirname "$INSTALL_HOME")"
    rm -rf "$INSTALL_HOME"
    git clone --branch "$REF" --depth 1 --no-single-branch "$REPO" "$INSTALL_HOME"
  fi
  TARGET_DIR="$INSTALL_HOME"
fi

ENTRY="$TARGET_DIR/bin/uni-memory.mjs"
[ -f "$ENTRY" ] || die "安装不完整：缺少 $ENTRY"
chmod +x "$ENTRY"

mkdir -p "$BIN_DIR"
ln -sfn "$ENTRY" "$BIN_DIR/uni-memory"

VERSION=$("$BIN_DIR/uni-memory" --version)
if [ -n "$PREV_VERSION" ] && [ "$PREV_VERSION" != "$VERSION" ]; then
  echo "✔ uni-memory v${PREV_VERSION} → v${VERSION} 已更新：${BIN_DIR}/uni-memory -> ${ENTRY}"
elif [ -n "$PREV_VERSION" ]; then
  echo "✔ uni-memory v${VERSION} 已重新安装（版本未变）：${BIN_DIR}/uni-memory -> ${ENTRY}"
else
  echo "✔ uni-memory v${VERSION} 已安装：${BIN_DIR}/uni-memory -> ${ENTRY}"
fi

case ":${PATH:-}:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo ""
    echo "⚠ 当前 PATH 未包含 ${BIN_DIR}，请将下面一行添加到 ~/.zshrc 或 ~/.bashrc："
    echo "  export PATH=\"${BIN_DIR}:\$PATH\""
    ;;
esac

echo ""
if [ -n "$PREV_VERSION" ] && [ "$WIRED" = "1" ]; then
  echo "下一步（升级）："
  echo "  1. 运行 \`uni-memory update -g\` 把全局技能与提示词刷新到 v${VERSION}"
  echo "  2. 已启用的项目不用重新 init；只有新项目才运行 \`uni-memory init\`"
  echo "  3. 可选：\`uni-memory doctor -g\` 体检全局接入状态"
elif [ -n "$PREV_VERSION" ]; then
  if [ "$PREV_VERSION" = "$VERSION" ]; then
    echo "下一步（CLI 已是 v${VERSION}，但还没接入 Agent）："
  else
    echo "下一步（CLI 已从 v${PREV_VERSION} 更新到 v${VERSION}，但还没接入 Agent）："
  fi
  echo "  1. 运行 \`uni-memory install -g\` 为本机已装 Agent 接入全局技能与提示词"
  echo "  2. 进入目标项目运行 \`uni-memory init\` 初始化 docs/memory/"
else
  echo "下一步："
  echo "  1. 运行 \`uni-memory install -g\` 为本机已装 Agent 接入全局技能与提示词"
  echo "  2. 进入目标项目运行 \`uni-memory init\` 初始化 docs/memory/"
fi
