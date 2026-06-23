# Sharon 环境作用方式

## 1. 运行环境要求

### Node.js 版本
- **最低版本**: Node.js v22.12+
- 启动时会自动检查版本，如果不符合会提示升级

### 操作系统支持
- Linux
- macOS
- Windows (通过 WSL 或 Git Bash)

## 2. 入口文件结构

### 2.1 主入口文件: `openclaw.mjs`

位置: `/home/mulin/workspace/sharon/openclaw.mjs`

功能:
1. **Node.js 版本检查** - 确保运行环境符合要求
2. **编译缓存启用** - 使用 `module.enableCompileCache()` 提升启动速度
3. **引导加载** - 尝试加载构建后的入口文件

加载顺序:
```
openclaw.mjs
  ├── 检查 Node.js 版本 (>= 22.12)
  ├── 启用编译缓存
  ├── 尝试加载 ./dist/entry.js
  ├── 尝试加载 ./dist/entry.mjs
  └── 如果都失败，提示需要构建
```

### 2.2 实际入口: `dist/entry.js`

由 TypeScript 源码 `src/entry.ts` 编译生成

主要功能:
- 设置进程标题 (`process.title = "openclaw"`)
- 初始化环境变量
- 安装警告过滤器
- 处理 CLI 参数解析
- 启动命令路由

## 3. 运行方式

### 3.1 开发环境运行

```bash
# 进入项目目录
cd /home/mulin/workspace/sharon

# 使用 Node 直接运行
node openclaw.mjs --help
node openclaw.mjs tui
node openclaw.mjs gateway
```

### 3.2 全局命令配置

由于系统上没有全局 `openclaw` 命令，可以通过以下方式配置:

#### 方式 A: Shell 别名 (推荐)
```bash
# 添加到 ~/.bashrc 或 ~/.zshrc
alias openclaw='node /home/mulin/workspace/sharon/openclaw.mjs'

# 重新加载配置
source ~/.bashrc  # 或 source ~/.zshrc
```

#### 方式 B: 创建软链接
```bash
# 创建全局可访问的软链接
sudo ln -s /home/mulin/workspace/sharon/openclaw.mjs /usr/local/bin/openclaw

# 现在可以直接使用
openclaw --help
```

#### 方式 C: npm 全局安装
```bash
# 在项目目录中执行
npm link

# 或全局安装
npm install -g /home/mulin/workspace/sharon
```

### 3.3 容器环境运行

```bash
# 在指定的容器内运行
openclaw --container <name> <command>

# 或通过环境变量指定
OPENCLAW_CONTAINER=<name> openclaw <command>
```

## 4. 环境变量

### 4.1 核心环境变量

| 变量名 | 说明 | 示例 |
|--------|------|------|
| `OPENCLAW_STATE_DIR` | 状态数据目录 | `~/.openclaw` |
| `OPENCLAW_CONFIG_PATH` | 配置文件路径 | `~/.openclaw/config.json` |
| `OPENCLAW_PROFILE` | 配置文件名 | `dev`, `prod` |
| `OPENCLAW_CONTAINER` | 默认容器名称 | `openclaw-dev` |
| `OPENCLAW_GATEWAY_TOKEN` | Gateway 认证令牌 | `token-string` |
| `OPENCLAW_GATEWAY_PASSWORD` | Gateway 密码 | `password` |

### 4.2 开发环境变量

| 变量名 | 说明 | 示例 |
|--------|------|------|
| `OPENCLAW_PROFILE=dev` | 开发模式配置 | 隔离状态到 `~/.openclaw-dev` |
| `OPENCLAW_LOCAL_CHECK` | 跳过本地检查 | `0` 或 `1` |
| `NODE_DISABLE_COMPILE_CACHE` | 禁用编译缓存 | `1` |
| `OPENCLAW_THEME` | TUI 主题 | `light` 或 `dark` |
| `OPENCLAW_SHELL` | Shell 类型 | `tui-local` |

### 4.3 调试环境变量

| 变量名 | 说明 | 示例 |
|--------|------|------|
| `OPENCLAW_LOG_LEVEL` | 日志级别 | `debug`, `trace` |
| `OPENCLAW_DEBUG` | 调试模式 | `1` |
| `NO_COLOR` | 禁用颜色输出 | `1` |
| `FORCE_COLOR` | 强制颜色输出 | `1` |

