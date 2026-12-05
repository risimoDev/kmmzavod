/**
 * Uniquify-render worker (montage pipeline).
 *
 * Renders one unique montage variant. The shared voiceover + subtitle transcript
 * are read from the UniquifyJob (generated once in the analyze step); the payload
 * carries only the per-variant uniqueness levers (montage seed, BGM, style).
 * No AI calls happen here — producing N variants is N FFmpeg renders, 0 tokens.
 */

import { Worker, Queue, UnrecoverableError, type ConnectionOptions } from 'bullmq';
import axios from 'axios';
import {
  QUEUES,
  type UniquifyRenderJobPayload,
  type UniquifyStateJobPayload,
  type SubtitleLine,
} from '@kmmzavod/queue';
import type { PrismaClient } from '@kmmzavod/db';
import { logger } from '../logger';
import { internalHttp } from '../services/internal-http';

interface Deps {
  db: PrismaClient;
  videoProcessorUrl: string;
  uniquifyStateQueue: Queue<UniquifyStateJobPayload>;
  connection: ConnectionOptions;
}

function describeAxios(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const data = err.response?.data;
    if (typeof data === 'object' && data !== null) {
      const detail = (data as any).detail || (data as any).message || (data as any).error;
      if (detail) {
        return typeof detail === 'string' ? detail : JSON.stringify(detail);
      }
      return `HTTP ${status ?? '?'}: ${JSON.stringify(data).slice(0, 800)}`;
    }
    const body = typeof data === 'string' ? data : err.message;
    return `HTTP ${status ?? '?'}: ${String(body).slice(0, 800)}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export function createUniquifyRenderWorker(deps: Deps): Worker {
  const { db, videoProcessorUrl, uniquifyStateQueue, connection } = deps;

  return new Worker<UniquifyRenderJobPayload>(
    QUEUES['uniquify-render'].name,
    async (job) => {
      const {
        uniquifyJobId,
        variantId,
        tenantId,
        sourceStorageKeys,
        outputKey,
        seed,
        subtitleStyle,
        bgmStorageKey,
        bgmVolume,
        voiceoverVolume,
        width,
        height,
        fps,
        beatSync,
        sceneBreaks,
      } = job.data;

      logger.info({ variantId, uniquifyJobId, seed }, 'Uniquify-render: starting');

      const uniquifyJob = await db.uniquifyJob.findUniqueOrThrow({
        where: { id: uniquifyJobId },
        select: { status: true, voiceoverKey: true, transcript: true, config: true },
      });
      const variantRow = await db.uniqueVariant.findUnique({
        where: { id: variantId },
        select: { transforms: true },
      });
      if (uniquifyJob.status === 'cancelled') {
        logger.info({ uniquifyJobId, variantId }, 'Uniquify-render: job cancelled, aborting');
        return;
      }

      await db.uniqueVariant.update({ where: { id: variantId }, data: { status: 'rendering' } });

      try {
        const subtitles = (uniquifyJob.transcript ?? []) as unknown as SubtitleLine[];
        const mode = job.data.mode ?? 'preserve_context';

        const renderResp = await internalHttp.post<{
          output_key: string;
          thumbnail_key: string | null;
          duration_sec: number;
          file_size_bytes: number;
          width: number;
          height: number;
          phash: string | null;
          segment_count: number;
          recipe?: Record<string, unknown> | null;
          signature?: { visual?: string; audio?: string } | null;
          uniqueness?: Record<string, unknown> | null;
        }>(`${videoProcessorUrl}/uniquify/render`, {
          variant_id: variantId,
          uniquify_job_id: uniquifyJobId,
          tenant_id: tenantId,
          mode,
          source_storage_keys: sourceStorageKeys,
          voiceover_storage_key: uniquifyJob.voiceoverKey ?? null,
          output_key: outputKey,
          seed,
          width,
          height,
          fps,
          subtitles,
          subtitle_style: subtitleStyle,
          bgm_storage_key: bgmStorageKey ?? null,
          bgm_volume: bgmVolume,
          voiceover_volume: voiceoverVolume,
          beat_sync: beatSync,
          stealth_level: (job.data as any).stealthLevel ?? (job.data as any).stealth_level ?? 'maximum',
          allow_mirror: (job.data as any).allowMirror === true,
          frame_layout: (job.data as any).frameLayout ?? 'auto',
          preserve_montage: (uniquifyJob.config as Record<string, unknown> | null)?.preserveMontage === true,
          scene_breaks: sceneBreaks ?? [],
        }, { timeout: 900_000 });

        const result = renderResp.data;

        await db.uniqueVariant.update({
          where: { id: variantId },
          data: {
            status: 'completed',
            error: null,
            outputKey: result.output_key,
            outputUrl: result.output_key,
            thumbnailKey: result.thumbnail_key,
            durationSec: result.duration_sec,
            fileSizeBytes:
              result.file_size_bytes != null ? BigInt(Math.round(result.file_size_bytes)) : null,
            width: result.width,
            height: result.height,
            pHash: result.phash ?? null,
            // Full per-variant recipe + fingerprint + distance from the source;
            // sibling distances are added by the state worker when the job ends.
            transforms: {
              ...((variantRow?.transforms ?? {}) as object),
              ...(result.recipe ? { recipe: result.recipe } : {}),
              ...(result.signature ? { signature: result.signature } : {}),
              ...(result.uniqueness ? { uniqueness: result.uniqueness } : {}),
            } as object,
          },
        });

        await uniquifyStateQueue.add(
          `uniquify-state-${variantId}`,
          { uniquifyJobId, variantId, tenantId, status: 'completed' } satisfies UniquifyStateJobPayload,
          QUEUES['uniquify-state'].defaultJobOptions,
        );

        logger.info(
          { variantId, uniquifyJobId, outputKey: result.output_key, segments: result.segment_count },
          'Uniquify-render: variant completed',
        );
      } catch (err: unknown) {
        const errorMsg = describeAxios(err);
        const maxAttempts = job.opts?.attempts ?? 1;
        // UnrecoverableError: BullMQ will not retry it regardless of attempts left.
        const isFinal = err instanceof UnrecoverableError || job.attemptsMade + 1 >= maxAttempts;
        logger.error({ variantId, uniquifyJobId, err: errorMsg, attempt: job.attemptsMade + 1, maxAttempts }, 'Uniquify-render: variant failed');

        if (!isFinal) {
          // BullMQ will retry: keep the variant in-progress and emit no state event, so
          // uniquify-state (which counts variant rows) does not finalize the job early.
          await db.uniqueVariant.update({
            where: { id: variantId },
            data: { status: 'rendering', error: `Попытка ${job.attemptsMade + 1}/${maxAttempts}: ${errorMsg}`.slice(0, 2000) },
          }).catch(() => {});
          throw err;
        }

        await db.uniqueVariant.update({
          where: { id: variantId },
          data: { status: 'failed', error: errorMsg },
        });
        await uniquifyStateQueue.add(
          `uniquify-state-fail-${variantId}`,
          { uniquifyJobId, variantId, tenantId, status: 'failed', error: errorMsg } satisfies UniquifyStateJobPayload,
          QUEUES['uniquify-state'].defaultJobOptions,
        );
        throw err;
      }
    },
    {
      connection,
      concurrency: QUEUES['uniquify-render'].concurrency,
    },
  );
}
