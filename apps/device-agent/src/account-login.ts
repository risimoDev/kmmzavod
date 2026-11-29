import type { Logger } from 'pino';
import type { AdbClient } from './adb-client';
import type { PackageResolver } from './package-resolver';
import { profileMatchesUsername } from './profile-stats';
import { pollVerificationCode, isMicrosoftImap, type ImapConfig } from './imap-client';
import { authenticatorCode } from './totp';
import { suggestLoginAction, type LoginAction } from './ai-account-login';
import { byLabel, clickTarget, dumpScreen, editTexts, isVisible, label, sleep, tapEl, type UiScreen, type UiEl } from './ui-automation';

export interface DeviceAccountLoginRequest {
  deviceId: string;
  platform: 'tiktok' | 'instagram';
  username: string;
  password?: string;
  twoFactorSeed?: string;
  email?: string;
  emailPassword?: string;
  emailOAuthRefreshToken?: string;
  emailOAuthClientId?: string;
  imapHost?: string;
  imapPort?: number;
  claudehubApiKey?: string;
}

export interface DeviceAccountLoginResult {
  ok: boolean;
  deviceId: string;
  platform: DeviceAccountLoginRequest['platform'];
  alreadyLoggedIn?: boolean;
  detail: string;
  error?: string;
}

const LOGIN = /^(log in|log into your account|sign in|войти|вход|войти в аккаунт)$/i;
const LOGIN_TITLE = /^(?:log in(?: to (?:your account|tiktok|instagram))?|sign in|enter (?:your )?password|вход(?: в (?:tiktok|instagram))?|войти|вход в аккаунт|введите пароль)$/i;
const LOGIN_SUBMIT = /^(?:log in|sign in|continue|next|войти|войти в аккаунт|далее|продолжить)$/i;
const LOGIN_METHOD = /^(?:use phone\s*\/\s*email\s*\/\s*username|use phone or email|email\s*\/\s*username|email or username|телефон\s*\/\s*почта\s*\/\s*имя пользователя|почта\s*\/\s*имя пользователя|войти через пароль|log in with password)$/i;
const PASSWORD_METHOD = /^(?:use password(?: instead)?|log in with password|sign in with password|войти с паролем|войти через пароль|использовать пароль)$/i;
const OTHER_OPTIONS = /^(?:try another way|use another method|other (?:login|verification) (?:options|methods)|попробовать другой способ|другие способы (?:входа|подтверждения))$/i;
const VERIFY_METHOD = /verification method|verify your identity|способ подтверждения|подтвердите личность/i;
const SIGN_UP = /^(sign up(?: for tiktok)?|log in or sign up|create new account|регистрация|зарегистрироваться|создать аккаунт)$/i;
const PASSWORD = /password|пароль/i;
const USERNAME = /username|user_name|email|login|identifier|имя пользователя|электронная почта|логин|^почта$/i;
const CODE_FIELD = /code|код|pin|otp|security|verification/i;
const CODE_SCREEN = /enter (?:the |your )?(?:6.digit |security |verification |confirmation )?code|check your (?:email|inbox)|введите (?:проверочный |шестизначный )?код|код подтверждения|проверьте почту/i;
const AUTHENTICATOR = /authentication app|authenticator app|приложени[ея].{0,25}аутентификатор/i;
const EMAIL_CHALLENGE = /check your (?:email|inbox)|(?:sent|send).{0,45}(?:email|@)|код.{0,30}(?:отправлен|электронную почту)|проверьте почту/i;
const BLOCKER = /captcha|verify (?:to continue|you.re human)|security check|try again later|too many attempts|account (?:suspended|banned|locked)|капч[аиу]|слишком много попыток|аккаунт заблокирован|попробуйте позже/i;
const NETWORK = /no (?:internet|network) connection|network error|нет (?:сети|соединения)|ошибка сети/i;
const EDIT_PROFILE = /^(edit profile|редактировать профиль|изменить профиль)$/i;
const LOGIN_BUDGET_MS = 135_000;

