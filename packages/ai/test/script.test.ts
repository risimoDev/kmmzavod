import { rejects, strictEqual } from 'node:assert';
import { LlmChain, writeScript, countWords, trimMiddle, sanitizeForVoiceover, observePace, paceFor, templateScript, LlmUnavailableError } from '../src/index';
import { fishTts, hasDirectPromotion, montageVoiceSpeed, preserveMontage } from '../src/index';
import { YASUMO_HOOK_EXAMPLES } from '../src/yasumo-hooks';

const calls: { url: string; body: any }[] = [];
function fakeFetch(handler: (body: any, url: string) => { status: number; json?: any }) {
  return async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const r = handler(body, url);
    return new Response(JSON.stringify(r.json ?? { error: 'x' }), { status: r.status });
  };
}
const words = (n: number, w = 'слово') => Array.from({ length: n }, () => w).join(' ');
const reply = (o: any) => ({ status: 200, json: { model: 'test-model', choices: [{ message: { content: '```json\n' + JSON.stringify(o) + '\n```' } }] } });
const ok = (c: boolean, m: string) => console.log(c ? 'PASS' : 'FAIL', m);

(async () => {
  // 1. OpenRouter down → GPTunnel answers; too long first → corrective call.
  calls.length = 0;
  let n = 0;
  const llm = new LlmChain([
    { name: 'openrouter', baseUrl: 'https://or', apiKey: 'k', models: ['a', 'b'] },
    { name: 'gptunnel', baseUrl: 'https://gt', apiKey: 'g', models: ['gpt-4o-mini'], authScheme: 'raw', jsonMode: true },
  ], fakeFetch((body, url) => {
    if (url.startsWith('https://or')) return { status: 502 };
    n++;
    if (n === 1) return reply({ hook: 'Хук один', title: 't', script: `[excited] Начало. ${words(120)}. [whispering] Артикул в описании.`, captions: [{ caption: 'Подпись А', hashtags: ['обзор'] }] });
    if (n === 2) return reply({ hook: 'Хук один', title: 't', script: `[excited] Начало. ${words(66)}. [whispering] Артикул в описании.`, captions: [] });
    return reply({ captions: [{ caption: 'Подпись Б', hashtags: ['#x'] }, { caption: 'Подпись В', hashtags: ['#y'] }] });
  }));
  const r = await writeScript(llm, { product: 'Пылесос X', style: 'review', seconds: 30, wps: 2.3, narrator: 'male', captionsCount: 3 });
  ok(r.provider === 'gptunnel', `fallback to gptunnel (got ${r.provider})`);
  strictEqual(r.hook, 'Начало.', 'the reported hook must come from the spoken script');
  ok(r.words >= 62 && r.words <= 75, `length corrected to ${r.words} (target ${r.targetWords})`);
  ok(r.captions.length === 3 && new Set(r.captions.map((c) => c.caption)).size === 3, `3 distinct captions: ${r.captions.map((c) => c.caption).join(' | ')}`);
  ok(r.captions[0].hashtags[0] === '#обзор', 'hashtags normalised with #');
  const sys = calls.find((c) => c.url.startsWith('https://gt'))!.body.messages[0].content as string;
  ok(sys.includes('мужчина'), 'male narrator rule in prompt');
  ok(!/плойк|локон/i.test(sys), 'prompt has no hair-styler leftovers');
  ok(calls.find((c) => c.url.startsWith('https://or'))!.body.models.length === 2, 'openrouter gets model list');
  ok(calls.find((c) => c.url.startsWith('https://gt'))!.body.response_format?.type === 'json_object', 'gptunnel json mode');

  // 2. Repeated hook → re-roll.
  calls.length = 0; n = 0;
  const llm2 = new LlmChain([{ name: 'openrouter', baseUrl: 'https://or', apiKey: 'k', models: ['a'] }], fakeFetch(() => {
    n++;
    const hook = n === 1 ? 'Вы точно делаете уборку неправильно' : 'Этот пылесос сам находит пыль';
    return reply({ hook, title: 't', script: `${hook}. ${words(64)}. Ссылка в описании.`, captions: [{ caption: 'c', hashtags: [] }] });
  }));
  const r2 = await writeScript(llm2, { product: 'Пылесос', style: 'hype', seconds: 30, wps: 2.3, avoidHooks: ['вы делаете уборку неправильно!'] });
  ok(r2.hook.startsWith('Этот пылесос'), `hook re-rolled → "${r2.hook}"`);
  ok(r2.notes.some((x) => x.includes('Хук')), 'note about hook regen');

  let greetingCalls = 0;
  const llm3 = new LlmChain([{ name: 'openrouter', baseUrl: 'https://or', apiKey: 'k', models: ['a'] }], fakeFetch(() => {
    const opening = greetingCalls++ === 0 ? 'Привет!' : 'Как убрать крошки с дивана?';
    return reply({ hook: 'Посторонний заголовок', script: `${opening} ${words(61)}. Ссылка в описании.`, captions: [{ caption: 'c' }] });
  }));
  const r3 = await writeScript(llm3, { product: 'Пылесос', style: 'blogger', seconds: 30, wps: 2.3 });
  strictEqual(r3.hook, 'Как убрать крошки с дивана?', 'a greeting triggers a retry based on the spoken opening');

  // 3. No providers: error vs template.
  const none = new LlmChain([{ name: 'openrouter', baseUrl: 'x', apiKey: '', models: ['a'] }]);
  let threw = false;
  try { await writeScript(none, { product: 'Наушники', style: 'blogger', seconds: 20 }); } catch (e) { threw = e instanceof LlmUnavailableError; }
  ok(threw, 'no provider + no template → LlmUnavailableError');
  const t = await writeScript(none, { product: 'Наушники', productInfo: 'Шумоподавление до 40 дБ. Работают 30 часов', style: 'blogger', seconds: 20, narrator: 'unknown', allowTemplate: true });
  ok(t.provider === 'template' && /Шумоподавление/.test(t.script) && !/локон|плойк|проверил|проверила/i.test(t.script), `template is product-agnostic: "${t.script}"`);
  const tf = templateScript({ product: 'Наушники', style: 'blogger', seconds: 20, narrator: 'female' }, { target: 40, wps: 2, notes: [] });
  ok(/проверила/.test(tf.script) && /оставила/.test(tf.script), 'template female grammar');

  // 4. Helpers.
  const long = 'Хук здесь. ' + Array.from({ length: 10 }, (_, i) => `Предложение номер ${i} с текстом.`).join(' ') + ' Артикул в описании.';
  const tm = trimMiddle(long, 20);
  ok(tm.startsWith('Хук здесь.') && tm.endsWith('Артикул в описании.') && countWords(tm) <= 20, `trimMiddle keeps hook+CTA (${countWords(tm)} words)`);
  ok(sanitizeForVoiceover('[Excited] Привет 🔥 [robot] **мир** https://x.y') === '[excited] Привет мир', `sanitize: "${sanitizeForVoiceover('[Excited] Привет 🔥 [robot] **мир** https://x.y')}"`);
  let tbl = observePace({}, 'v1', 1, 60, 30);
  tbl = observePace(tbl, 'v1', 1, 60, 20);
  ok(Math.abs(paceFor(tbl, 'v1', 1) - (2 * 0.7 + 3 * 0.3)) < 0.01, `pace EMA ${paceFor(tbl, 'v1', 1)}`);
  ok(Math.abs(paceFor(tbl, 'v1', 1.2) - paceFor(tbl, 'v1', 1) * 1.2) < 0.01, 'pace scales with speed');

  strictEqual(preserveMontage({}), false);
  strictEqual(preserveMontage({ hook: 'yasumo' }), true);
  await rejects(writeScript(llm3, {
    product: 'Плойка', style: 'sales', seconds: 30, useYasumoHooks: true,
    cta: { type: 'direct' },
  }), /прямой рекламный призыв/);
  calls.length = 0;
  let yasumoAttempts = 0;
  const yasumo = new LlmChain([
    { name: 'gptunnel', baseUrl: 'https://gt', apiKey: 'g', models: ['test'] },
  ], fakeFetch(() => {
    const hook = yasumoAttempts++ === 0 ? 'Почему мы всё ещё ежедневно тратим столько времени на обычную укладку?'
      : 'Объём исчезает через час?';
    return reply({ script: `[confident] ${hook} ${words(67)}. Как у вас?`, captions: [{ caption: 'Вопрос дня' }] });
  }));
  const opener = await writeScript(yasumo, {
    product: 'Плойка', style: 'sales', seconds: 30, wps: 2.5, useYasumoHooks: true,
  });
  strictEqual(opener.hook, 'Объём исчезает через час?');
  strictEqual(yasumoAttempts, 2);
  strictEqual((YASUMO_HOOK_EXAMPLES.match(/^\d+\. /gm) ?? []).length, 61);
  strictEqual(calls.every(({ body }) => body.messages[0].role === 'system'
    && body.messages[0].content.includes(YASUMO_HOOK_EXAMPLES)), true);
  strictEqual(calls[1].body.messages[1].content.includes('около 6 слов'), true);
  strictEqual(hasDirectPromotion(opener.script), false);

  const yasumoBrief = { product: 'Плойки 3', style: 'sales', seconds: 30, wps: 2.5, useYasumoHooks: true } as const;
  const longOpening = 'Почему мы до сих пор тратим полчаса на укладку?';
  const longHookProvider = new LlmChain([
    { name: 'gptunnel', baseUrl: 'https://gt', apiKey: 'g', models: ['test'] },
  ], fakeFetch(() => reply({ script: longOpening + ' ' + words(64) + '.', captions: [{ caption: 'Вопрос дня' }] })));
  for (let i = 0; i < 3; i++) {
    const accepted = await writeScript(longHookProvider, yasumoBrief);
    strictEqual(accepted.hook, longOpening);
    strictEqual(accepted.notes.some((note) => note.includes('сценарий принят')), true);
  }

  calls.length = 0;
  const productIntro = 'Это плойка для создания волнистых локонов.';
  const blandHookProvider = new LlmChain([
    { name: 'gptunnel', baseUrl: 'https://gt', apiKey: 'g', models: ['test'] },
  ], fakeFetch(() => reply({
    script: '[curious] ' + productIntro + ' Она быстро нагревается. ' + words(60) + '.',
    captions: [{ caption: 'Об укладке' }],
  })));
  const backup = await writeScript(blandHookProvider, yasumoBrief);
  strictEqual(backup.hook, 'Прямые волосы — это скучно?');
  strictEqual(backup.script.startsWith(backup.hook + ' [curious] ' + productIntro), true);
  strictEqual(backup.notes.some((note) => note.includes('Хук YASUMO взят из банка')), true);
  strictEqual(calls.length, 2);
  strictEqual(calls[0].body.messages[0].content.includes('С первых слов назови категорию товара'), false);
  strictEqual(calls[1].body.messages[1].content.includes('начинается с описания товара'), true);

  const request: Record<string, any> = {};
  const tts = await fishTts({
    apiKey: 'test-key', models: ['s2.1-pro'],
    fetch: async (_url, init) => {
      Object.assign(request, JSON.parse(String(init?.body)));
      return new Response(new Uint8Array(1200));
    },
  }, { text: 'Первая фраза. Вторая фраза.', speed: montageVoiceSpeed(1, { expressiveVoice: true }), expressive: true });
  strictEqual(request.text, '[surprised] Первая фраза. [confident] Вторая фраза.');
  strictEqual(request.prosody.speed, 1.15);
  strictEqual(tts.words, 4);
  console.log('PASS 61 YASUMO prompt examples, short spoken hook, native script and Fish Audio delivery');
})();
