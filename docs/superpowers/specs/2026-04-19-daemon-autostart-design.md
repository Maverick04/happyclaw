# HappyClaw 未登录系统自动启动设计

日期：2026-04-19

## 背景

当前 `happyclaw` 需要在本机常驻，才能通过 IM 渠道接入。用户希望在 macOS 开机后，即使尚未登录桌面，也能自动后台启动服务，避免手工登录后再启动。

该能力不是单纯的“把现有命令挂到自启动”：

- 当前生产入口是 `make start`，它会做在线 SDK 检查、依赖安装、按需编译和镜像准备，不适合直接作为守护进程入口。
- 代码中多处依赖 `process.cwd()`、`process.env.HOME` 和 `os.homedir()` 解析数据目录、Claude 配置目录、agent definitions 和宿主机 `.claude` 资源。
- admin 主工作区默认是宿主机模式，member 主工作区默认是容器模式；未登录阶段不能假设 Docker Desktop/OrbStack 一定可用。

## 目标

- macOS 开机后，未登录系统时也能自动启动 HappyClaw。
- 业务进程必须以指定普通用户身份运行，不以 `root` 身份执行 Node 进程。
- admin 主工作区、Web/API、已保存的 IM 配置应在后台自动恢复。
- 网络晚于系统启动恢复时，HappyClaw 应能最终恢复 IM 接入能力。
- 进程异常退出后应自动拉起。

## 非目标

- 第一阶段不保证 member/container 工作区在未登录阶段一定可用。
- 第一阶段不解决 Docker Desktop/OrbStack 的登录态依赖。
- 第一阶段不改变现有 admin host-mode / member container-mode 的产品语义。

## 现状证据

### 启动与运行入口

- `Makefile` 中的 `start` 是当前生产入口，会检查端口、安装依赖、构建前端/后端/agent-runner，并在启动前执行 `ensure-latest-sdk`。
- `ensure-latest-sdk` 会访问 npm 查询新版本，不适合放入无人值守守护路径。

### 目录与用户上下文依赖

- `src/config.ts` 通过 `process.cwd()` 计算 `DATA_DIR`、`GROUPS_DIR` 等路径，守护进程若未固定工作目录，数据路径会跑偏。
- `src/runtime-config.ts` 读取本地 Claude OAuth 凭据时依赖 `process.env.HOME`，缺省会回退到 `/root`。
- `src/container-runner.ts` 和 `src/routes/agent-definitions.ts` 通过 `os.homedir()` 访问 `~/.claude`、`~/.claude.json`、`~/.claude/agents`。

### IM 启动与恢复

- `src/index.ts` 启动时会读取所有激活用户的 IM 配置并尝试连接。
- 当前 IM 连接池只有在 `channel.connect()` 返回成功时才会记录连接。
- 现有通道在“运行期掉线”上具备一定自愈能力，例如：
  - Feishu WebSocket 健康检查与重连
  - Telegram polling 崩溃后重启
  - QQ WebSocket 退避重连
  - WeChat long-poll 退避重试
- 但“服务启动时首轮连接失败”的补偿机制仍不完整，存在进程已启动但 IM 未恢复的窗口。

### 容器模式约束

- README 明确：admin 主工作区默认宿主机模式，member 主工作区默认容器模式。
- `src/index.ts` 的 `ensureDockerRunning()` 只会记录 Docker 不可用的告警，并不会阻止服务启动。

## 设计决策

### 1. 使用 LaunchDaemon，而不是 LaunchAgent

采用系统级 `LaunchDaemon`，以满足“未登录系统也启动”的要求。`LaunchAgent` 依赖用户登录 session，不满足需求。

### 2. LaunchDaemon 不以 root 执行业务进程

虽然 `LaunchDaemon` 由系统域托管，但实际 Node 进程必须通过 `UserName` 指向目标普通用户，并显式注入：

- `HOME`
- `USER`
- `LOGNAME`
- `PATH`
- `TZ`

这样现有 `~/.claude`、`~/.claude.json`、agent definitions、skills 等宿主机资源仍指向用户真实 home，而不是 `/var/root`。

### 3. 拆分“部署入口”和“运行入口”

新增两个稳定入口：

- `make service-prepare`
  - 只用于人工部署/升级
  - 安装依赖
  - 构建后端、前端、agent-runner
  - 准备容器镜像
- `make service-run`
  - 只运行已构建产物
  - 不做在线 SDK 检查
  - 不做依赖安装
  - 不做临时编译

守护进程只允许调用 `service-run`。

### 4. 用 wrapper 脚本收敛守护环境

新增 `scripts/service/run-happyclaw-daemon.sh`，职责：

- 设置固定环境变量
- `cd` 到仓库根目录
- 确保日志目录存在
- 将 stdout/stderr 落到 `data/logs/`
- `exec` 到 `make service-run`

