/**
 * ИИ-разбор метрик аккаунтов (ClaudeHub через общий LLM-чейн).
 *
 * Цифры считаются в коде (`analytics/aggregate.ts`), модель только объясняет их и
 * предлагает действия. Ответ жёстко валидируется: без суммы и находок отчёт не пишется,
 * а задача падает — тогда видно, что дело в модели, а не в аккаунтах.
 *
 * Отчёт всегда сохраняется в `AiInsight` вместе с агрегатами, по которым он построен,
 * чтобы через месяц было понятно, откуда взялся вывод.
 */
import { Worker, UnrecoverableError, type ConnectionOptions } from 'bullmq';
import { z } from 'zod';
import { QUEUES, type AnalyticsAiPayload } from '@kmmzavod/queue';
import type { PrismaClient } from '@kmmzavod/db';
import { logger as rootLogger } from '../logger';
import { getLlm } from '../lib/ai';
import { buildSnapshot, snapshotForPrompt, sumRows, type AccountSnapshot, type MetricsRow } from '../analytics/aggregate';

const logger = rootLogger.child({ worker: 'analytics-ai' });

const MAX_PERIOD_DAYS = 90;
const MAX_ACCOUNTS = 12;

const insightSchema = z.object({
  summary: z.string().min(20).max(1_200),
  findings: z.array(z.object({
    metric: z.string().max(60),
    direction: z.enum(['up', 'down', 'flat']),
    change_pct: z.number().nullable().optional(),
    note: z.string().max(400),
  })).max(12).default([]),
  actions: z.array(z.object({
    title: z.string().max(160),
    why: z.string().max(400),
    how: z.string().max(600),
    priority: z.number().int().min(1).max(5).default(3),
  })).min(1).max(8),
  anomalies: z.array(z.object({
    day: z.string().max(10),
    metric: z.string().max(60),
    note: z.string().max(300),
  })).max(10).default([]),
});

const SYSTEM = `Ты — аналитик коротких рекламных видео в телефонной ферме.
Тебе дают JSON с метриками аккаунтов за период и сравнение с предыдущим периодом равной длины.
Все суммы, доли и проценты уже посчитаны — не пересчитывай их, опирайся на числа как есть.

Что важно:
- Смотри на качество просмотра (среднее время, досмотры, повторные просмотры), а не только на просмотры: высокие просмотры при низких досмотрах — слабый хук или неверная аудитория.
- Сохранения и репосты показывают пользу ролика, переходы в профиль — силу хука, подписки с переходов — конверсию профиля.
- Отделяй закономерность (несколько дней, несколько роликов) от единичного выброса.
- Предлагай только то, что можно сделать в проекте: переписать хук, сократить/удлинить монтаж, сменить CTA, изменить частоту публикаций, переработать описание профиля, разбавить тематику.
- Пиши по-русски, коротко и по делу, без вводных фраз.

Ответ — строго JSON:
{"summary":"3–5 предложений: что происходит и почему это важно",
 "findings":[{"metric":"views","direction":"down","change_pct":-42,"note":"что видно"}],
 "actions":[{"title":"действие","why":"на каких цифрах основано","how":"как сделать","priority":1}],
 "anomalies":[{"day":"2026-12-01","metric":"completionPct","note":"что случилось"}]}`;

interface Deps {
  db: PrismaClient;
  connection: ConnectionOptions;
}

