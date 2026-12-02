import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSnapshot, deltaPct, deriveKpis, snapshotForPrompt, sumRows, type MetricsRow } from '../src/analytics/aggregate';

const row = (partial: Partial<MetricsRow>): MetricsRow => ({
  day: '2026-12-01', views: null, reach: null, impressions: null,
  avgWatchMs: null, completionPct: null, replays: null, shares: null, saves: null,
  likes: null, comments: null, profileVisits: null, follows: null, followers: null,
  ...partial,
});

describe('totals and weighting', () => {
  it('weights watch quality by views instead of averaging per day', () => {
    const totals = sumRows([
      row({ views: 1_000, avgWatchMs: 10_000, completionPct: 40 }),
      row({ views: 100, avgWatchMs: 2_000, completionPct: 10 }),
    ]);
    assert.equal(totals.views, 1_100);
    // 10 c на 1000 просмотров весит больше, чем 2 c на 100.
    assert.equal(totals.avgWatchMs, 9_272.7);
    assert.equal(totals.completionPct, 37.3);
    assert.equal(totals.activeDays, 2);
  });

  it('keeps the latest non-null follower count', () => {
    assert.equal(sumRows([row({ followers: 900 }), row({ followers: 950 }), row({})]).followers, 950);
  });
});

describe('period deltas', () => {
  it('flags growth and decline, stays silent without a base', () => {
    assert.equal(deltaPct(150, 100), 50);
    assert.equal(deltaPct(50, 100), -50);
    assert.equal(deltaPct(10, 0), null);
    assert.equal(deltaPct(0, 0), 0);
    assert.equal(deltaPct(null, 5), null);
  });
});

describe('derived kpis', () => {
  it('computes per-thousand rates and profile conversion', () => {
    const kpis = deriveKpis(sumRows([row({
      views: 10_000, replays: 500, saves: 120, shares: 30, likes: 900, comments: 40,
      profileVisits: 200, follows: 20, avgWatchMs: 8_000, completionPct: 45,
    })]));
    assert.equal(kpis.savesPer1k, 12);
    assert.equal(kpis.replaysPer1k, 50);
    assert.equal(kpis.sharesPer1k, 3);
    assert.equal(kpis.reactionsPer1k, 94);
    assert.equal(kpis.profileVisitsPer1k, 20);
    assert.equal(kpis.followsPer1kVisits, 100);
    assert.equal(kpis.avgWatchSec, 8);
    assert.equal(kpis.watchesToEnd, 45);
    assert.equal(kpis.viewsPerActiveDay, 10_000);
  });

  it('returns null rates when there was no traffic', () => {
    const kpis = deriveKpis(sumRows([row({ views: 0 })]));
    assert.equal(kpis.savesPer1k, null);
    assert.equal(kpis.viewsPerActiveDay, null);
  });
});

describe('snapshot', () => {
  const base = {
    accountId: 'acc-1', platform: 'tiktok', handle: 'anya.kim', niche: 'дом', followers: 1_200,
    posts: [{ position: 0, views: 4_000, completionPct: 38, saves: 44, shares: 9, likes: 210, comments: 12, avgWatchMs: 7_500 }],
  };

  it('keeps null metrics out of the prompt payload', () => {
    const snap = buildSnapshot({ ...base, current: [row({ views: 4_000, completionPct: 38 })], previous: [] });
    const text = snapshotForPrompt([snap], 14);
    assert.ok(!text.includes('null'));
    assert.ok(text.includes('anya.kim'));
    assert.equal(snap.deltas.views, null);
  });

  it('reports the drop in views against the previous period', () => {
    const snap = buildSnapshot({
      ...base,
      current: [row({ views: 500 })],
      previous: [row({ views: 1_000 })],
    });
    assert.equal(snap.deltas.views, -50);
  });
});
