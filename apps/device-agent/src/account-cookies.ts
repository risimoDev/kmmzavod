/**
 * Подмена cookies в хранилище Chrome WebView на Android-плате.
 *
 * Зачем: купленный «саморег»-аккаунт уже авторизован на сайте, но вход на плате
 * через логин/пароль ловится проверками (2FA, «новое устройство», captcha).
 * Подмена cookie переводит приложение в уже авторизованную сессию без диалогов.
 *
 * Как: приложение останавливается, его SQLite-база CookieManager выгружается на ПК,
 * в таблицу `cookies` атомарно вписываются присланные cookie (plaintext в `value`,
 * пустой `encrypted_value` — WebView читает `value`, когда blob не заполнен),
 * база заливается обратно с восстановлением владельца/SELinux, приложение запускается.
 *
 * Требуется root (su) на плате — без него чужая песочница /data/data недоступна.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Logger } from 'pino';
import type { AdbClient } from './adb-client';
import type { PackageResolver } from './package-resolver';
import { shQuote } from './lib/persistent-shell';

export type CookiePlatform = 'tiktok' | 'instagram';

export interface CookieApplyInput {
  deviceId: string;
  platform: CookiePlatform;
  cookies: Record<string, string>;
}

export interface CookieApplyResult {
  ok: boolean;
  detail?: string;
  applied?: number;
  prefsUpdated?: number;
  cookieDb?: string;
  backup?: string;
  packageName?: string;
}

/** Домен, на который вешаются cookie. */
const COOKIE_HOSTS: Record<CookiePlatform, string> = {
  tiktok: '.tiktok.com',
  instagram: '.instagram.com',
};

const COOKIE_NAME = /^[A-Za-z0-9_.\-]{1,80}$/;
const MAX_VALUE_LEN = 8192;

const REMOTE_TMP = '/data/local/tmp';
const BACKUP_DIR = `${REMOTE_TMP}/kmm-cookie-backups`;

/** Chrome хранит время в микросекундах от 1601-01-01. */
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000n;
const DAY_MS = 86_400_000;

function chromeTime(msFromNow: number): bigint {
  return (BigInt(Date.now() + msFromNow) + CHROME_EPOCH_OFFSET_MS) * 1000n;
}

function candidates(pkg: string): string[] {
  const dirs = [`/data/data/${pkg}`, `/data/user/0/${pkg}`];
  const out: string[] = [];
  for (const dir of dirs) {
    out.push(
      `${dir}/app_webview/Default/Cookies`,
      `${dir}/app_webview/Cookies`,
      `${dir}/app_webview/chrome/Default/Cookies`,
      `${dir}/app_webview/chrome/Cookies`,
      `${dir}/databases/webviewCookies.db`,
    );
  }
  return out;
}

/** Выполнить команду под su и вернуть stdout (exit-код не важен — проверяем текст). */
async function su(adb: AdbClient, serial: string, command: string, timeoutMs = 30_000): Promise<string> {
  return adb.shell(serial, `{ su -c ${shQuote(command)} 2>&1 || su 0 ${shQuote(command)} 2>&1; }`, timeoutMs);
}

async function hasRoot(adb: AdbClient, serial: string): Promise<boolean> {
  try {
    const direct = await adb.shell(serial, 'id 2>&1 || true', 5_000);
    if (direct.includes('uid=0(')) return true;
    const viaSu = await su(adb, serial, 'id', 10_000);
    return viaSu.includes('uid=0(');
  } catch {
    return false;
  }
}

