/**
 * Сбор метрик с экранов статистики приложений (Instagram Insights / TikTok Аналитика).
 *
 * Экраны статистики есть только у профессиональных (business/creator) аккаунтов — на
 * обычных сборка отдаёт «среднее время просмотра», «досмотры», «репосты» и прочее лишь
 * там. Поэтому модуль работает по двум каналам:
 *
 *   1. `collectAccountAnalytics` — обзор аккаунта за период: показы, охват, среднее время
 *      просмотра, досмотры, посещения профиля, подписки, подписчики.
 *   2. `collectPostMetrics` — верхние ролики сетки: те же метрики по одному видео.
 *
 * Разметка зависит от версии приложения и языка системы, поэтому парсер опирается только
 * на подписи (ru/en) и числовые значения рядом с ними, а не на resource-id. Всё, что
 * узнано, складывается в канонические ключи; неузнанное попадает в `raw` без изменений.
 */
import type { Logger } from 'pino';
import type { AdbClient } from './adb-client';
import { PackageResolver } from './package-resolver';
import { parseCount, parseUiTree, profileMatchesUsername, openProfile, type UiNode } from './profile-stats';
import { dumpScreen, isVisible, label, sleep, tapEl, type UiEl, type UiScreen } from './ui-automation';

export type MetricKey =
  | 'views' | 'likes' | 'comments' | 'shares' | 'saves' | 'replays'
  | 'reach' | 'impressions' | 'profileVisits' | 'follows' | 'followers'
  | 'avgWatchMs' | 'completionPct';

export type PostMetricValues = Partial<Record<MetricKey, number>>;

const COUNT_KEY: [MetricKey, RegExp][] = [
  ['impressions', /^(?:impressions?|показы|показов|показ)(?![а-яёa-z])/i],
  ['reach', /^(?:reach|охват)(?![а-яёa-z])/i],
  ['profileVisits', /^(?:profile (?:visits|views)|visits|посещени[яй] профиля|просмотры профиля|переходы в профиль)(?![а-яёa-z])/i],
  ['follows', /^(?:new followers|follows|подписки|подписок|новые подписчики)(?![а-яёa-z])/i],
  ['followers', /^(?:followers|подписчики|подписчиков)(?![а-яёa-z])/i],
  ['replays', /^(?:replays?|повторные просмотры|повторных просмотров)(?![а-яёa-z])/i],
  ['shares', /^(?:shares?|репосты|репостов|отправки)(?![а-яёa-z])/i],
  ['saves', /^(?:saves|saved|сохранения|сохранений)(?![а-яёa-z])/i],
  ['comments', /^(?:comments?|комментарии|комментариев)(?![а-яёa-z])/i],
  ['likes', /^(?:likes?|лайки|лайков|отметки «нравится»)(?![а-яёa-z])/i],
  ['views', /^(?:views|plays|просмотры|просмотров|воспроизведения)(?![а-яёa-z])/i],
];

const WATCH_LABEL = /(?:average watch time|avg\.? watch time|среднее время просмотра|среднее время досмотра)/i;
const COMPLETION_LABEL = /(?:watched (?:the )?full|completion rate|full[- ]watch|досмотры до конца|досмотрели до конца|полный досмотр|процент досмотра)/i;

/** Длительность «0:14», «1:02:03», «14 с», «2 мин 3 с» → миллисекунды. */
export function parseDurationMs(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (clock) {
    const [a, b, c] = [Number(clock[1]), Number(clock[2]), clock[3] ? Number(clock[3]) : null];
    return c === null ? a * 60_000 + b * 1000 : (a * 3600 + b * 60 + c) * 1000;
  }
  const min = /(\d+)\s*(?:мин|m|min)/.exec(s);
  const sec = /(\d+(?:[.,]\d+)?)\s*(?:с|s|sec)(?![а-яёa-z])/.exec(s);
  if (min || sec) {
    const ms = (min ? Number(min[1]) * 60_000 : 0) + (sec ? Math.round(Number(sec[1].replace(',', '.')) * 1000) : 0);
    return ms || null;
  }
  return null;
}

