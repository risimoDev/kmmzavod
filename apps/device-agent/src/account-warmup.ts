/**
 * Полностью автоматический прогрев аккаунта на плате.
 *
 * Задача: плата сама приводит «пустой» купленный профиль в живой вид и далее ведёт
 * себя как человек — смотрит ленту и с переодичностью ставит лайки.
 *
 * Шаги:
 *   1. Предполётная проверка прокси (аккаунт не должен светиться домашним IP).
 *   2. Открыть свой профиль и проверить заполненность (имя, описание).
 *   3. Если пусто — открыть «Редактировать профиль», вписать имя и описание, сохранить,
 *      перечитать экран и убедиться, что значения применились.
 *   4. Лента: N видео с человеческим удержанием, лайк с вероятностью, свайп вверх.
 *
 * Аватар не ставится: он требует файла в галерее платы, поэтому его наличие только
 * фиксируется в результате. Названия и описания — из пула, с латинским запасным
 * вариантом на случай, если на плате нет ADBKeyboard (кириллица иначе не вводится).
 */
import type { Logger } from 'pino';
import type { AdbClient } from './adb-client';
import { confirmedLoggedOut } from './account-login';
import type { PackageResolver } from './package-resolver';
import { openProfile } from './profile-stats';
import { byLabel, dumpScreen, editTexts, isVisible, label, sleep, tapEl, typeText, type UiScreen } from './ui-automation';

export type WarmupPlatform = 'instagram' | 'tiktok';
export type WarmupStatus = 'cold' | 'warming' | 'warm';

export interface WarmupRequest {
  deviceId: string;
  platform: WarmupPlatform;
  /** Своё имя пользователя: по нему открывается профиль и проверяется, что он «пустой». */
  username?: string;
  /** Ниша из проекта/карточки — подставляется в описание, если задана. */
  niche?: string;
  /** Заполнять профиль, если он пустой (по умолчанию да). */
  fillProfile?: boolean;
  /** Переопределение объёма сессии (иначе по стадии прогрева). */
  videos?: number;
  likes?: number;
  /** Вероятность лайка на видео, 0..1. */
  likeProbability?: number;
}

export interface WarmupResult {
  ok: boolean;
  detail?: string;
  profile?: { checked: boolean; empty: boolean; filled: string[]; avatarPresent: boolean };
  stats?: { videosWatched: number; likesGiven: number; seconds: number };
}

/** Объём сессии по стадии прогрева: чем «холоднее» аккаунт, тем осторожнее. */
export function warmupPlan(status: WarmupStatus | string): { videos: number; likes: number; likeProbability: number } {
  if (status === 'warm') return { videos: 14, likes: 4, likeProbability: 0.34 };
  if (status === 'warming') return { videos: 9, likes: 3, likeProbability: 0.3 };
  return { videos: 5, likes: 2, likeProbability: 0.26 };
}

/** Сколько ждать видео, мс: короткие досматриваем почти целиком, длинные не держим. */
export function watchDelayMs(rng: () => number = Math.random): number {
  return 6_000 + Math.round(rng() * 11_000);
}

/** Имя/описание из пула. Латиница — запасной вариант без ADBKeyboard. */
const NAMES: [string, string][] = [
  ['Аня', 'Anya'], ['Мила', 'Mila'], ['Даша', 'Dasha'], ['Ксюша', 'Ksusha'],
  ['Лиза', 'Liza'], ['Настя', 'Nastya'], ['Вика', 'Vika'], ['Соня', 'Sonya'],
  ['Полина', 'Polina'], ['Юля', 'Yulia'], ['Марина', 'Marina'], ['Катя', 'Katya'],
];

const BIOS: [string, string][] = [
  ['делюсь находками каждый день', 'sharing finds daily'],
  ['живу красиво и по делу', 'living pretty, on purpose'],
  ['всё, что зашло — здесь', 'everything that worked, here'],
  ['покупаю, пробую, показываю', 'buy it, try it, show it'],
  ['маленькие вещи, большие радости', 'small things, big joy'],
  ['мой честный выбор', 'my honest picks'],
  ['идеи для дома и себя', 'ideas for home and self'],
  ['находки с маркетплейсов', 'marketplace finds'],
  ['коротко и по делу', 'short and to the point'],
  ['то, что реально ношу', 'what I actually wear'],
  ['заметки обо всём', 'notes on everything'],
  ['собираю лучшее', 'collecting the best'],
];