const labels = (screen: UiScreen) => screen.els.map(label).join('\n');
const idLabel = (el: UiEl) => `${label(el)} ${el.resId.split('/').pop() ?? ''}`;
const passwordField = (el: UiEl) => el.password || PASSWORD.test(idLabel(el));
const matchesLabel = (el: UiEl, pattern: RegExp) => pattern.test(el.text.trim()) || pattern.test(el.desc.trim());

function button(screen: UiScreen, pattern: RegExp, includeDisabled = false): UiEl | undefined {
  return screen.els.find((el) => {
    if (el.pkg !== screen.pkg || !isVisible(el) || !matchesLabel(el, pattern)) return false;
    const target = clickTarget(el);
    return target.clickable && !/(?:EditText|AutoCompleteTextView)$/.test(target.cls) &&
      (includeDisabled || (el.enabled && target.enabled));
  });
}

function credentialForm(screen: UiScreen) {
  if (!byLabel(screen, LOGIN_TITLE) && !button(screen, LOGIN, true)) return undefined;
  if (!screen.els.some((el) => el.pkg === screen.pkg && isVisible(el) && matchesLabel(el, LOGIN_SUBMIT))) return undefined;
  const editable = editTexts(screen).filter((el) => el.enabled && el.pkg === screen.pkg);
  const password = editable.find(passwordField);
  const identifier = editable.find((el) => el !== password && USERNAME.test(idLabel(el))) ??
    (password && editable.length === 2 ? editable.find((el) => el !== password) : undefined);
  return { editable, identifier, password };
}

export function confirmedLoggedOut(screen: UiScreen): boolean {
  const text = labels(screen);
  if (NETWORK.test(text) || BLOCKER.test(text)) return false;
  if (!codeField(screen) && !VERIFY_METHOD.test(text)) {
    const form = credentialForm(screen);
    if (form && (form.password || (form.editable.length === 1 && form.identifier))) return true;
    if (byLabel(screen, LOGIN_TITLE) && (button(screen, OTHER_OPTIONS) ||
      (form?.editable.length === 1 && form.editable[0].password === false))) return true;
  }
  if (button(screen, LOGIN_METHOD) && byLabel(screen, /^(?:log in to tiktok|вход в tiktok)$/i)) return true;
  if (!button(screen, LOGIN)) return false;
  return !!byLabel(screen, SIGN_UP) || editTexts(screen).some((el) => PASSWORD.test(idLabel(el))) ||
    /session (?:has )?expired|срок действия сессии ист[её]к/i.test(text);
}

function codeField(screen: UiScreen): UiEl | undefined {
  const fields = editTexts(screen);
  const candidates = fields.filter((el) => el.enabled && el.pkg === screen.pkg && !passwordField(el));
  return candidates.find((el) => CODE_FIELD.test(idLabel(el))) ??
    (fields.length === 1 && candidates.length === 1 && CODE_SCREEN.test(labels(screen)) ? candidates[0] : undefined);
}

export function tiktokChallengeMatchesMailbox(text: string, email: string): boolean {
  const challenge = text.split('\n').filter((line) => !/contact support|support email|служба поддержки|поддержк[ау]/i.test(line)).join('\n');
  const addresses = [...challenge.matchAll(/([a-z\d._%+*•…-]+)@([a-z\d-]+(?:\.[a-z\d-]+)+)\b/gi)];
  if (!addresses.length) return true;
  const [local, domain] = email.toLowerCase().split('@');
  return addresses.some(([, hint, host]) => {
    if (host.toLowerCase() !== domain) return false;
    const parts = hint.toLowerCase().split(/[*•…]+|\.{3,}/);
    if (parts.length === 1) return local === parts[0];
    return local.startsWith(parts[0]) && local.endsWith(parts[parts.length - 1]);
  });
}

async function screenFor(adb: AdbClient, deviceId: string, pkg: string): Promise<UiScreen | null> {
  const screen = await dumpScreen(adb, deviceId, 1);
  return screen?.pkg === pkg ? screen : null;
}

