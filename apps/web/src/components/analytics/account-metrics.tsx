"use client";

import { useCallback, useEffect, useState } from "react";
import { Bot, Play, RefreshCw, Timer } from "lucide-react";
import { Badge, Button, LoadingSpinner } from "@/components/ui/primitives";
import { apiFetch } from "@/lib/api";

/** Ответ `/api/v1/analytics/metrics`: суточная серия, суммы, доли на 1000 просмотров, сравнение. */
interface SeriesPoint {
  day: string;
  views: number | null;
  reach: number | null;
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

interface Totals {
  views: number; reach: number; replays: number; shares: number; saves: number; likes: number; comments: number;
  profileVisits: number; follows: number; avgWatchMs: number | null; completionPct: number | null; followers: number | null;
}

interface Kpis {
  watchesToEnd: number | null; replaysPer1k: number | null; savesPer1k: number | null; sharesPer1k: number | null;
  reactionsPer1k: number | null; profileVisitsPer1k: number | null; followsPer1kVisits: number | null; avgWatchSec: number | null;
}

type Deltas = Partial<Record<"views" | "saves" | "shares" | "profileVisits" | "follows" | "avgWatchMs" | "completionPct", number | null>>;

interface Insight {
  id: string;
  summary: string;
  findings: { metric: string; direction: "up" | "down" | "flat"; change_pct?: number | null; note: string }[] | null;
  actions: { title: string; why: string; how: string; priority: number }[] | null;
  createdAt: string;
  provider: string | null;
  model: string | null;
}

interface MetricsResponse {
  account: { id: string; analyticsEnabled: boolean; analyticsAt: string | null; collectable: boolean; accountName: string };
  series: SeriesPoint[];
  totals: Totals;
  kpis: Kpis;
  deltas: Deltas;
  insights: Insight[];
}

const number = new Intl.NumberFormat("ru-RU");
const fmt = (value: number | null | undefined) => value == null ? "—" : number.format(value);
const fmtSec = (ms: number | null) => ms == null ? "—" : `${(ms / 1000).toFixed(1)} с`;
const cardClass = "rounded-xl border border-border bg-surface-1";
const periods = { "7": "7 дней", "14": "14 дней", "30": "30 дней", "90": "90 дней" } as const;

const kpiFields = (k: Kpis) => [
  { label: "Среднее время просмотра", value: fmtSec(k.avgWatchSec === null ? null : k.avgWatchSec * 1000) },
  { label: "Досмотры до конца", value: k.watchesToEnd == null ? "—" : `${k.watchesToEnd.toFixed(1)}%` },
  { label: "Повторы на 1000 просмотров", value: fmt(k.replaysPer1k) },
  { label: "Сохранения на 1000", value: fmt(k.savesPer1k) },
  { label: "Репосты на 1000", value: fmt(k.sharesPer1k) },
  { label: "Лайки и комментарии на 1000", value: fmt(k.reactionsPer1k) },
  { label: "Переходы в профиль на 1000", value: fmt(k.profileVisitsPer1k) },
  { label: "Подписки с переходов, %", value: k.followsPer1kVisits == null ? "—" : `${k.followsPer1kVisits.toFixed(1)}%` },
];

function Bars({ points, pick, label, format }: {
  points: SeriesPoint[];
  pick: (p: SeriesPoint) => number | null;
  label: string;
  format: (v: number | null) => string;
}) {
  const values = points.map(pick);
  const max = Math.max(1, ...values.map((v) => v ?? 0));
  return (
    <div className="min-w-0">
      <p className="text-xs font-medium text-text-secondary">{label}</p>
      <div className="mt-1.5 flex h-14 items-end gap-1" role="img" aria-label={`${label}: ${values.map(format).join(", ")}`}>
        {values.map((value, index) => (
          <div key={points[index].day} title={`${points[index].day}: ${format(value)}`}
            className="w-full rounded-sm bg-brand-500/70" style={{ height: `${Math.max(2, ((value ?? 0) / max) * 100)}%` }} />
        ))}
      </div>
      <p className="mt-1 text-xs text-text-tertiary">{points.length ? `${points[0].day} — ${points[points.length - 1].day}` : "нет данных"}</p>
    </div>
  );
}

export function AccountMetrics({ accountId, canEdit, onNotify }: {
  accountId: string;
  canEdit: boolean;
  onNotify: (text: string, error?: boolean) => void;
}) {
  const [period, setPeriod] = useState<keyof typeof periods>("30");
  const [data, setData] = useState<MetricsResponse>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<"collect" | "ai" | "toggle">();

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(undefined);
    try {
      const result = await apiFetch<MetricsResponse>(`/api/v1/analytics/metrics?accountId=${accountId}&period=${period}`, { signal });
      if (!signal?.aborted) setData(result);
    } catch (e) {
      if (!signal?.aborted) setError((e as Error).message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [accountId, period]);

  useEffect(() => {
    const controller = new AbortController();
    setData(undefined);
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function collect() {
    setBusy("collect");
    try {
      await apiFetch<void>(`/api/v1/analytics/accounts/${accountId}/analytics`, { method: "POST" });
      onNotify("Сбор метрик поставлен в очередь: телефон снимет экран статистики в течение нескольких минут");
    } catch (e) {
      onNotify((e as Error).message, true);
    } finally {
      setBusy(undefined);
    }
  }

  async function toggle() {
    if (!data) return;
    setBusy("toggle");
    try {
      const next = !data.account.analyticsEnabled;
      await apiFetch<void>(`/api/v1/analytics/accounts/${accountId}/analytics`, { method: "PATCH", body: JSON.stringify({ enabled: next }) });
      setData({ ...data, account: { ...data.account, analyticsEnabled: next } });
      onNotify(next ? "Автосбор метрик включён: раз в 6 часов" : "Автосбор метрик выключен");
    } catch (e) {
      onNotify((e as Error).message, true);
    } finally {
      setBusy(undefined);
    }
  }

  async function analyze() {
    setBusy("ai");
    try {
      await apiFetch("/api/v1/analytics/ai", { method: "POST", body: JSON.stringify({ accountId, periodDays: Number(period) }) });
      onNotify("ИИ-разбор поставлен в очередь, отчёт появится здесь через минуту");
    } catch (e) {
      onNotify((e as Error).message, true);
    } finally {
      setBusy(undefined);
    }
  }

  const totals = data?.totals;
  const deltas = data?.deltas;
  const latest = data?.insights[0];

  return (
    <section className={`${cardClass} space-y-4 px-4 py-4`} aria-labelledby="metrics-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="metrics-title" className="flex items-center gap-2 font-semibold text-text-primary">
          <Timer size={16} className="text-brand-400" aria-hidden />Удержание и метрики
        </h2>
        <div className="flex flex-wrap gap-2">
          <select aria-label="Период метрик" className="h-9 rounded-md border border-border bg-surface-0 px-2 text-sm text-text-primary"
            value={period} onChange={(e) => setPeriod(e.target.value as keyof typeof periods)}>
            {Object.entries(periods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          <Button variant="ghost" size="sm" loading={loading} icon={<RefreshCw size={14} />} onClick={() => void load()}>Обновить</Button>
        </div>
      </div>

      {data && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant={data.account.analyticsEnabled ? "success" : "neutral"}>
            {data.account.analyticsEnabled ? "Автосбор включён" : "Автосбор выключен"}
          </Badge>
          {canEdit && <Button variant="outline" size="xs" loading={busy === "toggle"} disabled={!!busy} onClick={toggle}>
            {data.account.analyticsEnabled ? "Выключить автосбор" : "Включить автосбор"}
          </Button>}
          {data.account.collectable && <Button variant="outline" size="xs" icon={<Play size={12} />} loading={busy === "collect"} disabled={!!busy} onClick={collect}>
            Снять метрики сейчас
          </Button>}
          <Button variant="primary" size="xs" icon={<Bot size={12} />} loading={busy === "ai"} disabled={!!busy} onClick={analyze}>
            ИИ-разбор
          </Button>
          {data.account.analyticsAt && <span className="text-xs text-text-tertiary">последний сбор: {new Date(data.account.analyticsAt).toLocaleString("ru-RU")}</span>}
        </div>
      )}

      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {loading && !data && <div className="flex justify-center p-6"><LoadingSpinner size={24} /></div>}

      {data && !data.series.length && !loading && (
        <p className="text-sm text-text-secondary">
          За период метрик нет. Включите автосбор или нажмите «Снять метрики сейчас» — агент откроет экран статистики в приложении на телефоне.
        </p>
      )}

      {data && data.series.length > 0 && totals && (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {kpiFields(data.kpis).map((kpi) => (
              <div key={kpi.label} className="min-w-0 rounded-lg border border-border bg-surface-0 px-2.5 py-2">
                <p className="text-[11px] leading-tight text-text-tertiary">{kpi.label}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-text-primary">{kpi.value}</p>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-secondary">
            <span>Просмотры <strong className="text-text-primary">{fmt(totals.views)}</strong>
              {deltas?.views != null && <em className={deltas.views >= 0 ? "text-success" : "text-danger"}> {deltas.views >= 0 ? "+" : ""}{deltas.views}%</em>}</span>
            <span>Сохранения <strong className="text-text-primary">{fmt(totals.saves)}</strong>
              {deltas?.saves != null && <em className={deltas.saves >= 0 ? "text-success" : "text-danger"}> {deltas.saves >= 0 ? "+" : ""}{deltas.saves}%</em>}</span>
            <span>Переходы в профиль <strong className="text-text-primary">{fmt(totals.profileVisits)}</strong></span>
            <span>Подписки <strong className="text-text-primary">{fmt(totals.follows)}</strong></span>
            <span>Подписчики <strong className="text-text-primary">{fmt(totals.followers)}</strong></span>
            <span className="text-text-tertiary">Сравнение с предыдущими {periods[period]}</span>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <Bars points={data.series} pick={(p) => p.views} label="Просмотры" format={fmt} />
            <Bars points={data.series} pick={(p) => p.avgWatchMs} label="Среднее время" format={fmtSec} />
            <Bars points={data.series} pick={(p) => p.completionPct} label="Досмотры, %" format={(v) => v == null ? "—" : `${v.toFixed(1)}%`} />
          </div>
        </>
      )}

      {latest && (
        <article className="space-y-2 rounded-lg border border-border bg-surface-0 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-text-primary"><Bot size={14} className="text-brand-400" aria-hidden />Разбор ИИ</h3>
            <span className="text-xs text-text-tertiary">{new Date(latest.createdAt).toLocaleString("ru-RU")}{latest.model && ` · ${latest.model}`}</span>
          </div>
          <p className="text-sm text-text-secondary">{latest.summary}</p>
          {!!latest.findings?.length && <ul className="space-y-1 text-xs text-text-secondary">
            {latest.findings.map((f, index) => (
              <li key={index}><span className={f.direction === "down" ? "text-danger" : f.direction === "up" ? "text-success" : ""}>
                {f.direction === "down" ? "▼" : f.direction === "up" ? "▲" : "•"} {f.metric}</span>
                {f.change_pct != null && ` ${f.change_pct > 0 ? "+" : ""}${f.change_pct}%`} — {f.note}</li>
            ))}
          </ul>}
          {!!latest.actions?.length && <ol className="space-y-1.5 text-sm">
            {[...latest.actions].sort((a, b) => a.priority - b.priority).map((action, index) => (
              <li key={index} className="rounded-md border border-border px-2.5 py-2">
                <p className="font-medium text-text-primary">{index + 1}. {action.title} <Badge variant="neutral">{priorityLabel(action.priority)}</Badge></p>
                <p className="text-xs text-text-secondary">{action.why}</p>
                <p className="text-xs text-text-tertiary">{action.how}</p>
              </li>
            ))}
          </ol>}
        </article>
      )}
    </section>
  );
}

const priorityLabel = (priority: number) => priority <= 2 ? "сначала" : priority === 3 ? "потом" : "когда будет время";
