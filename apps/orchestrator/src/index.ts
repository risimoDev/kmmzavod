/**
 * Главная точка входа оркестратора.
 * Запускает все BullMQ workers и обслуживает pipeline AI-задач.
 *
 * Порядок завершения: SIGTERM → graceful close workers → закрыть Redis/DB
 */
import { Queue } from 'bullmq';
import OpenAI from 'openai';

import { config } from './config';
import { logger } from './logger';
import { getRedisConnection } from './lib/redis';
import { db } from './lib/db';

import { HeyGenClient, RunwayClient, ImageGenClient, type ImageGenProvider } from './clients';
import { MinioStorageClient } from '@kmmzavod/storage';
import { QUEUES } from '@kmmzavod/queue';
import type {
  GptScriptJobPayload,
  HeygenRenderJobPayload,
  RunwayClipJobPayload,
  ImageGenJobPayload,
  VideoComposeJobPayload,
  PipelineStateJobPayload,
  PipelineJobPayload,
  PublishJobPayload,
  UniquifyAnalyzeJobPayload,
  UniquifyRenderJobPayload,
  UniquifyStateJobPayload,
  DistributeJobPayload,
  ShadowBanCheckPayload,
  AccountWarmupPayload,
  AnalyticsCollectPayload,
  AnalyticsAiPayload,
  EditorAnalyzeJobPayload,
  EditorRenderJobPayload,
  AutopilotProducePayload,
} from '@kmmzavod/queue';

import { createGptScriptWorker } from './workers/gpt-script.worker';
import { createHeygenRenderWorker } from './workers/heygen-render.worker';
import { createRunwayClipWorker } from './workers/runway-clip.worker';
import { createImageGenWorker } from './workers/image-gen.worker';
import { createVideoComposeWorker } from './workers/video-compose.worker';
import { createPipelineStateWorker, setPipelineStatus } from './workers/pipeline-state.worker';
import { createPublishWorker } from './workers/publish.worker';
import { createSchedulerWorker } from './workers/scheduler.worker';
import { deliverQueueIntents } from './lib/queue-intents';
import { createUniquifyAnalyzeWorker } from './workers/uniquify-analyze.worker';
import { createUniquifyRenderWorker } from './workers/uniquify-render.worker';
import { createUniquifyStateWorker } from './workers/uniquify-state.worker';
import { createEditorAnalyzeWorker } from './workers/editor-analyze.worker';
import { createEditorRenderWorker } from './workers/editor-render.worker';
import { createDistributeWorker } from './workers/distribute.worker';
import { createShadowBanWorker } from './workers/shadow-ban.worker';
import { createAccountWarmupWorker } from './workers/account-warmup.worker';
import { createAnalyticsCollectWorker } from './workers/analytics-collect.worker';
import { createAnalyticsAiWorker } from './workers/analytics-ai.worker';
import { createAutopilotProduceWorker } from './workers/autopilot-produce.worker';
import { startPipeline } from './pipeline/coordinator';
import { loadProxyConfig } from './lib/proxy';

