/**
 * Autopilot routes — the new "factory": configure once per project, then every
 * day the orchestrator loop (apps/orchestrator/src/autopilot/loop.ts) produces
 * montages (AI script + voice + smart editor), uniquifies them into N copies and
 * publishes one copy per phone-farm account at each publish window.
 *
 * These routes own configuration + lifecycle + observability; the loop owns work.
 * See docs/AUTOPILOT_PLAN.md.
 */
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { db } from '../lib/db';
import { FISH_VOICES, VOICE_ID_RE, fishGetVoice, voiceById } from '@kmmzavod/ai';
import { aiStatus, getFishConfig } from '../lib/ai';
import { logger } from '../logger';
import { montageOptionsSchema } from '../lib/montage';
import { config } from '../config';
import { assertOwnStorageKey } from '../lib/storage-keys';
import { deviceAgentClient } from '../lib/device-agent';
import { publishQueue } from '../lib/queues';
import { addOrReplace } from '@kmmzavod/queue';
import type { Prisma } from '@kmmzavod/db';
import { getRedis } from '../lib/redis';
import type { PublishJobPayload } from '@kmmzavod/queue';

const PLATFORMS = ['tiktok', 'instagram', 'youtube_shorts', 'postbridge'] as const;
const SCRIPT_STYLES = ['blogger', 'story', 'review', 'hype', 'educational', 'sales', 'humor', 'minimal'] as const;
const HHMM = /^([01]?\d|2[0-3]):[0-5]\d$/;

const Shape = z.object({
  name: z.string().min(1).max(200),
  projectId: z.string().uuid(),
  // Montage
  montageMode: z.enum(['single', 'multi']).default('multi'),
  sourcesPerMontage: z.number().int().min(2).max(10).default(3),
  sourceStrategy: z.enum(['fresh_first', 'pool', 'fresh_only']).default('fresh_first'),
  pace: z.enum(['calm', 'normal', 'fast']).default('normal'),
  targetSeconds: z.number().int().min(10).max(90).default(30),
  aspect: z.enum(['9:16', '1:1', '4:5', '16:9']).default('9:16'),
  subtitleStyle: z.string().max(40).default('tiktok'),
  // Several styles → one is picked at random for every montage (never twice in a row).
  subtitleStyles: z.array(z.string().max(40)).max(30).transform((l) => [...new Set(l)]).default([]),
  smartCrop: z.boolean().default(true),
  montageOptions: montageOptionsSchema.optional(),
  bgmKeys: z.array(z.string().max(500)).max(50).default([]),
  // AI script + voice
  productInfo: z.string().max(3000).nullish(),
  // Marketplace article (WB/Ozon), e.g. 123456789 — appended to every post description.
  productArticle: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().replace(/^#+/, '') : v) || null,
    z.string().max(40).regex(/^[\p{L}\d_-]+$/u, 'Артикул: только буквы, цифры, «-» и «_»').nullish(),
  ),
  scriptStyles: z.array(z.enum(SCRIPT_STYLES)).min(1).max(8).default(['blogger']),
  // One voiceover text for N montages in a row, then a new one (1 = new every montage).
  scriptEvery: z.number().int().min(1).max(50).default(1),
  ctaType: z.enum(['article', 'direct', 'auto']).default('article'),
  directWord: z.string().max(50).nullish(),
  // Fish Audio voice ids rotated per montage: catalogue voices and/or hand-typed ids
  // (the latter are remembered in the tenant's voice library, see /voices).
  voiceIds: z.array(z.string().trim().regex(VOICE_ID_RE, 'Неверный формат ID голоса Fish Audio'))
    .max(20)
    .transform((ids) => [...new Set(ids)])
    .default([]),
  voiceSpeed: z.number().min(0.5).max(2).default(1),
  // Uniquify
  uniquifyMode: z.enum(['preserve_context']).default('preserve_context'), // montage already carries the voice
  stealthLevel: z.enum(['standard', 'maximum']).default('maximum'),
  variantsPerMontage: z.number().int().min(1).max(50).nullish(),
  // Publishing (phone farm)
  accountGroupId: z.string().uuid().nullish(),
  socialAccountIds: z.array(z.string().uuid()).default([]),
  platforms: z.array(z.enum(PLATFORMS)).default([]),
  publishTimes: z.array(z.string().regex(HHMM, 'Формат HH:MM')).min(1).max(12),
  timezone: z.string().max(50).default('Europe/Moscow'),
  jitterMinutes: z.number().int().min(0).max(60).default(20),
  staggerMinutes: z.number().int().min(3).max(120).default(7),
  minHealth: z.number().int().min(0).max(100).default(30),
  captionTemplate: z.string().max(2000).nullish(),
  hashtags: z.array(z.string().max(100)).max(30).default([]),
  bufferWindows: z.number().int().min(1).max(10).default(2),
  maxParallelBatches: z.number().int().min(1).max(5).default(2),
});
const UpdateBody = Shape.partial();

const VoiceBody = z.object({
  voiceId: z.string().trim().regex(VOICE_ID_RE, 'Неверный формат ID голоса Fish Audio'),
  name: z.string().trim().min(1).max(100).optional(),
  gender: z.enum(['male', 'female', 'unknown']).optional(),
});

/**
 * Hand-typed voice ids used in an autopilot go into the tenant's voice library, so they
 * are offered again next time. Catalogue voices are skipped; existing entries untouched.
 */
