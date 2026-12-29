import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { CallingEngineService } from '../calling/calling-engine.service';
import { resolveUserAuth } from '../common/guards';
import { AuthContext } from '../common/types';
import { CONFIG } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { SessionLeaseService } from '../sessions/session-lease.service';
import { deviceRoom, RealtimeBusService, userRoom } from './realtime-bus.service';

const socketCorsOrigin =
  CONFIG.corsOrigin === '*'
    ? true
    : CONFIG.corsOrigin
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

@WebSocketGateway({
  cors: { origin: socketCorsOrigin, credentials: true },
  pingInterval: 5000,
  pingTimeout: 10000,
})
export class SessionsGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(SessionsGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly db: DatabaseService,
    private readonly leases: SessionLeaseService,
    private readonly realtime: RealtimeBusService,
    private readonly engine: CallingEngineService,
  ) {}

  afterInit(server: Server) {
    this.realtime.attach(server);
  }

  async handleConnection(@ConnectedSocket() socket: Socket) {
    try {
      const queryToken = socket.handshake.query?.token;
      const token =
        typeof socket.handshake.auth?.token === 'string' && socket.handshake.auth.token.trim()
          ? socket.handshake.auth.token.trim()
          : typeof socket.handshake.headers.authorization === 'string' &&
              socket.handshake.headers.authorization.trim()
            ? socket.handshake.headers.authorization.replace(/^Bearer\s+/i, '').trim()
            : typeof queryToken === 'string' && queryToken.trim()
              ? queryToken.trim()
              : Array.isArray(queryToken) && typeof queryToken[0] === 'string'
                ? queryToken[0].trim()
                : '';
      if (!token) {
        this.logger.warn(`Rejected WebSocket ${socket.id}: missing token`);
        socket.emit('auth_error', { message: 'Missing auth token' });
        socket.disconnect(true);
        return;
      }

      // Security: deviceType is strictly resolved from the server-issued session in DB,
      // never trusted from client handshake fields.
      const auth = await resolveUserAuth(this.db, token);
      if (!auth.userId || !auth.sessionId || !auth.deviceType) {
        this.logger.warn(`Rejected WebSocket ${socket.id}: incomplete session context`);
        socket.emit('auth_error', { message: 'Incomplete session context' });
        socket.disconnect(true);
        return;
      }

      socket.data.auth = auth;
      socket.join(userRoom(auth.companyId, auth.userId));
      socket.join(deviceRoom(auth.companyId, auth.userId, auth.deviceType));

      const status = await this.leases.registerConnect(
        auth.sessionId,
        auth.companyId,
        auth.userId,
        auth.deviceType,
        socket.id,
      );
      socket.emit('connected', {
        sessionId: auth.sessionId,
        deviceType: auth.deviceType,
        provider: this.engine.getProviderName(),
        sessions: status,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Rejected WebSocket ${socket.id}: ${msg}`);
      socket.emit('auth_error', { message: msg });
      socket.disconnect(true);
    }
  }

  async handleDisconnect(@ConnectedSocket() socket: Socket) {
    await this.leases.registerDisconnect(socket.id);
  }

  @SubscribeMessage('heartbeat')
  async handleHeartbeat(@ConnectedSocket() socket: Socket) {
    const status = await this.leases.recordHeartbeat(socket.id);
    if (status) {
      socket.emit('heartbeat_ack', { at: new Date().toISOString(), sessions: status });
    }
  }

  @SubscribeMessage('call_ended')
  async handleCallEnded(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: { attemptId?: string; contactId?: string; outcome: string; durationSeconds?: number },
  ) {
    const auth = socket.data.auth as AuthContext | undefined;
    if (!auth) return { ok: false, error: 'Unauthorized' };
    try {
      return await this.engine.handleMockCallEnded(
        auth,
        body?.attemptId,
        body?.contactId,
        body?.outcome,
        body?.durationSeconds,
      );
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