async function verifyOwnProfile(adb: AdbClient, deviceId: string, pkg: string, platform: DeviceAccountLoginRequest['platform'], username: string): Promise<boolean> {
  const { height } = await adb.getScreenSize(deviceId);
  let screen = await screenFor(adb, deviceId, pkg);
  if (!screen) return false;
  const profile = screen.els.find((el) => isVisible(el) && el.bounds[1] > height * 0.75 &&
    (/^(?:profile|профиль|аккаунт)$/i.test(label(el)) || /:id\/(?:profile_tab|tab_profile)$/.test(el.resId)) && clickTarget(el).clickable);
  if (profile && !byLabel(screen, EDIT_PROFILE)) {
    await tapEl(adb, deviceId, profile);
    await sleep(1300);
    screen = await screenFor(adb, deviceId, pkg);
  }
  return Boolean(screen && byLabel(screen, EDIT_PROFILE) && profileMatchesUsername(screen.xml, height, username, platform));
}

async function enterText(adb: AdbClient, deviceId: string, field: UiEl, value: string): Promise<void> {
  await tapEl(adb, deviceId, field);
  if (field.text) {
    await adb.fastShell(deviceId, `input keyevent 123; input keyevent ${'67 '.repeat(Math.min(field.text.length, 256)).trim()}`);
  }
  await adb.inputText(deviceId, value, true);
}

async function submitCode(adb: AdbClient, deviceId: string, pkg: string, field: UiEl, code: string): Promise<void> {
  await enterText(adb, deviceId, field, code);
  const screen = await screenFor(adb, deviceId, pkg);
  if (!screen || !codeField(screen)) return;
  const confirm = button(screen, /^(?:confirm|next|continue|submit|done|подтвердить|далее|продолжить|отправить|готово)$/i);
  if (confirm) await tapEl(adb, deviceId, confirm);
}

export function mailboxConfig(req: DeviceAccountLoginRequest): ImapConfig | undefined {
  if (!req.email) return undefined;
  const host = req.imapHost;
  const port = req.imapPort;
  if (isMicrosoftImap(req.email, host)) {
    if (!req.emailOAuthRefreshToken || !req.emailOAuthClientId) return undefined;
    return { email: req.email, host: 'outlook.office365.com', port: 993, oauthRefreshToken: req.emailOAuthRefreshToken, oauthClientId: req.emailOAuthClientId };
  }
  return req.emailPassword ? { email: req.email, host, port, password: req.emailPassword } : undefined;
}

export function findTikTokResetSettings(screen: UiScreen): UiEl | undefined {
  if (!byLabel(screen, /^(?:settings|настройки)$/i)) return undefined;
  return button(screen, /^(?:reset settings|сбросить настройки|сброс настроек)$/i);
}

export async function resetTikTokModSettings(adb: AdbClient, deviceId: string, pkg: string): Promise<boolean> {
  if (!/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/.test(pkg)) return false;
  await adb.openApp(deviceId, pkg);
  await sleep(1400);
  let screen = await screenFor(adb, deviceId, pkg);
  if (!screen) return false;
  let reset = findTikTokResetSettings(screen);
  if (!reset) {
    const settings = button(screen, /^(?:settings|настройки)$/i);
    if (!settings) return false;
    await tapEl(adb, deviceId, settings);
    await sleep(800);
    screen = await screenFor(adb, deviceId, pkg);
    if (!screen) return false;
    reset = findTikTokResetSettings(screen);
  }
  if (!reset) return false;
  await tapEl(adb, deviceId, reset);
  await sleep(800);
  screen = await screenFor(adb, deviceId, pkg);
  if (!screen) return false;
  if (/(?:settings (?:have been )?reset|настройки сброшены)/i.test(labels(screen))) return true;
  const confirm = button(screen, /^(?:reset|confirm|ok|сбросить|подтвердить|ок)$/i);
  if (!confirm || !byLabel(screen, /^(?:reset settings[?]?|сбросить настройки[?]?|сброс настроек)$/i) ||
    !button(screen, /^(?:cancel|отмена)$/i)) return false;
  await tapEl(adb, deviceId, confirm);
  await sleep(800);
  const after = await screenFor(adb, deviceId, pkg);
  return Boolean(after && !button(after, /^(?:cancel|отмена)$/i));
}

