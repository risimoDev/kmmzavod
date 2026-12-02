import { Queue } from 'bullmq';
import { QUEUE_DEFS } from '@kmmzavod/queue';
import { getRedis } from './redis';

// Один singleton на процесс — не создаём новые Queue объекты при каждом запросе
const connection = getRedis();

export const pipelineQueue = new Queue(QUEUE_DEFS.PIPELINE.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.PIPELINE.defaultJobOptions,
});

export const gptScriptQueue = new Queue(QUEUE_DEFS.GPT_SCRIPT.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.GPT_SCRIPT.defaultJobOptions,
});

export const heygenQueue = new Queue(QUEUE_DEFS.HEYGEN_RENDER.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.HEYGEN_RENDER.defaultJobOptions,
});

export const runwayQueue = new Queue(QUEUE_DEFS.RUNWAY_CLIP.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.RUNWAY_CLIP.defaultJobOptions,
});

export const imageGenQueue = new Queue(QUEUE_DEFS.IMAGE_GEN.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.IMAGE_GEN.defaultJobOptions,
});

export const videoComposeQueue = new Queue(QUEUE_DEFS.VIDEO_COMPOSE.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.VIDEO_COMPOSE.defaultJobOptions,
});

export const pipelineStateQueue = new Queue(QUEUE_DEFS.PIPELINE_STATE.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.PIPELINE_STATE.defaultJobOptions,
});

export const publishQueue = new Queue(QUEUE_DEFS.PUBLISH.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.PUBLISH.defaultJobOptions,
});

export const uniquifyAnalyzeQueue = new Queue(QUEUE_DEFS.UNIQUIFY_ANALYZE.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.UNIQUIFY_ANALYZE.defaultJobOptions,
});

export const uniquifyRenderQueue = new Queue(QUEUE_DEFS.UNIQUIFY_RENDER.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.UNIQUIFY_RENDER.defaultJobOptions,
});

export const distributeQueue = new Queue(QUEUE_DEFS.UNIQUIFY_DISTRIBUTE.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.UNIQUIFY_DISTRIBUTE.defaultJobOptions,
});

export const editorAnalyzeQueue = new Queue(QUEUE_DEFS.EDITOR_ANALYZE.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.EDITOR_ANALYZE.defaultJobOptions,
});

export const editorRenderQueue = new Queue(QUEUE_DEFS.EDITOR_RENDER.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.EDITOR_RENDER.defaultJobOptions,
});

export const uniquifyStateQueue = new Queue(QUEUE_DEFS.UNIQUIFY_STATE.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.UNIQUIFY_STATE.defaultJobOptions,
});

export const accountWarmupQueue = new Queue(QUEUE_DEFS.ACCOUNT_WARMUP.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.ACCOUNT_WARMUP.defaultJobOptions,
});

export const analyticsCollectQueue = new Queue(QUEUE_DEFS.ANALYTICS_COLLECT.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.ANALYTICS_COLLECT.defaultJobOptions,
});

export const analyticsAiQueue = new Queue(QUEUE_DEFS.ANALYTICS_AI.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.ANALYTICS_AI.defaultJobOptions,
});

export const shadowBanQueue = new Queue(QUEUE_DEFS.SHADOW_BAN_CHECK.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.SHADOW_BAN_CHECK.defaultJobOptions,
});

export const autopilotProduceQueue = new Queue(QUEUE_DEFS.AUTOPILOT_PRODUCE.name, {
  connection,
  defaultJobOptions: QUEUE_DEFS.AUTOPILOT_PRODUCE.defaultJobOptions,
});

// All queues for unified stats (/admin/stats, /admin/queue-stats) — keyed by BullMQ queue name.
// The scheduler queue is intentionally omitted (single repeatable tick, nothing to monitor).
export const ALL_QUEUES = {
  pipeline:            pipelineQueue,
  'gpt-script':        gptScriptQueue,
  'heygen-render':     heygenQueue,
  'runway-clip':       runwayQueue,
  'image-gen':         imageGenQueue,
  'video-compose':     videoComposeQueue,
  'pipeline-state':    pipelineStateQueue,
  'publish':           publishQueue,
  'uniquify-analyze':  uniquifyAnalyzeQueue,
  'uniquify-render':   uniquifyRenderQueue,
  'uniquify-state':    uniquifyStateQueue,
  'uniquify-distribute': distributeQueue,
  'editor-analyze':    editorAnalyzeQueue,
  'editor-render':     editorRenderQueue,
  'account-warmup':    accountWarmupQueue,
  'shadow-ban-check':  shadowBanQueue,
  'analytics-collect': analyticsCollectQueue,
  'analytics-ai':      analyticsAiQueue,
  'autopilot-produce': autopilotProduceQueue,
} as const;
