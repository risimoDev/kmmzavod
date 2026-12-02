import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Autopilot, Prisma, PrismaClient } from '@kmmzavod/db';

const now = new Date('2026-12-02T00:00:00Z');
const ap = {
  id: 'autopilot', tenantId: 'tenant', status: 'preparing', updatedAt: new Date(0),
  socialAccountIds: ['ready'], accountGroupId: 'group', platforms: ['instagram'], minHealth: 30,
} as Autopilot;

test('preparation reports only scoped accounts and keeps status and timestamps in the write guard', async (t) => {
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: 'postgresql://localhost/test', MINIO_ACCESS_KEY: 'test', MINIO_SECRET_KEY: 'test',
    GPTUNNEL_API_KEY: '', HEYGEN_API_KEY: '', RUNWAY_API_KEY: '', IMAGE_GEN_API_KEY: '',
  });
  const { checkPreparation } = await import('../src/autopilot/preparation');
  const { deviceAgentService } = await import('../src/services/device-agent');
  const listDevices = t.mock.method(deviceAgentService, 'listDevices', async () => ({
    ok: true,
    raw: [{ serial: 'online', state: 'device' }, { serial: 'offline', state: 'offline' }],
    proxyStatus: { online: { route: 'proxy' } },
  }));
  const base = {
    accountName: 'example', platform: 'instagram', isActive: true, lastError: null,
    healthScore: 80, shadowBanDetected: false, warmupStatus: 'warm', accountGroup: null,
  };
  const queries: Prisma.SocialAccountFindManyArgs[] = [];
  const writes: Prisma.AutopilotUpdateManyArgs[] = [];
  const db = {
    socialAccount: { findMany: async (args: Prisma.SocialAccountFindManyArgs) => {
      queries.push(args);
      return [
        { ...base, id: 'ready', deviceId: 'online' },
        { ...base, id: 'disconnected', deviceId: 'offline', lastError: 'Требуется вход на плате' },
      ];
    } },
    autopilot: { updateMany: async (args: Prisma.AutopilotUpdateManyArgs) => { writes.push(args); } },
  } as unknown as PrismaClient;
  await checkPreparation(db, [ap], now, async (devices) => {
    assert.deepEqual(devices, ['online']);
    return new Map([['online', { ok: true, deviceId: 'online', apps: { instagram: { installed: true } } }]]);
  });
  assert.equal(listDevices.mock.callCount(), 1);
  assert.deepEqual(queries[0].where, {
    tenantId: 'tenant', authMethod: 'device', deletedAt: null, platform: { in: ['instagram'] },
    OR: [{ id: { in: ['ready'] } }, { accountGroupId: 'group' }],
  });
  assert.deepEqual(writes, [{
    where: { id: ap.id, status: 'preparing', updatedAt: ap.updatedAt },
    data: { preparationReport: { checkedAt: now.toISOString(), agentReachable: true, accounts: [
      { id: 'ready', accountName: 'example', platform: 'instagram', deviceId: 'online', blockers: [] },
      { id: 'disconnected', accountName: 'example', platform: 'instagram', deviceId: 'offline', blockers: ['Требуется вход на плате', 'Плата недоступна через ADB'] },
    ] } },
  }]);
});