async function rememberVoices(tenantId: string, voiceIds: string[] | undefined): Promise<void> {
  const custom = (voiceIds ?? []).filter((id) => !voiceById(id));
  if (!custom.length) return;
  await db.tenantVoice.createMany({
    data: custom.map((voiceId) => ({ tenantId, voiceId, name: `Голос ${voiceId.slice(0, 8)}` })),
    skipDuplicates: true,
  });
}

function toMinutes(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

/** Normalize + validate publish windows. Returns sorted HH:MM list, errors and soft warnings. */
function checkWindows(times: string[], jitter: number): { times: string[]; error?: string; warnings: string[] } {
  const mins = [...new Set(times.map(toMinutes))].sort((a, b) => a - b);
  const norm = mins.map((m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  const warnings: string[] = [];
  if (mins.length > 1) {
    const gaps = mins.map((m, i) => (i === mins.length - 1 ? mins[0] + 1440 - m : mins[i + 1] - m));
    const minGap = Math.min(...gaps);
    if (minGap <= 2 * jitter + 1) {
      return { times: norm, warnings, error: `Окна слишком близко (${minGap} мин) для разброса ±${jitter} мин` };
    }
    if (minGap < 180) {
      warnings.push(`Между окнами ${minGap} мин: ферма держит ≥3 ч между постами одного аккаунта, поэтому часть постов сдвинется позже.`);
    }
  }
  return { times: norm, warnings };
}

function isValidTz(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

interface Targets {
  tenantId: string;
  accountGroupId?: string | null;
  socialAccountIds?: string[];
  platforms?: string[];
  minHealth?: number;
}

/**
 * Phone-farm accounts in scope + why each one can/can't post. Mirrors
 * eligibleAccounts() in the orchestrator loop (kept in sync by hand).
 */
async function scopeAccounts(t: Targets) {
  const targets = [
    ...(t.socialAccountIds?.length ? [{ id: { in: t.socialAccountIds } }] : []),
    ...(t.accountGroupId ? [{ accountGroupId: t.accountGroupId }] : []),
  ];
  const rows = await db.socialAccount.findMany({
    where: {
      tenantId: t.tenantId,
      authMethod: 'device',
      ...(t.platforms?.length ? { platform: { in: t.platforms as any } } : {}),
      ...(targets.length ? { OR: targets } : {}),
    },
    select: {
      id: true, platform: true, accountName: true, deviceId: true, isActive: true,
      healthScore: true, shadowBanDetected: true, warmupStatus: true,
      proxyUrl: true, proxyId: true,
      accountGroup: { select: { name: true, enforceWarmup: true } },
    },
    orderBy: { accountName: 'asc' },
  });
  const minHealth = t.minHealth ?? 30;
  return rows.map((a) => {
    const blockers: string[] = [];
    if (!a.isActive) blockers.push('отключён');
    if (!a.deviceId) blockers.push('телефон не привязан');
    if (a.shadowBanDetected) blockers.push('теневой бан');
    if (a.healthScore < minHealth) blockers.push(`health ${a.healthScore} < ${minHealth}`);
    if (a.warmupStatus === 'cold' && a.accountGroup?.enforceWarmup) blockers.push('не прогрет');
    let proxyHost: string | null = null;
    if (a.proxyUrl) {
      try {
        const u = new URL(a.proxyUrl.startsWith('http') ? a.proxyUrl : `http://${a.proxyUrl}`);
        proxyHost = `${u.hostname}:${u.port}`;
      } catch {
        proxyHost = a.proxyUrl.replace(/.*@/, '');
      }
    }
    return {
      id: a.id, platform: a.platform, accountName: a.accountName, deviceId: a.deviceId,
      group: a.accountGroup?.name ?? null, ok: blockers.length === 0, blockers,
      proxyUrl: a.proxyUrl,
      proxyHost,
    };
  });
}

async function sourceStats(tenantId: string, projectId: string, autopilotId?: string) {
  const pool = await db.sourceVideo.findMany({
    where: { tenantId, projectId, status: 'ready', isArchived: false, origin: 'upload', NOT: { storageKey: '' } },
    select: { id: true },
  });
  let fresh = pool.length;
  if (autopilotId && pool.length) {
    const used = new Set(
      (await db.autopilotBatch.findMany({
        where: { autopilotId, status: { not: 'failed' } },
        select: { sourceVideoIds: true },
      })).flatMap((b) => b.sourceVideoIds),
    );
    fresh = pool.filter((s) => !used.has(s.id)).length;
  }
  return { total: pool.length, fresh };
}

/**
 * Copies the state worker flagged as weak (≈ source re-encode / ≈ sibling) are never
 * published. Same filter as NOT_WEAK in apps/orchestrator/src/autopilot/loop.ts —
 * keep in sync so the UI count matches what the loop thinks is in stock.
 */
const NOT_WEAK = { NOT: { transforms: { path: ['uniqueness', 'ok'], equals: false } } } as const;

/** Unpublished, non-weak completed variants per autopilot — two queries for any number of autopilots. */
async function readyVariantsMap(autopilotIds: string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>(autopilotIds.map((id) => [id, 0]));
  if (!autopilotIds.length) return result;
  const batches = await db.autopilotBatch.findMany({
    where: { autopilotId: { in: autopilotIds }, status: 'ready', uniquifyJobId: { not: null } },
    select: { autopilotId: true, uniquifyJobId: true },
  });
  const jobToAutopilot = new Map<string, string>();
  for (const b of batches) if (b.uniquifyJobId) jobToAutopilot.set(b.uniquifyJobId, b.autopilotId);
  if (!jobToAutopilot.size) return result;
  const counts = await db.uniqueVariant.groupBy({
    by: ['uniquifyJobId'],
    where: {
      uniquifyJobId: { in: [...jobToAutopilot.keys()] },
      status: 'completed', outputKey: { not: null }, distributeItems: { none: {} }, ...NOT_WEAK,
    },
    _count: { _all: true },
  });
  for (const c of counts) {
    const apId = jobToAutopilot.get(c.uniquifyJobId);
    if (apId) result.set(apId, (result.get(apId) ?? 0) + c._count._all);
  }
  return result;
}

async function readyVariants(autopilotId: string): Promise<number> {
  return (await readyVariantsMap([autopilotId])).get(autopilotId) ?? 0;
}

/** «openrouter» = any LLM provider (OpenRouter or GPTunnel) is configured. */
async function aiKeyStatus() {
  const st = await aiStatus();
  return { openrouter: st.llmProviders.length > 0, fishAudio: st.fishAudio, llmProviders: st.llmProviders };
}

export async function autopilotRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  async function validateRefs(tenantId: string, b: Partial<z.infer<typeof Shape>>): Promise<string | null> {
    if (b.projectId) {
      const p = await db.project.findFirst({ where: { id: b.projectId, tenantId }, select: { id: true } });
      if (!p) return 'Проект не найден';
    }
    if (b.accountGroupId) {
      const g = await db.accountGroup.findFirst({ where: { id: b.accountGroupId, tenantId }, select: { id: true } });
      if (!g) return 'Группа аккаунтов не найдена';
    }
    if (b.socialAccountIds?.length) {
      const n = await db.socialAccount.count({ where: { id: { in: b.socialAccountIds }, tenantId } });
      if (n !== b.socialAccountIds.length) return 'Часть аккаунтов не принадлежит вам';
    }
    b.bgmKeys?.forEach((k) => assertOwnStorageKey(tenantId, k, 'bgmKeys'));
    if (b.timezone && !isValidTz(b.timezone)) return `Неизвестный часовой пояс: ${b.timezone}`;
    return null;
  }

  // ── Wizard metadata: projects with footage counts, voices, AI key status ──
  app.get('/meta', async (req) => {
    const { tenantId } = req.user;
    const projects = await db.project.findMany({
      where: { tenantId, isArchived: false },
      select: { id: true, name: true, description: true },
      orderBy: { createdAt: 'desc' },
    });
    const counts = await db.sourceVideo.groupBy({
      by: ['projectId'],
      where: { tenantId, status: 'ready', isArchived: false, origin: 'upload', NOT: { storageKey: '' } },
      _count: { _all: true },
    });
    const groups = await db.accountGroup.findMany({ where: { tenantId }, select: { id: true, name: true } });
    return {
      projects: projects.map((p) => ({ ...p, sourceCount: counts.find((c) => c.projectId === p.id)?._count._all ?? 0 })),
      groups,
      voices: FISH_VOICES,
      customVoices: await db.tenantVoice.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'asc' },
        select: { voiceId: true, name: true, gender: true },
      }),
      aiKeys: await aiKeyStatus(),
    };
  });

  // ── Voice library (hand-typed Fish Audio voice ids) ───────────────────────
  /**
   * Add (or rename / re-gender) a voice in the tenant library. When a Fish Audio key is
   * configured the id is checked against fish.audio first and its title is used as the
   * default name; an unknown id is rejected instead of failing later at TTS time.
   */
  app.post('/voices', async (req, reply) => {
    const { tenantId } = req.user;
    const b = VoiceBody.parse(req.body);
    if (voiceById(b.voiceId)) {
      return reply.code(400).send({ error: 'BadRequest', message: 'Этот голос уже есть во встроенном списке — просто выберите его' });
    }

    let fishName: string | undefined;
    let fishGender: 'male' | 'female' | 'unknown' | undefined;
    let warning: string | undefined;
    const fish = await getFishConfig();
    if (fish.apiKey) {
      try {
        const found = await fishGetVoice(fish, b.voiceId);
        if (!found) {
          return reply.code(400).send({ error: 'BadRequest', message: `Голос ${b.voiceId} не найден в Fish Audio — проверьте ID` });
        }
        fishName = found.name;
        if (found.gender !== 'unknown') fishGender = found.gender;
      } catch (err) {
        warning = 'Fish Audio сейчас недоступен — ID сохранён без проверки';
        logger.warn({ err: String(err), voiceId: b.voiceId }, 'autopilot: fish voice lookup failed');
      }
    } else {
      warning = 'Ключ Fish Audio не задан — ID сохранён без проверки';
    }

    const existing = await db.tenantVoice.findUnique({ where: { tenantId_voiceId: { tenantId, voiceId: b.voiceId } } });
    const voice = await db.tenantVoice.upsert({
      where: { tenantId_voiceId: { tenantId, voiceId: b.voiceId } },
      create: {
        tenantId,
        voiceId: b.voiceId,
        name: b.name ?? fishName ?? `Голос ${b.voiceId.slice(0, 8)}`,
        gender: b.gender ?? fishGender ?? 'unknown',
      },
      update: {
        // An auto-remembered placeholder name gets replaced by the Fish title.
        ...(b.name ? { name: b.name } : fishName && existing?.name.startsWith('Голос ') ? { name: fishName } : {}),
        ...(b.gender ? { gender: b.gender } : fishGender && existing?.gender === 'unknown' ? { gender: fishGender } : {}),
      },
      select: { voiceId: true, name: true, gender: true },
    });
    return reply.code(existing ? 200 : 201).send({ voice, ...(warning ? { warning } : {}) });
  });

  app.delete('/voices/:voiceId', async (req, reply) => {
    const { tenantId } = req.user;
    const { voiceId } = z.object({ voiceId: z.string().min(1).max(100) }).parse(req.params);
    await db.tenantVoice.deleteMany({ where: { tenantId, voiceId } });
    return reply.code(204).send();
  });

  // ── Readiness preview for the wizard ───────────────────────────────────────
  app.post('/preview', async (req) => {
    const { tenantId } = req.user;
    const b = UpdateBody.parse(req.body ?? {});
    const accounts = await scopeAccounts({ tenantId, ...b });
    const sources = b.projectId ? await sourceStats(tenantId, b.projectId) : { total: 0, fresh: 0 };
    const window = b.publishTimes?.length ? checkWindows(b.publishTimes, b.jitterMinutes ?? 20) : null;
    const eligible = accounts.filter((a) => a.ok).length;
    return {
      accounts,
      eligible,
      sources,
      postsPerDay: eligible * (window?.times.length ?? 0),
      windowError: window?.error ?? null,
      warnings: window?.warnings ?? [],
    };
  });

  // ── List ───────────────────────────────────────────────────────────────────
  app.get('/', async (req) => {
    const { tenantId } = req.user;
    const rows = await db.autopilot.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      include: { project: { select: { name: true } } },
    });
    const inflight = await db.autopilotBatch.groupBy({
      by: ['autopilotId'],
      where: { autopilotId: { in: rows.map((r) => r.id) }, status: { in: ['pending', 'scripting', 'analyzing', 'rendering', 'uniquifying'] } },
      _count: { _all: true },
    });
    const ready = await readyVariantsMap(rows.map((r) => r.id));
    const autopilots = rows.map((r) => ({
      ...r,
      inFlight: inflight.find((i) => i.autopilotId === r.id)?._count._all ?? 0,
      readyVariants: ready.get(r.id) ?? 0,
    }));
    return { autopilots };
  });

  // ── Detail ─────────────────────────────────────────────────────────────────
  app.get('/:id', async (req, reply) => {
    const { tenantId } = req.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const ap = await db.autopilot.findFirst({
      where: { id, tenantId },
      include: { project: { select: { id: true, name: true } } },
    });
    if (!ap) return reply.code(404).send({ error: 'NotFound' });

    const [
      batches,
      runs,
      accounts,
      sources,
      ready,
      farmProxyMode,
      totalDistCount,
      realPublishedCount,
      realScheduledCount,
      realPublishingCount,
      realFailedCount,
      verificationPendingCount,
      activeItems,
      recentPublishedItems,
    ] = await Promise.all([
      db.autopilotBatch.findMany({ where: { autopilotId: id }, orderBy: { createdAt: 'desc' }, take: 30 }),
      db.autopilotRun.findMany({ where: { autopilotId: id }, orderBy: { createdAt: 'desc' }, take: 80 }),
      scopeAccounts({ ...ap, tenantId }),
      sourceStats(tenantId, ap.projectId, ap.id),
      readyVariants(ap.id),
      deviceAgentClient.getProxyMode().catch(() => null),
      db.distributeItem.count({ where: { distributeJob: { autopilotId: id } } }),
      db.distributeItem.count({ where: { distributeJob: { autopilotId: id }, status: 'published' } }),
      db.distributeItem.count({ where: { distributeJob: { autopilotId: id }, status: 'scheduled' } }),
      db.distributeItem.count({ where: { distributeJob: { autopilotId: id }, status: 'publishing' } }),
      db.distributeItem.count({ where: { distributeJob: { autopilotId: id }, status: { in: ['failed', 'skipped'] } } }),
      db.distributeItem.count({ where: { distributeJob: { autopilotId: id }, status: 'failed', publishJob: { needsReview: true } } }),
      // All active in-flight / queued / failed items
      db.distributeItem.findMany({
        where: {
          distributeJob: { autopilotId: id },
          status: { in: ['publishing', 'scheduled', 'failed', 'skipped', 'pending'] },
        },
        orderBy: { scheduledAt: 'asc' },
        take: 60,
        select: {
          id: true, status: true, scheduledAt: true, publishedAt: true, error: true, createdAt: true,
          socialAccount: { select: { accountName: true, platform: true, deviceId: true } },
          publishJob: { select: { id: true, status: true, externalPostId: true, error: true, needsReview: true } },
          uniqueVariant: { select: { id: true, variantIndex: true, thumbnailKey: true, uniquifyJobId: true } },
        },
      }),
      // Recent successfully published items
      db.distributeItem.findMany({
        where: {
          distributeJob: { autopilotId: id },
          status: 'published',
        },
        orderBy: { publishedAt: 'desc' },
        take: 40,
        select: {
          id: true, status: true, scheduledAt: true, publishedAt: true, error: true, createdAt: true,
          socialAccount: { select: { accountName: true, platform: true, deviceId: true } },
          publishJob: { select: { id: true, status: true, externalPostId: true, error: true, needsReview: true } },
          uniqueVariant: { select: { id: true, variantIndex: true, thumbnailKey: true, uniquifyJobId: true } },
        },
      }),
    ]);

    const farmProxy = {
      configured: farmProxyMode?.hasSharedProxy ?? null,
      mode: farmProxyMode?.mode,
      trafficSaver: farmProxyMode?.trafficSaver,
      activeDeviceId: farmProxyMode?.activeDeviceId,
    };

    // Sort: publishing at top, then scheduled by time, then failed, then published
    const sortScore = (s: string) => {
      if (s === 'publishing') return 0;
      if (s === 'scheduled') return 1;
      if (s === 'pending') return 2;
      if (s === 'failed' || s === 'skipped') return 3;
      return 4;
    };
    const posts = [...activeItems, ...recentPublishedItems].sort((a, b) => {
      const scoreDiff = sortScore(a.status) - sortScore(b.status);
      if (scoreDiff !== 0) return scoreDiff;
      if (a.status === 'scheduled' && b.status === 'scheduled') {
        const ta = a.scheduledAt ? new Date(a.scheduledAt).getTime() : 0;
        const tb = b.scheduledAt ? new Date(b.scheduledAt).getTime() : 0;
        return ta - tb;
      }
      const ca = new Date(a.createdAt).getTime();
      const cb = new Date(b.createdAt).getTime();
      return cb - ca;
    });

    // Enrich batches with child-entity progress for the timeline.
    const ujIds = batches.map((b) => b.uniquifyJobId).filter((x): x is string => Boolean(x));
    const ujs = ujIds.length
      ? await db.uniquifyJob.findMany({ where: { id: { in: ujIds } }, select: { id: true, variantCount: true, completedCount: true, failedCount: true } })
      : [];
    const thumbs = new Map<string, string | null>();
    const epIds = batches.map((b) => b.editProjectId).filter((x): x is string => Boolean(x));
    if (epIds.length) {
      const clips = await db.editClip.findMany({
        where: { projectId: { in: epIds }, included: true },
        select: { projectId: true, thumbnailKey: true },
      });
      for (const c of clips) if (!thumbs.has(c.projectId)) thumbs.set(c.projectId, c.thumbnailKey);
    }
    const presign = async (key: string | null | undefined) =>
      key ? app.storage.presignedUrl(key, 3600).catch(() => null) : null;

    const activePublishing = posts.find((p) => p.status === 'publishing') ?? null;
    const activeBatch = batches.find((b) => !['ready', 'failed'].includes(b.status)) ?? null;

    // True cycle total: all active queue items + published posts
    const cycleTotal = realScheduledCount + realPublishingCount + realPublishedCount + realFailedCount;

    const redis = getRedis();
    const liveHash = await redis.hgetall(`autopilot:live:${id}`).catch(() => null);
    const liveActions: Array<{
      deviceId?: string;
      accountName?: string;
      platform?: string;
      step?: string;
      detail?: string;
      percent?: number;
      stage?: string;
      updatedAt?: number;
    }> = [];

    if (liveHash && Object.keys(liveHash).length > 0) {
      const cutoff = Date.now() - 120_000;
      for (const raw of Object.values(liveHash)) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed.updatedAt && parsed.updatedAt > cutoff) {
            liveActions.push(parsed);
          }
        } catch {}
      }
    }

    let liveAction = liveActions[0] ?? null;
    if (!liveAction) {
      const liveJson = await redis.get(`autopilot:live:${id}`).catch(() => null);
      if (liveJson) {
        try {
          liveAction = JSON.parse(liveJson);
          if (liveAction) liveActions.push(liveAction);
        } catch {}
      }
    }

    const liveProgress = {
      totalPosts: totalDistCount,
      scheduledCount: realScheduledCount,
      publishingCount: realPublishingCount,
      publishedCount: realPublishedCount,
      failedCount: realFailedCount,
      verificationPendingCount,
      cycleTotal: Math.max(cycleTotal, 1),
      isPublishing: realPublishingCount > 0,
      activeItem: activePublishing ? {
        id: activePublishing.id,
        accountName: activePublishing.socialAccount.accountName,
        platform: activePublishing.socialAccount.platform,
        deviceId: activePublishing.socialAccount.deviceId,
      } : null,
      activeBatch: activeBatch ? {
        id: activeBatch.id,
        status: activeBatch.status,
      } : null,
      activeDeviceId: farmProxy.activeDeviceId ?? null,
      currentAction: liveAction?.step ? `${liveAction.step}${liveAction.detail ? ` (${liveAction.detail})` : ''}` : null,
      liveAction,
      liveActions,
    };

    return {
      autopilot: ap,
      batches: await Promise.all(batches.map(async (b) => ({
        ...b,
        uniquify: ujs.find((u) => u.id === b.uniquifyJobId) ?? null,
        thumbnailUrl: await presign(b.editProjectId ? thumbs.get(b.editProjectId) : null),
      }))),
      runs,
      accounts,
      sources,
      readyVariants: ready,
      posts: await Promise.all(posts.map(async (p) => {
        const [thumbnailUrl, verification] = await Promise.all([
          presign(p.uniqueVariant.thumbnailKey),
          p.publishJob?.needsReview ? publishQueue.getJobState(`verify-${p.publishJob.id}`).catch(() => 'unknown') : null,
        ]);
        return {
          ...p, thumbnailUrl,
          canRetry: p.status === 'failed' && canRetryPublish(p.publishJob, p.error),
          verifyingAutomatically: verification === 'active' || verification === 'waiting' || verification === 'prioritized' || verification === 'delayed',
        };
      })),
      aiKeys: await aiKeyStatus(),
      farmProxy,
      liveProgress,
    };
  });

  // ── Create ─────────────────────────────────────────────────────────────────
  app.post('/', async (req, reply) => {
    const { tenantId } = req.user;
    const b = Shape.parse(req.body);
    const refErr = await validateRefs(tenantId, b);
    if (refErr) return reply.code(400).send({ error: 'BadRequest', message: refErr });
    const w = checkWindows(b.publishTimes, b.jitterMinutes);
    if (w.error) return reply.code(400).send({ error: 'BadRequest', message: w.error });

    const ap = await db.autopilot.create({
      data: { ...b, publishTimes: w.times, tenantId, status: 'draft' } as any,
    });
    await rememberVoices(tenantId, b.voiceIds);
    return reply.code(201).send({ autopilot: ap, warnings: w.warnings });
  });

  // ── Update ─────────────────────────────────────────────────────────────────
  app.patch('/:id', async (req, reply) => {
    const { tenantId } = req.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = UpdateBody.parse(req.body);
    const ap = await db.autopilot.findFirst({ where: { id, tenantId } });
    if (!ap) return reply.code(404).send({ error: 'NotFound' });
    const refErr = await validateRefs(tenantId, b);
    if (refErr) return reply.code(400).send({ error: 'BadRequest', message: refErr });

    let warnings: string[] = [];
    const data: Record<string, unknown> = { ...b };
    if (b.publishTimes || b.jitterMinutes !== undefined) {
      const w = checkWindows(b.publishTimes ?? ap.publishTimes, b.jitterMinutes ?? ap.jitterMinutes);
      if (w.error) return reply.code(400).send({ error: 'BadRequest', message: w.error });
      data.publishTimes = w.times;
      warnings = w.warnings;
    }
    // Schedule changed → let the loop recompute the next window.
    if (b.publishTimes || b.timezone || b.jitterMinutes !== undefined) data.nextWindowAt = null;

    const updated = await db.autopilot.update({ where: { id }, data: data as any });
    await rememberVoices(tenantId, b.voiceIds);
    return { autopilot: updated, warnings };
  });

  // ── Lifecycle ──────────────────────────────────────────────────────────────
  app.post('/:id/prepare', async (req, reply) => {
    const { tenantId } = req.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const changed = await db.autopilot.updateMany({
      where: { id, tenantId, status: { not: 'preparing' } },
      data: { status: 'preparing', nextWindowAt: null, preparationReport: { checkedAt: null, agentReachable: null, accounts: [] } },
    });
    if (!changed.count && !await db.autopilot.findFirst({ where: { id, tenantId }, select: { id: true } })) {
      return reply.code(404).send({ error: 'NotFound' });
    }
    return { ok: true, message: 'Подготовка включена. Очередь автопилота удерживается, начатые операции могут завершиться.' };
  });

  app.post('/:id/activate', async (req, reply) => {
    const { tenantId } = req.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const ap = await db.autopilot.findFirst({ where: { id, tenantId } });
    if (!ap) return reply.code(404).send({ error: 'NotFound' });
    if (ap.status === 'preparing') return reply.code(409).send({ error: 'Conflict', message: 'Сначала выключите подготовку аккаунтов' });

    const sources = await sourceStats(tenantId, ap.projectId, ap.id);
    if (sources.total === 0) {
      return reply.code(400).send({ error: 'BadRequest', message: 'В проекте нет исходных видео — загрузите footage в проект' });
    }
    const keys = await aiKeyStatus();
    if (!keys.fishAudio) {
      return reply.code(400).send({ error: 'BadRequest', message: 'Не задан ключ Fish Audio (Админ → Настройки → FISH_AUDIO_API_KEY) — без него нет озвучки' });
    }
    const accounts = await scopeAccounts({ ...ap, tenantId });
    const eligible = accounts.filter((a) => a.ok).length;
    const proxyMode = await deviceAgentClient.getProxyMode().catch(() => null);

    const updated = await db.autopilot.updateMany({
      where: { id, tenantId, status: { not: 'preparing' } },
      data: { status: 'active', consecutiveFailures: 0, lastError: null, nextWindowAt: null },
    });
    if (!updated.count) return reply.code(409).send({ error: 'Conflict', message: 'Состояние автопилота изменилось. Обновите страницу.' });
    await db.autopilotRun.create({
      data: { autopilotId: id, tenantId, kind: 'info', message: `Автопилот запущен (телефонов готово: ${eligible}, исходников: ${sources.total})` },
    });
    return {
      autopilot: await db.autopilot.findFirst({ where: { id, tenantId } }),
      warnings: [
        ...(eligible === 0 ? ['Нет готовых телефонов — монтаж начнётся, как только появится хотя бы один'] : []),
        ...(!keys.openrouter ? ['Ключ OpenRouter не задан — сценарии будут шаблонными'] : []),
        ...(proxyMode?.hasSharedProxy === false ? ['У плат стойки нет настроенных прокси'] : []),
      ],
    };
  });

  app.post('/:id/pause', async (req, reply) => {
    const { tenantId } = req.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const ap = await db.autopilot.findFirst({ where: { id, tenantId }, select: { id: true } });
    if (!ap) return reply.code(404).send({ error: 'NotFound' });
    const updated = await db.autopilot.update({ where: { id }, data: { status: 'paused' } });
    await db.autopilotRun.create({ data: { autopilotId: id, tenantId, kind: 'info', message: 'Автопилот поставлен на паузу' } });
    return { autopilot: updated };
  });

  /** One extra montage right now, regardless of buffer demand. */
  app.post('/:id/produce-now', async (req, reply) => {
    const { tenantId } = req.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const ap = await db.autopilot.findFirst({ where: { id, tenantId }, select: { status: true } });
    if (!ap) return reply.code(404).send({ error: 'NotFound' });
    if (ap.status !== 'active') return reply.code(400).send({ error: 'BadRequest', message: 'Сначала запустите автопилот' });
    await db.autopilot.update({ where: { id }, data: { forceProduce: true } });
    return { ok: true, message: 'Новый монтаж стартует в течение минуты' };
  });

  /** Open a publish window now or immediately retrigger waiting/stuck scheduled items. */
  app.post('/:id/publish-now', async (req, reply) => {
    const { tenantId } = req.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const ap = await db.autopilot.findFirst({ where: { id, tenantId }, select: { id: true, status: true, staggerMinutes: true } });
    if (!ap) return reply.code(404).send({ error: 'NotFound' });
    if (ap.status !== 'active') return reply.code(400).send({ error: 'BadRequest', message: 'Сначала запустите автопилот' });

    // Check if there are scheduled distribute items waiting or stuck
    const scheduledItems = await db.distributeItem.findMany({
      where: {
        distributeJob: { autopilotId: id },
        status: 'scheduled',
      },
      include: {
        publishJob: true,
        socialAccount: true,
        uniqueVariant: true,
      },
      orderBy: { scheduledAt: 'asc' },
    });

    if (scheduledItems.length > 0) {
      let retriggeredCount = 0;
      const now = new Date();

      for (const item of scheduledItems) {
        const post = item.publishJob;
        if (!post || post.needsReview || (post.status !== 'pending' && post.status !== 'scheduled')) continue;
        const queued = await publishQueue.getJob(post.id);
        const delay = retriggeredCount * 75_000;
        const scheduledAt = new Date(now.getTime() + delay);
        if (queued) {
          if (await queued.getState() !== 'delayed') continue;
          try { await queued.changeDelay(delay); }
          catch (err) {
            if (await queued.getState() !== 'delayed') continue;
            throw err;
          }
        } else {
          await enqueuePublish({ ...post, scheduledAt });
        }
        await db.$transaction([
          db.publishJob.updateMany({
            where: { id: post.id, status: { in: ['pending', 'scheduled'] } },
            data: { scheduledAt },
          }),
          db.distributeItem.updateMany({ where: { id: item.id, status: 'scheduled' }, data: { scheduledAt } }),
        ]);
        retriggeredCount++;
      }

      await db.autopilotRun.create({
        data: {
          autopilotId: id,
          tenantId,
          kind: 'info',
          message: `Мгновенный запуск: отправлено в работу ${retriggeredCount} постов из очереди`,
        },
      });

      return {
        ok: true,
        retriggeredCount,
        message: `Запущена публикация ${retriggeredCount} постов из очереди на стойку`,
      };
    }

    // Otherwise trigger a fresh window
    await db.autopilot.update({ where: { id }, data: { nextWindowAt: new Date() } });
    return { ok: true, message: 'Публикация готовых копий начнётся в течение минуты' };
  });

  /** Retry truly failed distribute items for this autopilot */
  app.post('/:id/retry-failed', async (req, reply) => {
    const { tenantId } = req.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const ap = await db.autopilot.findFirst({ where: { id, tenantId }, select: { id: true, name: true, status: true } });
    if (!ap) return reply.code(404).send({ error: 'NotFound' });
    if (ap.status === 'paused' || ap.status === 'preparing') {
      return reply.code(409).send({ error: 'Conflict', message: 'Возобновите автопилот перед повтором публикаций' });
    }

    // Only retry genuinely failed items. Do NOT retry already published posts,
    // and do NOT bypass safety limits by blindly publishing skipped items.
    const failedItems = await db.distributeItem.findMany({
      where: {
        distributeJob: { autopilotId: id },
        status: 'failed',
      },
      include: {
        socialAccount: true,
        uniqueVariant: true,
        publishJob: true,
      },
      take: 100,
    });

    // Filter out posts whose failure reason indicates they might already be live on profile (unconfirmed)
    // to prevent duplicate posting.
    const safeToRetry = failedItems.filter(item => canRetryPublish(item.publishJob, item.error));

    if (!safeToRetry.length) {
      return {
        ok: true,
        retriedCount: 0,
        skippedUnconfirmedCount: failedItems.length - safeToRetry.length,
        message: failedItems.length > 0
          ? 'Упавшие посты имеют статус «не подтверждено» и требуют ручной проверки профиля во избежание дублирования.'
          : 'Нет упавших публикаций для перезапуска',
      };
    }

    let retriedCount = 0;
    const now = new Date();

    for (const item of safeToRetry) {
      const scheduledAt = new Date(now.getTime() + retriedCount * 45_000);
      if (await retryPublishItem(item, scheduledAt)) retriedCount++;
    }

    await db.autopilotRun.create({
      data: {
        autopilotId: id,
        tenantId,
        kind: 'info',
        message: `Ручной перезапуск: ${retriedCount} упавших публикаций отправлены в очередь`,
      },
    });

    return {
      ok: true,
      retriedCount,
      message: `Перезапущено ${retriedCount} публикаций — выполнение началось`,
    };
  });

  /** Retry a single distribute item */
  app.post('/:id/posts/:distributeItemId/retry', async (req, reply) => {
    const { tenantId } = req.user;
    const { id, distributeItemId } = z.object({
      id: z.string().uuid(),
      distributeItemId: z.string().uuid(),
    }).parse(req.params);

    const ap = await db.autopilot.findFirst({ where: { id, tenantId }, select: { id: true, name: true, status: true } });
    if (!ap) return reply.code(404).send({ error: 'NotFound' });
    if (ap.status === 'paused' || ap.status === 'preparing') {
      return reply.code(409).send({ error: 'Conflict', message: 'Возобновите автопилот перед повтором публикации' });
    }

    const item = await db.distributeItem.findFirst({
      where: { id: distributeItemId, distributeJob: { autopilotId: id } },
      include: {
        socialAccount: true,
        uniqueVariant: true,
        publishJob: true,
      },
    });
    if (!item) return reply.code(404).send({ error: 'NotFound', message: 'Публикация не найдена' });

    if (item.status !== 'failed' || !canRetryPublish(item.publishJob, item.error)) {
      return reply.code(409).send({ error: 'Conflict', message: 'Доступен только повтор подтверждённого сбоя. Проверьте профиль.' });
    }
    const jobId = await retryPublishItem(item, new Date());
    if (!jobId) return reply.code(409).send({ error: 'Conflict', message: 'Статус публикации уже изменился' });

    await db.autopilotRun.create({
      data: {
        autopilotId: id,
        tenantId,
        kind: 'info',
        message: `Ручной перезапуск публикации на аккаунт «${item.socialAccount.accountName}»`,
      },
    });

    return {
      ok: true,
      message: `Публикация для ${item.socialAccount.accountName} перезапущена`,
    };
  });

  app.delete('/:id', async (req, reply) => {
    const { tenantId } = req.user;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const ap = await db.autopilot.findFirst({ where: { id, tenantId }, select: { id: true } });
    if (!ap) return reply.code(404).send({ error: 'NotFound' });
    await db.autopilot.delete({ where: { id } });
    return reply.code(204).send();
  });
}