该脚本是 LaunchDaemon 的唯一 `ProgramArguments` 入口，避免把环境拼接逻辑散落在 plist 内。

### 5. 新增 IM Bootstrap Manager

将当前 `src/index.ts` 内的一次性 IM 启动逻辑抽为独立模块，例如 `src/im-bootstrap.ts`，统一负责：

- 启动时枚举所有已启用 IM 配置
- 并发发起首轮连接
- 对首轮失败的连接做指数退避重试
- 为每个通道记录最近成功时间、最近错误、重试次数和当前状态
- 在网络恢复后完成自动补连

已有通道内部的运行期重连能力保留；bootstrap manager 补足“首轮失败”的外层恢复。

### 6. 拆分 liveness 与 readiness

保留现有 `/api/health` 作为 liveness，只表示“进程和基础依赖还活着”。

新增 `/api/ready`，表示“服务是否真的达到可接入状态”，至少包含：

- database ready
- queue ready
- web server ready
- IM bootstrap summary
- docker availability
- degrade reasons

这样运维层能区分：

- 进程存活但 IM 未就绪
- IM 已全部恢复
- Docker 不可用但 admin host-mode 仍可用

### 7. 明确未登录阶段的降级语义

第一阶段承诺：

- admin 主工作区可用
- Web/API 常驻
- 已保存 IM 通道可自动恢复

第一阶段不承诺：

- member/container 工作区在未登录阶段一定可执行

如果 Docker 运行时未在系统启动阶段可用，`/api/ready` 应标记为“部分就绪”或“降级可用”，而不是误报完全正常。

## 方案结构

### 守护层

- `/Library/LaunchDaemons/com.happyclaw.daemon.plist`
- `scripts/service/run-happyclaw-daemon.sh`

### 服务运行层

- `Makefile` 中的 `service-prepare`
- `Makefile` 中的 `service-run`
- `service-status` / `service-logs` / `service-restart-daemon`

### 应用恢复层

- `src/im-bootstrap.ts`
- `src/index.ts` 中接入 bootstrap manager
- `src/routes/monitor.ts` 中扩展 readiness API

## 运维命令设计

- `make service-install-daemon`
  - 安装 plist 到 `/Library/LaunchDaemons/`
  - 执行 `launchctl bootstrap system`
- `make service-uninstall-daemon`
  - 执行 `launchctl bootout system`
  - 删除 plist
- `make service-restart-daemon`
  - `launchctl kickstart -k system/...`
- `make service-status`
  - 汇总 `launchctl print`
  - 端口监听
  - `/api/health`
  - `/api/ready`
  - 最近日志摘要
- `make service-logs`
  - tail `data/logs/happyclaw-service.log`

## 风险与防护

### 风险 1：守护进程以 root 执行

影响：

- `~/.claude` 路径切到 `/var/root`
- 宿主机模式权限被放大
- admin 行为语义改变

防护：

- plist 固定 `UserName`
- wrapper 启动时自检 `id -un`
- 发现当前用户不符时直接失败并写日志

### 风险 2：工作目录错误导致数据目录漂移

影响：

- `data/`、`config/`、mount allowlist、会话目录全部跑偏

防护：

- plist 固定 `WorkingDirectory`
- wrapper 中再次 `cd` 并校验仓库根关键文件存在

### 风险 3：后台运行路径触发在线更新或编译

影响：

- 无人值守时卡住
- 启动时间不可预测
- 网络波动导致 daemon 循环拉起

防护：

- `service-run` 禁止调用 `ensure-latest-sdk`
- `service-run` 禁止隐式安装依赖和编译

### 风险 4：进程活着但 IM 未连上

影响：

- IM 侧表现为“机器人失联”，但系统域看起来正常

防护：

- bootstrap manager 持续重试
- `/api/ready` 输出 IM 维度状态

### 风险 5：未登录阶段 Docker 不可用

影响：

- member/container 工作区不可执行

防护：

- 第一阶段只承诺 admin host-mode
- readiness 明确暴露降级原因

## 验收标准

1. 机器重启后，在未登录系统前，HappyClaw 进程已由 LaunchDaemon 拉起。
2. 登录后无需手工操作，Web/API 可访问。
3. 若开机时网络未就绪，联网后 IM 通道最终可自动恢复。
4. 若 HappyClaw 主进程异常退出，LaunchDaemon 能自动拉起。
5. `service-status` 能区分：
   - 进程未运行
   - 进程运行但 IM 未就绪
   - 进程运行且服务就绪
6. 若 Docker 不可用，系统仍能提供 admin 主工作区能力，并在 readiness 中明确显示容器能力降级。

## 实施入口

本设计对应的实施计划见：

- `docs/superpowers/plans/2026-04-19-daemon-autostart-plan.md`
