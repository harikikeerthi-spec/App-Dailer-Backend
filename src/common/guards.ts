import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as jwt from 'jsonwebtoken';
import { sha256Hex } from './crypto';
import { CONFIG } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { AuthContext, JwtPayload, UserRole } from './types';

export const ROLES_KEY = 'roles';
export const SCOPES_KEY = 'scopes';

export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES_KEY, roles);
export const Scopes = (...scopes: string[]) => SetMetadata(SCOPES_KEY, scopes);

export function verifyAccessJwt(token: string): JwtPayload {
  try {
    const decoded = jwt.verify(token, CONFIG.jwtSecret, { algorithms: ['HS256'] }) as JwtPayload;
    if (decoded.typ !== 'access' || !decoded.sub || !decoded.companyId || !decoded.sid || !decoded.dev) {
      throw new Error('Malformed token payload');
    }
    return decoded;
  } catch {
    throw new UnauthorizedException('Invalid or expired access token');
  }
}

export async function resolveUserAuth(db: DatabaseService, token: string): Promise<AuthContext> {
  const payload = verifyAccessJwt(token);
  const res = await db.query<{
    session_id: string;
    device_type: 'web' | 'mobile';
    user_role: UserRole;
    user_email: string;
    phone_masked: string;
    user_status: string;
    company_status: string;
    revoked_at: Date | null;
  }>(
    `select s.id as session_id, s.device_type, s.revoked_at,
            u.role as user_role, u.email as user_email, u.phone_masked, u.status as user_status,
            c.status as company_status
     from sessions s
     join users u on u.id = s.user_id
     join companies c on c.id = s.company_id
     where s.id = $1 and s.user_id = $2 and s.company_id = $3`,
    [payload.sid, payload.sub, payload.companyId],
  );
  const row = res.rows[0];
  if (!row || row.revoked_at || row.user_status !== 'active' || row.company_status !== 'active') {
    throw new UnauthorizedException('Session revoked or account inactive');
  }
  return {
    kind: 'user',
    companyId: payload.companyId,
    userId: payload.sub,
    sessionId: row.session_id,
    deviceType: row.device_type,
    role: row.user_role,
    email: row.user_email,
    phoneMasked: row.phone_masked,
    scopes: ['*'],
  };
}

export async function resolveApiKeyAuth(db: DatabaseService, rawKey: string): Promise<AuthContext> {
  const hash = sha256Hex(rawKey);
  const res = await db.query<{
    id: string;
    company_id: string;
    scopes: string[];
    status: string;
    expires_at: Date | null;
    company_status: string;
  }>(
    `select k.id, k.company_id, k.scopes, k.status, k.expires_at, c.status as company_status
     from integration_credentials k
     join companies c on c.id = k.company_id
     where k.key_hash = $1`,
    [hash],
  );
  const row = res.rows[0];
  if (!row || row.status !== 'active' || row.company_status !== 'active') {
    throw new UnauthorizedException('Invalid or revoked API key');
  }
  if (row.expires_at && row.expires_at.getTime() < Date.now()) {
    throw new UnauthorizedException('API key expired');
  }
  // Fire-and-forget usage timestamp update
  db.query('update integration_credentials set last_used_at = now() where id = $1', [row.id]).catch(() => {});
  return {
    kind: 'api_key',
    companyId: row.company_id,
    apiKeyId: row.id,
    scopes: row.scopes,
  };
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header = req.headers?.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing Bearer token');
    }
    const token = header.slice(7).trim();
    req.auth = await resolveUserAuth(this.db, token);
    return true;
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || !required.length) return true;
    const req = context.switchToHttp().getRequest();
    const auth = req.auth as AuthContext | undefined;
    if (!auth || auth.kind !== 'user' || !auth.role || !required.includes(auth.role)) {
      throw new ForbiddenException('Insufficient role permissions');
    }
    return true;
  }
}

@Injectable()
export class ApiKeyOrJwtGuard implements CanActivate {
  constructor(
    private readonly db: DatabaseService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const apiKey = req.headers?.['x-api-key'];
    const authHeader = req.headers?.authorization;

    let auth: AuthContext;
    if (typeof apiKey === 'string' && apiKey.trim()) {
      auth = await resolveApiKeyAuth(this.db, apiKey.trim());
    } else if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      auth = await resolveUserAuth(this.db, authHeader.slice(7).trim());
    } else {
      throw new UnauthorizedException('Provide X-API-Key or Bearer token');
    }

    const requiredScopes = this.reflector.getAllAndOverride<string[]>(SCOPES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (requiredScopes?.length && !auth.scopes.includes('*')) {
      const ok = requiredScopes.every(s => auth.scopes.includes(s));
      if (!ok) throw new ForbiddenException(`Missing required scope(s): ${requiredScopes.join(', ')}`);
    }

    req.auth = auth;
    return true;
  }
}