type RetryItem = Prisma.DistributeItemGetPayload<{ include: { publishJob: true; socialAccount: true; uniqueVariant: true } }>;

function canRetryPublish(post: Pick<NonNullable<RetryItem['publishJob']>, 'status' | 'needsReview' | 'error'> | null, error: string | null) {
  return (!post || (post.status === 'failed' && !post.needsReview))
    && !/не подтвержд|появление в профиле ожидается|проверьте профиль вручную/i.test(`${error ?? ''} ${post?.error ?? ''}`);
}

async function retryPublishItem(item: RetryItem, scheduledAt: Date): Promise<string | null> {
  const previous = item.publishJob;
  if (previous) {
    const queued = await publishQueue.getJob(previous.id);
    if (queued && !['completed', 'failed', 'unknown'].includes(await queued.getState())) return null;
  }
  const post = await db.$transaction(async tx => {
    let job = previous;
    if (previous) {
      const claimed = await tx.publishJob.updateMany({
        where: { id: previous.id, status: 'failed', needsReview: false },
        data: { status: 'scheduled', scheduledAt, error: null, publishedAt: null },
      });
      if (!claimed.count) return null;
      job = { ...previous, scheduledAt };
    }
    const claimed = await tx.distributeItem.updateMany({
      where: { id: item.id, status: 'failed', distributeJob: { status: { not: 'cancelled' } } },
      data: { status: 'scheduled', scheduledAt, error: null, publishedAt: null },
    });
    if (!claimed.count) {
      if (previous) throw new PublishRetryConflict();
      return null;
    }
    if (!job) {
      job = await tx.publishJob.create({
        data: {
          tenantId: item.socialAccount.tenantId, socialAccountId: item.socialAccountId,
          uniqueVariantId: item.uniqueVariantId, platform: item.socialAccount.platform,
          caption: item.caption || item.uniqueVariant.generatedCaption || '',
          hashtags: item.hashtags, scheduledAt, status: 'scheduled',
        },
      });
      await tx.distributeItem.update({ where: { id: item.id }, data: { publishJobId: job.id } });
    }
    await tx.distributeJob.updateMany({
      where: { id: item.distributeJobId, status: { not: 'cancelled' }, failedCount: { gt: 0 } },
      data: { failedCount: { decrement: 1 }, status: 'distributing', completedAt: null },
    });
    return job;
  }).catch(err => {
    if (err instanceof PublishRetryConflict) return null;
    throw err;
  });
  if (!post) return null;
  await enqueuePublish(post).catch(err => logger.warn({ err, publishJobId: post.id }, 'Publish retry stored for queue recovery'));
  return post.id;
}

class PublishRetryConflict extends Error {}

function enqueuePublish(post: Pick<NonNullable<RetryItem['publishJob']>, 'id' | 'tenantId' | 'videoId' | 'uniqueVariantId' | 'socialAccountId' | 'platform' | 'scheduledAt'>) {
  return addOrReplace(publishQueue, `publish:${post.id}`, {
    publishJobId: post.id, tenantId: post.tenantId, platform: post.platform,
    socialAccountId: post.socialAccountId, videoId: post.videoId ?? undefined,
    uniqueVariantId: post.uniqueVariantId ?? undefined, scheduledAt: post.scheduledAt?.toISOString(),
  }, { jobId: post.id, delay: Math.max(0, (post.scheduledAt?.getTime() ?? 0) - Date.now()) });
}
