import { logger } from './logger.js';

export type ImBootstrapChannel =
  | 'feishu'
  | 'telegram'
  | 'qq'
  | 'wechat'
  | 'dingtalk'
  | 'discord';

export type ImBootstrapSource = 'user_config' | 'global_admin_fallback';
export type ImBootstrapStatus = 'pending' | 'connected' | 'retrying';

export interface ImBootstrapTarget {
  userId: string;
  channel: ImBootstrapChannel;
  source: ImBootstrapSource;
}

export interface ImBootstrapChannelState {
  userId: string;
  channel: ImBootstrapChannel;
  source: ImBootstrapSource;
  status: ImBootstrapStatus;
  retryCount: number;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  nextRetryAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface ImBootstrapSnapshot {
  startedAt: string | null;
  status: 'idle' | 'running' | 'ready' | 'degraded';
  activeChannels: number;
  connectedChannels: number;
  pendingChannels: number;
  retryingChannels: number;
  failedChannels: number;
  channels: ImBootstrapChannelState[];
}

interface ImBootstrapHooks {
  connect: (userId: string, channel: ImBootstrapChannel) => Promise<boolean>;
  isConnected: (userId: string, channel: ImBootstrapChannel) => boolean;
  onAttemptComplete?: (
    userId: string,
    channel: ImBootstrapChannel,
    connected: boolean,
  ) => void;
}

interface ImBootstrapManagerOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  watchdogIntervalMs?: number;
}

const DEFAULT_BASE_DELAY_MS = 5_000;
const DEFAULT_MAX_DELAY_MS = 60_000;
const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000;

class ImBootstrapManager {
  private hooks: ImBootstrapHooks | null = null;
  private readonly targets = new Map<string, ImBootstrapChannelState>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private watchdogTimer: NodeJS.Timeout | null = null;
  private startedAtMs: number | null = null;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly watchdogIntervalMs: number;

  constructor(options?: ImBootstrapManagerOptions) {
    this.baseDelayMs = options?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.watchdogIntervalMs =
      options?.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
  }

  configure(hooks: ImBootstrapHooks): void {
    this.hooks = hooks;
  }

