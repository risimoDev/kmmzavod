import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseDurationMs, parseMetricDump, parsePercent } from '../src/analytics-scrape';

function node(text: string, x1: number, y1: number, x2: number, y2: number, resId = '') {
  return `<node text="${text}" content-desc="" resource-id="${resId}" class="android.widget.TextView" clickable="false" `
    + `enabled="true" package="com.instagram.android" bounds="[${x1},${y1}][${x2},${y2}]" />`;
}

/** Подпись слева, значение справа в той же строке (как в Insights). */
const insightsXml = (rows: Array<[string, string]>) => `<?xml version="1.0"?><hierarchy>`
  + rows.map(([name, value], index) => node(name, 0, index * 100, 240, index * 100 + 60)
    + node(value, 250, index * 100, 500, index * 100 + 60)).join('')
  + '</hierarchy>';

describe('duration and percent parsing', () => {
  it('reads clock, minute and second formats', () => {
    assert.equal(parseDurationMs('0:14'), 14_000);
    assert.equal(parseDurationMs('1:02'), 62_000);
    assert.equal(parseDurationMs('1:02:03'), 3_723_000);
    assert.equal(parseDurationMs('45 с'), 45_000);
    assert.equal(parseDurationMs('1 мин 5 с'), 65_000);
    assert.equal(parseDurationMs('неизвестно'), null);
  });

  it('reads comma and dot percentages, rejects out of range', () => {
    assert.equal(parsePercent('42,3 %'), 42.3);
    assert.equal(parsePercent('7.5%'), 7.5);
    assert.equal(parsePercent('120 %'), null);
    assert.equal(parsePercent('42 %'), 42);
  });
});

describe('metric screen parser', () => {
  it('collects watch quality and engagement from a Russian screen', () => {
    const xml = insightsXml([
      ['Среднее время просмотра', '0:09'],
      ['Досмотры до конца', '38,5 %'],
      ['Повторные просмотры', '412'],
      ['Репосты', '33'],
      ['Сохранения', '1 204'],
      ['Комментарии', '56'],
      ['Лайки', '1 890'],
      ['Просмотры', '12,4 тыс.'],
      ['Посещения профиля', '97'],
      ['Новые подписчики', '14'],
    ]);
    const { metrics } = parseMetricDump(xml, 1080);
    assert.equal(metrics.avgWatchMs, 9_000);
    assert.equal(metrics.completionPct, 38.5);
    assert.equal(metrics.replays, 412);
    assert.equal(metrics.shares, 33);
    assert.equal(metrics.saves, 1204);
    assert.equal(metrics.comments, 56);
    assert.equal(metrics.likes, 1890);
    assert.equal(metrics.views, 12_400);
    assert.equal(metrics.profileVisits, 97);
    assert.equal(metrics.follows, 14);
  });

  it('does not confuse follows with followers', () => {
    const xml = insightsXml([['Подписчики', '2 310'], ['Подписки', '18']]);
    const { metrics } = parseMetricDump(xml, 1080);
    assert.equal(metrics.followers, 2_310);
    assert.equal(metrics.follows, 18);
  });

  it('reads English screens and value under the label', () => {
    const under = `<?xml version="1.0"?><hierarchy>`
      + node('Average watch time', 100, 100, 400, 160)
      + node('0:07', 100, 170, 400, 230)
      + node('Watched full video', 100, 300, 400, 360)
      + node('51.2%', 100, 370, 400, 430)
      + '</hierarchy>';
    const { metrics } = parseMetricDump(under, 1080);
    assert.equal(metrics.avgWatchMs, 7_000);
    assert.equal(metrics.completionPct, 51.2);
  });

  it('ignores numbers with no label at all', () => {
    const xml = `<?xml version="1.0"?><hierarchy>${node('123', 0, 0, 200, 60)}${node('456', 0, 100, 200, 160)}</hierarchy>`;
    assert.deepEqual(parseMetricDump(xml, 1080).metrics, {});
  });
});