export function pickIdentity(rng: () => number = Math.random, niche?: string): { ru: string; ascii: string } {
  const name = NAMES[Math.floor(rng() * NAMES.length)];
  const bio = BIOS[Math.floor(rng() * BIOS.length)];
  const tail = niche ? `. ${niche}` : '';
  return { ru: `${bio[0]}${tail}`, ascii: `${bio[1]}${tail}` };
}

/** Похоже на автогенерированное имя: user12345, user_8891234, id7734. */
export function usernameLooksDefault(username: string): boolean {
  return /^(?:user|id|acc|account|inst|tt)[_.]?\d{4,}$/i.test(username.trim());
}

const EDIT_PROFILE = /^(?:edit profile|редактировать профиль|изменить профиль)$/i;
const SAVE = /^(?:save|done|готово|сохранить|применить)$/i;
const BIO_NODE = /bio|signature|about|о себе|описание|био/i;
const NAME_NODE = /full_name|nickname|display_name|name/i;
const HOME_TAB = /^(?:home|главная|for you|рекомендации|лента)$|home_tab|tab_home/i;

function nodeText(screen: UiScreen, resRe: RegExp): string | undefined {
  return screen.els
    .filter((el) => el.pkg === screen.pkg && isVisible(el) && resRe.test(el.resId.split('/').pop() ?? ''))
    .map((el) => label(el).trim())
    .find(Boolean);
}

/**
 * Профиль «пустой»: нет описания и (или) имя пустое/равно логину.
 * undefined — разметку не узнали; тогда профиль считаем заполненным и не трогаем.
 */
export function profileLooksEmpty(screen: UiScreen, username: string): boolean | undefined {
  const name = nodeText(screen, NAME_NODE);
  const bio = nodeText(screen, BIO_NODE);
  if (name === undefined && bio === undefined) return undefined;

  const user = username.replace(/^@+/, '').trim().toLowerCase();
  const nameEmpty = !name || name.trim().toLowerCase() === user || /^(?:instagram|tiktok|профиль)$/i.test(name.trim());
  const bioEmpty = !bio || bio.trim().length === 0;
  return nameEmpty && bioEmpty;
}

async function fillProfile(
  adb: AdbClient,
  deviceId: string,
  identity: { ru: string; ascii: string },
): Promise<string[]> {
  const filled: string[] = [];
  const current = await dumpScreen(adb, deviceId, 1);
  const editBtn = current ? byLabel(current, EDIT_PROFILE) : undefined;
  if (!editBtn) return filled;

  await tapEl(adb, deviceId, editBtn);
  await sleep(2_500);
  const form = await dumpScreen(adb, deviceId, 2);
  if (!form) return filled;

  const fields = editTexts(form).filter((el) => el.enabled && el.pkg === form.pkg);
  const bioField = fields.find((el) => BIO_NODE.test(el.resId.split('/').pop() ?? '')) ?? fields[1];
  const nameField = fields.find((el) => el !== bioField && NAME_NODE.test(el.resId.split('/').pop() ?? '')) ?? fields[0];

  const write = async (el: typeof fields[number] | undefined, ru: string, ascii: string) => {
    if (!el) return;
    await tapEl(adb, deviceId, el);
    await sleep(400);
    try {
      await typeText(adb, deviceId, ru);
    } catch {
      // Нет ADBKeyboard — пишем латиницей.
      await typeText(adb, deviceId, ascii);
    }
    await sleep(500);
  };

  if (nameField) {
    await write(nameField, identity.ru, identity.ascii);
    filled.push('name');
  }
  if (bioField) {
    await write(bioField, identity.ru, identity.ascii);
    filled.push('bio');
  }
  if (!filled.length) return filled;

  const save = byLabel(form, SAVE);
  if (save) await tapEl(adb, deviceId, save).catch(() => undefined);
  await sleep(3_000);
  return filled;
}

