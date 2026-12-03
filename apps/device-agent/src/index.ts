import Fastify, { type FastifyReply } from 'fastify';
import pino from 'pino';
import { z } from 'zod';
import { config } from './config';
import { AdbClient } from './adb-client';
import { publishToDevice, getDevicePublishProgress, getAllDevicePublishProgress } from './publish';
import { ProxyError, ProxyManager } from './proxy-manager';
import { runViewTarget } from './view-target';
import { runWbWarmup } from './wb-warmup';
import { AutoHealManager } from './auto-heal';
import { ApkManager } from './apk-manager';
import { ScriptEngine } from './script-engine';
import { collectProfileStats } from './profile-stats';
import { verifyRecentPost } from './verify-post';
import { PackageResolver } from './package-resolver';
import { confirmedAuthenticatorChallenge, confirmedLoggedOut, resetTikTokModSettings, runDeviceAccountLogin, submitVerificationCodeOnDevice } from './account-login';
import { applyDeviceCookies } from './account-cookies';
import { runDeviceWarmup } from './account-warmup';
import { collectAccountAnalytics, collectPostMetrics } from './analytics-scrape';
import { dumpScreen } from './ui-automation';
import { testImapConnection, pollVerificationCode } from './imap-client';
import { DeviceBusyError, deviceMutex } from './lib/device-mutex';
import { boardPhotoExtension, MAX_BOARD_PHOTO_BYTES, saveBoardPhoto } from './board-photo';
import crypto from 'node:crypto';
import http from 'node:http';

const logger = pino({ transport: { target: 'pino-pretty' } });
const adb = new AdbClient(logger, config.ADB_PATH);
const proxyManager = new ProxyManager(adb, logger);
const autoHeal = new AutoHealManager(adb, logger);
const apkManager = new ApkManager(logger);
const scriptEngine = new ScriptEngine(logger);
const packageResolver = new PackageResolver(adb, logger);

/** How long a request waits for the phone to be free before answering "busy" (see lib/device-mutex). */
const DEVICE_WAIT_MS = 120_000;
/** Android package names go into shell command lines — allow only what a package name can contain. */
const PackageNameSchema = z.string().min(1).regex(/^[A-Za-z0-9_.]+$/, 'Некорректное имя пакета');

const app = Fastify({
  logger: false,
  bodyLimit: 2 * 1024 * 1024, // 2 MB default limit for JSON endpoints
});

app.addHook('onRequest', async (req, reply) => {
  if (req.method === 'GET' && req.url === '/health') return;
  if (!config.AGENT_TOKEN) return;
  const gotStr = String(req.headers['x-agent-token'] ?? '');
  const got = Buffer.from(gotStr);
  const want = Buffer.from(config.AGENT_TOKEN);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    return reply.code(401).send({ ok: false, error: 'Unauthorized: invalid or missing x-agent-token' });
  }
});

app.addContentTypeParser(
  ['application/octet-stream', 'application/vnd.android.package-archive'],
  function (_req, payload, done) {
    done(null, payload); // Pass raw stream directly without buffering in RAM
  }
);

app.setNotFoundHandler((req, reply) => {
  reply.code(404).send({
    ok: false,
    error: 'NotFound',
    message: `Маршрут ${req.method} ${req.url} не найден в device-agent`,
  });
});

app.addContentTypeParser('application/vnd.kmmzavod.board-photo', {
  parseAs: 'buffer',
  bodyLimit: MAX_BOARD_PHOTO_BYTES,
}, (_req, body, done) => done(null, body));

app.post('/device/:deviceId/photos', { bodyLimit: MAX_BOARD_PHOTO_BYTES }, async (req, reply) => {
  const params = z.object({ deviceId: z.string().regex(/^[A-Za-z0-9_.:\[\]%-]{1,128}$/) }).safeParse(req.params);
  if (!params.success || !Buffer.isBuffer(req.body)) {
    return reply.code(400).send({ error: 'Укажите плату и передайте фото' });
  }
  const extension = boardPhotoExtension(req.body);
  if (!extension) return reply.code(415).send({ error: 'Поддерживаются фото JPEG, PNG и WebP' });

  const { deviceId } = params.data;
  let release: (() => void) | undefined;
  try {
    release = await deviceMutex.acquire(deviceId, 10_000);
    return reply.code(201).send(await saveBoardPhoto(adb, deviceId, req.body, extension));
  } catch (error) {
    if (error instanceof DeviceBusyError) return reply.code(409).send({ error: error.message });
    logger.warn({ err: error, deviceId }, 'device-agent: photo upload failed');
    return reply.code(502).send({ error: 'Не удалось сохранить фото. Проверьте USB-подключение и место на плате.' });
  } finally {
    release?.();
  }
});

app.get('/health', async () => ({
  ok: true,
  timestamp: new Date().toISOString(),
  hostIp: proxyManager.cachedHostIp,
  driver: 'Native ADB Controller (Open-Source, 0$)',
}));

const lastAppsBySerial = new Map<string, unknown>();
let appsCheckInProgress = false;

app.get('/devices', async (_req, reply) => {
  try {
    const rawDevices = await adb.listDevices();
    const appsMap: Record<string, any> = {};
    const online = rawDevices.filter((d) => d.state === 'device');

    // Return cached apps info immediately to NEVER block /devices (responds in <30ms)
    for (const d of online) {
      appsMap[d.serial] = lastAppsBySerial.get(d.serial) ?? {};
    }

    // Refresh packages in background asynchronously if any device is uncached
    const needsCheck = online.filter((d) => !lastAppsBySerial.has(d.serial));
    if (needsCheck.length > 0 && !appsCheckInProgress) {
      appsCheckInProgress = true;
      setImmediate(async () => {
        try {
          for (const d of needsCheck) {
            const fresh = await packageResolver.checkAllPlatforms(d.serial).catch(() => undefined);
            if (fresh) lastAppsBySerial.set(d.serial, fresh);
          }
        } finally {
          appsCheckInProgress = false;
        }
      });
    }

    return {
      ok: true,
      raw: rawDevices,
      // Passwords never leave the agent; `hasPassword` tells the UI one is stored.
      proxies: proxyManager.getAllProxies(),
      proxyStatus: proxyManager.getStatus().devices,
      proxyMode: proxyManager.getMode(),
      apps: appsMap,
    };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

// ── Proxy endpoints ──────────────────────────────────────────────────────────

const ProxyFields = {
  host: z.string().trim().min(1),
  port: z.number().int().min(1).max(65535),
  username: z.string().optional(),
  password: z.string().optional(),
  type: z.enum(['http', 'https', 'socks5', 'residential', 'mobile']).optional(),
  rotateUrl: z.string().trim().url().optional().or(z.literal('')).transform((v) => v || undefined),
  country: z.string().optional(),
};

/** ProxyError = bad proxy / bad input (400); anything else = agent/ADB failure (502). */
function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof ProxyError) {
    reply.code(400);
    return { ok: false, error: err.message, code: err.code };
  }
  reply.code(502);
  return { ok: false, error: err instanceof Error ? err.message : String(err) };
}

const SetProxyBody = z.object({
  deviceId: z.string().min(1),
  ...ProxyFields,
  // shared_sequential: also hand the shared proxy to this phone (default true)
  activate: z.boolean().optional(),
  // skip the pre-flight check of the proxy from the PC
  skipTest: z.boolean().optional(),
});

app.post('/proxy/set', async (req, reply) => {
  const parsed = SetProxyBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  const { deviceId, activate, skipTest, ...proxy } = parsed.data;
  try {
    const res = await proxyManager.setProxy(deviceId, proxy, { activate, skipTest });
    return { ok: true, ...res };
  } catch (err) {
    logger.error({ err: String(err), deviceId }, 'device-agent: setProxy failed');
    return sendError(reply, err);
  }
});

const TestProxyBody = z.object({ ...ProxyFields, deviceId: z.string().min(1).optional() });

app.post('/proxy/test', async (req, reply) => {
  const parsed = TestProxyBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    return await proxyManager.testProxy(parsed.data, parsed.data.deviceId);
  } catch (err) {
    return sendError(reply, err);
  }
});

