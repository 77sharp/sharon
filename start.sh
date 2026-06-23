#!/bin/bash
# Sharon 启动脚本
# 用法: ./start.sh [选项]
#
# 选项:
#   无参数        直接启动（自动检测模型）
#   --model <名>  指定模型名称
#   --url <地址>  指定 API 地址
#   --help        显示帮助

set -e

# 项目根目录
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# 默认配置
API_URL="${SHARON_API_URL:-http://127.0.0.1:7080}"
MODEL=""

# 解析参数
while [[ $# -gt 0 ]]; do
  case "$1" in
    --model)
      MODEL="$2"
      shift 2
      ;;
    --url)
      API_URL="$2"
      shift 2
      ;;
    --help)
      echo "Sharon - TUI AI Agent 启动脚本"
      echo ""
      echo "用法: $0 [--model <模型名>] [--url <API地址>]"
      echo ""
      echo "选项:"
      echo "  --model <名>   指定模型名称（默认: 自动从服务器获取）"
      echo "  --url <地址>   指定 API 地址（默认: http://127.0.0.1:7080）"
      echo "  --help         显示此帮助信息"
      echo ""
      echo "环境变量:"
      echo "  SHARON_API_URL       API 服务器地址"
      echo "  SHARON_MODEL         默认模型名称"
      echo "  SHARON_MEMORY_DIR    记忆存储目录"
      echo "  SHARON_MEMORY_ENABLED 是否启用记忆 (true/false)"
      echo "  SHARON_CONTEXT_WINDOW 上下文窗口大小"
      exit 0
      ;;
    *)
      echo "未知参数: $1"
      echo "使用 --help 查看帮助"
      exit 1
      ;;
  esac
done

# 检查 node_modules
if [ ! -d "node_modules" ]; then
  echo "[INFO] 首次运行，正在安装依赖..."
  npm install
fi

# 构建启动命令
CMD="npx tsx src/cli.ts"

if [ -n "$MODEL" ]; then
  export SHARON_MODEL="$MODEL"
fi

export SHARON_API_URL="$API_URL"

echo "[INFO] 启动 Sharon..."
echo "[INFO] API 地址: $API_URL"
[ -n "$MODEL" ] && echo "[INFO] 模型: $MODEL"
echo "[INFO] 按 Ctrl+C 退出"
echo ""

exec $CMD
