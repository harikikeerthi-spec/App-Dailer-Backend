import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { CONFIG } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { DeviceType } from '../common/types';
import { RealtimeBusService } from '../realtime/realtime-bus.service';

export interface ActiveSessionLease {
  sessionId: string;
  companyId: string;
  userId: string;
  deviceType: DeviceType;
  socketId: string;
  lastHeartbeatAt: number;
}

export interface PairStatus {
  webConnected: boolean;
  mobileConnected: boolean;
  ready: boolean;
  webLastSeenAt: string | null;
  mobileLastSeenAt: string | null;
  heartbeatTtlSeconds: number;
}

export type DisconnectExpiredHandler = (
  companyId: string,
  userId: string,
  missing: DeviceType | 'both',
) => Promise<void>;

/**
 * Dual-session lease tracker backed by PostgreSQL heartbeats + fast in-memory index.
 * (Swap the lease map for Redis TTL keys + Socket.IO Redis adapter when scaling to multiple nodes.)
 */
@Injectable()
export class SessionLeaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SessionLeaseService.name);
  private readonly leases = new Map<string, ActiveSessionLease>();
  private readonly graceTimers = new Map<string, NodeJS.Timeout>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private onDisconnectExpired: DisconnectExpiredHandler | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly realtime: RealtimeBusService,
  ) {}

  setDisconnectExpiredHandler(handler: DisconnectExpiredHandler) {
    this.onDisconnectExpired = handler;
  }

  onModuleInit() {
    this.sweepTimer = setInterval(() => {
      this.sweepExpiredHeartbeats().catch(err =>
        this.logger.warn(`Heartbeat sweep error: ${String(err)}`),
      );
    }, 3000);
    this.sweepTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const timer of this.graceTimers.values()) clearTimeout(timer);
    this.graceTimers.clear();
  }

  private userKey(companyId: string, userId: string): string {
    return `${companyId}:${userId}`;
  }

  private cancelGrace(companyId: string, userId: string, device: DeviceType) {
    const key = `${this.userKey(companyId, userId)}:${device}`;
    const existing = this.graceTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.graceTimers.delete(key);
    }
  }

  async registerConnect(
    sessionId: string,
    companyId: string,
    userId: string,
    deviceType: DeviceType,
    socketId: string,
  ): Promise<PairStatus> {
    this.cancelGrace(companyId, userId, deviceType);
    const now = Date.now();
    this.leases.set(socketId, {
      sessionId,
      companyId,
      userId,
      deviceType,
      socketId,
      lastHeartbeatAt: now,
    });

    await this.db.query(
      `update sessions set is_connected = true, last_heartbeat_at = now(), updated_at = now()
       where id = $1`,
      [sessionId],
    );

    const status = this.getPairStatus(companyId, userId);
    this.realtime.emitToUser(companyId, userId, 'session_status', status);
    return status;
  }

  async recordHeartbeat(socketId: string): Promise<PairStatus | null> {
    const lease = this.leases.get(socketId);
    if (!lease) return null;
    lease.lastHeartbeatAt = Date.now();
    this.cancelGrace(lease.companyId, lease.userId, lease.deviceType);

    this.db
      .query('update sessions set is_connected = true, last_heartbeat_at = now() where id = $1', [
        lease.sessionId,
      ])
      .catch(() => {});

    return this.getPairStatus(lease.companyId, lease.userId);
  }

  async registerDisconnect(socketId: string): Promise<void> {
    const lease = this.leases.get(socketId);
    if (!lease) return;
    this.leases.delete(socketId);

    const hasOtherForSession = [...this.leases.values()].some(l => l.sessionId === lease.sessionId);
    if (!hasOtherForSession) {
      await this.db.query(
        'update sessions set is_connected = false, updated_at = now() where id = $1',
        [lease.sessionId],
      );
    }

    const status = this.getPairStatus(lease.companyId, lease.userId);
    this.realtime.emitToUser(lease.companyId, lease.userId, 'session_status', status);

    const missingDevice = lease.deviceType;
    const stillHasDevice = missingDevice === 'web' ? status.webConnected : status.mobileConnected;
    if (stillHasDevice) return;

    const graceMs = await this.getCompanyGraceMs(lease.companyId);
    const key = `${this.userKey(lease.companyId, lease.userId)}:${missingDevice}`;
    this.cancelGrace(lease.companyId, lease.userId, missingDevice);

    const timer = setTimeout(async () => {
      this.graceTimers.delete(key);
      const current = this.getPairStatus(lease.companyId, lease.userId);
      if (current.ready) return;
      const missing: DeviceType | 'both' =
        !current.webConnected && !current.mobileConnected
          ? 'both'
          : !current.webConnected
            ? 'web'
            : 'mobile';
      this.realtime.emitToUser(lease.companyId, lease.userId, 'session_status', current);
      if (this.onDisconnectExpired) {
        await this.onDisconnectExpired(lease.companyId, lease.userId, missing);
      }
    }, graceMs);
    timer.unref?.();
    this.graceTimers.set(key, timer);
  }

  private async getCompanyGraceMs(companyId: string): Promise<number> {
    try {
      const res = await this.db.query<{ disconnect_grace_seconds: number }>(
        'select disconnect_grace_seconds from companies where id = $1',
        [companyId],
      );
      const sec = res.rows[0]?.disconnect_grace_seconds ?? CONFIG.disconnectGraceSeconds;
      return Math.max(3, sec) * 1000;
    } catch {
      return CONFIG.disconnectGraceSeconds * 1000;
    }
  }

  getPairStatus(companyId: string, userId: string): PairStatus {
    const ttlMs = CONFIG.heartbeatTtlSeconds * 1000;
    const now = Date.now();
    let webLast = 0;
    let mobileLast = 0;

    for (const lease of this.leases.values()) {
      if (lease.companyId !== companyId || lease.userId !== userId) continue;
      if (now - lease.lastHeartbeatAt > ttlMs) continue;
      if (lease.deviceType === 'web' && lease.lastHeartbeatAt > webLast) webLast = lease.lastHeartbeatAt;
      if (lease.deviceType === 'mobile' && lease.lastHeartbeatAt > mobileLast) mobileLast = lease.lastHeartbeatAt;
    }

    return {
      webConnected: webLast > 0,
      mobileConnected: mobileLast > 0,
      ready: webLast > 0 && mobileLast > 0,
      webLastSeenAt: webLast > 0 ? new Date(webLast).toISOString() : null,
      mobileLastSeenAt: mobileLast > 0 ? new Date(mobileLast).toISOString() : null,
      heartbeatTtlSeconds: CONFIG.heartbeatTtlSeconds,
    };
  }

  isPairReady(companyId: string, userId: string): boolean {
    return this.getPairStatus(companyId, userId).ready;
  }

  private async sweepExpiredHeartbeats(): Promise<void> {
    const ttlMs = CONFIG.heartbeatTtlSeconds * 1000;
    const now = Date.now();
    const expiredUsers = new Map<string, { companyId: string; userId: string }>();

    for (const [socketId, lease] of this.leases.entries()) {
      if (now - lease.lastHeartbeatAt > ttlMs) {
        this.leases.delete(socketId);
        expiredUsers.set(this.userKey(lease.companyId, lease.userId), {
          companyId: lease.companyId,
          userId: lease.userId,
        });
        await this.db.query(
          'update sessions set is_connected = false, updated_at = now() where id = $1',
          [lease.sessionId],
        );
      }
    }

    for (const { companyId, userId } of expiredUsers.values()) {
      const status = this.getPairStatus(companyId, userId);
      this.realtime.emitToUser(companyId, userId, 'session_status', status);
      if (!status.ready && this.onDisconnectExpired) {
        const missing: DeviceType | 'both' =
          !status.webConnected && !status.mobileConnected
            ? 'both'
            : !status.webConnected
              ? 'web'
              : 'mobile';
        await this.onDisconnectExpired(companyId, userId, missing);
      }
    }
  }
}