async function main() {
  logger.info('Orchestrator запускается...');

  // ── Загрузка прокси из AdminSetting (с фоновым обновлением каждые 60с) ──
  await loadProxyConfig();

  // ── Внешние зависимости ───────────────────────────────────────────────────
  const connection = getRedisConnection();

  const openai = new OpenAI({
    apiKey: config.GPTUNNEL_API_KEY,
    baseURL: config.GPTUNNEL_BASE_URL,
  });
  const heygen = new HeyGenClient(config.HEYGEN_API_KEY);
  const runway = new RunwayClient(config.RUNWAY_API_KEY);
  const imageGenApiKey = config.IMAGE_GEN_PROVIDER === 'runway'
    ? config.RUNWAY_API_KEY
    : config.IMAGE_GEN_PROVIDER === 'gemini'
    ? (config.GEMINI_API_KEY ?? config.IMAGE_GEN_API_KEY)
    : config.IMAGE_GEN_PROVIDER === 'gptunnel'
    ? config.GPTUNNEL_API_KEY
    : config.IMAGE_GEN_API_KEY;
  const imageGen = new ImageGenClient(
    config.IMAGE_GEN_PROVIDER as ImageGenProvider,
    imageGenApiKey,
    config.GEMINI_API_KEY, // fallback key for any provider
    config.IMAGE_GEN_PROVIDER === 'gptunnel' ? { baseUrl: config.GPTUNNEL_BASE_URL } : undefined,
  );

  const storage = new MinioStorageClient({
    endPoint: config.MINIO_ENDPOINT,
    port: config.MINIO_PORT,
    useSSL: config.MINIO_USE_SSL,
    accessKey: config.MINIO_ACCESS_KEY,
    secretKey: config.MINIO_SECRET_KEY,
    bucket: config.MINIO_BUCKET,
    publicBaseUrl: config.MINIO_PUBLIC_URL,
    region: config.MINIO_REGION,
  });

  // GPTunnel service for TTS, image generation, and chat completions
  const { GptunnelService } = await import('./services/gptunnel');
  const gptunnelService = new GptunnelService(storage);

  // ── Очереди для fan-out ───────────────────────────────────────────────────
  const gptScriptQueue = new Queue<GptScriptJobPayload>(QUEUES['gpt-script'].name, { connection, defaultJobOptions: QUEUES['gpt-script'].defaultJobOptions });
  const heygenQueue = new Queue<HeygenRenderJobPayload>(QUEUES['heygen-render'].name, { connection, defaultJobOptions: QUEUES['heygen-render'].defaultJobOptions });
  const runwayQueue = new Queue<RunwayClipJobPayload>(QUEUES['runway-clip'].name, { connection, defaultJobOptions: QUEUES['runway-clip'].defaultJobOptions });
  const imageGenQueue = new Queue<ImageGenJobPayload>(QUEUES['image-gen'].name, { connection, defaultJobOptions: QUEUES['image-gen'].defaultJobOptions });
  const videoComposeQueue = new Queue<VideoComposeJobPayload>(QUEUES['video-compose'].name, { connection, defaultJobOptions: QUEUES['video-compose'].defaultJobOptions });
  const pipelineStateQueue = new Queue<PipelineStateJobPayload>(QUEUES['pipeline-state'].name, { connection, defaultJobOptions: QUEUES['pipeline-state'].defaultJobOptions });
  const publishQueue = new Queue<PublishJobPayload>(QUEUES['publish'].name, { connection, defaultJobOptions: QUEUES['publish'].defaultJobOptions });
  const pipelineQueue = new Queue<PipelineJobPayload>(QUEUES['pipeline'].name, { connection, defaultJobOptions: QUEUES['pipeline'].defaultJobOptions });
  const schedulerQueue = new Queue(QUEUES['scheduler'].name, { connection, defaultJobOptions: QUEUES['scheduler'].defaultJobOptions });
  const uniquifyAnalyzeQueue = new Queue<UniquifyAnalyzeJobPayload>(QUEUES['uniquify-analyze'].name, { connection, defaultJobOptions: QUEUES['uniquify-analyze'].defaultJobOptions });
  const uniquifyRenderQueue = new Queue<UniquifyRenderJobPayload>(QUEUES['uniquify-render'].name, { connection, defaultJobOptions: QUEUES['uniquify-render'].defaultJobOptions });
  const uniquifyStateQueue = new Queue<UniquifyStateJobPayload>(QUEUES['uniquify-state'].name, { connection, defaultJobOptions: QUEUES['uniquify-state'].defaultJobOptions });
  const distributeQueue = new Queue<DistributeJobPayload>(QUEUES['uniquify-distribute'].name, { connection, defaultJobOptions: QUEUES['uniquify-distribute'].defaultJobOptions });
  const shadowBanCheckQueue = new Queue<ShadowBanCheckPayload>(QUEUES['shadow-ban-check'].name, { connection, defaultJobOptions: QUEUES['shadow-ban-check'].defaultJobOptions });
  const accountWarmupQueue = new Queue<AccountWarmupPayload>(QUEUES['account-warmup'].name, { connection, defaultJobOptions: QUEUES['account-warmup'].defaultJobOptions });
  const analyticsCollectQueue = new Queue<AnalyticsCollectPayload>(QUEUES['analytics-collect'].name, { connection, defaultJobOptions: QUEUES['analytics-collect'].defaultJobOptions });
  const analyticsAiQueue = new Queue<AnalyticsAiPayload>(QUEUES['analytics-ai'].name, { connection, defaultJobOptions: QUEUES['analytics-ai'].defaultJobOptions });
  const editorAnalyzeQueue = new Queue<EditorAnalyzeJobPayload>(QUEUES['editor-analyze'].name, { connection, defaultJobOptions: QUEUES['editor-analyze'].defaultJobOptions });
  const editorRenderQueue = new Queue<EditorRenderJobPayload>(QUEUES['editor-render'].name, { connection, defaultJobOptions: QUEUES['editor-render'].defaultJobOptions });
  const autopilotProduceQueue = new Queue<AutopilotProducePayload>(QUEUES['autopilot-produce'].name, { connection, defaultJobOptions: QUEUES['autopilot-produce'].defaultJobOptions });

  // ── Workers ───────────────────────────────────────────────────────────────
  const gptWorker = createGptScriptWorker({
    db,
    openai,
    heygenQueue,
    runwayQueue,
    imageGenQueue,
    connection,
  });

  const heygenWorker = createHeygenRenderWorker({
    db,
    heygen,
    storage,
    pipelineStateQueue,
    connection,
  });

  const runwayWorker = createRunwayClipWorker({
    db,
    runway,
    storage,
    pipelineStateQueue,
    connection,
    defaultModel: config.RUNWAY_VIDEO_MODEL,
  });

  const imageGenWorker = createImageGenWorker({
    db,
    imageGen,
    storage,
    pipelineStateQueue,
    runwayQueue,
    connection,
    provider: config.IMAGE_GEN_PROVIDER,
  });

  const videoComposeWorker = createVideoComposeWorker({
    db,
    videoProcessorUrl: config.VIDEO_PROCESSOR_URL,
    connection,
    storage,
  });

  const pipelineStateWorker = createPipelineStateWorker({
    db,
    videoComposeQueue,
    connection,
  });

  const publishWorker = createPublishWorker({
    db,
    storage,
    connection,
    shadowBanCheckQueue,
    tiktokClientKey: config.TIKTOK_CLIENT_KEY,
    tiktokClientSecret: config.TIKTOK_CLIENT_SECRET,
    instagramAppId: config.INSTAGRAM_APP_ID,
    instagramAppSecret: config.INSTAGRAM_APP_SECRET,
    postBridgeApiKey: config.POST_BRIDGE_API_KEY,
    youtubeClientId: config.YOUTUBE_CLIENT_ID,
    youtubeClientSecret: config.YOUTUBE_CLIENT_SECRET,
  });

  // Scheduler worker — fires every 60 seconds: due presets, warmup promoter,
  // distribute schedules (auto-publish of uniquified variants)
  const schedulerWorker = createSchedulerWorker({
    db,
    pipelineQueue,
    warmupQueue: accountWarmupQueue,
    analyticsCollectQueue,
    analyticsAiQueue,
    distributeQueue,
    publishQueue,
    autopilot: {
      produceQueue: autopilotProduceQueue,
      editorRenderQueue,
      uniquifyAnalyzeQueue,
      distributeQueue,
    },
    connection,
  });

  // ── Uniquification workers ─────────────────────────────────────────────────
  const uniquifyAnalyzeWorker = createUniquifyAnalyzeWorker({
    db,
    videoProcessorUrl: config.VIDEO_PROCESSOR_URL,
    uniquifyRenderQueue,
    gptunnelService,
    storage,
    connection,
  });

  const uniquifyRenderWorker = createUniquifyRenderWorker({
    db,
    videoProcessorUrl: config.VIDEO_PROCESSOR_URL,
    uniquifyStateQueue,
    connection,
  });

  const uniquifyStateWorker = createUniquifyStateWorker({
    db,
    connection,
  });

  // ── Smart editor workers (intelligent cutting / montage) ───────────────────
  const editorAnalyzeWorker = createEditorAnalyzeWorker({ db, storage, connection });
  const editorRenderWorker = createEditorRenderWorker({ db, storage, connection });

  // ── Autopilot: script + voiceover + montage project per batch ──────────────
  const autopilotProduceWorker = createAutopilotProduceWorker({ db, storage, editorAnalyzeQueue, connection });

  const distributeWorker = createDistributeWorker({
    db,
    publishQueue,
    connection,
  });

  const shadowBanWorker = createShadowBanWorker({
    db,
    connection,
  });

  // Warmup worker — прогрев приватных аккаунтов фермы (ставится scheduler'ом)
  const accountWarmupWorker = createAccountWarmupWorker({
    db,
    connection,
  });

  // Метрики аккаунтов и ИИ-разбор (ставятся планировщиком и из панели аналитики)
  const analyticsCollectWorker = createAnalyticsCollectWorker({ db, connection });
  const analyticsAiWorker = createAnalyticsAiWorker({ db, connection });

  // Register repeatable scheduler tick (every 60s)
  await schedulerQueue.upsertJobScheduler(
    'scheduler-tick',
    { every: 60_000 },
    { data: { tick: Date.now() }, opts: QUEUES['scheduler'].defaultJobOptions },
  );

  // Pipeline-worker — точка входа пайплайна (enqueue из API)
  const { Worker } = await import('bullmq');
  const pipelineWorker = new Worker<PipelineJobPayload>(
    QUEUES['pipeline'].name,
    async (job) => {
      const { jobId, tenantId } = job.data;
      logger.info({ jobId, tenantId }, 'Pipeline: старт задачи');
      await startPipeline(jobId, tenantId, { db, gptQueue: gptScriptQueue, storage });
    },
    { connection, concurrency: QUEUES['pipeline'].concurrency }
  );

  // ── Failed event handlers — permanent failure after all retries exhausted ─
  // BullMQ emits `failed` after EVERY failed attempt, including ones it will retry.
  // Only a final failure sets `finishedOn` (attempts exhausted or UnrecoverableError),
  // so act only then — otherwise each retry marks the video failed and refunds again.
  const isFinalFailure = (bullJob: { finishedOn?: number } | undefined): boolean =>
    !!bullJob?.finishedOn;

  // Generic handler for job-level failures (pipeline, gpt-script, video-compose)
  const handleJobFailure = async (
    bullJob: { data: { jobId: string; tenantId: string }; finishedOn?: number } | undefined,
    err:     Error,
    stage:   string,
  ) => {
    if (!bullJob || !isFinalFailure(bullJob)) return;
    const { jobId, tenantId } = bullJob.data;
    const errorMsg = err.message || `${stage} failed`;
    try {
      const jobRow = await db.job.findUnique({ where: { id: jobId }, select: { videoId: true, payload: true } });
      if (!await setPipelineStatus(db, jobId, jobRow?.videoId, 'failed', errorMsg)) return;
      await db.jobEvent.create({
        data: { jobId, tenantId, stage, status: 'failed', message: errorMsg },
      });
      if (jobRow?.videoId) {
        const { publishProgress } = await import('./lib/progress');
        await publishProgress(tenantId, jobRow.videoId, stage, 'failed', 0, errorMsg);
      }
      const jobPayload = jobRow?.payload as Record<string, unknown> | null;
      const reserved = typeof jobPayload?.estimatedCredits === 'number' ? jobPayload.estimatedCredits : 0;
      if (reserved > 0) {
        const { refundReserve } = await import('./lib/credits');
        await refundReserve(db, { tenantId, jobId, reservedCredits: reserved });
      }
      logger.error({ jobId, tenantId, err: errorMsg }, `${stage}: final failure after retries`);
    } catch (dbErr) {
      logger.error({ dbErr, jobId }, `${stage} failed handler: DB error`);
    }
  };

  // Scene-level failure handler (heygen, runway, image-gen)
  const handleSceneFailure = async (
    bullJob: { data: { jobId: string; sceneId: string; tenantId: string }; finishedOn?: number } | undefined,
    err:     Error,
    stage:   string,
  ) => {
    if (!bullJob || !isFinalFailure(bullJob)) return;
    const { jobId, sceneId, tenantId } = bullJob.data;
    try {
      const jobRow = await db.job.findUnique({ where: { id: jobId }, select: { videoId: true, payload: true } });
      const errorMsg = err.message || 'Unknown error';
      if (!await setPipelineStatus(db, jobId, jobRow?.videoId, 'failed', errorMsg)) return;
      await db.scene.updateMany({ where: { id: sceneId, jobId }, data: { status: 'failed', error: errorMsg } });
      await db.jobEvent.create({
        data: { jobId, tenantId, stage, status: 'failed', message: errorMsg },
      });
      if (jobRow?.videoId) {
        const { publishProgress } = await import('./lib/progress');
        await publishProgress(tenantId, jobRow.videoId, stage, 'failed', 0, errorMsg);
      }
      const jobPayload = jobRow?.payload as Record<string, unknown> | null;
      const reserved = typeof jobPayload?.estimatedCredits === 'number' ? jobPayload.estimatedCredits : 0;
      if (reserved > 0) {
        const { refundReserve } = await import('./lib/credits');
        await refundReserve(db, { tenantId, jobId, reservedCredits: reserved });
      }
    } catch (dbErr) {
      logger.error({ dbErr, jobId, sceneId }, 'handleSceneFailure: DB error');
    }
  };

  pipelineWorker.on('failed',       (j, err) => handleJobFailure(j, err, 'pipeline'));
  gptWorker.on('failed',            (j, err) => handleJobFailure(j, err, 'gpt-script'));
  videoComposeWorker.on('failed',   (j, err) => handleJobFailure(j, err, 'video-compose'));
  heygenWorker.on('failed',         (j, err) => handleSceneFailure(j, err, 'heygen-render'));
  runwayWorker.on('failed',         (j, err) => handleSceneFailure(j, err, 'runway-clip'));
  imageGenWorker.on('failed',       (j, err) => handleSceneFailure(j, err, 'image-gen'));

  // The worker itself finalizes failures; this catches the paths where its catch block
  // never ran (stalled job, process crash). finalizePublishFailure is idempotent.
  publishWorker.on('failed', async (j, err) => {
    if (!j || !isFinalFailure(j)) return;
    const { publishJobId, tenantId } = j.data;
    try {
      const { finalizePublishFailure } = await import('./workers/publish.worker');
      const post = await db.publishJob.findUnique({ where: { id: publishJobId }, select: { status: true } });
      await finalizePublishFailure(db, publishJobId, err.message, post?.status === 'uploading');
      logger.error({ publishJobId, tenantId, err: err.message }, 'Publish: final failure after retries');
    } catch (dbErr) {
      logger.error({ dbErr, publishJobId }, 'Publish failed handler: DB error');
    }
  });

  const allWorkers = [
    pipelineWorker,
    schedulerWorker,
    gptWorker,
    heygenWorker,
    runwayWorker,
    imageGenWorker,
    videoComposeWorker,
    pipelineStateWorker,
    publishWorker,
    uniquifyAnalyzeWorker,
    uniquifyRenderWorker,
    uniquifyStateWorker,
    editorAnalyzeWorker,
    editorRenderWorker,
    autopilotProduceWorker,
    distributeWorker,
    shadowBanWorker,
    accountWarmupWorker,
    analyticsCollectWorker,
    analyticsAiWorker,
  ];

  // Логируем активные воркеры
  logger.info(
    {
      workers: allWorkers.map((w) => w.name),
      concurrencies: {
        pipeline: QUEUES['pipeline'].concurrency,
        'gpt-script': QUEUES['gpt-script'].concurrency,
        'heygen-render': QUEUES['heygen-render'].concurrency,
        'runway-clip': QUEUES['runway-clip'].concurrency,
        'image-gen': QUEUES['image-gen'].concurrency,
        'video-compose': QUEUES['video-compose'].concurrency,
        'pipeline-state': QUEUES['pipeline-state'].concurrency,
        'publish': QUEUES['publish'].concurrency,
      },
    },
    'Все workers запущены'
  );

  // ── Downstream service reachability (publisher) ─────────────────────────
  // Private publishing needs the publisher microservice. Ping it periodically
  // and publish the result to Redis so the API's diagnostics endpoint can show
  // the user exactly why publishing fails ("publisher down") instead of a
  // cryptic "getaddrinfo ENOTFOUND publisher" per post.
  const PUBLISHER_HEALTH_KEY = 'kmmzavod:health:publisher';
  const pingPublisher = async () => {
    const { checkPublisherHealth } = await import('./services/publisher');
    const reason = await checkPublisherHealth();
    const payload = JSON.stringify({
      ok: reason === null,
      reason: reason ?? undefined,
      url: config.PUBLISHER_URL,
      checkedAt: new Date().toISOString(),
    });
    connection.set(PUBLISHER_HEALTH_KEY, payload, 'EX', 120).catch(() => {});
    if (reason) logger.debug({ reason, publisherUrl: config.PUBLISHER_URL }, 'Publisher service not reachable (only needed if using private publishing)');
  };
  void pingPublisher();
  const publisherHealthTimer = setInterval(() => void pingPublisher(), 30_000);

  // ── Heartbeat: write TTL key every 15s ──────────────────────────────────
  const HEARTBEAT_KEY = 'kmmzavod:heartbeat:orchestrator';
  const sendHeartbeat = () => {
    connection.set(HEARTBEAT_KEY, JSON.stringify({
      pid: process.pid,
      uptime: process.uptime(),
      workers: allWorkers.length,
      timestamp: new Date().toISOString(),
    }), 'EX', 30).catch(() => {});
  };
  sendHeartbeat();
  const hbTimer = setInterval(sendHeartbeat, 15_000);

  // ── Restart listener via Redis pub/sub ──────────────────────────────────
  const { default: Redis } = await import('ioredis');
  const restartSub = new Redis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    password: config.REDIS_PASSWORD,
    maxRetriesPerRequest: null,
  });
  await restartSub.subscribe('kmmzavod:service:restart');
  restartSub.on('message', (_ch, msg) => {
    try {
      const cmd = JSON.parse(msg);
      if (cmd.service === 'orchestrator' || cmd.service === 'all') {
        logger.info({ cmd }, 'Получена команда перезапуска, закрываемся...');
        shutdown('restart');
      }
    } catch {}
  });

  // ── Graceful shutdown ─────────────────────────────────────────────────────
  const intentQueues = new Map<string, Queue>(
    [pipelineQueue, autopilotProduceQueue, editorAnalyzeQueue, editorRenderQueue, uniquifyAnalyzeQueue, uniquifyRenderQueue, distributeQueue].map(q => [q.name, q]),
  );
  let delivery: Promise<void> | undefined;
  const intentTimer = setInterval(() => {
    delivery ??= deliverQueueIntents(db, intentQueues, storage)
      .catch(err => logger.error({ err }, 'Queue intent delivery failed'))
      .finally(() => { delivery = undefined; });
  }, 5_000);

  const shutdown = async (signal: string) => {
    clearInterval(intentTimer);
    logger.info({ signal }, 'Получен сигнал завершения, закрываем workers...');
    clearInterval(hbTimer);
    clearInterval(publisherHealthTimer);

    await Promise.all(allWorkers.map((w) => w.close()));
    await Promise.all([
      gptScriptQueue.close(),
      heygenQueue.close(),
      runwayQueue.close(),
      imageGenQueue.close(),
      videoComposeQueue.close(),
      pipelineStateQueue.close(),
      publishQueue.close(),
      pipelineQueue.close(),
      uniquifyAnalyzeQueue.close(),
      uniquifyRenderQueue.close(),
      uniquifyStateQueue.close(),
      distributeQueue.close(),
      shadowBanCheckQueue.close(),
      accountWarmupQueue.close(),
      analyticsCollectQueue.close(),
      analyticsAiQueue.close(),
      editorAnalyzeQueue.close(),
      editorRenderQueue.close(),
      autopilotProduceQueue.close(),
    ]);
    await db.$disconnect();
    try { await connection.del(HEARTBEAT_KEY); } catch {}
    try { await restartSub.unsubscribe('kmmzavod:service:restart'); restartSub.disconnect(); } catch {}
    connection.disconnect();

    logger.info('Orchestrator остановлен');
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Необработанные ошибки — логируем, но не падаем (BullMQ сам переставляет задачи)
  process.on('unhandledRejection', (reason) => {
    logger.error({ reason }, 'Необработанный Promise rejection');
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'Orchestrator: критическая ошибка при старте');
  process.exit(1);
});
