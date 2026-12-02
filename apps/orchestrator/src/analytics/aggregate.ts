/**
 * Агрегаты для ИИ-аналитика: чистые функции, без БД.
 *
 * Модель не считает арифметику — здесь уже готовые суммы, доли и проценты изменения.
 * Задача ИИ — объяснить, что видно в цифрах, и предложить действия.
 *
 * Доли считаются «на 1000 просмотров» (а не на 100), потому что у малых аккаунтов
 * сырые проценты шумят: 2 сохранения из 40 просмотров — это 50 на тысячу, а не 5 %.
 */

export interface MetricsRow {
  day: Date | string;
  views: number | null;
  reach: number | null;
  impressions: number | null;
  avgWatchMs: number | null;
  completionPct: number | null;
  replays: number | null;
  shares: number | null;
  saves: number | null;
  likes: number | null;
  comments: number | null;
  profileVisits: number | null;
  follows: number | null;
  followers: number | null;
}

export interface Totals {
  views: number;
  reach: number;
  impressions: number;
  replays: number;
  shares: number;
  saves: number;
  likes: number;
  comments: number;
  profileVisits: number;
  follows: number;
  /** Взвешенное по просмотрам среднее время просмотра, мс. */
  avgWatchMs: number | null;
  /** Взвешенный по просмотрам процент досмотров. */
  completionPct: number | null;
  followers: number | null;
  /** Дни с хоть каким-то трафиком — база для средних в день. */
  activeDays: number;
}

const n = (value: number | null | undefined): number => (Number.isFinite(value ?? NaN) ? Number(value) : 0);
const weighted = (rows: MetricsRow[], key: 'avgWatchMs' | 'completionPct'): number | null => {
  let weight = 0;
  let sum = 0;
  for (const row of rows) {
    const value = row[key];
    if (value == null) continue;
    const w = Math.max(1, n(row.views));
    weight += w;
    sum += value * w;
  }
  return weight ? Math.round((sum / weight) * 10) / 10 : null;
};

export function sumRows(rows: MetricsRow[]): Totals {
  const total = rows.reduce((acc, row) => {
    acc.views += n(row.views);
    acc.reach += n(row.reach);
    acc.impressions += n(row.impressions);
    acc.replays += n(row.replays);
    acc.shares += n(row.shares);
    acc.saves += n(row.saves);
    acc.likes += n(row.likes);
    acc.comments += n(row.comments);
    acc.profileVisits += n(row.profileVisits);
    acc.follows += n(row.follows);
    if (n(row.views) > 0) acc.activeDays += 1;
    return acc;
  }, {
    views: 0, reach: 0, impressions: 0, replays: 0, shares: 0, saves: 0, likes: 0,
    comments: 0, profileVisits: 0, follows: 0, activeDays: 0,
  });
  const followers = rows.reduce<number | null>((acc, row) => (row.followers == null ? acc : row.followers), null);
  return {
    ...total,
    avgWatchMs: weighted(rows, 'avgWatchMs'),
    completionPct: weighted(rows, 'completionPct'),
    followers,
  };
}