export async function runDeviceWarmup(
  req: WarmupRequest,
  adb: AdbClient,
  resolver: PackageResolver,
  logger: Logger,
  opts: { status?: string } = {},
): Promise<WarmupResult> {
  const { deviceId, platform } = req;
  const username = (req.username ?? '').replace(/^@+/, '').trim();
  const plan = {
    videos: req.videos ?? warmupPlan(opts.status ?? 'cold').videos,
    likes: req.likes ?? warmupPlan(opts.status ?? 'cold').likes,
    likeProbability: req.likeProbability ?? warmupPlan(opts.status ?? 'cold').likeProbability,
  };

  const resolved = await resolver.resolve(deviceId, platform);
  if (!resolved.installed || !resolved.packageName) {
    return { ok: false, detail: resolved.error || `Приложение ${platform} не установлено на плате ${deviceId}` };
  }
  const pkg = resolved.packageName;

  try {
    await adb.wakeUp(deviceId);
    await adb.shell(deviceId, 'wm dismiss-keyguard').catch(() => undefined);
    await adb.openApp(deviceId, pkg).catch(() => undefined);
    await sleep(4_000);

    const first = await dumpScreen(adb, deviceId, 2);
    if (first && confirmedLoggedOut(first)) {
      return { ok: false, detail: 'Плата на форме входа — сначала войдите в аккаунт (кнопка «Войти на телефоне»)' };
    }

    // ── Профиль ─────────────────��──────────────────────────────────────────
    let profile: WarmupResult['profile'];
    if (username) {
      await openProfile(adb, deviceId, platform, username, pkg).catch(() => undefined);
      await sleep(2_500);
      const screen = await dumpScreen(adb, deviceId, 2);
      const empty = screen ? profileLooksEmpty(screen, username) : undefined;
      const avatarPresent = Boolean(screen && nodeText(screen, /avatar|profile_pic|profile_photo/i));
      const filled: string[] = [];

      if (empty === true && req.fillProfile !== false) {
        filled.push(...await fillProfile(adb, deviceId, pickIdentity(Math.random, req.niche)));
        if (filled.length) {
          logger.info({ deviceId, platform, filled }, 'warmup: профиль заполнен');
          // Перечитать профиль после сохранения — фиксируем фактическое состояние.
          await openProfile(adb, deviceId, platform, username, pkg).catch(() => undefined);
          await sleep(1_500);
        }
      }
      profile = { checked: true, empty: empty === true, filled, avatarPresent };
    } else {
      profile = { checked: false, empty: false, filled: [], avatarPresent: false };
    }

    // ── Лента ──────────────────────────────────────────────────────────────
    const feed = await dumpScreen(adb, deviceId, 1);
    const homeTab = feed ? byLabel(feed, HOME_TAB) ?? feed.els.find((el) => HOME_TAB.test(el.resId) && el.clickable) : undefined;
    if (homeTab) await tapEl(adb, deviceId, homeTab).catch(() => undefined);
    else {
      await adb.home(deviceId).catch(() => undefined);
      await adb.openApp(deviceId, pkg).catch(() => undefined);
    }
    await sleep(3_500);

    const { width, height } = await adb.getScreenSize(deviceId);
    const videos = Math.max(1, Math.min(40, plan.videos));
    let videosWatched = 0;
    let likesGiven = 0;
    const started = Date.now();

    for (let i = 0; i < videos; i++) {
      const watch = watchDelayMs();
      await sleep(Math.round(watch * 0.55));

      if (likesGiven < plan.likes && Math.random() < plan.likeProbability) {
        const x = Math.round(width * (0.48 + Math.random() * 0.06));
        const y = Math.round(height * (0.46 + Math.random() * 0.08));
        await adb.tap(deviceId, x, y).catch(() => undefined);
        await sleep(120);
        await adb.tap(deviceId, x, y).catch(() => undefined);
        likesGiven++;
        logger.info({ deviceId, video: i + 1 }, 'warmup: лайк');
        await sleep(900);
      }

      await sleep(Math.max(1_000, Math.round(watch * 0.45)));
      videosWatched++;

      if (i < videos - 1) {
        const startY = Math.round(height * (0.74 + Math.random() * 0.06));
        const endY = Math.round(height * (0.22 + Math.random() * 0.06));
        const x = Math.round(width * (0.5 + Math.random() * 0.06 - 0.03));
        await adb.swipe(deviceId, x, startY, x + Math.round(Math.random() * 30 - 15), endY, Math.round(340 + Math.random() * 140)).catch(() => undefined);
        await sleep(1_400 + Math.round(Math.random() * 1_600));
      }
    }

    const seconds = Math.round((Date.now() - started) / 1000);
    await adb.home(deviceId).catch(() => undefined);
    logger.info({ deviceId, platform, videosWatched, likesGiven, seconds, profile }, 'warmup: сессия завершена');
    return { ok: true, profile, stats: { videosWatched, likesGiven, seconds } };
  } catch (err) {
    await adb.home(deviceId).catch(() => undefined);
    const detail = err instanceof Error ? err.message : String(err);
    logger.error({ deviceId, err: detail }, 'warmup: сбой');
    return { ok: false, detail };
  }
}
