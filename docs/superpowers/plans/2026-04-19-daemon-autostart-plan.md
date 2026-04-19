# HappyClaw 未登录系统自动启动实施计划

日期：2026-04-19

## Phase 0: 事实基线与约束确认

### 目标

在开始代码修改前，固化本次实现必须遵守的事实边界，避免实现过程中把“部署路径”和“运行路径”重新混在一起。

### 已确认事实

- 当前生产入口为 `Makefile:start`，包含依赖安装、构建和 SDK 在线检查，不适合守护进程直接使用。
- 数据目录基于 `process.cwd()` 计算，必须固定工作目录。
- 本地 Claude 凭据和宿主机 `.claude` 资源依赖 `HOME` / `os.homedir()`。
- IM 启动时是集中连接，运行期部分通道能自愈，但首轮失败的外层补偿不足。
- Docker 不可用时，服务仍可启动，只是 container-mode 能力降级。

### 允许复用的现有能力

- `make build`、`make install`、`_ensure-docker-image`
- 现有 `/api/health`
- 现有 IM channel 内部重连机制
- 现有 `ensureDockerRunning()` 的降级思路

### 反模式

- 不要让 daemon 调用 `make start`
- 不要以 root 执行业务进程
- 不要把路径依赖隐藏在 plist 默认环境里
- 不要用 `/api/health` 冒充 readiness

## Phase 1: 稳定运行入口重构

### 目标

将“准备部署”和“实际运行”拆分。

### 实现任务

1. 在 `Makefile` 新增 `service-prepare`
   - 复用 `install`
   - 复用构建逻辑
   - 复用镜像准备逻辑
   - 不启动服务
2. 在 `Makefile` 新增 `service-run`
   - 只启动已构建产物
   - Node 路径固定使用 `node dist/index.js` 或 Bun 对应稳定入口
   - 不触发 `ensure-latest-sdk`
   - 不触发隐式安装和编译
3. 在 `Makefile` 新增 `service-status`、`service-logs`

### 验证

- `make service-prepare` 可在人工执行时完成所有准备动作
- `make service-run` 在依赖和构建已存在时可直接拉起服务
- `make service-run` 不访问 npm，不触发构建日志

### 反模式保护

- 不要复用 `make start` 的前置逻辑
- 不要在 `service-run` 中调用 `npm view`

## Phase 2: LaunchDaemon 接入

### 目标

让系统在未登录状态下也能拉起 HappyClaw。

### 实现任务

1. 新增 `scripts/service/run-happyclaw-daemon.sh`
   - 设置 `HOME=/Users/bytedance`
   - 设置 `USER/LOGNAME=bytedance`
   - 设置稳定 `PATH`
   - 设置 `TZ=Asia/Shanghai`
   - `cd /Users/bytedance/learn_cc/happyclaw`
   - 确保 `data/logs/` 存在
   - exec `make service-run`
2. 新增 `ops/launchd/com.happyclaw.daemon.plist`
   - `Label`
   - `ProgramArguments`
   - `RunAtLoad=true`
   - `KeepAlive=true`
   - `UserName=bytedance`
   - `WorkingDirectory=/Users/bytedance/learn_cc/happyclaw`
   - `StandardOutPath` / `StandardErrorPath`
3. 新增安装与卸载脚本
   - 安装到 `/Library/LaunchDaemons/`
   - `launchctl bootstrap system`
   - `launchctl bootout system`
4. Makefile 增加
   - `service-install-daemon`
   - `service-uninstall-daemon`
   - `service-restart-daemon`

### 验证

- plist 可通过 `plutil -lint` 校验
- 重启后不登录系统，daemon 仍被系统域拉起
- 手动 `kill` 主进程后会自动拉起

### 反模式保护

- 不要在 plist 中省略 `WorkingDirectory`
- 不要在 plist 中省略 `UserName`
- 不要依赖用户登录 shell profile 提供 PATH

## Phase 3: IM Bootstrap Manager

### 目标

补齐“服务启动时网络未就绪或 IM 首轮连接失败”的恢复能力。

### 实现任务

1. 新增 `src/im-bootstrap.ts`
   - 定义 bootstrap state
   - 定义每个通道的 retry/backoff 策略
   - 记录最近成功时间、最近错误、当前状态
2. 将 `src/index.ts` 中现有启动期 IM 连接逻辑封装成可重入函数
3. 首轮连接失败后进入指数退避重试
4. 提供查询接口给 monitor 路由

### 验证

- 启动时断网，服务先起来
- 网络恢复后，无需重启进程，IM 最终连上
- 已连接通道不重复创建连接

### 反模式保护

- 不要复制各通道内部的 reconnect 逻辑
- 不要把 bootstrap 状态只写日志、不暴露给 readiness

## Phase 4: Readiness 与运维可观测性

### 目标

让系统能准确表达“活着”和“可接入”的差异。

### 实现任务

1. 在 `src/routes/monitor.ts` 新增 `/api/ready`
2. readiness 至少包含
   - `database`
   - `queue`
   - `uptime`
   - `imBootstrap`
   - `docker`
   - `degraded`
   - `reasons`
3. `service-status` 汇总
   - `launchctl print`
   - 端口监听
   - `/api/health`
   - `/api/ready`
   - 最近日志摘要

### 验证

- IM 未连上时 `/api/health` 可正常但 `/api/ready` 必须失败或降级
- Docker 不可用时 `/api/ready` 能输出明确原因

### 反模式保护

- 不要继续只看端口或 PID 判断服务可用
- 不要把 container-mode 降级误报成完全 ready

## Phase 5: 文档与回归验证

### 目标

让后续运维和升级可重复。

### 实现任务

1. 新增 `docs/ops/daemon-autostart.md`
   - 安装步骤
   - 升级步骤
   - 卸载步骤
   - 常见故障
2. 补充 smoke test 清单
   - 冷启动
   - 未登录启动
   - 登录后访问
   - 断网后联网恢复
   - 手杀进程恢复
   - Docker 缺失降级

### 验证

- 新人按文档可完成安装和排障
- 升级过程中不需要重新设计守护路径

## 完成定义

满足以下条件即视为该项目完成：

1. `LaunchDaemon` 可在系统未登录时拉起服务。
2. 业务进程以指定普通用户身份运行。
3. 守护路径不再依赖 `make start`。
4. IM 在网络后恢复场景下可自动补连。
5. `service-status` 和 `/api/ready` 能准确反映真实可用性。
6. Docker 缺失时系统以“降级可用”而非“完全失败”运行。