/** Изменение в процентах; null, если базы не было (0 → 0 даёт null, а не бесконечность). */
export function deltaPct(current: number | null, previous: number | null): number | null {
  if (current == null || previous == null) return null;
  if (previous === 0) return current === 0 ? 0 : null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

export interface DerivedKpis {
  /** Досмотры, % просмотров. */
  watchesToEnd: number | null;
  /** Повторные просмотры на 1000 просмотров. */
  replaysPer1k: number | null;
  /** Сохранения на 1000 просмотров. */
  savesPer1k: number | null;
  /** Репосты на 1000 просмотров. */
  sharesPer1k: number | null;
  /** Реакции (лайк + комментарий) на 1000 просмотров. */
  reactionsPer1k: number | null;
  /** Переходы в профиль на 1000 просмотров — сила хука/интереса. */
  profileVisitsPer1k: number | null;
  /** Подписки на 1000 переходов в профиль — конверсия профиля. */
  followsPer1kVisits: number | null;
  /** Среднее время просмотра, сек. */
  avgWatchSec: number | null;
  /** Просмотры в день с трафиком. */
  viewsPerActiveDay: number | null;
}

export function deriveKpis(t: Totals): DerivedKpis {
  const per = (value: number, base: number, k = 1000): number | null =>
    base > 0 ? Math.round((value / base) * k * 100) / 100 : null;
  return {
    watchesToEnd: t.completionPct,
    replaysPer1k: per(t.replays, t.views),
    savesPer1k: per(t.saves, t.views),
    sharesPer1k: per(t.shares, t.views),
    reactionsPer1k: per(t.likes + t.comments, t.views),
    profileVisitsPer1k: per(t.profileVisits, t.views),
    followsPer1kVisits: per(t.follows, t.profileVisits),
    avgWatchSec: t.avgWatchMs == null ? null : Math.round(t.avgWatchMs / 100) / 10,
    viewsPerActiveDay: t.activeDays ? Math.round(t.views / t.activeDays) : null,
  };
}

export interface AccountSnapshot {
  accountId: string;
  platform: string;
  handle: string;
  niche: string | null;
  followers: number | null;
  current: Totals;
  previous: Totals;
  kpis: DerivedKpis;
  deltas: Record<string, number | null>;
  dailyViews: Array<{ day: string; views: number | null; completionPct: number | null }>;
  posts: Array<{ position: number | null; views: number | null; completionPct: number | null; saves: number | null; shares: number | null; likes: number | null; comments: number | null; avgWatchMs: number | null }>;
}

const dayOf = (day: Date | string): string => (typeof day === 'string' ? day.slice(0, 10) : day.toISOString().slice(0, 10));

export function buildSnapshot(input: {
  accountId: string; platform: string; handle: string; niche: string | null; followers: number | null;
  current: MetricsRow[]; previous: MetricsRow[]; posts: AccountSnapshot['posts'];
}): AccountSnapshot {
  const current = sumRows(input.current);
  const previous = sumRows(input.previous);
  const compared = ['views', 'reach', 'replays', 'shares', 'saves', 'likes', 'comments', 'profileVisits', 'follows'] as const;
  const deltas: Record<string, number | null> = {};
  for (const key of compared) deltas[key] = deltaPct(current[key], previous[key]);
  deltas.avgWatchMs = deltaPct(current.avgWatchMs, previous.avgWatchMs);
  deltas.completionPct = deltaPct(current.completionPct, previous.completionPct);

  return {
    accountId: input.accountId,
    platform: input.platform,
    handle: input.handle,
    niche: input.niche,
    followers: current.followers ?? input.followers,
    current,
    previous,
    kpis: deriveKpis(current),
    deltas,
    dailyViews: input.current.map((row) => ({ day: dayOf(row.day), views: row.views, completionPct: row.completionPct })),
    posts: input.posts,
  };
}

/** Компактный, но полный текст для модели: без null-шума и служебных полей. */
export function snapshotForPrompt(snapshots: AccountSnapshot[], periodDays: number): string {
  const compact = snapshots.map((s) => {
    const clean = <T extends object>(value: T): Record<string, unknown> =>
      Object.fromEntries(Object.entries(value).filter(([, v]) => v != null));
    return {
      платформа: s.platform,
      аккаунт: s.handle,
      ниша: s.niche,
      подписчики: s.followers,
      период_дней: periodDays,
      текущее: clean(s.current),
      предыдущее: clean(s.previous),
      изменения_проц: clean(s.deltas),
      производные_метрики: clean(s.kpis),
      просмотры_по_дням: s.dailyViews,
      последние_ролики: s.posts.slice(0, 5).map((p) => clean(p)),
    };
  });
  return JSON.stringify(compact, null, 1);
}
