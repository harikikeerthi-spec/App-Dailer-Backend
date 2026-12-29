import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ALLOWED_DISPOSITIONS, Disposition } from '../common/types';
import { CONFIG } from '../config/env';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface NoteSummaryResult {
  summary: string;
  suggestedDisposition: Disposition;
  sentiment: 'positive' | 'neutral' | 'negative';
  priority: 'high' | 'medium' | 'low';
  nextAction: string;
}

const VALID_SENTIMENTS = new Set(['positive', 'neutral', 'negative']);
const VALID_PRIORITIES = new Set(['high', 'medium', 'low']);

/** Safely extracts a JSON object from an LLM response (even if wrapped in markdown fences). */
export function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      const parsed = JSON.parse(match[0]);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
}

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private readonly endpoint = 'https://openrouter.ai/api/v1/chat/completions';

  isEnabled(): boolean {
    return Boolean(CONFIG.openrouterApiKey);
  }

  getStatus() {
    return {
      enabled: this.isEnabled(),
      model: CONFIG.openrouterModel,
    };
  }

  private async complete(
    messages: ChatMessage[],
    options: { temperature?: number; maxTokens?: number } = {},
  ): Promise<string> {
    if (!this.isEnabled()) {
      throw new ServiceUnavailableException(
        'AI is not configured on this server (OPENROUTER_API_KEY is missing).',
      );
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25_000);
    try {
      const res = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${CONFIG.openrouterApiKey}`,
          'HTTP-Referer': CONFIG.openrouterSiteUrl,
          'X-Title': 'Universal Dialer',
        },
        body: JSON.stringify({
          model: CONFIG.openrouterModel,
          messages,
          temperature: options.temperature ?? 0.4,
          max_tokens: options.maxTokens ?? 500,
        }),
        signal: controller.signal,
      });

      const data = (await res.json().catch(() => ({}))) as {
        choices?: Array<{ message?: { content?: string } }>;
        error?: { message?: string };
      };

      if (!res.ok) {
        const msg = data?.error?.message || `OpenRouter HTTP ${res.status}`;
        this.logger.warn(`OpenRouter request failed: ${msg}`);
        throw new ServiceUnavailableException(`AI request failed: ${msg}`);
      }

      const text = data?.choices?.[0]?.message?.content?.trim();
      if (!text) {
        throw new ServiceUnavailableException('AI returned an empty response.');
      }
      return text;
    } catch (err) {
      if (err instanceof ServiceUnavailableException) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`OpenRouter error: ${msg}`);
      throw new ServiceUnavailableException(`Could not reach AI service: ${msg}`);
    } finally {
      clearTimeout(timeout);
    }
  }

  async summarizeNote(input: {
    companyName: string;
    contactName?: string;
    outcome?: string;
    notes: string;
    callCategory?: string;
  }): Promise<NoteSummaryResult> {
    const prompt = [
      `Company: ${input.companyName}`,
      `Category: ${input.callCategory || 'service'}`,
      `Customer: ${input.contactName || 'Customer'}`,
      `Call outcome: ${input.outcome || 'completed'}`,
      `Agent notes: ${input.notes}`,
      '',
      `Allowed dispositions: ${ALLOWED_DISPOSITIONS.join(', ')}.`,
      'Return ONLY a valid JSON object with exact keys:',
      '{"summary":"1-2 crisp sentences","suggestedDisposition":"one allowed disposition","sentiment":"positive|neutral|negative","priority":"high|medium|low","nextAction":"one short action step"}',
    ].join('\n');

    const raw = await this.complete(
      [
        {
          role: 'system',
          content:
            'You are a concise CRM call-wrap assistant for Indian outbound teams. Return strictly valid JSON only.',
        },
        { role: 'user', content: prompt },
      ],
      { temperature: 0.2, maxTokens: 260 },
    );

    const obj = parseJsonObjectSafe(raw);
    const dispRaw = typeof obj?.suggestedDisposition === 'string' ? obj.suggestedDisposition : 'follow_up';
    const suggestedDisposition: Disposition = (ALLOWED_DISPOSITIONS as readonly string[]).includes(dispRaw)
      ? (dispRaw as Disposition)
      : 'follow_up';
    const sentRaw = typeof obj?.sentiment === 'string' ? obj.sentiment : 'neutral';
    const prioRaw = typeof obj?.priority === 'string' ? obj.priority : 'medium';

    return {
      summary:
        typeof obj?.summary === 'string' && obj.summary.trim()
          ? obj.summary.trim()
          : input.notes.trim(),
      suggestedDisposition,
      sentiment: VALID_SENTIMENTS.has(sentRaw)
        ? (sentRaw as NoteSummaryResult['sentiment'])
        : 'neutral',
      priority: VALID_PRIORITIES.has(prioRaw)
        ? (prioRaw as NoteSummaryResult['priority'])
        : 'medium',
      nextAction:
        typeof obj?.nextAction === 'string' && obj.nextAction.trim()
          ? obj.nextAction.trim()
          : 'Follow up as scheduled.',
    };
  }

  async generateCallScript(input: {
    companyName: string;
    contactName?: string;
    callCategory?: string;
    goal?: string;
    language?: string;
  }): Promise<string> {
    const lang = input.language?.trim() || 'English';
    const goal = input.goal?.trim() || 'Follow up politely on their loan/service enquiry';
    const prompt = [
      `Write a short, polite, compliant Indian outbound call script in ${lang}.`,
      `Company: ${input.companyName}`,
      `Customer name: ${input.contactName || 'there'}`,
      `Call type: ${input.callCategory || 'service'}`,
      `Goal: ${goal}`,
      '',
      'Format clearly with:',
      '1. Greeting & Consent check (1 line)',
      '2. Main message (2 lines)',
      '3. Quick reply if busy',
      '4. Closing',
      'Keep it natural and under 120 words. Do NOT include placeholders like [phone number].',
    ].join('\n');

    return this.complete(
      [
        {
          role: 'system',
          content:
            'You write concise, respectful, TRAI-conscious outbound call scripts for Indian businesses.',
        },
        { role: 'user', content: prompt },
      ],
      { temperature: 0.5, maxTokens: 320 },
    );
  }

  async summarizeHistory(input: {
    companyName: string;
    totalCalls: number;
    answered: number;
    notAnswered: number;
    recentNames: string[];
  }): Promise<string> {
    const answerRate =
      input.totalCalls > 0 ? Math.round((input.answered / input.totalCalls) * 100) : 0;
    const prompt = [
      `Company: ${input.companyName}`,
      `Total recent calls: ${input.totalCalls}`,
      `Answered: ${input.answered} (${answerRate}%)`,
      `Not answered / stopped / failed: ${input.notAnswered}`,
      `Recent entries: ${input.recentNames.slice(0, 12).join(', ') || 'None'}`,
      '',
      'Give a crisp 3-bullet performance summary + 1 practical recommendation to improve pickup/conversion rate. Keep it under 90 words.',
    ].join('\n');

    return this.complete(
      [
        {
          role: 'system',
          content: 'You are a concise sales-calling analyst helping teams improve outbound results.',
        },
        { role: 'user', content: prompt },
      ],
      { temperature: 0.35, maxTokens: 250 },
    );
  }

  async chat(input: {
    companyName: string;
    userName: string;
    message: string;
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  }): Promise<string> {
    const safeHistory: ChatMessage[] = (input.history ?? [])
      .slice(-8)
      .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map(m => ({ role: m.role, content: m.content.slice(0, 1500) }));

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          `You are the built-in AI assistant inside the Universal Dialer app for ${input.companyName}. ` +
          `You are helping ${input.userName}. ` +
          `Keep replies short, practical, and friendly (under 150 words unless asked for more). ` +
          `Help with call scripts, objection handling, WhatsApp/SMS follow-ups, call summaries, and Indian outbound calling best practices (never ask for or expose passwords/API keys/raw personal data).`,
      },
      ...safeHistory,
      { role: 'user', content: input.message.slice(0, 2000) },
    ];

    return this.complete(messages, { temperature: 0.5, maxTokens: 450 });
  }
}
