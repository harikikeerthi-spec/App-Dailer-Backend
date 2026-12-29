import { BadRequestException, Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../common/guards';
import { AuthContext } from '../common/types';
import { DatabaseService } from '../database/database.service';
import { AiService } from './ai.service';

@Controller('ai')
export class AiController {
  constructor(
    private readonly ai: AiService,
    private readonly db: DatabaseService,
  ) {}

  private async getCompanyName(companyId: string): Promise<string> {
    const res = await this.db.query<{ name: string }>(
      'select name from companies where id = $1',
      [companyId],
    );
    return res.rows[0]?.name || 'Universal Dialer';
  }

  @Get('status')
  @UseGuards(JwtAuthGuard)
  status() {
    return this.ai.getStatus();
  }

  @Post('summarize-note')
  @UseGuards(JwtAuthGuard)
  async summarizeNote(
    @Req() req: { auth: AuthContext },
    @Body()
    body: {
      contactName?: string;
      outcome?: string;
      notes: string;
      callCategory?: string;
    },
  ) {
    if (!body?.notes?.trim()) {
      throw new BadRequestException('notes is required');
    }
    const companyName = await this.getCompanyName(req.auth.companyId);
    return this.ai.summarizeNote({
      companyName,
      contactName: body.contactName,
      outcome: body.outcome,
      notes: body.notes.trim(),
      callCategory: body.callCategory,
    });
  }

  @Post('call-script')
  @UseGuards(JwtAuthGuard)
  async callScript(
    @Req() req: { auth: AuthContext },
    @Body()
    body: {
      contactName?: string;
      callCategory?: string;
      goal?: string;
      language?: string;
    },
  ) {
    const companyName = await this.getCompanyName(req.auth.companyId);
    const script = await this.ai.generateCallScript({
      companyName,
      contactName: body?.contactName,
      callCategory: body?.callCategory,
      goal: body?.goal,
      language: body?.language,
    });
    return { script };
  }

  @Get('history-insights')
  @UseGuards(JwtAuthGuard)
  async historyInsights(@Req() req: { auth: AuthContext }) {
    const auth = req.auth;
    const companyName = await this.getCompanyName(auth.companyId);

    const params: unknown[] = [auth.companyId];
    let ownerClause = '';
    if (auth.kind === 'user' && auth.role === 'agent') {
      params.push(auth.userId);
      ownerClause = 'and c.owner_id = $2';
    }

    const res = await this.db.query<{
      name: string;
      answered_count: number;
      total_contacts: number;
    }>(
      `select c.name,
              count(ct.id)::int as total_contacts,
              count(ct.id) filter (where ct.status = 'answered')::int as answered_count
       from campaigns c
       left join contacts ct on ct.campaign_id = c.id
       where c.company_id = $1 ${ownerClause}
       group by c.id
       order by c.created_at desc
       limit 50`,
      params,
    );

    const totalCalls = res.rows.length;
    const answered = res.rows.filter(r => r.answered_count > 0).length;
    const notAnswered = Math.max(0, totalCalls - answered);
    const recentNames = res.rows
      .slice(0, 12)
      .map(r => `${r.name.replace(/^call\s+/i, '').trim()} (${r.answered_count > 0 ? 'Answered' : 'Not Answered'})`);

    const insights = await this.ai.summarizeHistory({
      companyName,
      totalCalls,
      answered,
      notAnswered,
      recentNames,
    });

    return {
      totalCalls,
      answered,
      notAnswered,
      insights,
    };
  }

  @Post('chat')
  @UseGuards(JwtAuthGuard)
  async chat(
    @Req() req: { auth: AuthContext },
    @Body()
    body: {
      message: string;
      history?: Array<{ role: 'user' | 'assistant'; content: string }>;
    },
  ) {
    if (!body?.message?.trim()) {
      throw new BadRequestException('message is required');
    }
    const companyName = await this.getCompanyName(req.auth.companyId);
    const reply = await this.ai.chat({
      companyName,
      userName: req.auth.email || 'Agent',
      message: body.message.trim(),
      history: Array.isArray(body.history) ? body.history : [],
    });
    return { reply };
  }
}
