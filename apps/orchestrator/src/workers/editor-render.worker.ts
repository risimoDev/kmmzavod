/**
 * Editor-render worker (smart cutting / montage pipeline).
 *
 * Renders the user-confirmed (included) clips of an EditProject: presigns the
 * sources (+ optional shared voiceover / BGM for audio_mode=replace), calls the
 * editor /render endpoint, persists output keys + metadata onto the EditClip rows,
 * and — for mode=uniquify_source — promotes each output to a SourceVideo so it is
 * immediately selectable in the uniquification pipeline.
 */

import { Worker, UnrecoverableError, type ConnectionOptions } from 'bullmq';
import { QUEUES, type EditorRenderJobPayload } from '@kmmzavod/queue';
import type { PrismaClient } from '@kmmzavod/db';
import type { MinioStorageClient } from '@kmmzavod/storage';
import { logger } from '../logger';
import { montageOptions } from '@kmmzavod/ai';
import {
  editorService, describeEditorError,
  type EditMode, type EditAudioMode, type EditAspect, type EditGeometry, type EdlClip,
} from '../services/editor';

interface Deps {
  db: PrismaClient;
  storage: MinioStorageClient;
  connection: ConnectionOptions;
}

export function createEditorRenderWorker(deps: Deps): Worker {
  const { db, storage, connection } = deps;

  return new Worker<EditorRenderJobPayload>(
    QUEUES['editor-render'].name,
    async (job) => {
      const { projectId, tenantId } = job.data;
      logger.info({ projectId }, 'Editor-render: starting');

      const project = await db.editProject.findUniqueOrThrow({ where: { id: projectId, tenantId } });
      const sources = await db.editSource.findMany({ where: { projectId }, orderBy: { order: 'asc' } });
      const clipRows = await db.editClip.findMany({
        where: { projectId, included: true },
        orderBy: { order: 'asc' },
      });
      if (clipRows.length === 0) throw new Error('editor-render: no included clips');

      await db.editProject.update({ where: { id: projectId }, data: { status: 'rendering', error: null } });

      try {
        const config = (project.config ?? {}) as Record<string, unknown>;
        const montage = montageOptions(config.montageOptions);
        const sourceUrls = await Promise.all(sources.map((s) => storage.presignedUrl(s.storageKey, 3600)));

        const voiceoverKey = typeof config.voiceoverKey === 'string' ? config.voiceoverKey : undefined;
        const bgmKey = typeof config.bgmKey === 'string' ? config.bgmKey : undefined;
        const voiceoverUrl = voiceoverKey ? await storage.presignedUrl(voiceoverKey, 3600) : null;
        const bgmUrl = bgmKey ? await storage.presignedUrl(bgmKey, 3600) : null;

        const clips: EdlClip[] = await Promise.all(clipRows.map(async (row, i) => {
          const edl = (row.edl ?? {}) as Partial<EdlClip> & {
            voiceover?: { key?: string; text?: string } | null;
          };
          // Per-clip voiceover from the AI studio (stored in the EDL).
          const clipVoiceKey = typeof edl.voiceover?.key === 'string' ? edl.voiceover.key : null;
          let segments = Array.isArray(edl.segments)
            ? edl.segments.filter((s) => s && typeof s.src_idx === 'number' && Number(s.end) > Number(s.start))
            : [];
          if (segments.length === 0) {
            const dur = Math.max(1, Number(row.durationSec) || 5);
            segments = [{ src_idx: 0, start: 0, end: dur, score: 0 }];
          }
          return {
            title: row.title || edl.title || `Clip ${i + 1}`,
            included: true,
            order: row.order,
            segments,
            transcript_snippet: edl.transcript_snippet ?? row.transcriptSnippet ?? '',
            subtitles: Array.isArray(edl.subtitles) ? edl.subtitles : null,
            transitions: typeof edl.transitions === 'boolean' ? edl.transitions : null,
            voiceover_url: clipVoiceKey ? await storage.presignedUrl(clipVoiceKey, 3600) : null,
            voiceover_text: clipVoiceKey ? String(edl.voiceover?.text ?? '') : '',
          };
        }));

        const result = await editorService.render({
          projectId,
          tenantId,
          mode: project.mode as EditMode,
          outputKeyPrefix: `tenants/${tenantId}/editor/${projectId}`,
          sourceUrls,
          clips,
          aspect: project.aspect as EditAspect,
          fps: project.fps,
          smartCrop: project.smartCrop,
          audioMode: project.audioMode as EditAudioMode,
          subtitleStyle: project.subtitleStyle,
          dynamicSubtitles: montage.dynamicSubtitles,
          transition: montage.transition,
          trimVoiceIntro: montage.expressiveVoice || montage.hook === 'yasumo',
          voiceoverUrl,
          bgmUrl,
          geometry: project.geometry as EditGeometry,
          seed: typeof config.seed === 'number' ? Math.trunc(config.seed) : 0,
          voiceoverText: typeof config.voiceoverText === 'string' ? config.voiceoverText : '',
        });

        const workspaceProjectId = typeof config.workspaceProjectId === 'string' ? config.workspaceProjectId : null;
        // Autopilot masters are visible in the project; the source pool uses uploads only.
        const isAutopilot = typeof config.autopilotBatchId === 'string' && Boolean(await db.autopilotBatch.findFirst({
          where: { id: config.autopilotBatchId, editProjectId: projectId, tenantId }, select: { id: true },
        }));

        // Persist outputs onto the included clip rows (aligned by index).
        for (let i = 0; i < result.clips.length; i++) {
          const out = result.clips[i];
          const row = clipRows[i];
          if (!row) continue;

          // Create a ready SourceVideo for each master clip linked to the workspace project
          // Idempotent: the editor writes to a deterministic key (<prefix>/clip_NNN.mp4), so a
          // retry (or re-render) of this project reuses the SourceVideo of that file instead
          // of piling up duplicates.
          const svData = {
            projectId: workspaceProjectId,
            origin: isAutopilot ? 'autopilot' : 'editor',
            title: out.title || `${project.name} (Мастер #${i + 1})`,
            status: 'ready' as const,
            mimeType: 'video/mp4',
            fileSizeBytes: BigInt(out.file_size_bytes ?? 0),
            durationSec: out.duration_sec,
            width: out.width,
            height: out.height,
            error: null,
          };
          const existingSv = (row.outputSourceVideoId
            ? await db.sourceVideo.findFirst({ where: { id: row.outputSourceVideoId, tenantId, storageKey: out.output_key }, select: { id: true } })
            : null)
            ?? await db.sourceVideo.findFirst({ where: { tenantId, storageKey: out.output_key }, select: { id: true } });
          const sv = existingSv
            ? await db.sourceVideo.update({ where: { id: existingSv.id }, data: svData })
            : await db.sourceVideo.create({ data: { ...svData, tenantId, storageKey: out.output_key } });

          await db.editClip.update({
            where: { id: row.id },
            data: {
              outputKey: out.output_key,
              thumbnailKey: out.thumbnail_key ?? null,
              durationSec: out.duration_sec,
              phash: out.phash ?? null,
              outputSourceVideoId: sv.id,
            },
          });
        }

        await db.editProject.update({ where: { id: projectId }, data: { status: 'completed' } });
        logger.info({ projectId, rendered: result.clips.length }, 'Editor-render: complete');

        if (!isAutopilot) await db.notification.create({
          data: {
            tenantId,
            type: 'system',
            title: 'Монтаж успешно завершён!',
            body: `Проект "${project.name}": отрендерено ${result.clips.length} мастер-роликов, сохранённых в проекте.`,
            actionUrl: workspaceProjectId ? `/projects?selected=${workspaceProjectId}` : `/editor/${projectId}`,
          },
        }).catch(() => {});
      } catch (err: unknown) {
        const errorMsg = err && typeof err === 'object' && 'isAxiosError' in err
          ? describeEditorError(err)
          : err instanceof Error ? err.message : String(err);
        const maxAttempts = job.opts?.attempts ?? 1;
        // UnrecoverableError: BullMQ will not retry it regardless of attempts left.
        const isFinal = err instanceof UnrecoverableError || job.attemptsMade + 1 >= maxAttempts;
        logger.error({ projectId, err: errorMsg, attempt: job.attemptsMade + 1, maxAttempts }, 'Editor-render: failed');

        if (!isFinal) {
          // BullMQ will retry: keep the project in-progress so nothing downstream
          // (autopilot loop) treats this attempt as terminal. The retry resets `error`.
          await db.editProject.update({
            where: { id: projectId },
            data: { status: 'rendering', error: `Попытка ${job.attemptsMade + 1}/${maxAttempts}: ${errorMsg}`.slice(0, 2000) },
          }).catch(() => {});
          throw err;
        }

        await db.editProject.update({ where: { id: projectId }, data: { status: 'failed', error: errorMsg } });

        await db.notification.create({
          data: {
            tenantId,
            type: 'job_failed',
            title: 'Ошибка монтажа видео',
            body: `Проект "${project.name}": ${errorMsg}`,
            actionUrl: `/editor/${projectId}`,
          },
        }).catch(() => {});
        throw err;
      }
    },
    {
      connection,
      concurrency: QUEUES['editor-render'].concurrency,
    },
  );
}
