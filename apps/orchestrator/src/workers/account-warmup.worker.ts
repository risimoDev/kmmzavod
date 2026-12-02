/**
 * Legacy Instagram private worker. Physical board preparation runs separately.
 *
 * Промоушен статуса:
 *   cold    → warming — после первого успешного прогрева
 *   warming → warm    — после WARM_MIN_ACTIONS прогревов И WARM_MIN_DAYS дней
 *                       с первого прогрева
 *
 * Задачи ставит scheduler.worker (~раз в сутки на аккаунт, с джиттером).
 */
import { Worker, UnrecoverableError, type ConnectionOptions, type Job } from 'bullmq';
import { QUEUES, type AccountWarmupPayload } from '@kmmzavod/queue';
import type { PrismaClient } from '@kmmzavod/db';
import { logger as rootLogger } from '../logger';
import { decrypt, encrypt } from '../lib/crypto';
import { publisherService, describePublisherError } from '../services/publisher';
import { deviceAgentService, describeDeviceAgentError } from '../services/device-agent';
import { isInfrastructureError } from './publish.worker';

const logger = rootLogger.child({ worker: 'account-warmup' });

/**
 * Records a failed warmup on the account. healthScore is lowered only once per job
 * (final attempt) and only for account/platform-side failures — a farm/publisher outage
 * must not sink every account below the 30-point floor.
 */
async function recordWarmupFailure(
  db: PrismaClient,
  job: Job<AccountWarmupPayload>,
  err: unknown,
  socialAccountId: string,
  lastError: string,
  rawMessage: string,
): Promise<void> {
  const maxAttempts = job.opts?.attempts ?? 1;
  const isFinal = err instanceof UnrecoverableError || job.attemptsMade + 1 >= maxAttempts;
  const penalize = isFinal && !isInfrastructureError(rawMessage);

  await db.socialAccount.update({
    where: { id: socialAccountId },
    data: {
      lastError: lastError.slice(0, 1000),
      ...(penalize ? { healthScore: { decrement: 5 } } : {}),
    },
  });
  if (penalize) {
    await db.socialAccount.updateMany({
      where: { id: socialAccountId, healthScore: { lt: 0 } },
      data: { healthScore: 0 },
    });
  }
}

/** Minimum successful warmup sessions before an account can become warm. */
const WARM_MIN_ACTIONS = 5;
/** Minimum days since the first warmup before an account can become warm. */
const WARM_MIN_DAYS = 5;

interface Deps {
  db: PrismaClient;
  connection: ConnectionOptions;
}