  stop(): void {
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  setTargets(targets: ImBootstrapTarget[]): void {
    const nextKeys = new Set<string>();
    for (const target of targets) {
      const key = this.keyOf(target.userId, target.channel);
      nextKeys.add(key);
      const existing = this.targets.get(key);
      const now = new Date().toISOString();
      if (existing) {
        existing.source = target.source;
        existing.updatedAt = now;
      } else {
        this.targets.set(key, {
          userId: target.userId,
          channel: target.channel,
          source: target.source,
          status: 'pending',
          retryCount: 0,
          lastAttemptAt: null,
          lastSuccessAt: null,
          nextRetryAt: null,
          lastError: null,
          updatedAt: now,
        });
      }
    }

    for (const key of Array.from(this.targets.keys())) {
      if (nextKeys.has(key)) continue;
      this.clearRetryTimer(key);
      this.targets.delete(key);
    }
  }

  hasTarget(userId: string, channel: ImBootstrapChannel): boolean {
    return this.targets.has(this.keyOf(userId, channel));
  }

  async start(): Promise<void> {
    if (!this.hooks) return;
    if (this.startedAtMs === null) this.startedAtMs = Date.now();
    this.ensureWatchdog();
    const tasks = Array.from(this.targets.values()).map((state) =>
      this.runNow(state.userId, state.channel, 'startup'),
    );
    await Promise.all(tasks);
  }

  async runNow(
    userId: string,
    channel: ImBootstrapChannel,
    reason = 'manual',
  ): Promise<boolean> {
    const hooks = this.hooks;
    if (!hooks) return false;
    const state = this.targets.get(this.keyOf(userId, channel));
    if (!state) return false;

    this.clearRetryTimer(this.keyOf(userId, channel));

    if (hooks.isConnected(userId, channel)) {
      this.markConnected(state);
      return true;
    }

    state.lastAttemptAt = new Date().toISOString();
    state.updatedAt = state.lastAttemptAt;

    try {
      const connected = await hooks.connect(userId, channel);
      const isConnected = connected || hooks.isConnected(userId, channel);
      if (isConnected) {
        this.markConnected(state);
      } else {
        this.scheduleRetry(state, `${reason}: channel not connected`);
      }
      hooks.onAttemptComplete?.(userId, channel, isConnected);
      return isConnected;
    } catch (err) {
      this.scheduleRetry(state, this.stringifyError(err));
      hooks.onAttemptComplete?.(userId, channel, false);
      return false;
    }
  }

  getSnapshot(): ImBootstrapSnapshot {
    const channels = Array.from(this.targets.values())
      .map((state) => ({ ...state }))
      .sort((a, b) =>
        a.userId === b.userId
          ? a.channel.localeCompare(b.channel)
          : a.userId.localeCompare(b.userId),
      );

    const activeChannels = channels.length;
    const connectedChannels = channels.filter(
      (state) => state.status === 'connected',
    ).length;
    const pendingChannels = channels.filter(
      (state) => state.status === 'pending',
    ).length;
    const retryingChannels = channels.filter(
      (state) => state.status === 'retrying',
    ).length;

    let status: ImBootstrapSnapshot['status'] = 'idle';
    if (activeChannels === 0) {
      status = 'idle';
    } else if (connectedChannels === activeChannels) {
      status = 'ready';
    } else if (pendingChannels > 0) {
      status = 'running';
    } else {
      status = 'degraded';
    }

    return {
      startedAt: this.startedAtMs
        ? new Date(this.startedAtMs).toISOString()
        : null,
      status,
      activeChannels,
      connectedChannels,
      pendingChannels,
      retryingChannels,
      failedChannels: 0,
      channels,
    };
  }

  private ensureWatchdog(): void {
    if (this.watchdogTimer || !this.hooks) return;
    this.watchdogTimer = setInterval(() => {
      if (!this.hooks) return;
      for (const state of this.targets.values()) {
        if (this.retryTimers.has(this.keyOf(state.userId, state.channel))) {
          continue;
        }
        if (this.hooks.isConnected(state.userId, state.channel)) {
          if (state.status !== 'connected') this.markConnected(state);
          continue;
        }
        void this.runNow(state.userId, state.channel, 'watchdog');
      }
    }, this.watchdogIntervalMs);
    this.watchdogTimer.unref?.();
  }

  private markConnected(state: ImBootstrapChannelState): void {
    const now = new Date().toISOString();
    state.status = 'connected';
    state.retryCount = 0;
    state.lastSuccessAt = now;
    state.lastError = null;
    state.nextRetryAt = null;
    state.updatedAt = now;
    this.clearRetryTimer(this.keyOf(state.userId, state.channel));
  }

  private scheduleRetry(
    state: ImBootstrapChannelState,
    errorMessage: string,
  ): void {
    const key = this.keyOf(state.userId, state.channel);
    state.status = 'retrying';
    state.retryCount += 1;
    state.lastError = errorMessage;
    const delay = Math.min(
      this.baseDelayMs * Math.pow(2, Math.max(0, state.retryCount - 1)),
      this.maxDelayMs,
    );
    const nextRetryAt = new Date(Date.now() + delay).toISOString();
    state.nextRetryAt = nextRetryAt;
    state.updatedAt = new Date().toISOString();

    this.clearRetryTimer(key);
    const timer = setTimeout(() => {
      this.retryTimers.delete(key);
      void this.runNow(state.userId, state.channel, 'retry');
    }, delay);
    timer.unref?.();
    this.retryTimers.set(key, timer);

    logger.warn(
      {
        userId: state.userId,
        channel: state.channel,
        retryCount: state.retryCount,
        nextRetryAt,
        error: errorMessage,
      },
      'IM bootstrap retry scheduled',
    );
  }

  private clearRetryTimer(key: string): void {
    const timer = this.retryTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(key);
    }
  }

  private keyOf(userId: string, channel: ImBootstrapChannel): string {
    return `${userId}:${channel}`;
  }

  private stringifyError(err: unknown): string {
    if (err instanceof Error && err.message) return err.message;
    return String(err);
  }
}

export const imBootstrapManager = new ImBootstrapManager();