app.get('/proxy/status', async () => ({ ok: true, ...proxyManager.getStatus() }));

app.route<{ Params: { deviceId: string } }>({
  method: ['GET', 'POST'],
  url: '/proxy/trace/:deviceId',
  async handler(req, reply) {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip)) {
      return reply.code(403).send({ ok: false, error: 'Трассировка доступна с ПК фермы.' });
    }
    const events = proxyManager.traceDevice(req.params.deviceId, req.method === 'POST');
    if (!events) return reply.code(404).send({ ok: false, error: 'Шлюз платы не запущен.' });
    return { ok: true, events };
  },
});

const ClearProxyBody = z.object({
  deviceId: z.string().min(1),
});

app.post('/proxy/clear', async (req, reply) => {
  const parsed = ClearProxyBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    return await proxyManager.clearProxy(parsed.data.deviceId);
  } catch (err) {
    return sendError(reply, err);
  }
});

const CheckProxyBody = z.object({
  deviceId: z.string().min(1),
});

app.post('/proxy/check', async (req, reply) => {
  const parsed = CheckProxyBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    return await proxyManager.checkDeviceIp(parsed.data.deviceId);
  } catch (err) {
    return sendError(reply, err);
  }
});

const BatchCheckBody = z.object({
  deviceIds: z.array(z.string().min(1)).min(1),
  concurrency: z.number().int().min(1).max(10).optional(),
});

app.post('/proxy/batch-check', async (req, reply) => {
  const parsed = BatchCheckBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  const results = await proxyManager.batchCheckDeviceIp(parsed.data.deviceIds, parsed.data.concurrency);
  return { ok: true, count: results.length, results };
});

const RotateIpBody = z.object({
  deviceId: z.string().min(1),
  rotateUrl: z.string().trim().url().optional().or(z.literal('')).transform((v) => v || undefined),
  cooldownMs: z.number().int().min(0).max(30000).optional(),
});

app.post('/proxy/rotate-ip', async (req, reply) => {
  const parsed = RotateIpBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  try {
    return await proxyManager.rotateProxyIp(parsed.data.deviceId, parsed.data.rotateUrl, parsed.data.cooldownMs);
  } catch (err) {
    logger.error({ err: String(err) }, 'device-agent: /proxy/rotate-ip failed');
    return sendError(reply, err);
  }
});

app.post('/proxy/reapply', async () => {
  const result = await proxyManager.reapplyAll();
  return { ok: true, ...result };
});

const ApplyDeviceBody = z.object({
  deviceId: z.string().min(1),
});

app.post('/proxy/apply-device', async (req, reply) => {
  const parsed = ApplyDeviceBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    const status = await proxyManager.reapplyDevice(parsed.data.deviceId);
    return { ok: true, status };
  } catch (err) {
    return sendError(reply, err);
  }
});

// ── Proxy Mode (Shared Sequential vs Private Parallel) ─────────────────────

app.get('/proxy/mode', async () => {
  return {
    ok: true,
    ...proxyManager.getMode(),
  };
});

const SetProxyModeBody = z.object({
  mode: z.enum(['shared_sequential', 'private_parallel']),
  inactivePolicy: z.enum(['direct', 'block']).optional(),
});

app.post('/proxy/mode', async (req, reply) => {
  const parsed = SetProxyModeBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  return proxyManager.setMode(parsed.data.mode, parsed.data.inactivePolicy);
});

app.get('/proxy/traffic', async () => {
  return {
    ok: true,
    ...proxyManager.getTrafficConfig(),
  };
});

const SetTrafficBody = z.object({
  trafficSaver: z.enum(['block_media', 'direct_media', 'off']).optional(),
  trafficStandby: z.boolean().optional(),
});

app.post('/proxy/traffic', async (req, reply) => {
  const parsed = SetTrafficBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  return {
    ok: true,
    ...proxyManager.setTrafficConfig(parsed.data.trafficSaver, parsed.data.trafficStandby),
  };
});

app.post('/proxy/optimize-data-saver', async (req) => {
  const body = req.body as { deviceId?: string } | undefined;
  if (body?.deviceId) {
    const res = await proxyManager.optimizeDeviceDataSaver(body.deviceId);
    return { ok: res.ok, results: [{ deviceId: body.deviceId, ...res }] };
  }
  return proxyManager.optimizeAllDevicesDataSaver();
});

const SwitchActiveProxyBody = z.object({
  deviceId: z.string().min(1),
  force: z.boolean().optional(),
});

