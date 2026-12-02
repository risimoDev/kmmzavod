import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '../lib/db';
import { agentPost, describeDeviceAgentError, hasFarmAccess } from '../lib/device-agent';
import { analyticsAiQueue, analyticsCollectQueue } from '../lib/queues';

const pageSize = 25;
const querySchema = z.object({
  platform: z.enum(['tiktok', 'instagram', 'youtube_shorts', 'postbridge']).optional(),
  accountId: z.string().uuid().optional(),
  period: z.enum(['7', '30', '90', 'all']).default('all'),
  status: z.enum(['pending', 'scheduled', 'uploading', 'published', 'failed']).optional(),
  sort: z.enum(['recent', 'views']).default('recent'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
const idSchema = z.string().uuid();
const nullableCount = z.number().int().min(0).max(2_147_483_647).nullable();
const percent = z.number().finite().min(0).max(100).nullable();
const engagementSchema = z.object({
  stayed: percent.default(null),
  averageViewed: z.number().finite().min(0).nullable().default(null),
  completed: percent.default(null),
  shares: nullableCount.default(null),
  saves: nullableCount.default(null),
});
const metricsSchema = z.object({ views: nullableCount, likes: nullableCount, comments: nullableCount, engagement: engagementSchema.optional() });
const profileSchema = z.object({
  posts: nullableCount.default(null),
  tiles: z.array(z.object({ index: z.number().int().nonnegative(), views: nullableCount, pinned: z.boolean() })).max(200),
});
const agentSnapshot = profileSchema.extend({
  ok: z.literal(true),
  username: z.string(),
  platform: z.enum(['instagram', 'tiktok']),
  followers: nullableCount,
});

export async function analyticsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  app.get('/accounts', async (req) => {
    const { tenantId } = req.user;
    const { accountId, platform, period, status, sort, page } = querySchema.parse(req.query);
    const accountScope = { tenantId, platform };
    const since = period === 'all' ? null : new Date(Date.now() - Number(period) * 86_400_000);
    const scope: Prisma.PublishJobWhereInput = {
      tenantId,
      socialAccount: accountScope,
      ...(since && { OR: [
        { status: 'published', publishedAt: { gte: since } },
        { status: 'published', publishedAt: null, createdAt: { gte: since } },
        { status: { not: 'published' }, createdAt: { gte: since } },
      ] }),
    };
    const postsScope = { ...scope, socialAccountId: accountId, status };
    const [accounts, aggregates, totalPosts] = await Promise.all([
      db.socialAccount.findMany({
        where: accountScope,
        orderBy: [{ isActive: 'desc' }, { accountName: 'asc' }, { id: 'asc' }],
        select: {
          id: true, accountName: true, platform: true, isActive: true, followers: true, statsAt: true,
          authMethod: true, deviceId: true, accountGroup: { select: { name: true } },
          postMetrics: {
            where: { tenantId, publishJobId: null, source: 'device' },
            orderBy: [{ collectedAt: 'desc' }, { id: 'desc' }], take: 1,
            select: { raw: true, collectedAt: true },
          },
        },
      }),
      db.publishJob.groupBy({
        by: ['socialAccountId', 'status'], where: scope,
        _count: { _all: true, views: true, verifiedAt: true },
        _sum: { views: true, likes: true, comments: true },
      }),
      db.publishJob.count({ where: postsScope }),
    ]);
    const currentPage = Math.min(page, Math.max(1, Math.ceil(totalPosts / pageSize)));
    const posts = await db.publishJob.findMany({
      where: postsScope,
      skip: (currentPage - 1) * pageSize,
      take: pageSize,
      orderBy: [
        ...(sort === 'views' ? [{ views: { sort: 'desc', nulls: 'last' } } as const] : []),
        { createdAt: 'desc' }, { id: 'desc' },
      ],
      select: {
        id: true, socialAccountId: true, status: true, caption: true, createdAt: true, scheduledAt: true,
        publishedAt: true, verifiedAt: true, views: true, likes: true, comments: true, metricsAt: true,
        needsReview: true, video: { select: { title: true } },
        metrics: {
          where: { tenantId, source: 'manual' }, orderBy: [{ collectedAt: 'desc' }, { id: 'desc' }], take: 1,
          select: { raw: true },
        },
      },
    });
    const byAccount = new Map<string, Map<string, (typeof aggregates)[number]>>();
    for (const row of aggregates) {
      const states = byAccount.get(row.socialAccountId) ?? new Map();
      states.set(row.status, row);
      byAccount.set(row.socialAccountId, states);
    }
    const canEdit = req.user.role !== 'viewer';
    const canCollect = canEdit && hasFarmAccess(req.user);
    return {
      canEdit,
      accounts: accounts.map(({ postMetrics, authMethod, deviceId, ...account }) => {
        const states = byAccount.get(account.id);
        const count = (key: string) => states?.get(key)?._count._all ?? 0;
        const published = states?.get('published');
        const snapshot = postMetrics[0];
        const profile = profileSchema.safeParse(snapshot?.raw);
        const visibleViews = profile.data?.tiles.flatMap((tile) => tile.views === null ? [] : [tile.views]) ?? [];
        return {
          ...account,
          published: count('published'), scheduled: count('scheduled'), failed: count('failed'),
          inProgress: count('pending') + count('uploading'),
          verified: published?._count.verifiedAt ?? 0,
          withViews: published?._count.views ?? 0,
          views: published?._sum.views ?? null,
          likes: published?._sum.likes ?? null,
          comments: published?._sum.comments ?? null,
          canCollect: canCollect && account.isActive && authMethod === 'device' && Boolean(deviceId) &&
            (account.platform === 'instagram' || account.platform === 'tiktok'),
          profile: profile.data ? {
            collectedAt: snapshot.collectedAt,
            posts: profile.data.posts,
            tiles: account.id === accountId ? profile.data.tiles : [],
            withViews: visibleViews.length,
            views: visibleViews.length ? visibleViews.reduce((sum, value) => sum + value, 0) : null,
          } : null,
        };
      }),
      posts: posts.map(({ video, caption, metrics, ...post }) => ({
        ...post,
        title: video?.title || caption?.trim().slice(0, 160) || 'Видео',
        engagement: engagementSchema.safeParse(metrics[0]?.raw).data ?? null,
      })),
      page: currentPage,
      pageSize,
      totalPosts,
    };
  });

  app.patch<{ Params: { id: string } }>('/posts/:id/metrics', async (req, reply) => {
    const { tenantId } = req.user;
    const id = idSchema.parse(req.params.id);
    const { engagement, ...values } = metricsSchema.parse(req.body);
    const saved = await db.$transaction(async (tx) => {
      const where = { id, tenantId, status: 'published' as const, socialAccount: { tenantId } };
      const collectedAt = new Date();
      const updated = await tx.publishJob.updateMany({ where, data: { ...values, metricsAt: collectedAt } });
      if (!updated.count) return false;
      const job = await tx.publishJob.findUniqueOrThrow({ where: { id }, select: { socialAccountId: true } });
      await tx.postMetric.create({
        data: { ...values, tenantId, socialAccountId: job.socialAccountId, publishJobId: id, source: 'manual', collectedAt,
          raw: engagement ?? {} },
      });
      return true;
    });
    if (!saved) return reply.code(404).send({ message: 'Опубликованное видео не найдено' });
    return reply.code(204).send();
  });

  // ── Метрики со экранов статистики и ИИ-разбор ────────────────────────────

  const metricsQuery = z.object({
    accountId: z.string().uuid(),
    period: z.enum(['7', '14', '30', '90']).default('30'),
  });
  const aiBody = z.object({
    accountId: z.string().uuid().optional(),
    periodDays: z.number().int().min(1).max(90).default(14),
  });
  const accountScope = async (id: string, tenantId: string, reply: any) => {
    const account = await db.socialAccount.findFirst({
      where: { id, tenantId },
      select: { id: true, platform: true, accountName: true, niche: true, followers: true, authMethod: true, deviceId: true, isActive: true, analyticsEnabled: true, analyticsAt: true },
    });
    if (!account) reply.code(404).send({ message: 'Аккаунт не найден' });
    return account;
  };

  type NumKey = 'views' | 'reach' | 'replays' | 'shares' | 'saves' | 'likes' | 'comments' |
    'profileVisits' | 'follows' | 'avgWatchMs' | 'completionPct';
  type NumRow = Partial<Record<NumKey, number | null>>;
  const sum = (rows: readonly NumRow[], key: NumKey) => rows.reduce((acc, row) => acc + (row[key] ?? 0), 0);
  const weighted = (rows: readonly NumRow[], key: NumKey) => {
    let weight = 0;
    let total = 0;
    for (const row of rows) {
      const value = row[key];
      if (value == null) continue;
      const w = Math.max(1, row.views ?? 0);
      weight += w;
      total += value * w;
    }
    return weight ? Math.round((total / weight) * 10) / 10 : null;
  };
  const delta = (current: number | null, previous: number | null) =>
    current == null || previous == null || previous === 0 ? null : Math.round(((current - previous) / previous) * 1_000) / 10;

  app.get('/metrics', async (req, reply) => {
    const { tenantId } = req.user;
    const { accountId, period } = metricsQuery.parse(req.query);
    const account = await accountScope(accountId, tenantId, reply);
    if (!account) return reply;

    const days = Number(period);
    const from = new Date(Date.now() - days * 86_400_000);
    const prevFrom = new Date(Date.now() - days * 2 * 86_400_000);
    const [current, previous, posts, insights] = await Promise.all([
      db.accountMetric.findMany({ where: { tenantId, socialAccountId: accountId, collectedAt: { gte: from } }, orderBy: { day: 'asc' } }),
      db.accountMetric.findMany({ where: { tenantId, socialAccountId: accountId, collectedAt: { gte: prevFrom, lt: from } } }),
      db.postMetric.findMany({
        where: { tenantId, socialAccountId: accountId, collectedAt: { gte: from } },
        orderBy: [{ collectedAt: 'desc' }, { id: 'desc' }], take: 30,
        select: {
          id: true, collectedAt: true, position: true, publishJobId: true, views: true, likes: true, comments: true,
          avgWatchMs: true, completionPct: true, replays: true, shares: true, saves: true, reach: true,
          impressions: true, profileVisits: true, follows: true,
        },
      }),
      db.aiInsight.findMany({
        where: { tenantId, socialAccountId: accountId, status: 'ready' },
        orderBy: { createdAt: 'desc' }, take: 3,
      }),
    ]);

    const totals = {
      views: sum(current, 'views'), reach: sum(current, 'reach'), replays: sum(current, 'replays'),
      shares: sum(current, 'shares'), saves: sum(current, 'saves'), likes: sum(current, 'likes'),
      comments: sum(current, 'comments'), profileVisits: sum(current, 'profileVisits'), follows: sum(current, 'follows'),
      avgWatchMs: weighted(current, 'avgWatchMs'), completionPct: weighted(current, 'completionPct'),
      followers: current.reduce<number | null>((acc, row) => row.followers ?? acc, null),
    };
    const before = {
      views: sum(previous, 'views'), saves: sum(previous, 'saves'), shares: sum(previous, 'shares'),
      profileVisits: sum(previous, 'profileVisits'), follows: sum(previous, 'follows'),
      avgWatchMs: weighted(previous, 'avgWatchMs'), completionPct: weighted(previous, 'completionPct'),
    };
    const per1k = (value: number, base: number) => (base > 0 ? Math.round((value / base) * 1_000 * 100) / 100 : null);

    return {
      account: {
        id: account.id, platform: account.platform, accountName: account.accountName, niche: account.niche,
        followers: account.followers, analyticsEnabled: account.analyticsEnabled, analyticsAt: account.analyticsAt,
        collectable: account.isActive && account.authMethod === 'device' && Boolean(account.deviceId) &&
          (account.platform === 'instagram' || account.platform === 'tiktok'),
      },
      series: current.map((row) => ({
        day: row.day.toISOString().slice(0, 10), views: row.views, reach: row.reach,
        avgWatchMs: row.avgWatchMs, completionPct: row.completionPct, replays: row.replays,
        shares: row.shares, saves: row.saves, likes: row.likes, comments: row.comments,
        profileVisits: row.profileVisits, follows: row.follows, followers: row.followers,
      })),
      totals,
      kpis: {
        watchesToEnd: totals.completionPct,
        replaysPer1k: per1k(totals.replays, totals.views),
        savesPer1k: per1k(totals.saves, totals.views),
        sharesPer1k: per1k(totals.shares, totals.views),
        reactionsPer1k: per1k(totals.likes + totals.comments, totals.views),
        profileVisitsPer1k: per1k(totals.profileVisits, totals.views),
        followsPer1kVisits: per1k(totals.follows, totals.profileVisits),
        avgWatchSec: totals.avgWatchMs == null ? null : Math.round(totals.avgWatchMs / 100) / 10,
      },
      deltas: {
        views: delta(totals.views, before.views),
        saves: delta(totals.saves, before.saves),
        shares: delta(totals.shares, before.shares),
        profileVisits: delta(totals.profileVisits, before.profileVisits),
        follows: delta(totals.follows, before.follows),
        avgWatchMs: delta(totals.avgWatchMs, before.avgWatchMs),
        completionPct: delta(totals.completionPct, before.completionPct),
      },
      posts,
      insights,
    };
  });

  app.get('/insights', async (req) => {
    const { tenantId } = req.user;
    const { accountId } = z.object({ accountId: z.string().uuid().optional() }).parse(req.query);
    return db.aiInsight.findMany({
      where: { tenantId, ...(accountId ? { socialAccountId: accountId } : {}) },
      orderBy: { createdAt: 'desc' }, take: 20,
    });
  });

  app.post('/ai', async (req, reply) => {
    if (!hasFarmAccess(req.user)) return reply.code(403).send({ message: 'Нет доступа к телефонной ферме' });
    const { tenantId } = req.user;
    const { accountId, periodDays } = aiBody.parse(req.body ?? {});
    if (accountId) {
      const account = await accountScope(accountId, tenantId, reply);
      if (!account) return reply;
    }
    const job = await analyticsAiQueue.add(
      `analytics-ai:${accountId ?? tenantId}`,
      { tenantId, socialAccountId: accountId, periodDays },
    );
    return reply.code(202).send({ queued: true, jobId: job.id });
  });

  app.patch<{ Params: { id: string } }>('/accounts/:id/analytics', async (req, reply) => {
    const { tenantId } = req.user;
    if (req.user.role === 'viewer') return reply.code(403).send({ message: 'Только для редакторов' });
    const id = idSchema.parse(req.params.id);
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    const updated = await db.socialAccount.updateMany({
      where: { id, tenantId, authMethod: 'device', deviceId: { not: null }, platform: { in: ['instagram', 'tiktok'] } },
      data: { analyticsEnabled: enabled },
    });
    if (!updated.count) return reply.code(400).send({ message: 'Нужен device-аккаунт Instagram или TikTok с привязанным телефоном' });
    return { analyticsEnabled: enabled };
  });

  app.post<{ Params: { id: string } }>('/accounts/:id/analytics', async (req, reply) => {
    if (!hasFarmAccess(req.user)) return reply.code(403).send({ message: 'Нет доступа к телефонной ферме' });
    const { tenantId } = req.user;
    const id = idSchema.parse(req.params.id);
    const account = await accountScope(id, tenantId, reply);
    if (!account) return reply;
    if (!account.isActive || account.authMethod !== 'device' || !account.deviceId) {
      return reply.code(400).send({ message: 'Нужен активный аккаунт с привязанным телефоном' });
    }
    const job = await analyticsCollectQueue.add(
      `analytics:${id}`,
      { socialAccountId: id, tenantId, scope: 'posts', mode: 'manual' },
    );
    return reply.code(202).send({ queued: true, jobId: job.id });
  });

  app.post<{ Params: { id: string } }>('/accounts/:id/collect', async (req, reply) => {
    if (!hasFarmAccess(req.user)) return reply.code(403).send({ message: 'Нет доступа к телефонной ферме' });
    const { tenantId } = req.user;
    const id = idSchema.parse(req.params.id);
    const account = await db.socialAccount.findFirst({
      where: { id, tenantId },
      select: { accountName: true, platform: true, authMethod: true, deviceId: true, isActive: true },
    });
    if (!account) return reply.code(404).send({ message: 'Аккаунт не найден' });
    const { platform, deviceId, accountName } = account;
    const username = accountName.trim().replace(/^@+/, '');
    if (!account.isActive || account.authMethod !== 'device' || !deviceId ||
        (platform !== 'instagram' && platform !== 'tiktok') || !/^[a-z\d._]{1,100}$/i.test(username)) {
      return reply.code(400).send({ message: 'Нужен активный аккаунт Instagram или TikTok с привязанным телефоном и корректным именем профиля' });
    }
    const foreign = await db.socialAccount.findFirst({ where: { deviceId, tenantId: { not: tenantId } }, select: { id: true } });
    if (foreign) return reply.code(409).send({ message: 'Телефон привязан к другой организации' });

    let response: unknown;
    try {
      response = await agentPost<unknown>('/stats/profile', { deviceId, platform, username }, { timeout: 240_000 });
    } catch (err) {
      return reply.code(502).send({ message: describeDeviceAgentError(err) });
    }
    const snapshot = agentSnapshot.safeParse(response);
    if (!snapshot.success || snapshot.data.platform !== platform || snapshot.data.username.toLowerCase() !== username.toLowerCase()) {
      return reply.code(502).send({ message: 'Телефон не вернул подтверждённые данные этого профиля' });
    }
    const { followers, posts, tiles } = snapshot.data;
    const collectedAt = new Date();
    const saved = await db.$transaction(async (tx) => {
      const updated = await tx.socialAccount.updateMany({
        where: { id, tenantId, deviceId, platform, accountName, authMethod: 'device', isActive: true,
          OR: [{ statsAt: null }, { statsAt: { lte: collectedAt } }] },
        data: { followers: followers ?? undefined, statsAt: collectedAt },
      });
      if (!updated.count) return false;
      await tx.postMetric.create({ data: { tenantId, socialAccountId: id, source: 'device', raw: { posts, tiles }, collectedAt } });
      return true;
    });
    if (!saved) return reply.code(409).send({ message: 'Данные аккаунта изменились во время сбора' });
    return reply.code(204).send();
  });
}
