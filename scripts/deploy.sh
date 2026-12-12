#!/usr/bin/env bash
set -euo pipefail

# Music Center one-line production deploy & upgrade script
# Supports GitHub & Gitee mirrors, version tags/branches, and systemd user service.

SOURCE="${SOURCE:-github}"
VERSION="${VERSION:-}"
SERVER_REF="${SERVER_REF:-}"
WEB_REF="${WEB_REF:-}"
SERVER_REPO="${SERVER_REPO:-}"
WEB_REPO="${WEB_REPO:-}"
INSTALL_DIR="${INSTALL_DIR:-$HOME/.local/share/music-center}"
STORAGE_PATH="${STORAGE_PATH:-$HOME/.local/music-center}"
PORT="${PORT:-3000}"
SKIP_SYSTEMD="${SKIP_SYSTEMD:-0}"

print_usage() {
  cat <<'EOF'
Music Center 一键部署与升级脚本

用法:
  bash deploy.sh [选项]

选项:
  -s, --source <github|gitee>   选择仓库托管源（默认: github）
  -v, --version <ref>           同时指定前后端版本 Tag 或分支（如 v1.0.0，默认: master）
      --server-version <ref>    单独指定服务端版本 Tag 或分支
      --web-version <ref>       单独指定前端版本 Tag 或分支
      --server-repo <url>       自定义服务端 Git 仓库地址
      --web-repo <url>          自定义前端 Git 仓库地址
      --install-dir <dir>       程序安装目录（默认: ~/.local/share/music-center）
      --storage-path <dir>      数据存储目录（默认: ~/.local/music-center）
      --port <port>             服务监听端口（默认: 3000）
      --no-systemd              仅安装与编译，不注册 systemd 用户服务
  -h, --help                    显示帮助信息

示例:
  curl -fsSL https://raw.githubusercontent.com/neapu/music-center/master/scripts/deploy.sh | bash
  curl -fsSL https://gitee.com/neapu/music-center/raw/master/scripts/deploy.sh | bash -s -- --source gitee --version v1.0.0
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -s|--source)
      SOURCE="$2"
      shift 2
      ;;
    -v|--version)
      VERSION="$2"
      shift 2
      ;;
    --server-version)
      SERVER_REF="$2"
      shift 2
      ;;
    --web-version)
      WEB_REF="$2"
      shift 2
      ;;
    --server-repo)
      SERVER_REPO="$2"
      shift 2
      ;;
    --web-repo)
      WEB_REPO="$2"
      shift 2
      ;;
    --install-dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --storage-path)
      STORAGE_PATH="$2"
      shift 2
      ;;
    --port)
      PORT="$2"
      shift 2
      ;;
    --no-systemd)
      SKIP_SYSTEMD=1
      shift
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      echo "[ERROR] 未知参数: $1" >&2
      print_usage
      exit 1
      ;;
  esac
done

case "$SOURCE" in
  github)
    DEFAULT_HOST="https://github.com/neapu"
    ;;
  gitee)
    DEFAULT_HOST="https://gitee.com/neapu"
    ;;
  *)
    echo "[ERROR] 不支持的托管源: $SOURCE（仅支持 github 或 gitee）" >&2
    exit 1
    ;;
esac

SERVER_REPO="${SERVER_REPO:-${DEFAULT_HOST}/music-center.git}"
WEB_REPO="${WEB_REPO:-${DEFAULT_HOST}/music-center-web.git}"
SERVER_REF="${SERVER_REF:-${VERSION:-master}}"
WEB_REF="${WEB_REF:-${VERSION:-master}}"

SERVER_DIR="${INSTALL_DIR}/music-center"
WEB_DIR="${INSTALL_DIR}/music-center-web"
SERVICE_NAME="music-center.service"
SERVICE_DIR="${HOME}/.config/systemd/user"
SERVICE_FILE="${SERVICE_DIR}/${SERVICE_NAME}"

info() { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[WARN]\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m[ERROR]\033[0m %s\n' "$*" >&2; }

print_install_hint() {
  local missing=("$@")
  echo ""
  echo "请先安装缺失的依赖: ${missing[*]}"
  if command -v apt-get >/dev/null 2>&1; then
    echo "Debian/Ubuntu 参考命令:"
    echo "  sudo apt-get update && sudo apt-get install -y git mpv python3 eject util-linux"
    echo "  # Node.js >= 22 可通过 nvm 或 NodeSource 安装: https://nodejs.org/"
  elif command -v pacman >/dev/null 2>&1; then
    echo "Arch Linux 参考命令:"
    echo "  sudo pacman -S --needed git nodejs npm mpv python util-linux"
  elif command -v dnf >/dev/null 2>&1; then
    echo "Fedora/RHEL 参考命令:"
    echo "  sudo dnf install -y git nodejs npm mpv python3 util-linux"
  fi
}

check_dependencies() {
  info "检查运行环境与系统依赖"
  local missing=()

  for bin in git node npm mpv; do
    if ! command -v "$bin" >/dev/null 2>&1; then
      missing+=("$bin")
    fi
  done

  if [[ ${#missing[@]} -gt 0 ]]; then
    err "缺少必要依赖: ${missing[*]}"
    print_install_hint "${missing[@]}"
    exit 1
  fi

  local node_ver node_major
  node_ver="$(node -v)"
  node_major="${node_ver#v}"
  node_major="${node_major%%.*}"
  if [[ -z "$node_major" || "$node_major" -lt 22 ]]; then
    err "需要 Node.js >= 22（当前版本: ${node_ver}，因服务端使用内置 node:sqlite）"
    exit 1
  fi

  echo "  Node.js: ${node_ver} ($(command -v node))"
  echo "  npm:     $(npm -v)"
  echo "  mpv:     $(mpv --version | head -n 1)"

  local opt_missing=()
  for bin in python3 lsblk udevadm eject; do
    if ! command -v "$bin" >/dev/null 2>&1; then
      opt_missing+=("$bin")
    fi
  done
  if [[ ${#opt_missing[@]} -gt 0 ]]; then
    warn "未检测到部分 CD 光驱辅助工具 (${opt_missing[*]})，如不使用 USB CD 光驱可忽略。"
  fi
}

sync_repo() {
  local name="$1"
  local repo="$2"
  local ref="$3"
  local dir="$4"

  info "同步 ${name}（源: ${repo}，版本: ${ref}）"
  if [[ -d "${dir}/.git" ]]; then
    git -C "$dir" remote set-url origin "$repo"
    git -C "$dir" fetch --depth 1 --tags --force origin "$ref"
    git -C "$dir" checkout --force FETCH_HEAD
  else
    rm -rf "$dir"
    git clone --depth 1 --branch "$ref" "$repo" "$dir"
  fi

  local sha
  sha="$(git -C "$dir" rev-parse --short HEAD)"
  echo "  已检出 ${name}: ${ref} @ ${sha}"
}

build_project() {
  local name="$1"
  local dir="$2"
  local expected_artifact="$3"

  info "安装依赖并编译 ${name}"
  if [[ -f "${dir}/package-lock.json" ]]; then
    npm ci --prefix "$dir" --no-audit --no-fund
  else
    npm install --prefix "$dir" --no-audit --no-fund
  fi
  npm run build --prefix "$dir"

  if [[ ! -f "${dir}/${expected_artifact}" ]]; then
    err "${name} 编译产物缺失: ${dir}/${expected_artifact}"
    exit 1
  fi
}

ensure_env_file() {
  local env_file="${SERVER_DIR}/.env"
  local web_dist="${WEB_DIR}/dist"
  mkdir -p "$STORAGE_PATH"

  if [[ ! -f "$env_file" ]]; then
    info "生成配置文件 ${env_file}"
    cat > "$env_file" <<EOF
NODE_ENV=production
PORT=${PORT}
STORAGE_PATH=${STORAGE_PATH}
CLIENT_DIST_PATH=${web_dist}
CD_WATCH=true
CD_PARANOIA=0
EOF
  else
    info "保留已有配置文件 ${env_file}"
    if ! grep -q '^CLIENT_DIST_PATH=' "$env_file"; then
      printf '\nCLIENT_DIST_PATH=%s\n' "$web_dist" >> "$env_file"
    fi
    # Read effective PORT for health check
    local configured_port
    configured_port="$(grep -E '^PORT=' "$env_file" | tail -n 1 | cut -d '=' -f 2- | tr -d '[:space:]' || true)"
    if [[ -n "$configured_port" ]]; then
      PORT="$configured_port"
    fi
  fi
}

setup_systemd() {
  if [[ "$SKIP_SYSTEMD" == "1" ]]; then
    warn "已跳过 systemd 注册（--no-systemd / SKIP_SYSTEMD=1）"
    return 0
  fi

  if ! command -v systemctl >/dev/null 2>&1; then
    warn "未检测到 systemctl，跳过 systemd 用户服务配置。可手动运行: cd ${SERVER_DIR} && npm start"
    return 0
  fi

  local node_bin node_dir service_path
  node_bin="$(command -v node)"
  node_dir="$(dirname "$node_bin")"
  service_path="${node_dir}:/usr/local/bin:/usr/bin:/bin"

  info "配置并启动 systemd 用户服务 (${SERVICE_NAME})"
  mkdir -p "$SERVICE_DIR"

  cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Music Center Audio & CD Server
After=network-online.target sound.target pipewire.service pulseaudio.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${SERVER_DIR}
Environment=PATH=${service_path}
EnvironmentFile=${SERVER_DIR}/.env
ExecStart=${node_bin} ${SERVER_DIR}/dist/server.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

  if ! systemctl --user daemon-reload >/dev/null 2>&1; then
    warn "当前会话无法连接到 systemd --user（如无 D-Bus 会话），已生成单元文件: ${SERVICE_FILE}"
    warn "请在登录会话中手动执行: systemctl --user daemon-reload && systemctl --user enable --now ${SERVICE_NAME}"
    return 0
  fi

  systemctl --user enable "$SERVICE_NAME" >/dev/null 2>&1 || true
  systemctl --user restart "$SERVICE_NAME"

  if command -v loginctl >/dev/null 2>&1; then
    if ! loginctl enable-linger "$USER" >/dev/null 2>&1; then
      warn "未能自动开启开机自启 linger，如需未登录自动启动请执行: sudo loginctl enable-linger ${USER}"
    fi
  fi
}

verify_health() {
  if [[ "$SKIP_SYSTEMD" == "1" ]] || ! command -v curl >/dev/null 2>&1; then
    return 0
  fi

  info "等待服务启动并进行健康检查 (http://127.0.0.1:${PORT})"
  local ok=0
  for _ in $(seq 1 20); do
    if curl -fsS "http://127.0.0.1:${PORT}/api/v1/health" >/dev/null 2>&1; then
      ok=1
      break
    fi
    sleep 0.5
  done

  if [[ "$ok" == "1" ]]; then
    echo "  健康检查通过: http://127.0.0.1:${PORT}/api/v1/health"
    if curl -fsS "http://127.0.0.1:${PORT}/" | grep -qi "Music Center"; then
      echo "  Web 客户端托管正常: http://127.0.0.1:${PORT}/"
    else
      warn "后端已启动，但前端首页检测未匹配，请检查 CLIENT_DIST_PATH 配置。"
    fi
  else
    warn "健康检查超时，请查看服务日志: journalctl --user -u ${SERVICE_NAME} -n 50 --no-pager"
  fi
}

print_summary() {
  local lan_ip
  lan_ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"

  echo ""
  echo "============================================================"
  echo "  Music Center 部署完成！"
  echo "============================================================"
  echo "  托管源:     ${SOURCE}"
  echo "  服务端版本: ${SERVER_REF} ($(git -C "$SERVER_DIR" rev-parse --short HEAD))"
  echo "  前端版本:   ${WEB_REF} ($(git -C "$WEB_DIR" rev-parse --short HEAD))"
  echo "  程序目录:   ${INSTALL_DIR}"
  echo "  数据目录:   ${STORAGE_PATH}"
  echo "  本机访问:   http://127.0.0.1:${PORT}"
  if [[ -n "$lan_ip" ]]; then
    echo "  局域网访问: http://${lan_ip}:${PORT}"
  fi
  echo ""
  echo "  常用运维命令:"
  echo "    查看状态: systemctl --user status ${SERVICE_NAME}"
  echo "    实时日志: journalctl --user -u ${SERVICE_NAME} -f"
  echo "    重启服务: systemctl --user restart ${SERVICE_NAME}"
  echo "    安全卸载: bash ${SERVER_DIR}/scripts/uninstall.sh"
  echo "============================================================"
}

main() {
  check_dependencies
  mkdir -p "$INSTALL_DIR"
  sync_repo "music-center" "$SERVER_REPO" "$SERVER_REF" "$SERVER_DIR"
  sync_repo "music-center-web" "$WEB_REPO" "$WEB_REF" "$WEB_DIR"
  build_project "music-center" "$SERVER_DIR" "dist/server.js"
  build_project "music-center-web" "$WEB_DIR" "dist/index.html"
  ensure_env_file
  setup_systemd
  verify_health
  print_summary
}

main