/** Найти существующую базу cookie. null — приложение ещё не открывало WebView. */
async function findCookieDb(adb: AdbClient, serial: string, pkg: string): Promise<string | null> {
  for (const candidate of candidates(pkg)) {
    const out = await su(adb, serial, `ls -ld ${shQuote(candidate)}`, 10_000).catch(() => '');
    if (out.includes(candidate)) return candidate;
  }
  return null;
}

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function fallbackFor(col: ColumnInfo): string | number | Uint8Array | null {
  const type = col.type.toUpperCase();
  if (type.includes('BLOB')) return new Uint8Array();
  // DEFAULT нужно подставлять литералом: NOT NULL-колонки Chrome не примут null.
  if (col.dflt_value !== null) {
    const raw = col.dflt_value.trim();
    if (type.includes('INT')) {
      const parsed = Number(raw.replace(/^'(.*)'$/, '$1'));
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return raw.replace(/^'(.*)'$/s, '$1');
  }
  if (type.includes('INT')) return 0;
  return '';
}

/**
 * Записать cookie в локальную копию SQLite-базы.
 * Схема Chrome со временем меняется, поэтому набор колонок читается из PRAGMA table_info.
 */
export function patchCookieDb(localPath: string, host: string, cookies: Record<string, string>): number {
  const db = new DatabaseSync(localPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cookies'")
      .get() as { name?: string } | undefined;
    if (!table?.name) throw new Error('в базе нет таблицы cookies (WebView не инициализирован)');

    const columns = db.prepare('PRAGMA table_info(cookies)').all() as unknown as ColumnInfo[];
    if (!columns.length) throw new Error('не удалось прочитать схему таблицы cookies');
    const hasColumn = (name: string) => columns.some((c) => c.name === name);

    const deleteStmt = db.prepare('DELETE FROM cookies WHERE host_key = ? AND name = ?');
    const insertCols = columns.map((c) => c.name);
    const insertStmt = db.prepare(
      `INSERT INTO cookies (${insertCols.map((c) => shQuote(c)).join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})`,
    );

    const now = chromeTime(0);
    const expires = chromeTime(365 * DAY_MS);

    let applied = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [rawName, rawValue] of Object.entries(cookies)) {
        const name = rawName.trim();
        const value = String(rawValue ?? '');
        if (!COOKIE_NAME.test(name) || !value || value.length > MAX_VALUE_LEN) continue;

        deleteStmt.run(host, name);
        const values = insertCols.map((col) => {
          switch (col) {
            case 'creation_utc':
            case 'last_access_utc':
            case 'last_update_utc':
              return now;
            case 'expires_utc':
              return expires;
            case 'host_key':
              return host;
            case 'top_frame_site_key':
            case 'name':
              return col === 'name' ? name : '';
            case 'value':
              return value;
            case 'encrypted_value':
              return new Uint8Array();
            case 'path':
              return '/';
            case 'is_secure':
            case 'is_httponly':
            case 'is_persistent':
            case 'has_expires':
              return 1;
            case 'priority':
              return 1;
            case 'samesite':
              return -1;
            case 'source_scheme':
              return 2;
            case 'source_port':
              return 443;
            case 'source_type':
            case 'has_cross_site_ancestor':
              return 0;
            default: {
              const info = columns.find((c) => c.name === col);
              return info ? fallbackFor(info) : '';
            }
          }
        });
        // DEFAULT-колонкам с dflt_value удобнее подставить значение, чем null (NOT NULL у Chrome).
        const normalized = values.map((v, i) => (v === null ? fallbackFor(columns[i]) : v));
        insertStmt.run(...(normalized as Array<string | number | Uint8Array>));
        applied++;
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return applied;
  } finally {
    db.close();
  }
}

const escapeXml = (value: string) => value
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/**
 * Обновить значения в XML SharedPreferences приложения.
 *
 * Native-приложения держат сессию не только в WebView: Instagram и TikTok хранят
 * `sessionid`/`ds_user_id` в shared_prefs. Меняем только те ключи, которые уже есть
 * в файле, — схему не выдумываем и ничего чужого не затираем.
 */
export function patchPrefsXml(xml: string, cookies: Record<string, string>): { xml: string; changed: number } {
  let changed = 0;
  const out = xml.replace(/<string name="([^"]+)">([\s\S]*?)<\/string>/g, (whole, name: string, _body: string) => {
    const value = cookies[name];
    if (value === undefined) return whole;
    changed++;
    return `<string name="${name}">${escapeXml(value)}</string>`;
  });
  return { xml: out, changed };
}

/** Записать cookie в shared_prefs (только существующие ключи). Возвращает число замен. */
async function patchPrefsFiles(adb: AdbClient, serial: string, pkg: string, cookies: Record<string, string>, logger: Logger): Promise<number> {
  const dir = `/data/data/${pkg}/shared_prefs`;
  const listing = await su(adb, serial, `ls ${shQuote(dir)} 2>/dev/null`, 10_000).catch(() => '');
  const files = listing.split(/\r?\n/).map((line) => line.trim()).filter((name) => name.endsWith('.xml'));

  let total = 0;
  for (const file of files) {
    const remote = `${dir}/${file}`;
    const local = path.join(os.tmpdir(), `kmm-prefs-${Date.now()}-${file}`);
    try {
      await adb.pullFile(serial, remote, local, 30_000);
      const patched = patchPrefsXml(fs.readFileSync(local, 'utf8'), cookies);
      if (!patched.changed) continue;

      const ownerOut = await su(adb, serial, `stat -c '%u:%g' ${shQuote(remote)}`, 10_000).catch(() => '');
      const owner = /^\d+:\d+$/m.test(ownerOut.trim()) ? ownerOut.trim().split(/\r?\n/)[0] : '';
      fs.writeFileSync(local, patched.xml, 'utf8');

      const staging = `${REMOTE_TMP}/kmm-prefs.tmp`;
      await adb.pushFile(serial, local, staging, 30_000);
      await su(adb, serial, [
        `cat ${shQuote(staging)} > ${shQuote(remote)}`,
        owner ? `chown ${owner} ${shQuote(remote)}` : '',
        `chmod 660 ${shQuote(remote)}`,
        `restorecon ${shQuote(remote)} 2>/dev/null || true`,
        `rm -f ${shQuote(staging)}`,
      ].filter(Boolean).join(' && '), 30_000);
      total += patched.changed;
      logger.info({ serial, file, changed: patched.changed }, 'account-cookies: shared_prefs обновлены');
    } catch (err) {
      // prefs — второй канал: WebView cookie уже записаны, падать из-за них не нужно.
      logger.warn({ serial, file, err: err instanceof Error ? err.message : String(err) }, 'account-cookies: shared_prefs пропущены');
    } finally {
      try { fs.rmSync(local, { force: true }); } catch { /* ignore */ }
    }
  }
  return total;
}

