import * as crypto from 'crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { AuditService } from '../audit/audit.service';
import {
  generatePairingCode,
  generateRefreshToken,
  hashPassword,
  protectPhone,
} from '../common/crypto';
import { ApiKeyOrJwtGuard, Scopes } from '../common/guards';
import { AuthContext, DeviceType, JwtPayload, UserRole } from '../common/types';
import { CONFIG } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { RealtimeBusService } from '../realtime/realtime-bus.service';

@Controller('pairing')
export class PairingController {
  constructor(
    private readonly db: DatabaseService,
    private readonly realtime: RealtimeBusService,
    private readonly audit: AuditService,
  ) {}

  private signAccessToken(payload: Omit<JwtPayload, 'typ'>): string {
    return jwt.sign({ ...payload, typ: 'access' }, CONFIG.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: CONFIG.jwtAccessTtl as jwt.SignOptions['expiresIn'],
    });
  }

  private async issueSession(
    companyId: string,
    userId: string,
    email: string,
    role: UserRole,
    deviceType: DeviceType,
    deviceLabel?: string,
  ) {
    const refresh = generateRefreshToken();
    const res = await this.db.query<{ id: string }>(
      `insert into sessions (company_id, user_id, device_type, device_label, refresh_token_hash)
       values ($1, $2, $3, $4, $5) returning id`,
      [companyId, userId, deviceType, deviceLabel ?? null, refresh.hash],
    );
    const sessionId = res.rows[0].id;
    const accessToken = this.signAccessToken({
      sub: userId,
      companyId,
      sid: sessionId,
      dev: deviceType,
      role,
      email,
    });
    return { accessToken, refreshToken: refresh.raw, sessionId, deviceType };
  }

  /**
   * Called by ANY partner website's backend (using `X-API-Key` with scope `sessions:pair`)
   * OR by an already-authenticated web session JWT.
   *
   * Returns a short-lived 6-digit pairing code (and QR payload) that the agent enters/scans
   * in our Flutter mobile app to link the mobile app to that website.
   * When called with `X-API-Key`, also provisions/reuses the agent user and mints a
   * browser-safe `webAccessToken` so the secret API key never reaches the browser.
   */
  @Post('create')
  @UseGuards(ApiKeyOrJwtGuard)
  @Scopes('sessions:pair')
  async createPairing(
    @Req() req: { auth: AuthContext },
    @Body()
    body: {
      partnerSite?: string;
      agentEmail?: string;
      agentName?: string;
      agentPhone?: string;
      agentRole?: UserRole;
      expiresInSeconds?: number;
    },
  ) {
    const auth = req.auth;
    const ttlSeconds = Math.min(900, Math.max(60, Number(body.expiresInSeconds) || 300));

    let userId: string;
    let userEmail: string;
    let userName: string;
    let userRole: UserRole;
    let webSessionId: string;
    let webAccessToken: string | undefined;

    if (auth.kind === 'api_key') {
      if (!body.agentPhone?.trim()) {
        throw new BadRequestException(
          'When calling /pairing/create with an API key, agentPhone is required',
        );
      }
      const phone = protectPhone(body.agentPhone);
      if (!phone) throw new BadRequestException('Invalid agentPhone');

      // Validate optional role supplied by the trusted partner backend.
      const allowedRoles: UserRole[] = ['admin', 'manager', 'agent'];
      let requestedRole: UserRole | undefined;
      if (body.agentRole !== undefined) {
        if (!allowedRoles.includes(body.agentRole)) {
          throw new BadRequestException(`agentRole must be one of: ${allowedRoles.join(', ')}`);
        }
        requestedRole = body.agentRole;
      }

      // Support phone-only OTP users when agentEmail is omitted.
      const hasEmail = Boolean(body.agentEmail?.trim());
      const email = hasEmail
        ? body.agentEmail!.trim().toLowerCase()
        : `${phone.e164.replace(/\D/g, '')}@phone.local`;

      const existing = await this.db.query<{
        id: string;
        email: string;
        name: string;
        role: UserRole;
      }>(
        `select id, email, name, role from users
         where company_id = $1 and (lower(email) = $2 or phone_hash = $3)
         order by (lower(email) = $2) desc
         limit 1`,
        [auth.companyId, email, phone.hash],
      );

      if (existing.rows[0]) {
        userId = existing.rows[0].id;
        userEmail = existing.rows[0].email;
        userName = existing.rows[0].name;
        userRole = requestedRole ?? existing.rows[0].role;
        if (requestedRole && requestedRole !== existing.rows[0].role) {
          await this.db.query(
            'update users set role = $2, updated_at = now() where id = $1',
            [userId, requestedRole],
          );
        }
      } else {
        const randomPassword = crypto.randomBytes(24).toString('base64url');
        const created = await this.db.query<{
          id: string;
          email: string;
          name: string;
          role: UserRole;
        }>(
          `insert into users
             (company_id, email, name, phone_encrypted, phone_hash, phone_masked, password_hash, role)
           values ($1, $2, $3, $4, $5, $6, $7, $8)
           returning id, email, name, role`,
          [
            auth.companyId,
            email,
            body.agentName?.trim() || (hasEmail ? email.split('@')[0] : phone.masked),
            phone.encrypted,
            phone.hash,
            phone.masked,
            hashPassword(randomPassword),
            requestedRole ?? 'agent',
          ],
        );
        userId = created.rows[0].id;
        userEmail = created.rows[0].email;
        userName = created.rows[0].name;
        userRole = created.rows[0].role;
      }

      const webTokens = await this.issueSession(
        auth.companyId,
        userId,
        userEmail,
        userRole,
        'web',
        body.partnerSite?.trim() || 'Partner Website',
      );
      webSessionId = webTokens.sessionId;
      webAccessToken = webTokens.accessToken;
    } else {
      userId = auth.userId!;
      userEmail = auth.email!;
      userName = auth.email!;
      userRole = auth.role!;
      webSessionId = auth.sessionId!;
    }

    const companyRes = await this.db.query<{ name: string; slug: string }>(
      'select name, slug from companies where id = $1',
      [auth.companyId],
    );
    const company = companyRes.rows[0];
    const partnerSite = body.partnerSite?.trim() || company.name;

    // Generate unique 6-digit code with retry on rare collision.
    let code = '';
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = generatePairingCode();
      const inserted = await this.db.query(
        `insert into pairing_codes (code, company_id, user_id, web_session_id, partner_site, expires_at)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (code) do nothing
         returning code`,
        [candidate, auth.companyId, userId, webSessionId, partnerSite, expiresAt],
      );
      if (inserted.rowCount) {
        code = candidate;
        break;
      }
    }
    if (!code) throw new ConflictException('Could not generate pairing code, please retry');

    await this.audit.log({
      companyId: auth.companyId,
      actorUserId: auth.userId ?? userId,
      actorType: auth.kind,
      action: 'pairing.created',
      entityType: 'pairing_code',
      entityId: code,
      metadata: { partnerSite, expiresAt: expiresAt.toISOString() },
    });

    return {
      code,
      expiresAt: expiresAt.toISOString(),
      partnerSite,
      qrPayload: JSON.stringify({ v: 1, code, site: partnerSite }),
      webSessionId,
      ...(webAccessToken ? { webAccessToken } : {}),
      agent: { id: userId, email: userEmail, name: userName, role: userRole },
      company,
    };
  }

  /**
   * Called by our Flutter mobile app using the 6-digit code displayed on the partner website.
   * Immediately pairs the mobile app with that website's company + agent session.
   */
  @Post('claim')
  async claimPairing(
    @Body() body: { code: string; deviceLabel?: string },
  ) {
    const code = (body.code || '').trim().replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) {
      throw new BadRequestException('Pairing code must be a 6-digit number');
    }

    const rowRes = await this.db.query<{
      id: string;
      company_id: string;
      user_id: string;
      partner_site: string | null;
      expires_at: Date;
      claimed_at: Date | null;
      email: string;
      name: string;
      role: UserRole;
      phone_masked: string;
      company_name: string;
      company_slug: string;
    }>(
      `select p.id, p.company_id, p.user_id, p.partner_site, p.expires_at, p.claimed_at,
              u.email, u.name, u.role, u.phone_masked,
              c.name as company_name, c.slug as company_slug
       from pairing_codes p
       join users u on u.id = p.user_id
       join companies c on c.id = p.company_id
       where p.code = $1`,
      [code],
    );

    const row = rowRes.rows[0];
    if (!row) throw new NotFoundException('Invalid pairing code');
    if (row.claimed_at) throw new ConflictException('Pairing code has already been used');
    if (row.expires_at.getTime() < Date.now()) throw new ConflictException('Pairing code expired');

    const mobileTokens = await this.issueSession(
      row.company_id,
      row.user_id,
      row.email,
      row.role,
      'mobile',
      body.deviceLabel || 'Flutter Mobile App',
    );

    const claim = await this.db.query(
      `update pairing_codes
       set claimed_at = now(), claimed_session_id = $2
       where id = $1 and claimed_at is null`,
      [row.id, mobileTokens.sessionId],
    );
    if (!claim.rowCount) throw new ConflictException('Pairing code has already been used');

    // Notify the partner website immediately via Socket.IO.
    this.realtime.emitToDevice(row.company_id, row.user_id, 'web', 'paired', {
      code,
      mobileSessionId: mobileTokens.sessionId,
      deviceLabel: body.deviceLabel || 'Flutter Mobile App',
      partnerSite: row.partner_site || row.company_name,
      at: new Date().toISOString(),
    });

    await this.audit.log({
      companyId: row.company_id,
      actorUserId: row.user_id,
      actorType: 'user',
      action: 'pairing.claimed',
      entityType: 'pairing_code',
      entityId: code,
      metadata: { mobileSessionId: mobileTokens.sessionId, partnerSite: row.partner_site },
    });

    return {
      partnerSite: row.partner_site || row.company_name,
      user: {
        id: row.user_id,
        email: row.email,
        name: row.name,
        role: row.role,
        phoneMasked: row.phone_masked,
      },
      company: {
        id: row.company_id,
        name: row.company_name,
        slug: row.company_slug,
      },
      ...mobileTokens,
    };
  }

  @Get(':code/status')
  async status(@Param('code') rawCode: string) {
    const code = rawCode.trim();
    if (!/^\d{6}$/.test(code)) throw new BadRequestException('Invalid pairing code');
    const res = await this.db.query<{
      expires_at: Date;
      claimed_at: Date | null;
      partner_site: string | null;
    }>(
      'select expires_at, claimed_at, partner_site from pairing_codes where code = $1',
      [code],
    );
    const row = res.rows[0];
    if (!row) throw new NotFoundException('Pairing code not found');
    return {
      code,
      partnerSite: row.partner_site,
      paired: Boolean(row.claimed_at),
      expired: !row.claimed_at && row.expires_at.getTime() < Date.now(),
      expiresAt: row.expires_at.toISOString(),
    };
  }
}
