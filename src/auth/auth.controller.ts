import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { AuditService } from '../audit/audit.service';
import {
  encryptSecret,
  generateApiKey,
  generateRefreshToken,
  hashPassword,
  protectPhone,
  sha256Hex,
  slugify,
  verifyPassword,
} from '../common/crypto';
import { JwtAuthGuard, Roles, RolesGuard } from '../common/guards';
import { AuthContext, CallCategory, DeviceType, JwtPayload, UserRole } from '../common/types';
import { CONFIG } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { SessionLeaseService } from '../sessions/session-lease.service';

@Controller()
export class AuthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly sessions: SessionLeaseService,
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

  @Post('companies/register')
  async registerCompany(
    @Body()
    body: {
      companyName: string;
      dltEntityId?: string;
      defaultCli?: string;
      callCategoryDefault?: CallCategory;
      adminName: string;
      email: string;
      password: string;
      phone: string;
      deviceType?: DeviceType;
      deviceLabel?: string;
    },
  ) {
    if (!body.companyName?.trim() || !body.adminName?.trim() || !body.email?.trim() || !body.password) {
      throw new BadRequestException('companyName, adminName, email, password, and phone are required');
    }
    if (body.password.length < 8) {
      throw new BadRequestException('password must be at least 8 characters');
    }
    const phone = protectPhone(body.phone || '');
    if (!phone) {
      throw new BadRequestException('phone must be a valid Indian 10-digit or E.164 number');
    }
    const deviceType: DeviceType = body.deviceType === 'mobile' ? 'mobile' : 'web';
    const callCategory: CallCategory = ['promotional', 'service', 'transactional'].includes(
      body.callCategoryDefault || '',
    )
      ? body.callCategoryDefault!
      : 'service';
    const email = body.email.trim().toLowerCase();

    const created = await this.db.withTransaction(async client => {
      const companyRes = await client.query<{ id: string; slug: string; name: string }>(
        `insert into companies
           (name, slug, call_category_default, dlt_entity_id, default_cli, calling_start_hour, calling_end_hour)
         values ($1, $2, $3, $4, $5, $6, $7)
         returning id, slug, name`,
        [
          body.companyName.trim(),
          slugify(body.companyName),
          callCategory,
          body.dltEntityId?.trim() || null,
          body.defaultCli?.trim() || null,
          CONFIG.defaultCallStartHour,
          CONFIG.defaultCallEndHour,
        ],
      );
      const company = companyRes.rows[0];

      const userRes = await client.query<{ id: string; email: string; name: string; role: UserRole }>(
        `insert into users
           (company_id, email, name, phone_encrypted, phone_hash, phone_masked, password_hash, role)
         values ($1, $2, $3, $4, $5, $6, $7, 'admin')
         returning id, email, name, role`,
        [
          company.id,
          email,
          body.adminName.trim(),
          phone.encrypted,
          phone.hash,
          phone.masked,
          hashPassword(body.password),
        ],
      );
      return { company, user: userRes.rows[0] };
    });

    const tokens = await this.issueSession(
      created.company.id,
      created.user.id,
      created.user.email,
      created.user.role,
      deviceType,
      body.deviceLabel,
    );

    await this.audit.log({
      companyId: created.company.id,
      actorUserId: created.user.id,
      actorType: 'user',
      action: 'company.registered',
      entityType: 'company',
      entityId: created.company.id,
      metadata: { name: created.company.name },
    });

    return {
      company: created.company,
      user: { ...created.user, phoneMasked: phone.masked },
      ...tokens,
    };
  }

  @Post('auth/login')
  async login(
    @Body()
    body: {
      email: string;
      password: string;
      deviceType: DeviceType;
      deviceLabel?: string;
      companySlug?: string;
    },
  ) {
    if (!body.email || !body.password) {
      throw new BadRequestException('email and password are required');
    }
    const deviceType: DeviceType = body.deviceType === 'mobile' ? 'mobile' : 'web';
    const email = body.email.trim().toLowerCase();

    const params: unknown[] = [email];
    let sql = `
      select u.id, u.company_id, u.email, u.name, u.password_hash, u.role, u.phone_masked, u.status,
             c.name as company_name, c.slug as company_slug, c.status as company_status
      from users u
      join companies c on c.id = u.company_id
      where lower(u.email) = $1`;
    if (body.companySlug?.trim()) {
      params.push(body.companySlug.trim().toLowerCase());
      sql += ' and c.slug = $2';
    }
    sql += ' order by u.created_at asc limit 2';

    const res = await this.db.query<{
      id: string;
      company_id: string;
      email: string;
      name: string;
      password_hash: string;
      role: UserRole;
      phone_masked: string;
      status: string;
      company_name: string;
      company_slug: string;
      company_status: string;
    }>(sql, params);

    if (!res.rows.length) throw new UnauthorizedException('Invalid email or password');
    if (res.rows.length > 1) {
      throw new BadRequestException('Multiple accounts match this email; please specify companySlug');
    }
    const user = res.rows[0];
    if (user.status !== 'active' || user.company_status !== 'active') {
      throw new UnauthorizedException('Account or company is inactive');
    }
    if (!verifyPassword(body.password, user.password_hash)) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const tokens = await this.issueSession(
      user.company_id,
      user.id,
      user.email,
      user.role,
      deviceType,
      body.deviceLabel,
    );

    await this.audit.log({
      companyId: user.company_id,
      actorUserId: user.id,
      actorType: 'user',
      action: 'auth.login',
      entityType: 'session',
      entityId: tokens.sessionId,
      metadata: { deviceType },
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        phoneMasked: user.phone_masked,
      },
      company: {
        id: user.company_id,
        name: user.company_name,
        slug: user.company_slug,
      },
      ...tokens,
    };
  }

  @Post('auth/refresh')
  async refresh(@Body() body: { refreshToken: string }) {
    if (!body.refreshToken) throw new BadRequestException('refreshToken is required');
    const hash = sha256Hex(body.refreshToken);
    const res = await this.db.query<{
      session_id: string;
      company_id: string;
      user_id: string;
      device_type: DeviceType;
      revoked_at: Date | null;
      email: string;
      role: UserRole;
      user_status: string;
      company_status: string;
    }>(
      `select s.id as session_id, s.company_id, s.user_id, s.device_type, s.revoked_at,
              u.email, u.role, u.status as user_status, c.status as company_status
       from sessions s
       join users u on u.id = s.user_id
       join companies c on c.id = s.company_id
       where s.refresh_token_hash = $1`,
      [hash],
    );
    const row = res.rows[0];
    if (!row || row.revoked_at || row.user_status !== 'active' || row.company_status !== 'active') {
      throw new UnauthorizedException('Invalid or revoked refresh token');
    }

    const nextRefresh = generateRefreshToken();
    await this.db.query(
      'update sessions set refresh_token_hash = $2, updated_at = now() where id = $1',
      [row.session_id, nextRefresh.hash],
    );
    const accessToken = this.signAccessToken({
      sub: row.user_id,
      companyId: row.company_id,
      sid: row.session_id,
      dev: row.device_type,
      role: row.role,
      email: row.email,
    });
    return {
      accessToken,
      refreshToken: nextRefresh.raw,
      sessionId: row.session_id,
      deviceType: row.device_type,
    };
  }

  @Post('auth/logout')
  @UseGuards(JwtAuthGuard)
  async logout(@Req() req: { auth: AuthContext }) {
    if (req.auth.sessionId) {
      await this.db.query(
        'update sessions set revoked_at = now(), is_connected = false, updated_at = now() where id = $1',
        [req.auth.sessionId],
      );
    }
    return { ok: true };
  }

  @Get('auth/me')
  @UseGuards(JwtAuthGuard)
  async me(@Req() req: { auth: AuthContext }) {
    const auth = req.auth;
    const companyRes = await this.db.query(
      `select id, name, slug, call_category_default, dlt_entity_id, default_cli,
              timezone, calling_start_hour, calling_end_hour, disconnect_grace_seconds, wrap_up_seconds
       from companies where id = $1`,
      [auth.companyId],
    );
    const sessions = this.sessions.getPairStatus(auth.companyId, auth.userId!);
    return {
      user: {
        id: auth.userId,
        email: auth.email,
        role: auth.role,
        phoneMasked: auth.phoneMasked,
        deviceType: auth.deviceType,
        sessionId: auth.sessionId,
      },
      company: companyRes.rows[0],
      sessions,
    };
  }

  @Post('sessions/connect')
  @UseGuards(JwtAuthGuard)
  async sessionStatus(@Req() req: { auth: AuthContext }) {
    return {
      sessionId: req.auth.sessionId,
      deviceType: req.auth.deviceType,
      sessions: this.sessions.getPairStatus(req.auth.companyId, req.auth.userId!),
    };
  }

  @Get('companies/settings')
  @UseGuards(JwtAuthGuard)
  async getSettings(@Req() req: { auth: AuthContext }) {
    const res = await this.db.query(
      `select id, name, slug, status, call_category_default, dlt_entity_id, default_cli,
              timezone, calling_start_hour, calling_end_hour, disconnect_grace_seconds, wrap_up_seconds
       from companies where id = $1`,
      [req.auth.companyId],
    );
    return res.rows[0];
  }

  @Patch('companies/settings')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'manager')
  async updateSettings(
    @Req() req: { auth: AuthContext },
    @Body()
    body: {
      name?: string;
      callCategoryDefault?: CallCategory;
      dltEntityId?: string;
      defaultCli?: string;
      timezone?: string;
      callingStartHour?: number;
      callingEndHour?: number;
      disconnectGraceSeconds?: number;
      wrapUpSeconds?: number;
    },
  ) {
    const start = body.callingStartHour;
    const end = body.callingEndHour;
    if (start !== undefined && (start < 0 || start > 23)) {
      throw new BadRequestException('callingStartHour must be 0-23');
    }
    if (end !== undefined && (end < 1 || end > 24)) {
      throw new BadRequestException('callingEndHour must be 1-24');
    }
    if (start !== undefined && end !== undefined && start >= end) {
      throw new BadRequestException('callingStartHour must be less than callingEndHour');
    }

    const res = await this.db.query(
      `update companies set
         name = coalesce($2, name),
         call_category_default = coalesce($3, call_category_default),
         dlt_entity_id = coalesce($4, dlt_entity_id),
         default_cli = coalesce($5, default_cli),
         timezone = coalesce($6, timezone),
         calling_start_hour = coalesce($7, calling_start_hour),
         calling_end_hour = coalesce($8, calling_end_hour),
         disconnect_grace_seconds = coalesce($9, disconnect_grace_seconds),
         wrap_up_seconds = coalesce($10, wrap_up_seconds),
         updated_at = now()
       where id = $1
       returning id, name, slug, call_category_default, dlt_entity_id, default_cli,
                 timezone, calling_start_hour, calling_end_hour, disconnect_grace_seconds, wrap_up_seconds`,
      [
        req.auth.companyId,
        body.name?.trim() || null,
        body.callCategoryDefault || null,
        body.dltEntityId !== undefined ? body.dltEntityId.trim() : null,
        body.defaultCli !== undefined ? body.defaultCli.trim() : null,
        body.timezone || null,
        start ?? null,
        end ?? null,
        body.disconnectGraceSeconds ?? null,
        body.wrapUpSeconds ?? null,
      ],
    );

    await this.audit.log({
      companyId: req.auth.companyId,
      actorUserId: req.auth.userId,
      actorType: 'user',
      action: 'company.settings_updated',
      entityType: 'company',
      entityId: req.auth.companyId,
      metadata: body as Record<string, unknown>,
    });

    return res.rows[0];
  }

  @Get('users')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'manager')
  async listUsers(@Req() req: { auth: AuthContext }) {
    const res = await this.db.query(
      `select id, email, name, phone_masked, role, status, created_at
       from users where company_id = $1 order by created_at desc`,
      [req.auth.companyId],
    );
    return { users: res.rows };
  }

  @Post('users')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  async createUser(
    @Req() req: { auth: AuthContext },
    @Body() body: { email: string; name: string; phone: string; password: string; role?: UserRole },
  ) {
    if (!body.email || !body.name || !body.password || !body.phone) {
      throw new BadRequestException('email, name, phone, and password are required');
    }
    const phone = protectPhone(body.phone);
    if (!phone) throw new BadRequestException('Invalid phone number');
    const role: UserRole =
      body.role && ['admin', 'manager', 'agent'].includes(body.role) ? body.role : 'agent';

    try {
      const res = await this.db.query(
        `insert into users (company_id, email, name, phone_encrypted, phone_hash, phone_masked, password_hash, role)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         returning id, email, name, phone_masked, role, status, created_at`,
        [
          req.auth.companyId,
          body.email.trim().toLowerCase(),
          body.name.trim(),
          phone.encrypted,
          phone.hash,
          phone.masked,
          hashPassword(body.password),
          role,
        ],
      );
      await this.audit.log({
        companyId: req.auth.companyId,
        actorUserId: req.auth.userId,
        actorType: 'user',
        action: 'user.created',
        entityType: 'user',
        entityId: res.rows[0].id,
        metadata: { email: res.rows[0].email, role },
      });
      return res.rows[0];
    } catch {
      throw new ConflictException('A user with this email already exists in this company');
    }
  }

  @Get('integrations/credentials')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin', 'manager')
  async listApiKeys(@Req() req: { auth: AuthContext }) {
    const res = await this.db.query(
      `select id, name, key_prefix, scopes, status, expires_at, last_used_at, created_at
       from integration_credentials
       where company_id = $1
       order by created_at desc`,
      [req.auth.companyId],
    );
    return { credentials: res.rows };
  }

  @Post('integrations/credentials')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  async createApiKey(
    @Req() req: { auth: AuthContext },
    @Body() body: { name: string; scopes?: string[]; expiresInDays?: number },
  ) {
    if (!body.name?.trim()) throw new BadRequestException('name is required');
    const scopes =
      Array.isArray(body.scopes) && body.scopes.length
        ? body.scopes
        : ['contacts:write', 'campaigns:read', 'sessions:pair', 'webhooks:manage'];
    const key = generateApiKey();
    const expiresAt =
      body.expiresInDays && body.expiresInDays > 0
        ? new Date(Date.now() + body.expiresInDays * 86_400_000)
        : null;

    const res = await this.db.query(
      `insert into integration_credentials (company_id, name, key_prefix, key_hash, scopes, expires_at, created_by)
       values ($1, $2, $3, $4, $5, $6, $7)
       returning id, name, key_prefix, scopes, status, expires_at, created_at`,
      [req.auth.companyId, body.name.trim(), key.prefix, key.hash, scopes, expiresAt, req.auth.userId],
    );

    await this.audit.log({
      companyId: req.auth.companyId,
      actorUserId: req.auth.userId,
      actorType: 'user',
      action: 'api_key.created',
      entityType: 'integration_credential',
      entityId: res.rows[0].id,
      metadata: { name: body.name.trim(), scopes },
    });

    return {
      ...res.rows[0],
      apiKey: key.raw,
      note: 'Save this API key now — it will not be shown again.',
    };
  }

  @Delete('integrations/credentials/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  async revokeApiKey(
    @Req() req: { auth: AuthContext },
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const res = await this.db.query(
      `update integration_credentials set status = 'revoked'
       where id = $1 and company_id = $2 returning id`,
      [id, req.auth.companyId],
    );
    if (!res.rowCount) throw new NotFoundException('API key not found');
    await this.audit.log({
      companyId: req.auth.companyId,
      actorUserId: req.auth.userId,
      actorType: 'user',
      action: 'api_key.revoked',
      entityType: 'integration_credential',
      entityId: id,
    });
    return { status: 'revoked' };
  }
}