export function createAccountWarmupWorker(deps: Deps): Worker {
  const { db, connection } = deps;

  return new Worker<AccountWarmupPayload>(
    QUEUES['account-warmup'].name,
    async (job) => {
      const { socialAccountId, tenantId } = job.data;

      const account = await db.socialAccount.findUnique({
        where: { id: socialAccountId },
      });
      if (!account || account.tenantId !== tenantId) {
        logger.warn({ socialAccountId }, 'Warmup: account not found, skipping');
        return;
      }
      if (!account.isActive) {
        logger.info({ socialAccountId, platform: account.platform }, 'Warmup: account inactive, skipping');
        return;
      }

      // ── Physical board path (device automation) ────────────────────────────
      if (account.authMethod === 'device') {
        if (!account.deviceId) {
          logger.info({ socialAccountId }, 'Warmup: no board bound, skipping');
          return;
        }
        if (account.platform !== 'tiktok' && account.platform !== 'instagram') {
          logger.info({ socialAccountId, platform: account.platform }, 'Warmup: platform not supported');
          return;
        }
        if (!account.warmupEnabled && job.data.mode !== 'manual') {
          logger.info({ socialAccountId }, 'Warmup: disabled for account, skipping');
          return;
        }

        let username = account.accountName;
        if (account.sessionData) {
          try {
            const creds = JSON.parse(decrypt(account.sessionData)) as { username?: string };
            if (typeof creds.username === 'string' && creds.username.trim()) username = creds.username.trim();
          } catch { /* keep accountName */ }
        }

        try {
          const res = await deviceAgentService.warmup({
            deviceId: account.deviceId,
            platform: account.platform as 'tiktok' | 'instagram',
            username,
            niche: account.niche ?? undefined,
            status: (account.warmupStatus as 'cold' | 'warming' | 'warm') ?? 'cold',
          });
          if (!res.ok) throw new Error(res.detail || 'прогрев на плате не удался');

          const now = new Date();
          const warmupStartedAt = account.warmupStartedAt ?? now;
          const warmupCount = account.warmupCount + 1;
          let warmupStatus = account.warmupStatus;
          if (warmupStatus === 'cold') {
            warmupStatus = 'warming';
          } else if (warmupStatus === 'warming') {
            const daysSinceStart = (now.getTime() - warmupStartedAt.getTime()) / 86_400_000;
            if (warmupCount >= WARM_MIN_ACTIONS && daysSinceStart >= WARM_MIN_DAYS) warmupStatus = 'warm';
          }

          await db.socialAccount.update({
            where: { id: socialAccountId },
            data: {
              warmupStatus,
              warmupStartedAt,
              lastWarmupAt: now,
              warmupCount,
              healthScore: Math.min(100, account.healthScore + 2),
              lastError: null,
              ...(res.profile?.filled.length ? { profileFilledAt: now } : {}),
            },
          });
          logger.info({ socialAccountId, stats: res.stats, filled: res.profile?.filled }, 'Warmup: device session done');
        } catch (err: unknown) {
          const errorMsg = describeDeviceAgentError(err);
          await recordWarmupFailure(db, job, err, socialAccountId, `warmup: ${errorMsg}`, errorMsg);
          logger.error({ socialAccountId, err: errorMsg }, 'Warmup: device session failed');
          throw new Error(`warmup-device: ${errorMsg}`);
        }
        return;
      }

      // ── Private publisher path (instagrapi) ───────────────────────────────
      if (account.authMethod !== 'private' || account.platform !== 'instagram') {
        logger.info({ socialAccountId, platform: account.platform, authMethod: account.authMethod }, 'Warmup: not applicable, skipping');
        return;
      }

      let sessionData: Record<string, unknown> = {};
      if (account.sessionData) {
        try {
          sessionData = JSON.parse(decrypt(account.sessionData));
        } catch (e) {
          throw new Error(`Warmup: cannot read stored session (${(e as Error).message})`);
        }
      }

      try {
        const result = await publisherService.instagramWarmup({
          proxyUrl: account.proxyUrl,
          deviceFingerprint: account.deviceFingerprint as Record<string, unknown> | null,
          sessionData,
          likeCount: 2 + Math.floor(Math.random() * 3), // 2–4 likes, human-ish
        });

        const now = new Date();
        const warmupStartedAt = account.warmupStartedAt ?? now;
        const warmupCount = account.warmupCount + 1;

        // Promotion rules
        let warmupStatus = account.warmupStatus;
        if (warmupStatus === 'cold') {
          warmupStatus = 'warming';
        } else if (warmupStatus === 'warming') {
          const daysSinceStart = (now.getTime() - warmupStartedAt.getTime()) / 86_400_000;
          if (warmupCount >= WARM_MIN_ACTIONS && daysSinceStart >= WARM_MIN_DAYS) {
            warmupStatus = 'warm';
          }
        }

        await db.socialAccount.update({
          where: { id: socialAccountId },
          data: {
            warmupStatus,
            warmupStartedAt,
            lastWarmupAt: now,
            warmupCount,
            ...(result.sessionData && Object.keys(result.sessionData).length > 0
              ? { sessionData: encrypt(JSON.stringify(result.sessionData)) }
              : {}),
          },
        });

        logger.info(
          { socialAccountId, actions: result.actions, warmupCount, warmupStatus },
          'Warmup: success',
        );
      } catch (err: unknown) {
        const errorMsg = describePublisherError(err);
        // Login challenges / blocks during warmup are an early health signal.
        await recordWarmupFailure(db, job, err, socialAccountId, `warmup: ${errorMsg}`, errorMsg);
        logger.error({ socialAccountId, err: errorMsg }, 'Warmup: failed');
        throw new Error(`warmup-instagram: ${errorMsg}`);
      }
    },
    {
      connection,
      concurrency: QUEUES['account-warmup'].concurrency,
    },
  );
}