/** «42,3 %», «42.3%», «42 %» → 42.3 */
export function parsePercent(raw: string): number | null {
  const m = /(\d{1,3}(?:[.,]\d+)?)\s*%/u.exec(raw);
  if (!m) return null;
  const n = Number(m[1].replace(',', '.'));
  return Number.isFinite(n) && n <= 100 ? n : null;
}

const shown = (n: UiNode) => n.bounds[2] > n.bounds[0] && n.bounds[3] > n.bounds[1];

function nodeLabel(node: UiNode): string {
  return `${node.text} ${node.desc}`.replace(/\s+/g, ' ').trim();
}

/**
 * Значение рядом с подписью: в той же строке справа (Instagram) или под подписью (TikTok).
 * Возвращает первый числовой кандидат в разумном радиусе.
 */
function valueNear(nodes: UiNode[], anchor: UiNode, pick: (raw: string) => number | null): number | null {
  const [ax1, ay1, ax2, ay2] = anchor.bounds;
  const w = Math.max(1, ax2 - ax1);
  const candidates = nodes
    .filter((n) => n !== anchor && shown(n))
    .map((n) => {
      const [x1, y1, x2, y2] = n.bounds;
      const sameRow = Math.abs(y1 - ay1) < 26 && x1 >= ax1 - 4 && x1 - ax2 < w * 6;
      const below = Math.abs((x1 + x2) / 2 - (ax1 + ax2) / 2) < w * 4 && y1 >= ay2 - 4 && y1 - ay2 < 150;
      return { n, sameRow, below, dy: y1 - ay1 };
    })
    .filter((c) => c.sameRow || c.below)
    .sort((a, b) => Number(b.sameRow) - Number(a.sameRow) || a.dy - b.dy);
  for (const c of candidates) {
    for (const raw of [c.n.text, c.n.desc]) {
      const v = pick(raw);
      if (v != null) return v;
    }
  }
  return null;
}

/** Чистый разбор экрана статистики: канонические метрики из подписей и значений рядом. */
export function parseMetricDump(xml: string, width: number): { metrics: PostMetricValues; labels: string[] } {
  const nodes = parseUiTree(xml).filter(shown);
  const metrics: PostMetricValues = {};
  const labels: string[] = [];

  for (const node of nodes) {
    const text = nodeLabel(node);
    if (text.length > 90) continue;

    if (metrics.avgWatchMs == null) {
      const own = parseDurationMs(text.replace(WATCH_LABEL, ''));
      const watch = own ?? (WATCH_LABEL.test(text) ? valueNear(nodes, node, parseDurationMs) : null);
      if (watch != null) { metrics.avgWatchMs = watch; labels.push(text); }
    }
    if (metrics.completionPct == null) {
      const own = parsePercent(text.replace(COMPLETION_LABEL, ''));
      const rate = own ?? (COMPLETION_LABEL.test(text) ? valueNear(nodes, node, parsePercent) : null);
      if (rate != null) { metrics.completionPct = rate; labels.push(text); }
    }

    for (const [key, re] of COUNT_KEY) {
      if (!re.test(text)) continue;
      // «Новые подписчики за 7 дней» — тоже подписки, но не подписчики.
      if (key === 'followers' && /подписки|follows\b/i.test(text) && !/followers|подписчик/i.test(text)) continue;
      if (metrics[key] != null) break;
      const own = parseCount(text.replace(re, ''));
      const value = own ?? valueNear(nodes, node, (raw) => parseCount(raw));
      if (value != null) { metrics[key] = value; labels.push(text); }
      break;
    }
  }

  // `width` держим в сигнатуре: радиусы поиска считаются от габаритов экрана при правках.
  void width;
  return { metrics, labels };
}

// ── Навигация по экранам статистики ───────────────────────────────────────────

const ANALYTICS_ENTRY: [RegExp, RegExp][] = [
  [/^(?:analytics|statistics|аналитика|статистика)$/i, /analytics/i],
  [/^(?:professional dashboard|профессиональная панель|панель профессионала)$/i, /professional|dashboard/i],
  [/^(?:creator tools|инструменты автора|творческий центр)$/i, /creator/i],
  [/^(?:insights|статистика|инсайты)$/i, /insight/i],
  [/^(?:content|контент|публикации)$/i, /content/i],
  [/^(?:more|ещё|меню)$/i, /more|menu/i],
];