export async function runDeviceAccountLogin(
  req: DeviceAccountLoginRequest, adb: AdbClient, packageResolver: PackageResolver, logger: Logger,
): Promise<DeviceAccountLoginResult> {
  const { deviceId, platform, password } = req;
  const username = req.username.replace(/^@+/, '').trim();
  const deadline = Date.now() + LOGIN_BUDGET_MS;
  const fail = (detail: string): DeviceAccountLoginResult => ({ ok: false, deviceId, platform, detail });
  const finish = (alreadyLoggedIn = false): DeviceAccountLoginResult =>
    ({ ok: true, deviceId, platform, alreadyLoggedIn, detail: 'Вход подтверждён в собственном профиле' });
  if (!/^[a-z\d._]{1,100}$/i.test(username)) return fail('Укажите @username профиля для проверки входа');

  try {
    const resolved = await packageResolver.resolve(deviceId, platform);
    if (!resolved.installed || !resolved.packageName) return fail(resolved.error || 'Приложение не установлено');
    const pkg = resolved.packageName;
    await adb.wakeUp(deviceId);
    await adb.shell(deviceId, 'wm dismiss-keyguard');
    await adb.openApp(deviceId, pkg);
    await sleep(1600);
    const read = () => screenFor(adb, deviceId, pkg);
    const readSubmit = async (stage: 'identifier' | 'password'): Promise<UiEl | undefined> => {
      for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt++) {
        await sleep(300);
        const current = await read();
        if (!current) continue;
        const text = labels(current);
        if (NETWORK.test(text) || BLOCKER.test(text) || codeField(current)) return undefined;
        const form = credentialForm(current);
        if (!form) continue;
        if (stage === 'password' ? !form.password : form.password || form.editable.length !== 1) return undefined;
        const control = button(current, LOGIN_SUBMIT);
        if (control) return control;
      }
      return undefined;
    };
    let screen = await read();
    if (!screen) return fail('Не удалось прочитать экран входа');
    if (NETWORK.test(labels(screen)) || BLOCKER.test(labels(screen))) {
      return fail('Вход остановлен из-за ошибки сети или запроса проверки на телефоне');
    }
    if (codeField(screen)) return fail('Приложение уже ждёт код. Введите его вручную через панель.');
    if (!confirmedLoggedOut(screen)) {
      if (await verifyOwnProfile(adb, deviceId, pkg, platform, username)) return finish(true);
      screen = await read();
    }
    if (!screen || !confirmedLoggedOut(screen)) {
      return fail('Экран выхода из аккаунта не подтверждён. Проверьте открытый профиль или завершите вход вручную.');
    }
    if (!password) return fail('Укажите пароль для повторного входа');

    let identifierSubmittedAt: Date | undefined;
    let passwordSubmittedAt: Date | undefined;
    let submittedAfter: Date | undefined;
    let sentEmail = false;
    let selectedVerificationMethod = false;
    const navigation = new Set<string>();
    let aiAttempts = 0;
    for (let step = 0; step < 12 && Date.now() < deadline; step++) {
      if (!screen) return fail('Приложение не показало следующий экран входа');
      const text = labels(screen);
      if (NETWORK.test(text) || BLOCKER.test(text)) return fail('Вход остановлен из-за ошибки сети или запроса проверки на телефоне');
      if (/incorrect password|wrong password|неверный пароль|incorrect code|invalid code|неверный код/i.test(text)) {
        return fail('Приложение отклонило пароль или проверочный код');
      }

      const send = submittedAfter && !sentEmail && EMAIL_CHALLENGE.test(text) &&
        button(screen, /^(?:send code|отправить код|получить код)$/i);
      if (send) {
        sentEmail = true;
        submittedAfter = new Date();
        await tapEl(adb, deviceId, send);
        await sleep(1300);
        screen = await read();
        continue;
      }
      const field = codeField(screen);
      if (field) {
        let code: string;
        let codeMailbox: string | undefined;
        const emailRequested = EMAIL_CHALLENGE.test(text);
        const totp = platform === 'instagram' && AUTHENTICATOR.test(text) && !emailRequested;
        if (totp && req.twoFactorSeed) {
          if (30_000 - Date.now() % 30_000 < 6_000) await sleep(30_000 - Date.now() % 30_000 + 200);
          code = authenticatorCode(req.twoFactorSeed);
        } else if (emailRequested && submittedAfter) {
          const email = mailboxConfig(req);
          if (!email) return fail('Введите код из письма на плате. Для Outlook подключите IMAP через Microsoft OAuth2.');
          if (platform === 'tiktok' && !tiktokChallengeMatchesMailbox(text, email.email)) {
            return fail('TikTok отправляет код на другую почту. Введите код вручную.');
          }
          const maxWaitSec = Math.min(75, Math.floor((deadline - Date.now()) / 1000));
          if (maxWaitSec < 1) return fail('Истекло время автоматического входа. Введите код вручную.');
          const result = await pollVerificationCode(email, { platform, maxWaitSec, receivedAfter: submittedAfter });
          if (!result.ok || !result.code) return fail(result.error || 'Код не получен. Введите его на плате.');
          code = result.code;
          codeMailbox = email.email;
        } else {
          return fail('Приложение запросило подтверждение. Введите код на плате.');
        }
        const current = await read();
        if (!current) return fail('Экран ввода кода изменился');
        const currentField = codeField(current);
        if (!currentField || (platform === 'tiktok' && codeMailbox &&
          !tiktokChallengeMatchesMailbox(labels(current), codeMailbox))) return fail('Экран ввода кода изменился');
        await submitCode(adb, deviceId, pkg, currentField, code);
        break;
      }

      const form = credentialForm(screen);
      if (form?.editable.length && submittedAfter && !VERIFY_METHOD.test(text) && Date.now() - submittedAfter.getTime() < 7_000 &&
        (passwordSubmittedAt || (identifierSubmittedAt && !form.password))) {
        // A slow response can leave a completed form visible for several seconds.
        await sleep(1300);
        screen = await read();
        continue;
      }
      if (form?.password && !passwordSubmittedAt) {
        let target = form.password;
        if (form.identifier) {
          await enterText(adb, deviceId, form.identifier, username);
          const updated = await read();
          const passwordInput = updated && credentialForm(updated)?.password;
          if (!passwordInput) return fail('Поле пароля больше не видно');
          target = passwordInput;
        } else if (!identifierSubmittedAt && !screen.els.some((el) => isVisible(el) && el.pkg === pkg &&
          /^@?[a-z\d._]+$/i.test(label(el)) && label(el).toLowerCase().replace(/^@/, '') === username.toLowerCase())) {
          return fail('Вернитесь к полю логина, чтобы выбрать нужный аккаунт перед вводом пароля.');
        }
        await enterText(adb, deviceId, target, password);
        const submitButton = await readSubmit('password');
        if (!submitButton) return fail('Кнопка подтверждения пароля недоступна');
        submittedAfter = passwordSubmittedAt = new Date();
        await tapEl(adb, deviceId, submitButton);
        await sleep(1300);
        screen = await read();
        continue;
      }

      const verifying = Boolean(submittedAfter && VERIFY_METHOD.test(text));
      if (verifying && !selectedVerificationMethod) {
        const preferred = platform === 'instagram' && req.twoFactorSeed
          ? /^(?:authentication app|authenticator app|приложение-аутентификатор)$/i
          : /^(?:email|verify by email|email verification|электронная почта|по почте)$/i;
        const method = button(screen, preferred);
        if (method) {
          selectedVerificationMethod = true;
          await tapEl(adb, deviceId, method);
          await sleep(1300);
          screen = await read();
          continue;
        }
      }

      let identifier = !identifierSubmittedAt && !passwordSubmittedAt && form?.editable.length === 1 ? form.identifier : undefined;
      let next: UiEl | undefined;
      if (!identifier && !verifying && !passwordSubmittedAt) {
        for (const pattern of [PASSWORD_METHOD, LOGIN_METHOD, LOGIN]) {
          if (navigation.has(pattern.source) || (pattern === LOGIN && form?.editable.length)) continue;
          next = button(screen, pattern);
          if (next) { navigation.add(pattern.source); break; }
        }
      }
      if (!identifier && !next && aiAttempts < 2 && Date.now() + 13_000 < deadline) {
        const options = new Map<LoginAction, UiEl>();
        if (!identifierSubmittedAt && !passwordSubmittedAt && !verifying && form?.editable.length === 1 &&
          form.editable[0].password === false && !form.password && byLabel(screen, LOGIN_TITLE)) {
          options.set('identifier', form.editable[0]);
        }
        const kind = verifying ? 'verification_options' : 'login_options';
        if ((verifying || (!passwordSubmittedAt && byLabel(screen, LOGIN_TITLE))) && !navigation.has(kind)) {
          const more = button(screen, OTHER_OPTIONS);
          if (more) options.set(kind, more);
        }
        if (options.size) {
          aiAttempts++;
          const action = await suggestLoginAction({
            platform, phase: verifying ? 'verification' : 'login',
            actions: [...options.keys()], apiKey: req.claudehubApiKey,
          }, logger);
          if (action) {
            const fresh = await read();
            if (!fresh || fresh.xml !== screen.xml) {
              screen = fresh;
              continue;
            }
          }
          if (action === 'identifier') identifier = options.get(action);
          else if (action) {
            navigation.add(action);
            next = options.get(action);
          }
        }
      }
      if (identifier) {
        await enterText(adb, deviceId, identifier, username);
        const submitButton = await readSubmit('identifier');
        if (!submitButton) return fail('Кнопка «Продолжить» после ввода логина недоступна');
        submittedAfter = identifierSubmittedAt = new Date();
        await tapEl(adb, deviceId, submitButton);
      } else if (next) {
        await tapEl(adb, deviceId, next);
      } else {
        break;
      }
      await sleep(1300);
      screen = await read();
    }

    for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt++) {
      await sleep(1400);
      screen = await read();
      if (!screen) continue;
      const later = button(screen, /^(?:not now|не сейчас)$/i);
      if (later && /save (?:your )?login|сохранить данные для входа/i.test(labels(screen))) {
        await tapEl(adb, deviceId, later);
        await sleep(700);
      }
      if (await verifyOwnProfile(adb, deviceId, pkg, platform, username)) return finish();
    }
    return fail('Вход в ожидаемый профиль не подтверждён. Проверьте экран на плате.');
  } catch {
    logger.warn({ deviceId, platform }, 'device-agent: auto-login stopped');
    return fail('Сбой автоматического входа. Проверьте экран на плате.');
  }
}