## 5. 配置文件

### 5.1 配置文件位置

```
~/.openclaw/
├── config.json          # 主配置文件
├── openclaw.json        # 替代配置文件名
├── state/               # 状态数据
│   ├── gateway/         # Gateway 状态
│   ├── channels/        # 频道配置
│   └── agents/          # Agent 配置
└── logs/                # 日志文件
```

### 5.2 开发环境配置

使用 `--dev` 或 `--profile dev` 时:
```
~/.openclaw-dev/
├── config.json
└── ...
```

### 5.3 自定义配置路径

```bash
# 通过环境变量指定
export OPENCLAW_STATE_DIR=/custom/path
export OPENCLAW_CONFIG_PATH=/custom/path/config.json

# 或使用 --profile
openclaw --profile custom <command>
```

## 6. 构建流程

### 6.1 开发构建

```bash
# 安装依赖
pnpm install

# 构建项目
pnpm build

# 构建输出位置: dist/
```

### 6.2 构建产物

```
dist/
├── entry.js              # 主入口
├── cli/                  # CLI 相关代码
├── tui/                  # TUI 相关代码
├── gateway/              # Gateway 相关代码
├── channels/             # 频道相关代码
├── agents/               # Agent 相关代码
└── ...
```

## 7. 命令执行流程

```
用户输入命令
    │
    ▼
openclaw.mjs (入口)
    │
    ▼
dist/entry.js (实际入口)
    │
    ▼
CLI 参数解析 (Commander.js)
    │
    ▼
命令路由
    │
    ├──► tui ──► 启动终端 UI
    │
    ├──► gateway ──► 启动 Gateway 服务
    │
    ├──► agents ──► Agent 管理
    │
    ├──► channels ──► 频道管理
    │
    └──► ...
```

## 8. 多环境支持

### 8.1 Profile 机制

```bash
# 默认环境
openclaw <command>
# 使用: ~/.openclaw/

# 开发环境
openclaw --dev <command>
# 或
openclaw --profile dev <command>
# 使用: ~/.openclaw-dev/

# 自定义环境
openclaw --profile prod <command>
# 使用: ~/.openclaw-prod/
```

### 8.2 环境隔离

每个 Profile 完全隔离:
- 独立的配置目录
- 独立的状态数据
- 独立的日志文件
- 独立的端口配置 (开发环境默认端口偏移)

### 8.3 端口配置

| 环境 | Gateway 端口 | 说明 |
|------|-------------|------|
| 默认 | 18789 | 标准端口 |
| dev | 19001 | 开发环境默认 |
| 自定义 | 可配置 | 通过配置文件 |

## 9. 故障排查

### 9.1 常见问题

**问题**: `missing dist/entry.(m)js (build output)`

解决:
```bash
cd /home/mulin/workspace/sharon
pnpm install
pnpm build
```

**问题**: Node.js 版本不符合

解决:
```bash
# 使用 nvm 安装正确版本
nvm install 22
nvm use 22
nvm alias default 22
```

**问题**: 权限不足

解决:
```bash
# 检查文件权限
ls -la openclaw.mjs

# 添加执行权限
chmod +x openclaw.mjs
```

### 9.2 调试模式

```bash
# 启用详细日志
OPENCLAW_LOG_LEVEL=debug openclaw <command>

# 启用跟踪日志
OPENCLAW_LOG_LEVEL=trace openclaw <command>

# 开发模式 + 调试
OPENCLAW_PROFILE=dev OPENCLAW_LOG_LEVEL=debug openclaw <command>
```

## 10. 最佳实践

### 10.1 开发工作流

```bash
# 1. 进入项目目录
cd /home/mulin/workspace/sharon

# 2. 设置别名 (一次性)
echo "alias openclaw='node /home/mulin/workspace/sharon/openclaw.mjs'" >> ~/.bashrc
source ~/.bashrc

# 3. 开发模式运行
openclaw --dev gateway
openclaw --dev tui
```

### 10.2 生产部署

```bash
# 1. 构建
pnpm build

# 2. 全局安装
npm link

# 3. 配置系统服务
# (根据具体需求配置 systemd 或其他服务管理器)
```

### 10.3 配置管理

```bash
# 查看当前配置
openclaw config get

# 编辑配置
openclaw config

# 验证配置
openclaw doctor
```