export function createAnalyticsAiWorker(deps: Deps): Worker {
  const { db, connection } = deps;

  return new Worker<AnalyticsAiPayload>(
    QUEUES['analytics-ai'].name,
    async (job) => {
      const { tenantId, socialAccountId } = job.data;
      const periodDays = Math.max(1, Math.min(MAX_PERIOD_DAYS, job.data.periodDays ?? 14));
      const now = new Date();
      const from = new Date(now.getTime() - periodDays * 86_400_000);
      const prevFrom = new Date(now.getTime() - periodDays * 2 * 86_400_000);

      const accounts = await db.socialAccount.findMany({
        where: {
          tenantId, deletedAt: null, isActive: true,
          ...(socialAccountId ? { id: socialAccountId } : { analyticsEnabled: true }),
          platform: { in: ['instagram', 'tiktok'] },
        },
        select: { id: true, platform: true, accountName: true, niche: true, followers: true },
        take: 200,
      });
      if (!accounts.length) throw new UnrecoverableError('нет аккаунтов с включённой аналитикой');
      const accountIds = accounts.map((a) => a.id);

      const [current, previous, postRows] = await Promise.all([
        db.accountMetric.findMany({
          where: { tenantId, socialAccountId: { in: accountIds }, collectedAt: { gte: from } },
          orderBy: { day: 'asc' },
        }),
        db.accountMetric.findMany({
          where: { tenantId, socialAccountId: { in: accountIds }, collectedAt: { gte: prevFrom, lt: from } },
        }),
        db.postMetric.findMany({
          where: { tenantId, socialAccountId: { in: accountIds }, collectedAt: { gte: from } },
          orderBy: { collectedAt: 'desc' }, take: 400,
          select: {
            socialAccountId: true, position: true, views: true, completionPct: true, saves: true,
            shares: true, likes: true, comments: true, avgWatchMs: true, publishJobId: true,
          },
        }),
      ]);
      if (!current.length) throw new UnrecoverableError('за период не собрано ни одной метрики');

      // В промпт идёт не больше MAX_ACCOUNTS аккаунтов — самые крупные по трафику.
      const viewsByAccount = new Map<string, number>();
      for (const row of current) {
        viewsByAccount.set(row.socialAccountId, (viewsByAccount.get(row.socialAccountId) ?? 0) + (row.views ?? 0));
      }
      const ranked = [...accounts].sort((a, b) => (viewsByAccount.get(b.id) ?? 0) - (viewsByAccount.get(a.id) ?? 0));
      const picked = ranked.slice(0, MAX_ACCOUNTS);

      const rowsBy = (rows: Array<MetricsRow & { socialAccountId: string }>, id: string): MetricsRow[] =>
        rows.filter((row) => row.socialAccountId === id);

      const snapshots: AccountSnapshot[] = picked.map((account) => buildSnapshot({
        accountId: account.id,
        platform: account.platform,
        handle: account.accountName,
        niche: account.niche,
        followers: account.followers,
        current: rowsBy(current, account.id),
        previous: rowsBy(previous, account.id),
        posts: postRows.filter((p) => p.socialAccountId === account.id).slice(0, 6),
      }));

      const portfolio = {
        аккаунтов_в_выборке: picked.length,
        аккаунтов_всего: accounts.length,
        дней: periodDays,
        итого_за_период: sumRows(current),
        итого_за_предыдущий: sumRows(previous),
      };

      const llm = await getLlm();
      if (!llm.configured) throw new UnrecoverableError('не настроен ни один AI-провайдер (ClaudeHub/OpenRouter/GPTunnel)');

      const user = [
        `Сводка портфеля: ${JSON.stringify(portfolio)}`,
        `Данные аккаунтов (${snapshots.length} шт.):`,
        snapshotForPrompt(snapshots, periodDays),
        accounts.length > picked.length ? `Показаны ${picked.length} аккаунтов с наибольшим трафиком из ${accounts.length}.` : '',
        'Составь разбор: что растёт и что падает, где слабое качество просмотра, что менять в первую очередь.',
      ].filter(Boolean).join('\n');

      let result;
      try {
        result = await llm.chatJson<unknown>(SYSTEM, user, { temperature: 0.3, maxTokens: 2_200 });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await db.aiInsight.create({
          data: {
            tenantId, socialAccountId: socialAccountId ?? null,
            scope: socialAccountId ? 'account' : 'portfolio',
            periodDays, status: 'failed', summary: 'Разбор не построен', error: message.slice(0, 1_000),
            metrics: portfolio as object,
          },
        }).catch(() => undefined);
        throw new Error(`analytics-ai: ${message}`);
      }

      const parsed = insightSchema.safeParse(result.data);
      if (!parsed.success) {
        await db.aiInsight.create({
          data: {
            tenantId, socialAccountId: socialAccountId ?? null,
            scope: socialAccountId ? 'account' : 'portfolio',
            periodDays, status: 'failed', summary: 'Модель вернула разбор не по схеме',
            error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 1_000),
            provider: result.provider, model: result.model, metrics: portfolio as object,
          },
        }).catch(() => undefined);
        throw new Error('analytics-ai: ответ модели не прошёл проверку схемы');
      }

      const metricsPayload = { portfolio, anomalies: parsed.data.anomalies };
      const insight = await db.aiInsight.create({
        data: {
          tenantId, socialAccountId: socialAccountId ?? null,
          scope: socialAccountId ? 'account' : 'portfolio',
          periodDays, status: 'ready',
          provider: result.provider, model: result.model,
          summary: parsed.data.summary,
          findings: parsed.data.findings as object,
          actions: parsed.data.actions as object,
          metrics: metricsPayload as object,
        },
      });
      logger.info({ insightId: insight.id, provider: result.provider, model: result.model, accounts: picked.length }, 'analytics-ai: разбор сохранён');
    },
    { connection, concurrency: QUEUES['analytics-ai'].concurrency },
  );
}