export interface SubmitVerificationCodeOpts {
  deviceId: string;
  code: string;
  platform?: 'tiktok' | 'instagram';
  username?: string;
}

export async function submitVerificationCodeOnDevice(
  opts: SubmitVerificationCodeOpts, adb: AdbClient, packageResolver: PackageResolver, logger: Logger,
): Promise<{ ok: boolean; detail: string; error?: string }> {
  const { deviceId, platform, username } = opts;
  const code = opts.code.trim().replace(/\s+/g, '');
  if (!platform || !username || !/^\d{4,8}$/.test(code)) {
    return { ok: false, detail: 'Для подтверждения нужны платформа, @username и код из 4–8 цифр' };
  }
  try {
    const resolved = await packageResolver.resolve(deviceId, platform);
    const pkg = resolved.packageName;
    const screen = pkg && await screenFor(adb, deviceId, pkg);
    const field = screen && codeField(screen);
    if (!pkg || !field) return { ok: false, detail: 'Экран ввода кода на плате не найден' };
    await submitCode(adb, deviceId, pkg, field, code);
    for (let attempt = 0; attempt < 3; attempt++) {
      await sleep(1500);
      if (await verifyOwnProfile(adb, deviceId, pkg, platform, username)) {
        return { ok: true, detail: 'Вход подтверждён в собственном профиле' };
      }
    }
    return { ok: false, detail: 'Код введён. Вход в ожидаемый профиль пока не подтверждён.' };
  } catch {
    logger.warn({ deviceId, platform }, 'device-agent: manual verification stopped');
    return { ok: false, detail: 'Не удалось подтвердить вход на плате' };
  }
}
