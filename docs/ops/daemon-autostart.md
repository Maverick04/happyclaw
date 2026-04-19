# HappyClaw LaunchDaemon 运维说明

## 准备构建产物

首次安装或代码升级后，先在仓库根目录执行：

```bash
make service-prepare
```

这一步会安装依赖、构建后端/前端/agent-runner，并准备容器镜像。守护进程不会自动做这些动作。

## 安装 LaunchDaemon

```bash
sudo make service-install-daemon
```

安装脚本会：

- 生成 `/Library/LaunchDaemons/com.happyclaw.daemon.plist`
- 安装 root 管理的 wrapper 到 `/Library/Application Support/HappyClaw/run-happyclaw-daemon.sh`
- 由 `/bin/sh` 显式执行这个 wrapper，避免 `launchd` 直接 exec 脚本时的权限问题
- 以当前仓库归属用户作为 `UserName`
- 固定 `WorkingDirectory`
- 注入 `HOME/USER/LOGNAME/PATH/TZ`
- 开启 `RunAtLoad` 与 `KeepAlive`

## 查看状态

```bash
make service-status
```

这个命令会输出：

- `launchctl print system/com.happyclaw.daemon`
- `/api/health`
- `/api/ready`
- 最近日志摘要

## 查看日志

```bash
make service-logs
```

日志文件位于：

- `data/logs/happyclaw-daemon.out.log`
- `data/logs/happyclaw-daemon.err.log`

## 重启守护进程

```bash
sudo make service-restart-daemon
```

## 卸载

```bash
sudo make service-uninstall-daemon
```

## 升级流程

```bash
git pull
make service-prepare
sudo make service-restart-daemon
```

## 常见问题

### 1. 进程活着但 IM 不可用

先看：

```bash
make service-status
```

重点关注 `/api/ready` 中的 `imBootstrap` 和 `reasons`。

### 2. 登录前 member/container 工作区不可用

这是第一阶段的已知降级场景。未登录阶段不保证 Docker Desktop/OrbStack 已经可用，admin host-mode 仍应可用。

### 3. daemon 以错误用户运行

安装脚本默认使用仓库所有者或 `SUDO_USER` 作为 `UserName`。如需覆盖，可在安装前设置：

```bash
sudo HAPPYCLAW_TARGET_USER=your_user HAPPYCLAW_TARGET_HOME=/Users/your_user make service-install-daemon
```

### 4. launchd 报 Permission denied

`LaunchDaemon` 不能直接执行放在用户可写目录里的脚本。安装脚本会把实际执行入口放到 `/Library/Application Support/HappyClaw/` 下的 root-owned wrapper；如果你手工改过 plist，把 `ProgramArguments` 指回仓库里的脚本，会再次触发这个问题。
