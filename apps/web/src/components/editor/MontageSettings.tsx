import type { MontageOptions } from "@/lib/api";

export function MontageSettings({ value, onChange, disabled }: {
  value: MontageOptions;
  onChange: (value: MontageOptions) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset disabled={disabled} className="space-y-3 rounded-xl border border-border bg-surface-1 p-3 disabled:opacity-60">
      <legend className="px-1 text-xs font-semibold text-text-primary">Оформление автомонтажа</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-xs text-text-secondary">
          Хук в начале озвучки
          <select className="w-full min-w-0 rounded-lg border border-border bg-surface-2 p-2 text-sm text-text-primary"
            value={value.hook ?? "off"} onChange={(e) => onChange({ ...value, hook: e.target.value as MontageOptions["hook"] })}>
            <option value="off">Обычный сценарий</option>
            <option value="yasumo">Провокационный хук YASUMO</option>
          </select>
          {value.hook === "yasumo" && (
            <span>Первая реплика рассчитана на первые 3 секунды. В редакторе применяется при генерации сценария в AI-студии.</span>
          )}
        </label>
        <label className="grid gap-1 text-xs text-text-secondary">
          Переход между кадрами
          <select className="w-full min-w-0 rounded-lg border border-border bg-surface-2 p-2 text-sm text-text-primary"
            value={value.transition ?? "auto"} onChange={(e) => onChange({ ...value, transition: e.target.value as MontageOptions["transition"] })}>
            <option value="auto">Автоматически</option>
            <option value="cut">Прямая склейка</option>
            <option value="animated">Короткое затемнение</option>
          </select>
        </label>
      </div>
      <div className="grid gap-2 text-sm text-text-primary">
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={value.dynamicSubtitles === true}
            onChange={(e) => onChange({ ...value, dynamicSubtitles: e.target.checked })} />
          <span>Динамические субтитры
            <span className="block text-xs text-text-secondary">Заменяют выбранный стиль. Шрифт и размер чередуются, текст чуть ниже центра, без обводки.</span>
          </span>
        </label>
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={value.expressiveVoice === true}
            onChange={(e) => onChange({ ...value, expressiveVoice: e.target.checked })} />
          <span>Быстрая эмоциональная озвучка
            <span className="block text-xs text-text-secondary">Новая озвучка Fish Audio от 1,15×. При монтаже сокращается пауза в начале озвучки.</span>
          </span>
        </label>
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={value.nativeStory === true || value.hook === "yasumo"}
            disabled={value.hook === "yasumo"} onChange={(e) => onChange({ ...value, nativeStory: e.target.checked })} />
          <span>Сценарий без прямой рекламы
            <span className="block text-xs text-text-secondary">Для хука YASUMO включается автоматически.</span>
          </span>
        </label>
      </div>
    </fieldset>
  );
}