export async function applyDeviceCookies(
  input: CookieApplyInput,
  adb: AdbClient,
  resolver: PackageResolver,
  logger: Logger,
): Promise<CookieApplyResult> {
  const { deviceId, platform } = input;
  const cookies = Object.fromEntries(
    Object.entries(input.cookies ?? {}).filter(([k, v]) => k && typeof v === 'string' && v.length > 0),
  );
  if (!Object.keys(cookies).length) return { ok: false, detail: 'cookie пустые' };

  const resolved = await resolver.resolve(deviceId, platform);
  if (!resolved.installed || !resolved.packageName) {
    return { ok: false, detail: resolved.error || `Приложение ${platform} не установлено на плате ${deviceId}` };
  }
  const pkg = resolved.packageName;

  if (!(await hasRoot(adb, deviceId))) {
    return { ok: false, detail: 'Для подмены cookie нужен root (su) на плате' };
  }

  // Приложение должно быть остановлено: иначе Chrome держит базу и перезапишет наши строки из памяти.
  await adb.stopApp(deviceId, pkg).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1_200));

  let dbPath = await findCookieDb(adb, deviceId, pkg);
  if (!dbPath) {
    // WebView ещё ни разу не открывался — даём приложению создать хранилище.
    logger.info({ deviceId, pkg }, 'account-cookies: база cookie отсутствует, прогреваю WebView');
    await adb.openApp(deviceId, pkg).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 12_000));
    await adb.stopApp(deviceId, pkg).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1_500));
    dbPath = await findCookieDb(adb, deviceId, pkg);
  }
  if (!dbPath) {
    return { ok: false, detail: `Не найден файл cookie приложения ${pkg} — откройте приложение на плате и повторите` };
  }

  const tag = `${pkg}-${Date.now()}`;
  const remoteBackup = `${BACKUP_DIR}/${tag}.db`;
  const remoteStaging = `${REMOTE_TMP}/kmm-cookies-${tag}.db`;
  const localTmp = path.join(os.tmpdir(), `kmm-cookies-${tag}.db`);

  try {
    const ownerOut = await su(adb, deviceId, `stat -c '%u:%g' ${shQuote(dbPath)}`, 10_000).catch(() => '');
    const owner = /^\d+:\d+$/m.test(ownerOut.trim()) ? ownerOut.trim().split(/\r?\n/)[0] : '';

    // Бэкап на устройстве (на случай отката вручную).
    await su(adb, deviceId, `mkdir -p ${BACKUP_DIR} && cp -f ${shQuote(dbPath)} ${shQuote(remoteBackup)}`, 20_000);
    logger.info({ deviceId, dbPath, remoteBackup }, 'account-cookies: база cookie забэкаплена');

    // Приложение остановлено, журналы сброшены — забираем базу на ПК.
    await adb.pullFile(deviceId, dbPath, localTmp, 60_000);
    const applied = patchCookieDb(localTmp, COOKIE_HOSTS[platform], cookies);
    if (!applied) return { ok: false, detail: 'Ни одна cookie не прошла валидацию' };

    await adb.pushFile(deviceId, localTmp, remoteStaging, 60_000);
    const restore = [
      `cat ${shQuote(remoteStaging)} > ${shQuote(dbPath)}`,
      owner ? `chown ${owner} ${shQuote(dbPath)}` : '',
      `chmod 660 ${shQuote(dbPath)}`,
      `restorecon ${shQuote(dbPath)} 2>/dev/null || true`,
      `rm -f ${shQuote(`${dbPath}-wal`)} ${shQuote(`${dbPath}-shm`)} ${shQuote(remoteStaging)}`,
    ].filter(Boolean).join(' && ');
    await su(adb, deviceId, restore, 45_000);

    const prefsUpdated = await patchPrefsFiles(adb, deviceId, pkg, cookies, logger);

    await adb.openApp(deviceId, pkg).catch(() => undefined);
    logger.info({ deviceId, platform, pkg, applied, prefsUpdated, dbPath }, 'account-cookies: cookie подменены, приложение запущено');
    return { ok: true, applied, prefsUpdated, cookieDb: dbPath, backup: remoteBackup, packageName: pkg };
  } catch (err) {
    logger.warn({ deviceId, err: err instanceof Error ? err.message : String(err) }, 'account-cookies: подмена не удалась');
    // Пытаемся вернуть приложение в работу даже при ошибке.
    await adb.openApp(deviceId, pkg).catch(() => undefined);
    return { ok: false, detail: err instanceof Error ? err.message : String(err), cookieDb: dbPath, backup: remoteBackup, packageName: pkg };
  } finally {
    try { fs.rmSync(localTmp, { force: true }); } catch { /* ignore */ }
  }
}