function findEntry(screen: UiScreen, patterns: [RegExp, RegExp][]): UiEl | undefined {
  for (const [textRe, resRe] of patterns) {
    const hit = screen.els.find((el) => isVisible(el) && (textRe.test(label(el).trim()) || resRe.test(el.resId)));
    if (hit) return hit;
  }
  return undefined;
}

async function tapAndSettle(adb: AdbClient, deviceId: string, el: UiEl, waitMs = 2_500): Promise<void> {
  await tapEl(adb, deviceId, el);
  await sleep(waitMs);
}

async function back(adb: AdbClient, deviceId: string): Promise<void> {
  await adb.keyevent(deviceId, 4).catch(() => undefined);
  await sleep(1_200);
}

/** Дойти до экрана статистики: профиль → панель/аналитика. Возвращает экран или null. */
async function openAnalytics(
  adb: AdbClient, deviceId: string, platform: 'instagram' | 'tiktok', username: string, pkg: string, logger: Logger,
): Promise<UiScreen | null> {
  await openProfile(adb, deviceId, platform, username, pkg);
  await sleep(2_500);
  for (let step = 0; step < 3; step++) {
    const screen = await dumpScreen(adb, deviceId, 2);
    if (!screen || screen.pkg !== pkg) return null;
    const entry = findEntry(screen, ANALYTICS_ENTRY);
    if (!entry) {
      // Instagram прячет панель в меню профиля, TikTok — в ☰.
      const menu = screen.els.find((el) => isVisible(el) && el.clickable &&
        /^(?:menu|меню|ещё|more|options)$/i.test(label(el).trim()));
      if (!menu) return null;
      await tapAndSettle(adb, deviceId, menu);
      continue;
    }
    await tapAndSettle(adb, deviceId, entry, 3_500);
    const next = await dumpScreen(adb, deviceId, 2);
    if (!next) return null;
    // «Контент» внутри инсайтов — отдельный шаг, но список уже годится для обзора.
    if (!/professional|dashboard|панель/i.test(label(entry))) return next;
    logger.info({ deviceId, platform, step }, 'analytics: панель открыта');
  }
  return null;
}

export interface AccountAnalyticsResult {
  ok: boolean;
  detail?: string;
  metrics?: PostMetricValues;
  pages?: number;
  raw?: string[];
}

/** Обзор аккаунта за период (7/28/30 дней — как выставлено в приложении). */
export async function collectAccountAnalytics(
  req: { deviceId: string; platform: 'instagram' | 'tiktok'; username: string },
  adb: AdbClient,
  logger: Logger,
): Promise<AccountAnalyticsResult> {
  const { deviceId, platform } = req;
  const user = req.username.replace(/^@+/, '').trim();
  try {
    await adb.wakeUp(deviceId);
    await adb.shell(deviceId, 'wm dismiss-keyguard').catch(() => undefined);
    const { height } = await adb.getScreenSize(deviceId);
    const resolved = await new PackageResolver(adb, logger).resolve(deviceId, platform);
    if (!resolved.installed || !resolved.packageName) return { ok: false, detail: resolved.error || 'приложение не установлено' };
    const pkg = resolved.packageName;

    const screen = await openAnalytics(adb, deviceId, platform, user, pkg, logger);
    if (!screen) return { ok: false, detail: 'экран статистики не открылся (нужен бизнес/creator-аккаунт)' };

    const metrics: PostMetricValues = {};
    const raw: string[] = [];
    let pages = 0;
    for (let page = 0; page < 3; page++) {
      const current = page === 0 ? screen : await dumpScreen(adb, deviceId, 2);
      if (!current || current.pkg !== pkg) break;
      const { width } = await adb.getScreenSize(deviceId);
      const parsed = parseMetricDump(current.xml, width);
      for (const [key, value] of Object.entries(parsed.metrics) as [MetricKey, number][]) {
        if (metrics[key] == null) metrics[key] = value;
      }
      raw.push(...parsed.labels);
      pages++;
      await adb.swipe(deviceId, width * 0.5, height * 0.72, width * 0.5, height * 0.3, 350).catch(() => undefined);
      await sleep(1_600);
    }
    await adb.home(deviceId).catch(() => undefined);

    if (!Object.keys(metrics).length) return { ok: false, detail: 'на экране статистики не нашлось ни одной метрики', raw };
    logger.info({ deviceId, platform, user, pages, metrics }, 'analytics: обзор собран');
    return { ok: true, metrics, pages, raw };
  } catch (err) {
    await adb.home(deviceId).catch(() => undefined);
    logger.error({ deviceId, err: (err as Error).message }, 'analytics: обзор не собран');
    return { ok: false, detail: (err as Error).message };
  }
}

