#!/usr/bin/env bash
set -euo pipefail

# Safely uninstall Music Center program & systemd user service.
# Preserves STORAGE_PATH (~/.local/music-center) by default to avoid losing music/playlists.

INSTALL_DIR="${INSTALL_DIR:-$HOME/.local/share/music-center}"
STORAGE_PATH="${STORAGE_PATH:-$HOME/.local/music-center}"
SERVICE_NAME="music-center.service"
SERVICE_FILE="${HOME}/.config/systemd/user/${SERVICE_NAME}"

info() { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }

if command -v systemctl >/dev/null 2>&1; then
  info "停止并移除 systemd 用户服务 (${SERVICE_NAME})"
  systemctl --user stop "$SERVICE_NAME" >/dev/null 2>&1 || true
  systemctl --user disable "$SERVICE_NAME" >/dev/null 2>&1 || true
fi

if [[ -f "$SERVICE_FILE" ]]; then
  rm -f "$SERVICE_FILE"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  echo "  已删除: ${SERVICE_FILE}"
fi

if [[ -d "$INSTALL_DIR" ]]; then
  info "移除程序目录 (${INSTALL_DIR})"
  rm -rf "$INSTALL_DIR"
  echo "  已删除: ${INSTALL_DIR}"
fi

echo ""
echo "Music Center 已卸载完成。"
echo "数据目录已保留（未被删除）: ${STORAGE_PATH}"
echo "如需彻底清除曲库、歌单与背景图，请手动执行: rm -rf \"${STORAGE_PATH}\""
