/**
 * Сбор метрик аккаунта с экранов статистики приложения на плате.
 *
 * Экран статистики открывает агент (`/device/stats/analytics`), здесь данные
 * нормализуются и раскладываются по хранилищам:
 *   • суточный срез аккаунта — `AccountMetric` (upsert по дню, серия для графиков),
 *   • метрики конкретных роликов — `PostMetric` с позицией в сетке профиля,
 *     сопоставленные с заданиями публикации по порядку «свежие сверху».
 *
 * Экран не всегда отдаёт всё: у обычных аккаунтов статистики нет вообще, у бизнес —
 * есть. Поэтому частичный ответ считается успехом, а пустой — ошибкой с текстом.
 */
import { Worker, UnrecoverableError, type ConnectionOptions } from 'bullmq';
import { QUEUES, type AnalyticsCollectPayload } from '@kmmzavod/queue';
import type { PrismaClient } from '@kmmzavod/db';
import { logger as rootLogger } from '../logger';
import { decrypt } from '../lib/crypto';
import { deviceAgentService, describeDeviceAgentError, DEVICE_AUTH_REQUIRED } from '../services/device-agent';

const logger = rootLogger.child({ worker: 'analytics-collect' });

const USERNAME_RE = /^[a-z\d._]{1,100}$/i;

interface Deps {
  db: PrismaClient;
  connection: ConnectionOptions;
}

function dayKey(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function createAnalyticsCollectWorker(deps: Deps): Worker {
  const { db, connection } = deps;

  return new Worker<AnalyticsCollectPayload>(
    QUEUES['analytics-collect'].name,
    async (job) => {
      const { socialAccountId, tenantId, scope = 'account', mode } = job.data;

      const account = await db.socialAccount.findUnique({
        where: { id: socialAccountId },
        select: {
          id: true, tenantId: true, platform: true, authMethod: true, accountName: true,
          deviceId: true, isActive: true, analyticsEnabled: true, sessionData: true,
        },
      });
      if (!account || account.tenantId !== tenantId) throw new UnrecoverableError('аккаунт не найден');
      if (!account.isActive) return;
      if (account.authMethod !== 'device' || !account.deviceId) throw new UnrecoverableError('метрики снимаются только с платы');
      if (account.platform !== 'instagram' && account.platform !== 'tiktok') throw new UnrecoverableError('платформа без статистики');
      if (!account.analyticsEnabled && mode !== 'manual') return;

      let username = account.accountName.trim().replace(/^@+/, '');
      if (account.sessionData) {
        try {
          const creds = JSON.parse(decrypt(account.sessionData)) as { username?: string };
          if (creds.username?.trim()) username = creds.username.trim().replace(/^@+/, '');
        } catch { /* остаётся accountName */ }
      }
      if (!USERNAME_RE.test(username)) throw new UnrecoverableError('некорректное имя профиля');

      const deviceId = account.deviceId;
      const platform = account.platform as 'instagram' | 'tiktok';

      let overview;
      try {
        overview = await deviceAgentService.collectAnalytics({ deviceId, platform, username });
      } catch (err) {
        const detail = describeDeviceAgentError(err);
        await db.socialAccount.update({ where: { id: socialAccountId }, data: { lastError: `analytics: ${detail}`.slice(0, 1000) } }).catch(() => undefined);
        if (detail === DEVICE_AUTH_REQUIRED) throw new UnrecoverableError(detail);
        throw new Error(`analytics: ${detail}`);
      }
      if (!overview.ok || !overview.metrics) {
        const detail = overview.detail || 'экран статистики не отдал метрик';
        await db.socialAccount.update({ where: { id: socialAccountId }, data: { lastError: `analytics: ${detail}`.slice(0, 1000) } }).catch(() => undefined);
        // Пустой экран у аккаунта без бизнес-профиля повторять бессмысленно только на 2-й попытке.
        throw new Error(`analytics: ${detail}`);
      }

      const now = new Date();
      const collectedAt = now;
      const data = {
        followers: overview.metrics.followers ?? undefined,
        profileVisits: overview.metrics.profileVisits ?? undefined,
        follows: overview.metrics.follows ?? undefined,
        views: overview.metrics.views ?? undefined,
        reach: overview.metrics.reach ?? undefined,
        impressions: overview.metrics.impressions ?? undefined,
        avgWatchMs: overview.metrics.avgWatchMs ?? undefined,
        completionPct: overview.metrics.completionPct ?? undefined,
        replays: overview.metrics.replays ?? undefined,
        shares: overview.metrics.shares ?? undefined,
        saves: overview.metrics.saves ?? undefined,
        likes: overview.metrics.likes ?? undefined,
        comments: overview.metrics.comments ?? undefined,
      };

      await db.$transaction([
        db.accountMetric.upsert({
          where: { socialAccountId_day: { socialAccountId, day: dayKey(now) } },
          create: { tenantId, socialAccountId, collectedAt, day: dayKey(now), ...data, raw: overview.raw ?? [] },
          update: { ...data, collectedAt, raw: overview.raw ?? [] },
        }),
        db.socialAccount.update({
          where: { id: socialAccountId },
          data: {
            ...(overview.metrics.followers != null ? { followers: overview.metrics.followers } : {}),
            analyticsAt: now, lastError: null,
          },
        }),
      ]);
      logger.info({ socialAccountId, keys: Object.keys(data).length }, 'analytics: срез аккаунта сохранён');

      if (scope !== 'posts') return;

      // Метрики роликов: позиция в сетке сопоставляется с публикациями (свежие сверху).
      const posts = await deviceAgentService.collectPostMetrics({ deviceId, platform, username, limit: 3 });
      if (!posts.ok || !posts.posts.length) {
        logger.info({ socialAccountId, detail: posts.detail }, 'analytics: метрики роликов не получены');
        return;
      }
      const jobs = await db.publishJob.findMany({
        where: { socialAccountId, tenantId, status: 'published' },
        orderBy: [{ publishedAt: 'desc' }, { createdAt: 'desc' }],
        take: posts.posts.length,
        select: { id: true },
      });
      const rows = posts.posts.flatMap(({ position, metrics }) => {
        const rounded = {
          views: metrics.views ?? null,
          likes: metrics.likes ?? null,
          comments: metrics.comments ?? null,
          avgWatchMs: metrics.avgWatchMs ?? null,
          completionPct: metrics.completionPct ?? null,
          replays: metrics.replays ?? null,
          shares: metrics.shares ?? null,
          saves: metrics.saves ?? null,
          reach: metrics.reach ?? null,
          impressions: metrics.impressions ?? null,
          profileVisits: metrics.profileVisits ?? null,
          follows: metrics.follows ?? null,
        };
        if (Object.values(rounded).every((value) => value == null)) return [];
        return [{
          tenantId, socialAccountId, collectedAt, source: 'device', position,
          publishJobId: jobs[position]?.id ?? null, ...rounded,
          raw: metrics as object,
        }];
      });
      if (rows.length) {
        await db.postMetric.createMany({ data: rows });
        logger.info({ socialAccountId, rows: rows.length }, 'analytics: метрики роликов сохранены');
      }
    },
    { connection, concurrency: QUEUES['analytics-collect'].concurrency },
  );
}