export interface PostMetricsResult {
  ok: boolean;
  detail?: string;
  /** Метрики в порядке плиток сетки профиля (0 = самый свежий). */
  posts: Array<{ position: number; metrics: PostMetricValues }>;
}

/**
 * Метрики верхних роликов: открываем каждый по очереди и снимаем экран статистики видео.
 * `limit` — сколько роликов трогать, не больше 6 (дольше — риск таймаута и «усталости»).
 */
export async function collectPostMetrics(
  req: { deviceId: string; platform: 'instagram' | 'tiktok'; username: string; limit?: number },
  adb: AdbClient,
  logger: Logger,
): Promise<PostMetricsResult> {
  const { deviceId, platform } = req;
  const user = req.username.replace(/^@+/, '').trim();
  const limit = Math.max(1, Math.min(6, req.limit ?? 3));
  const posts: PostMetricsResult['posts'] = [];
  try {
    await adb.wakeUp(deviceId);
    const { width, height } = await adb.getScreenSize(deviceId);
    const resolved = await new PackageResolver(adb, logger).resolve(deviceId, platform);
    if (!resolved.installed || !resolved.packageName) return { ok: false, detail: resolved.error || 'приложение не установлено', posts };
    const pkg = resolved.packageName;

    for (let position = 0; position < limit; position++) {
      await openProfile(adb, deviceId, platform, user, pkg);
      await sleep(2_500);
      const grid = await dumpScreen(adb, deviceId, 2);
      if (!grid || grid.pkg !== pkg) break;
      const root = parseUiTree(grid.xml)[0]?.bounds;
      if (!profileMatchesUsername(grid.xml, root?.[3] ?? height, user, platform)) break;

      // Плитка ≈ треть ширины, ниже шапки профиля.
      const tileW = width / 3;
      const tiles = grid.els
        .filter((el) => isVisible(el) && el.clickable &&
          Math.abs((el.bounds[2] - el.bounds[0]) - tileW) < tileW * 0.35 &&
          el.bounds[3] - el.bounds[1] > tileW * 0.6 && el.bounds[1] > height * 0.25)
        .sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0]);
      const tile = tiles[position];
      if (!tile) break;
      await tapAndSettle(adb, deviceId, tile, 4_000);

      // У видео ищем «статистику/инсайты»; нет — пропускаем ролик без выдумок.
      let screen = await dumpScreen(adb, deviceId, 2);
      const insights = screen ? findEntry(screen, [[/^(?:view insights|статистика|посмотреть статистику|инсайты)$/i, /insight/i]]) : undefined;
      if (insights) {
        await tapAndSettle(adb, deviceId, insights, 3_000);
        screen = await dumpScreen(adb, deviceId, 2);
      }
      if (screen?.pkg === pkg) {
        const parsed = parseMetricDump(screen.xml, width);
        if (Object.keys(parsed.metrics).length) posts.push({ position, metrics: parsed.metrics });
      }
      // Назад из ролика и из сетки, чтобы не уехать глубже в ленту.
      await back(adb, deviceId);
      await back(adb, deviceId);
      await adb.home(deviceId).catch(() => undefined);
      await sleep(900);
    }
    await adb.home(deviceId).catch(() => undefined);
    logger.info({ deviceId, platform, found: posts.length }, 'analytics: метрики роликов');
    return { ok: posts.length > 0, posts, ...(posts.length ? {} : { detail: 'ни один ролик не отдал статистику' }) };
  } catch (err) {
    await adb.home(deviceId).catch(() => undefined);
    return { ok: false, posts, detail: (err as Error).message };
  }
}
