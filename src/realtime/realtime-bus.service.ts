import { Injectable } from '@nestjs/common';
import { Server } from 'socket.io';
import { DeviceType } from '../common/types';

export function userRoom(companyId: string, userId: string): string {
  return `user:${companyId}:${userId}`;
}

export function deviceRoom(companyId: string, userId: string, device: DeviceType): string {
  return `device:${companyId}:${userId}:${device}`;
}

@Injectable()
export class RealtimeBusService {
  private server: Server | null = null;

  attach(server: Server) {
    this.server = server;
  }

  emitToUser(companyId: string, userId: string, event: string, payload: unknown) {
    this.server?.to(userRoom(companyId, userId)).emit(event, payload);
  }

  emitToDevice(companyId: string, userId: string, device: DeviceType, event: string, payload: unknown) {
    this.server?.to(deviceRoom(companyId, userId, device)).emit(event, payload);
  }
}