app.post('/proxy/switch-active', async (req, reply) => {
  const parsed = SwitchActiveProxyBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    return await proxyManager.switchActiveDevice(parsed.data.deviceId, { force: parsed.data.force });
  } catch (err) {
    logger.error({ err: String(err), deviceId: parsed.data.deviceId }, 'device-agent: /proxy/switch-active failed');
    reply.code(409);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const RestartInterfaceBody = z.object({
  deviceId: z.string().min(1),
  mode: z.enum(['ethernet', 'wifi', 'all']).default('ethernet'),
  targetDeviceIds: z.array(z.string()).optional(),
});

app.post('/network/restart-interface', async (req, reply) => {
  const parsed = RestartInterfaceBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  const { deviceId, mode, targetDeviceIds } = parsed.data;
  const targets = (targetDeviceIds && targetDeviceIds.length > 0) ? targetDeviceIds : [deviceId];

  try {
    const results = await Promise.allSettled(
      targets.map((id) => proxyManager.restartNetworkInterface(id, mode))
    );
    const formatted = results.map((r, i) => {
      if (r.status === 'fulfilled') return r.value;
      return {
        ok: false,
        deviceId: targets[i],
        mode,
        log: r.reason instanceof Error ? r.reason.message : String(r.reason),
      };
    });
    const successful = formatted.filter((f) => f.ok).length;
    return {
      ok: successful > 0 || targets.length === 0,
      total: targets.length,
      successful,
      failed: targets.length - successful,
      results: formatted,
    };
  } catch (err) {
    logger.error({ err }, 'device-agent: /network/restart-interface failed');
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const BatchSetProxyBody = z.object({
  assignments: z.array(z.object({ deviceId: z.string().min(1), ...ProxyFields })).min(1),
});

app.post('/proxy/batch-set', async (req, reply) => {
  const parsed = BatchSetProxyBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  try {
    return await proxyManager.batchSetProxy(
      parsed.data.assignments.map(({ deviceId, ...proxy }) => ({ deviceId, proxy })),
    );
  } catch (err) {
    logger.error({ err: String(err) }, 'device-agent: /proxy/batch-set failed');
    return sendError(reply, err);
  }
});

// ── Smart View Automation (Instagram & TikTok) ──────────────────────────────

const ViewTargetBody = z.object({
  deviceId: z.string().min(1),
  platform: z.enum(['instagram', 'tiktok']),
  targetUsername: z.string().min(1),
  watchDurationSeconds: z.number().min(5).max(300).optional(),
  scrollCount: z.number().int().min(1).max(30).optional(),
  likeProbability: z.number().min(0).max(1).optional(),
  checkIpFirst: z.boolean().default(true),
});

app.post('/view-target', async (req, reply) => {
  const parsed = ViewTargetBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  let release: (() => void) | undefined;
  let unlock: (() => void) | undefined;
  try {
    unlock = await deviceMutex.acquire(parsed.data.deviceId, DEVICE_WAIT_MS);
    release = await proxyManager.acquireTaskLease(parsed.data.deviceId);
    const result = await runViewTarget(parsed.data, adb, proxyManager, logger);
    if (!result.ok) reply.code(502);
    return result;
  } catch (err) {
    logger.error({ err }, 'device-agent: view-target failed');
    reply.code(502);
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    release?.();
    unlock?.();
  }
});

// ── Wildberries Card Warmup & SEO Booster ───────────────────────────────────

const WbWarmupBody = z.object({
  deviceId: z.string().min(1),
  sku: z.union([z.string(), z.number()]),
  dwellDurationSeconds: z.number().min(10).max(300).optional(),
  swipePhotos: z.boolean().default(true),
  readReviews: z.boolean().default(true),
  addToFavorites: z.boolean().default(true),
  checkIpFirst: z.boolean().default(true),
});

app.post('/wb/warmup', async (req, reply) => {
  const parsed = WbWarmupBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  let release: (() => void) | undefined;
  let unlock: (() => void) | undefined;
  try {
    unlock = await deviceMutex.acquire(parsed.data.deviceId, DEVICE_WAIT_MS);
    release = await proxyManager.acquireTaskLease(parsed.data.deviceId);
    const result = await runWbWarmup(parsed.data, adb, proxyManager, logger);
    if (!result.ok) reply.code(502);
    return result;
  } catch (err) {
    logger.error({ err }, 'device-agent: wb-warmup failed');
    reply.code(502);
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    release?.();
    unlock?.();
  }
});

// ── Publish Video (Instagram & TikTok) ──────────────────────────────────────

/** After the post is confirmed the app may still send trailing requests — keep the shared proxy a bit. */
const PUBLISH_PROXY_HOLD_MS = 30_000;

const PublishBody = z.object({
  deviceId: z.string().min(1),
  platform: z.enum(['instagram', 'tiktok', 'youtube_shorts']),
  videoUrl: z.string().url(),
  caption: z.string().default(''),
  // Own username — lets the agent verify the post on the profile (ok only after that).
  username: z.string().max(100).optional(),
  // Bought-account cookies: replaced in the app's WebView jar before opening it.
  cookieNormalized: z.record(z.string()).optional(),
  // Verify the phone leaves via its proxy before opening the app (only enforced when the farm uses proxies).
  checkIpFirst: z.boolean().default(true),
  claudehubApiKey: z.string().optional(),
  aiModel: z.string().optional(),
});

/**
 * Always answers 200 with a PublishResult for flow outcomes (ok:false included): the caller
 * needs `posted` / `retryable` to decide whether a retry is safe. 4xx/5xx = bad request or
 * an agent bug, never "maybe posted".
 */
app.post('/publish', async (req, reply) => {
  const parsed = PublishBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  const { checkIpFirst, ...publishReq } = parsed.data;
  let release: (() => void) | undefined;
  let unlock: (() => void) | undefined;
  try {
    // shared_sequential: wait for the shared proxy and move it to this phone for the whole upload
    unlock = await deviceMutex.acquire(publishReq.deviceId, DEVICE_WAIT_MS);
    const releaseLease = await proxyManager.acquireTaskLease(publishReq.deviceId);
    const restoreMedia = proxyManager.allowPublishMedia(publishReq.deviceId);
    release = () => { restoreMedia(); releaseLease(); };
    let exitIp: string | undefined;
    let country: string | undefined;
    if (checkIpFirst || proxyManager.mode === 'private_parallel' || config.PROXY_UPSTREAM_VIA) {
      const guard = await proxyManager.preflight(publishReq.deviceId);
      exitIp = guard.ipCheck?.ip;
      country = guard.ipCheck?.country;
      if (!guard.ok) {
        return {
          ok: false, stage: 'prepare', posted: 'no',
          retryable: !['auth_failed', 'relay_denied', 'protocol'].includes(guard.ipCheck?.code ?? ''),
          ipCheck: guard.ipCheck,
          detail: `${guard.detail}. Публикация отменена для защиты аккаунта.`,
        };
      }
    }
    const result = await publishToDevice(publishReq, adb, proxyManager, logger);
    if (result.posted !== 'no' && release) {
      const hold = release;
      release = undefined;
      setTimeout(hold, PUBLISH_PROXY_HOLD_MS).unref();
    }
    return {
      ...result,
      exitIp,
      country,
    };
  } catch (err) {
    logger.error({ err }, 'device-agent: publish failed');
    // Only reachable before publishToDevice ran (lease / preflight) — nothing was posted.
    return { ok: false, stage: 'prepare', posted: 'no', retryable: true, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    release?.();
    unlock?.();
  }
});

app.get('/publish/progress/:deviceId', async (req) => {
  const { deviceId } = req.params as { deviceId: string };
  return { ok: true, progress: getDevicePublishProgress(deviceId) };
});

app.get('/publish/progress', async () => {
  return { ok: true, progress: getAllDevicePublishProgress() };
});

// ── Profile stats snapshot (views per post + followers) ────────────────────

const ProfileStatsBody = z.object({
  deviceId: z.string().min(1),
  platform: z.enum(['instagram', 'tiktok']),
  username: z.string().min(1).max(100),
});

app.post('/publish/verify', async (req, reply) => {
  const input = ProfileStatsBody.extend({ caption: z.string().trim().min(20).max(4000), since: z.number().int().nonnegative() }).safeParse(req.body);
  if (!input.success) return reply.code(400).send({ status: 'unavailable' });
  const { deviceId, platform, username, caption, since } = input.data;
  let unlock: (() => void) | undefined;
  let release: (() => void) | undefined;
  try {
    unlock = await deviceMutex.acquire(deviceId, 3_000);
    release = await proxyManager.acquireTaskLease(deviceId);
    const guard = await proxyManager.preflight(deviceId);
    if (!guard.ok) return { status: 'unavailable', detail: guard.detail };
    const resolved = await packageResolver.resolve(deviceId, platform);
    if (!resolved.installed || !resolved.packageName) return { status: 'unavailable' };
    await adb.wakeUp(deviceId);
    const status = await verifyRecentPost(adb, deviceId, platform, username, resolved.packageName, caption, since);
    return { status };
  } catch (err) {
    logger.warn({ deviceId, err: (err as Error).message }, 'device-agent: read-only publish verification unavailable');
    return { status: 'unavailable' };
  } finally {
    release?.();
    unlock?.();
  }
});

app.post('/stats/profile', async (req, reply) => {
  const parsed = ProfileStatsBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  let release: (() => void) | undefined;
  let unlock: (() => void) | undefined;
  try {
    // Reading the profile is network traffic of this account → same proxy lease as publishing.
    unlock = await deviceMutex.acquire(parsed.data.deviceId, DEVICE_WAIT_MS);
    release = await proxyManager.acquireTaskLease(parsed.data.deviceId);
    const result = await collectProfileStats(parsed.data, adb, logger);
    if (!result.ok) reply.code(502);
    return result;
  } catch (err) {
    reply.code(502);
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    release?.();
    unlock?.();
  }
});

// ── Automated Account Login & Verification Code Endpoints ─────────────────

const DeviceAccountLoginBody = z.object({
  deviceId: z.string().min(1),
  platform: z.enum(['tiktok', 'instagram']),
  username: z.string().min(1),
  password: z.string().optional(),
  twoFactorSeed: z.string().max(512).optional(),
  email: z.string().optional(),
  emailPassword: z.string().optional(),
  emailOAuthRefreshToken: z.string().max(8192).optional(),
  emailOAuthClientId: z.string().uuid().optional(),
  recover: z.boolean().default(false),
  imapHost: z.string().optional(),
  imapPort: z.number().int().min(1).max(65535).optional(),
  claudehubApiKey: z.string().max(4096).optional(),
});

const accountLoginHandler = async (req: any, reply: any) => {
  const parsed = DeviceAccountLoginBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  let release: (() => void) | undefined;
  let unlock: (() => void) | undefined;
  try {
    unlock = await deviceMutex.acquire(parsed.data.deviceId, DEVICE_WAIT_MS);
    if (parsed.data.recover && (!config.AGENT_TOKEN || proxyManager.mode !== 'private_parallel')) {
      return { ok: false, detail: 'Автовосстановление требует защищённого агента в режиме Private Parallel' };
    }
    release = await proxyManager.acquireTaskLease(parsed.data.deviceId);
    if (parsed.data.recover || proxyManager.mode === 'private_parallel' || config.PROXY_UPSTREAM_VIA) {
      const guard = await proxyManager.preflight(parsed.data.deviceId);
      if (!guard.ok) return { ok: false, detail: 'Перед входом нужно подтвердить маршрут через прокси платы' };
    }
    if (parsed.data.recover) {
      const { deviceId, platform, username, twoFactorSeed } = parsed.data;
      const app = await packageResolver.resolve(deviceId, platform);
      const screen = await dumpScreen(adb, deviceId, 1);
      const canResumeTotp = screen && platform === 'instagram' && twoFactorSeed && confirmedAuthenticatorChallenge(screen, username);
      if (!screen || screen.pkg !== app.packageName || (!confirmedLoggedOut(screen) && !canResumeTotp)) {
        return { ok: false, detail: 'Выход из аккаунта на плате больше не подтверждается' };
      }
      if (parsed.data.platform === 'tiktok' &&
        (!config.TIKTOK_PLUGIN_PACKAGE || config.TIKTOK_PLUGIN_PACKAGE === app.packageName ||
         !await resetTikTokModSettings(adb, deviceId, config.TIKTOK_PLUGIN_PACKAGE))) {
        return { ok: false, detail: 'Сброс настроек плагина TikTok не подтверждён. Проверьте пакет плагина и экран платы.' };
      }
    }
    const result = await runDeviceAccountLogin(parsed.data, adb, packageResolver, logger);
    return result;
  } catch (err) {
    logger.error({ err }, 'device-agent: /device/account/login failed');
    reply.code(502);
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    release?.();
    unlock?.();
  }
};

app.post('/device/account/login', accountLoginHandler);
app.post('/account/login', accountLoginHandler);

// ── Cookie substitution (enter a bought account without login confirmations) ──

const DeviceCookiesBody = z.object({
  deviceId: z.string().min(1),
  platform: z.enum(['tiktok', 'instagram']),
  cookies: z.record(z.string()),
  /** Re-read the app screen afterwards and report failure if it still asks for a login. */
  checkSession: z.boolean().default(true),
});

const deviceCookiesHandler = async (req: any, reply: any) => {
  const parsed = DeviceCookiesBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  let unlock: (() => void) | undefined;
  try {
    unlock = await deviceMutex.acquire(parsed.data.deviceId, DEVICE_WAIT_MS);
    const result = await applyDeviceCookies(parsed.data, adb, packageResolver, logger);

    // The app can take a few seconds to boot; a still-visible login form means the jar
    // was written but the session did not take (wrong cookie format, different app build).
    if (result.ok && parsed.data.checkSession && result.packageName) {
      const pkg = result.packageName;
      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise((r) => setTimeout(r, 4_000));
        const screen = await dumpScreen(adb, parsed.data.deviceId, 1).catch(() => null);
        if (!screen || screen.pkg !== pkg) continue;
        if (!confirmedLoggedOut(screen)) break;
        if (attempt === 2) {
          return { ...result, ok: false, detail: 'Cookie записаны, но приложение снова показывает форму входа — проверьте формат cookie' };
        }
      }
    }

    if (!result.ok) reply.code(502);
    return result;
  } catch (err) {
    logger.error({ err }, 'device-agent: /device/account/cookies failed');
    reply.code(502);
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    unlock?.();
  }
};

app.post('/device/account/cookies', deviceCookiesHandler);
app.post('/account/cookies', deviceCookiesHandler);

// ── Fully automatic account warmup (profile audit → autofill → feed → likes) ──

const WarmupBody = z.object({
  deviceId: z.string().min(1),
  platform: z.enum(['tiktok', 'instagram']),
  username: z.string().max(120).optional(),
  niche: z.string().max(120).optional(),
  fillProfile: z.boolean().default(true),
  videos: z.number().int().min(1).max(40).optional(),
  likes: z.number().int().min(0).max(20).optional(),
  likeProbability: z.number().min(0).max(1).optional(),
  /** Прогрев должен идти через прокси платы, иначе отменяем (защита аккаунта). */
  checkIpFirst: z.boolean().default(true),
  /** Стадия прогрева: cold ведёт себя осторожнее. */
  status: z.enum(['cold', 'warming', 'warm']).default('cold'),
});

const warmupHandler = async (req: any, reply: any) => {
  const parsed = WarmupBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  let unlock: (() => void) | undefined;
  let release: (() => void) | undefined;
  try {
    unlock = await deviceMutex.acquire(parsed.data.deviceId, DEVICE_WAIT_MS);
    if (parsed.data.checkIpFirst) {
      const guard = await proxyManager.preflight(parsed.data.deviceId);
      if (!guard.ok) {
        reply.code(502);
        return { ok: false, detail: `${guard.detail}. Прогрев отменён, чтобы не светить аккаунт.`, ipCheck: guard.ipCheck };
      }
    }
    release = await proxyManager.acquireTaskLease(parsed.data.deviceId);
    const result = await runDeviceWarmup(parsed.data, adb, packageResolver, logger, { status: parsed.data.status });
    if (!result.ok) reply.code(502);
    return result;
  } catch (err) {
    logger.error({ err }, 'device-agent: /device/account/warmup failed');
    reply.code(502);
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    release?.();
    unlock?.();
  }
};

app.post('/device/account/warmup', warmupHandler);
// ── Metrics from in-app analytics screens (Instagram Insights / TikTok Аналитика) ──

const AnalyticsBody = z.object({
  deviceId: z.string().min(1),
  platform: z.enum(['tiktok', 'instagram']),
  username: z.string().min(1).max(120),
  checkIpFirst: z.boolean().default(true),
});

const PostMetricsBody = AnalyticsBody.extend({ limit: z.number().int().min(1).max(6).optional() });

function analyticsHandler<T extends { deviceId: string; checkIpFirst: boolean }>(
  run: (body: T) => Promise<unknown>,
) {
  return async (req: any, reply: any) => {
    const body = req.body as T;
    let unlock: (() => void) | undefined;
    let release: (() => void) | undefined;
    try {
      unlock = await deviceMutex.acquire(body.deviceId, DEVICE_WAIT_MS);
      if (body.checkIpFirst) {
        const guard = await proxyManager.preflight(body.deviceId);
        if (!guard.ok) {
          reply.code(502);
          return { ok: false, detail: `${guard.detail}. Сбор метрик отменён, чтобы не светить аккаунт.` };
        }
      }
      release = await proxyManager.acquireTaskLease(body.deviceId);
      return await run(body);
    } catch (err) {
      logger.error({ err }, 'device-agent: analytics collection failed');
      reply.code(502);
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    } finally {
      release?.();
      unlock?.();
    }
  };
}

const analyticsRoute = (path: string, schema: typeof AnalyticsBody, run: (b: z.infer<typeof AnalyticsBody>) => Promise<unknown>) => {
  const handler = analyticsHandler<z.infer<typeof AnalyticsBody>>(async (body) => {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'неверное тело запроса');
    return run(parsed.data);
  });
  app.post(path, handler);
};

analyticsRoute('/device/stats/analytics', AnalyticsBody, (body) => collectAccountAnalytics(body, adb, logger));
analyticsRoute('/device/stats/post-metrics', PostMetricsBody, (body) => collectPostMetrics(body, adb, logger));


app.post('/account/warmup', warmupHandler);

const TestEmailBody = z.object({
  email: z.string().email(),
  password: z.string().min(1).optional(),
  oauthRefreshToken: z.string().max(8192).optional(),
  oauthClientId: z.string().uuid().optional(),
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
});

const accountTestEmailHandler = async (req: any, reply: any) => {
  const parsed = TestEmailBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  const result = await testImapConnection(parsed.data);
  return result;
};

app.post('/device/account/test-email', accountTestEmailHandler);
app.post('/account/test-email', accountTestEmailHandler);

const EmailCodeBody = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  platform: z.enum(['tiktok', 'instagram']).optional(),
  maxWaitSec: z.number().int().min(5).max(300).default(60),
});

const accountEmailCodeHandler = async (req: any, reply: any) => {
  const parsed = EmailCodeBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  const { email, password, host, port, platform, maxWaitSec } = parsed.data;
  const result = await pollVerificationCode({ email, password, host, port }, { platform, maxWaitSec });
  if (!result.ok) reply.code(502);
  return result;
};

app.post('/device/account/email-code', accountEmailCodeHandler);
app.post('/account/email-code', accountEmailCodeHandler);

const SubmitCodeBody = z.object({
  deviceId: z.string().min(1),
  code: z.string().min(4).max(8),
  platform: z.enum(['tiktok', 'instagram']).optional(),
  username: z.string().min(1).max(100).optional(),
});

const accountSubmitCodeHandler = async (req: any, reply: any) => {
  const parsed = SubmitCodeBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  let release: (() => void) | undefined;
  let unlock: (() => void) | undefined;
  try {
    unlock = await deviceMutex.acquire(parsed.data.deviceId, DEVICE_WAIT_MS);
    release = await proxyManager.acquireTaskLease(parsed.data.deviceId);
    const result = await submitVerificationCodeOnDevice(parsed.data, adb, packageResolver, logger);
    if (!result.ok) reply.code(400);
    return result;
  } catch (err) {
    logger.error({ err }, 'device-agent: /device/account/submit-code failed');
    reply.code(502);
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    release?.();
    unlock?.();
  }
};

app.post('/device/account/submit-code', accountSubmitCodeHandler);
app.post('/account/submit-code', accountSubmitCodeHandler);

app.get('/device/:deviceId/apps-check', async (req, reply) => {
  const { deviceId } = req.params as { deviceId: string };
  if (!deviceId) {
    reply.code(400);
    return { ok: false, error: 'Missing deviceId parameter' };
  }
  try {
    const apps = await packageResolver.checkAllPlatforms(deviceId);
    return { ok: true, deviceId, apps };
  } catch (err: any) {
    reply.code(502);
    return { ok: false, error: err.message || String(err) };
  }
});

// ── Device Control Endpoints ────────────────────────────────────────────────

const DeviceControlBody = z.object({
  deviceId: z.string().min(1),
});

app.post('/device/reboot', async (req, reply) => {
  const parsed = DeviceControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    await adb.reboot(parsed.data.deviceId);
    return { ok: true, message: `Reboot signal sent to ${parsed.data.deviceId}` };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

app.post('/device/wake', async (req, reply) => {
  const parsed = DeviceControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    await adb.wakeUp(parsed.data.deviceId);
    return { ok: true, message: `Wake signal sent to ${parsed.data.deviceId}` };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

app.post('/device/home', async (req, reply) => {
  const parsed = DeviceControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    await adb.home(parsed.data.deviceId);
    return { ok: true, message: `Home signal sent to ${parsed.data.deviceId}` };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

// ── Auto-Heal & Rack Optimization Endpoints ─────────────────────────────────

const OptimizeFarmBody = z.object({
  deviceIds: z.array(z.string()).optional(),
});

app.post('/farm/optimize', async (req, reply) => {
  const parsed = OptimizeFarmBody.safeParse(req.body || {});
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  try {
    let ids = parsed.data?.deviceIds;
    if (!ids || ids.length === 0) {
      const devList = await adb.listDevices();
      ids = devList.map((d) => d.serial);
    }

    if (!ids || ids.length === 0) {
      return { ok: true, message: 'No devices found to optimize', results: [] };
    }

    const results = await autoHeal.optimizeAllBoards(ids.filter(Boolean));
    return { ok: true, total: results.length, results };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

app.post('/device/heal', async (req, reply) => {
  const parsed = DeviceControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    await autoHeal.dismissSystemDialogs(parsed.data.deviceId);
    await autoHeal.optimizeBoard(parsed.data.deviceId);
    return { ok: true, message: `Плата ${parsed.data.deviceId} стабилизирована` };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

app.post('/device/screenshot', async (req, reply) => {
  const parsed = DeviceControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    const screenshot = await adb.takeScreenshotFast(parsed.data.deviceId);
    return { ok: true, data: screenshot };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

/**
 * Binary screen frame for the live remote view: raw JPEG/PNG bytes (no base64/JSON,
 * ~25% smaller and no decode work). Full-resolution size goes in headers so taps can
 * be mapped to device coordinates.
 */
app.post('/device/frame', async (req, reply) => {
  const parsed = DeviceControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    const frame = await adb.captureFrame(parsed.data.deviceId);
    return reply
      .header('content-type', `image/${frame.format}`)
      .header('cache-control', 'no-store')
      .header('x-screen-width', String(frame.width))
      .header('x-screen-height', String(frame.height))
      .send(frame.image);
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

app.post('/device/health', async (req, reply) => {
  const parsed = DeviceControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }
  try {
    const health = await autoHeal.getBoardHealth(parsed.data.deviceId);
    return health;
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

app.get('/device/:deviceId/health', async (req, reply) => {
  const { deviceId } = req.params as { deviceId: string };
  try {
    const health = await autoHeal.getBoardHealth(deviceId);
    return health;
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

// ── Interactive Remote Control Endpoints (Master-Slave enabled) ─────────────

const TapControlBody = z.object({
  deviceId: z.string().min(1),
  x: z.number().optional(),
  y: z.number().optional(),
  targetX: z.number().optional(),
  targetY: z.number().optional(),
  xPercent: z.number().min(0).max(1).optional(),
  yPercent: z.number().min(0).max(1).optional(),
  targetDeviceIds: z.array(z.string()).optional(),
});

app.post('/device/control/tap', async (req, reply) => {
  const parsed = TapControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  const { deviceId, x, y, targetX, targetY, xPercent, yPercent, targetDeviceIds } = parsed.data;
  const targets = Array.from(new Set([deviceId, ...(targetDeviceIds || [])]));

  try {
    const results = await Promise.allSettled(
      targets.map(async (devId) => {
        const coords = await adb.resolveCoordinates(devId, xPercent, yPercent, x, y, targetX, targetY);
        await adb.tap(devId, coords.x, coords.y);
        return { deviceId: devId, x: coords.x, y: coords.y };
      })
    );

    const successful = results.filter((r) => r.status === 'fulfilled').length;
    return { ok: true, targetsCount: targets.length, successful };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const SwipeControlBody = z.object({
  deviceId: z.string().min(1),
  x1: z.number().optional(),
  y1: z.number().optional(),
  x2: z.number().optional(),
  y2: z.number().optional(),
  x1Percent: z.number().min(0).max(1).optional(),
  y1Percent: z.number().min(0).max(1).optional(),
  x2Percent: z.number().min(0).max(1).optional(),
  y2Percent: z.number().min(0).max(1).optional(),
  durationMs: z.number().int().min(50).max(5000).default(300),
  targetDeviceIds: z.array(z.string()).optional(),
});

app.post('/device/control/swipe', async (req, reply) => {
  const parsed = SwipeControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  const { deviceId, x1, y1, x2, y2, x1Percent, y1Percent, x2Percent, y2Percent, durationMs, targetDeviceIds } = parsed.data;
  const targets = Array.from(new Set([deviceId, ...(targetDeviceIds || [])]));

  try {
    const results = await Promise.allSettled(
      targets.map(async (devId) => {
        const start = await adb.resolveCoordinates(devId, x1Percent, y1Percent, x1, y1);
        const end = await adb.resolveCoordinates(devId, x2Percent, y2Percent, x2, y2);
        await adb.swipe(devId, start.x, start.y, end.x, end.y, durationMs);
        return { deviceId: devId };
      })
    );

    const successful = results.filter((r) => r.status === 'fulfilled').length;
    return { ok: true, targetsCount: targets.length, successful };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const KeyControlBody = z.object({
  deviceId: z.string().min(1),
  key: z.union([
    z.enum(['home', 'back', 'recents', 'power', 'wake', 'volup', 'voldown']),
    z.number().int(),
  ]),
  targetDeviceIds: z.array(z.string()).optional(),
});

app.post('/device/control/key', async (req, reply) => {
  const parsed = KeyControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  const { deviceId, key, targetDeviceIds } = parsed.data;
  const targets = Array.from(new Set([deviceId, ...(targetDeviceIds || [])]));

  try {
    const results = await Promise.allSettled(
      targets.map(async (devId) => {
        if (typeof key === 'number') {
          await adb.keyevent(devId, key);
        } else {
          switch (key) {
            case 'home':
              await adb.home(devId);
              break;
            case 'back':
              await adb.back(devId);
              break;
            case 'recents':
              await adb.recents(devId);
              break;
            case 'power':
              await adb.power(devId);
              break;
            case 'wake':
              await adb.wakeUp(devId);
              break;
            case 'volup':
              await adb.volumeUp(devId);
              break;
            case 'voldown':
              await adb.volumeDown(devId);
              break;
          }
        }
      })
    );

    const successful = results.filter((r) => r.status === 'fulfilled').length;
    return { ok: true, targetsCount: targets.length, successful };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const TextControlBody = z.object({
  deviceId: z.string().min(1),
  text: z.string(),
  targetDeviceIds: z.array(z.string()).optional(),
});

app.post('/device/control/text', async (req, reply) => {
  const parsed = TextControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  const { deviceId, text, targetDeviceIds } = parsed.data;
  const targets = Array.from(new Set([deviceId, ...(targetDeviceIds || [])]));

  try {
    const results = await Promise.allSettled(
      targets.map(async (devId) => {
        await adb.inputText(devId, text);
      })
    );

    const successful = results.filter((r) => r.status === 'fulfilled').length;
    return { ok: true, targetsCount: targets.length, successful };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const OpenAppControlBody = z.object({
  deviceId: z.string().min(1),
  packageName: PackageNameSchema,
  targetDeviceIds: z.array(z.string()).optional(),
});

app.post('/device/control/open-app', async (req, reply) => {
  const parsed = OpenAppControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  const { deviceId, packageName, targetDeviceIds } = parsed.data;
  const targets = Array.from(new Set([deviceId, ...(targetDeviceIds || [])]));

  try {
    const results = await Promise.allSettled(
      targets.map(async (devId) => {
        await adb.openApp(devId, packageName);
      })
    );

    const successful = results.filter((r) => r.status === 'fulfilled').length;
    return { ok: true, targetsCount: targets.length, successful };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const OrientationControlBody = z.object({
  deviceId: z.string().min(1),
  orientation: z.union([z.literal(0), z.literal(1)]),
  targetDeviceIds: z.array(z.string()).optional(),
});

app.post('/device/control/orientation', async (req, reply) => {
  const parsed = OrientationControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  const { deviceId, orientation, targetDeviceIds } = parsed.data;
  const targets = Array.from(new Set([deviceId, ...(targetDeviceIds || [])]));

  try {
    const results = await Promise.allSettled(
      targets.map(async (devId) => {
        await adb.setOrientation(devId, orientation);
      })
    );

    const successful = results.filter((r) => r.status === 'fulfilled').length;
    return { ok: true, targetsCount: targets.length, successful, orientation };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const AcceptDialogControlBody = z.object({
  deviceId: z.string().min(1),
  targetDeviceIds: z.array(z.string()).optional(),
});

app.post('/device/control/accept-dialog', async (req, reply) => {
  const parsed = AcceptDialogControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  const { deviceId, targetDeviceIds } = parsed.data;
  const targets = Array.from(new Set([deviceId, ...(targetDeviceIds || [])]));

  try {
    const results = await Promise.allSettled(
      targets.map(async (devId) => {
        await adb.acceptPermissionDialog(devId);
      })
    );

    const successful = results.filter((r) => r.status === 'fulfilled').length;
    return { ok: true, targetsCount: targets.length, successful };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const GrantPermissionsControlBody = z.object({
  deviceId: z.string().min(1),
  packageName: PackageNameSchema.optional(),
  targetDeviceIds: z.array(z.string()).optional(),
});

app.post('/device/control/grant-permissions', async (req, reply) => {
  const parsed = GrantPermissionsControlBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  const { deviceId, packageName, targetDeviceIds } = parsed.data;
  const targets = Array.from(new Set([deviceId, ...(targetDeviceIds || [])]));

  try {
    const results = await Promise.allSettled(
      targets.map(async (devId) => {
        return await adb.grantAllPermissions(devId, packageName);
      })
    );

    const successful = results.filter((r) => r.status === 'fulfilled').length;
    return { ok: true, targetsCount: targets.length, successful };
  } catch (err) {
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

// ── Batch APK Installation & App Management ────────────────────────────────
const InstallApkBody = z.object({
  apkUrl: z.string().url(),
  targetDeviceIds: z.array(z.string()).min(1),
  reinstall: z.boolean().default(true),
  grantPermissions: z.boolean().default(true),
});

app.post('/device/apps/install', async (req, reply) => {
  const parsed = InstallApkBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  try {
    const result = await apkManager.batchInstall(adb, parsed.data);
    return result;
  } catch (err) {
    logger.error({ err }, 'device-agent: /device/apps/install failed');
    return {
      ok: false,
      total: parsed.data.targetDeviceIds.length,
      successful: 0,
      failed: parsed.data.targetDeviceIds.length,
      error: err instanceof Error ? err.message : String(err),
      results: parsed.data.targetDeviceIds.map((id) => ({
        deviceId: id,
        ok: false,
        durationMs: 0,
        output: '',
        error: err instanceof Error ? err.message : String(err),
      })),
    };
  }
});

const UploadAndInstallJsonBody = z.object({
  apkBase64: z.string().min(10),
  filename: z.string().optional(),
  targetDeviceIds: z.array(z.string()).min(1),
  reinstall: z.boolean().default(true),
  grantPermissions: z.boolean().default(true),
});

app.post('/device/apps/upload-and-install', {
  bodyLimit: 1024 * 1024 * 1024, // 1 GB limit for large APK transfers
}, async (req, reply) => {
  try {
    let targetDeviceIds: string[] = [];
    let reinstall = true;
    let grantPermissions = true;
    let filename = 'app.apk';

    const query = (req.query || {}) as Record<string, string>;
    const rawTargets = query.targetDeviceIds || (req.headers['x-target-device-ids'] as string);
    if (rawTargets) {
      targetDeviceIds = rawTargets.split(',').map((s) => s.trim()).filter(Boolean);
    }
    if (query.reinstall !== undefined) reinstall = query.reinstall !== 'false';
    if (query.grantPermissions !== undefined) grantPermissions = query.grantPermissions !== 'false';
    if (query.filename || req.headers['x-filename']) {
      filename = query.filename || (req.headers['x-filename'] as string);
    }

    const isStream = req.body && typeof (req.body as any).pipe === 'function';
    const isBuffer = Buffer.isBuffer(req.body);

    if (isStream) {
      if (targetDeviceIds.length === 0) {
        reply.code(400);
        return { ok: false, error: 'No targetDeviceIds specified' };
      }
      return await apkManager.streamAndInstallApk(
        adb,
        req.body as NodeJS.ReadableStream,
        targetDeviceIds,
        filename,
        reinstall,
        grantPermissions
      );
    } else if (isBuffer) {
      if (targetDeviceIds.length === 0) {
        reply.code(400);
        return { ok: false, error: 'No targetDeviceIds specified' };
      }
      return await apkManager.batchInstallFromBuffer(
        adb,
        req.body as Buffer,
        targetDeviceIds,
        filename,
        reinstall,
        grantPermissions
      );
    } else {
      // JSON base64 payload
      const parsed = UploadAndInstallJsonBody.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400);
        return { ok: false, error: parsed.error.flatten() };
      }
      const apkBuffer = Buffer.from(parsed.data.apkBase64, 'base64');
      return await apkManager.batchInstallFromBuffer(
        adb,
        apkBuffer,
        parsed.data.targetDeviceIds,
        parsed.data.filename || filename,
        parsed.data.reinstall,
        parsed.data.grantPermissions
      );
    }
  } catch (err) {
    logger.error({ err }, 'device-agent: /device/apps/upload-and-install failed');
    return {
      ok: false,
      total: 0,
      successful: 0,
      failed: 0,
      error: err instanceof Error ? err.message : String(err),
      results: [],
    };
  }
});

const BatchAppActionBody = z.object({
  action: z.enum(['uninstall', 'clear-data', 'force-stop', 'launch']),
  packageName: PackageNameSchema,
  targetDeviceIds: z.array(z.string()).min(1),
});

app.post('/device/apps/batch-action', async (req, reply) => {
  const parsed = BatchAppActionBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  try {
    const result = await apkManager.batchAppAction(adb, parsed.data);
    return result;
  } catch (err) {
    logger.error({ err }, 'device-agent: /device/apps/batch-action failed');
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const ListAppsBody = z.object({
  deviceId: z.string().min(1),
  thirdPartyOnly: z.boolean().default(true),
});

app.post('/device/apps/list', async (req, reply) => {
  const parsed = ListAppsBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  try {
    const packages = await adb.listPackages(parsed.data.deviceId, parsed.data.thirdPartyOnly);
    return { ok: true, deviceId: parsed.data.deviceId, packages, count: packages.length };
  } catch (err) {
    logger.error({ err }, 'device-agent: /device/apps/list failed');
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

// ── Script & Automation Engine (Native ADB Flow & Auto.js) ───────────────────
const RunScriptBody = z.object({
  engine: z.enum(['adb_flow', 'autojs']).default('adb_flow'),
  steps: z.array(z.any()).optional(),
  jsCode: z.string().optional(),
  targetDeviceIds: z.array(z.string()).min(1),
  variables: z.record(z.string()).optional(),
  scriptName: z.string().optional(),
});

app.post('/device/scripts/run', async (req, reply) => {
  const parsed = RunScriptBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400);
    return { ok: false, error: parsed.error.flatten() };
  }

  try {
    const result = await scriptEngine.runBatchScript(adb, {
      engine: parsed.data.engine,
      steps: parsed.data.steps,
      jsCode: parsed.data.jsCode,
      targetDeviceIds: parsed.data.targetDeviceIds,
      variables: parsed.data.variables,
      scriptName: parsed.data.scriptName,
    });
    return result;
  } catch (err) {
    logger.error({ err }, 'device-agent: /device/scripts/run failed');
    reply.code(502);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

/**
 * Two listeners, same routes and the same x-agent-token check:
 *  - 127.0.0.1 — for the farm PC's own scripts (apply-vps-proxies.ps1, diagnose-rack.ps1, …);
 *  - the AmneziaWG interface IP — for the orchestrator / API on the prod server.
 * At boot the tunnel interface may not exist yet (or its address is not bindable:
 * EADDRNOTAVAIL), so the tunnel listen is retried for a few minutes; the address is
 * re-detected on every attempt.
 */
const LISTEN_RETRY_MS = 5_000;
const LISTEN_RETRY_TOTAL_MS = 5 * 60_000;
const LOOPBACK = '127.0.0.1';
let localServer: http.Server | undefined;
let stopping = false;

if (process.env.KMMZAVOD_FARM_MANAGED === '1') {
  const stop = () => {
    if (stopping) return;
    stopping = true;
    localServer?.close();
    const deadline = setTimeout(() => process.exit(0), 3_000);
    deadline.unref();
    void app.close().finally(() => process.exit(0));
  };
  process.stdin.once('end', stop);
  process.stdin.resume();
  process.once('SIGINT', stop);
}

/** DEVICE_AGENT_HOST already covers loopback → a second listener would only clash on the port. */
function hostCoversLoopback(host: string | undefined): boolean {
  return host === '0.0.0.0' || host === LOOPBACK || host === 'localhost' || host === '::';
}

async function listenLoopback(): Promise<void> {
  if (hostCoversLoopback(process.env.DEVICE_AGENT_HOST)) return;
  await app.ready();
  await new Promise<void>((resolve) => {
    const local = localServer = http.createServer((req, res) => app.routing(req, res));
    local.once('error', (err) => {
      logger.warn({ err: String(err), port: config.PORT }, 'device-agent: loopback listener failed — local farm scripts must use the tunnel IP');
      resolve();
    });
    local.listen(config.PORT, LOOPBACK, () => {
      logger.info({ host: LOOPBACK, port: config.PORT }, 'device-agent: loopback listener ready (local scripts)');
      resolve();
    });
  });
}

async function listenWithRetry(): Promise<string> {
  const deadline = Date.now() + LISTEN_RETRY_TOTAL_MS;
  for (let attempt = 1; ; attempt++) {
    if (stopping) throw new Error('device-agent is stopping');
    const listenHost = config.HOST;
    if (listenHost && !['127.0.0.1', 'localhost', '::1'].includes(listenHost)) {
      if (!config.AGENT_TOKEN) throw new Error('DEVICE_AGENT_TOKEN обязателен для сетевого интерфейса агента');
      if (!config.PROXY_UPSTREAM_VIA && process.env.DEVICE_AGENT_ALLOW_DIRECT !== '1') {
        throw new Error('Задайте DEVICE_AGENT_UPSTREAM_VIA или явно выберите отдельно настроенный маршрут');
      }
    }
    try {
      if (!listenHost) {
        throw new Error('AmneziaWG interface not found (10.66.66.x / 10.13.13.x / 10.8.0.x) — start the tunnel or set DEVICE_AGENT_HOST');
      }
      await app.listen({ host: listenHost, port: config.PORT });
      return listenHost;
    } catch (err) {
      if (Date.now() + LISTEN_RETRY_MS > deadline) throw err;
      logger.warn({ host: listenHost, port: config.PORT, attempt, err: String(err) }, 'device-agent: listen failed — retrying');
      await new Promise((r) => setTimeout(r, LISTEN_RETRY_MS));
    }
  }
}

listenLoopback().then(() => listenWithRetry()).then(async (host) => {
  if (stopping) return;
  if (!config.AGENT_TOKEN) {
    logger.warn('device-agent: DEVICE_AGENT_TOKEN is empty — requests are NOT authenticated. Set it in .env here and on the prod server');
  }
  logger.info({ host, port: config.PORT }, 'device-agent: listening (Native ADB Controller over AmneziaWG)');
  await proxyManager.init().catch((err) => {
    logger.warn({ err: String(err) }, 'device-agent: proxy forwarder restoration failed on startup');
  });
}).catch((err) => {
  if (stopping) return;
  logger.error({ err }, 'device-agent: failed to start');
  process.exit(1);
});
