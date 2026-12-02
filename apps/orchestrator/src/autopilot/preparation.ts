import type { Autopilot, PrismaClient } from '@kmmzavod/db';
import { deviceAgentService, DEVICE_AUTH_REQUIRED } from '../services/device-agent';

/** Uses the agent's inventory only. It does not open apps or send traffic from a board. */
export async function checkPreparation(
  db: PrismaClient,
  autopilots: Autopilot[],
  now: Date,
  loadApps: (devices: string[]) => Promise<Map<string, Awaited<ReturnType<typeof deviceAgentService.checkApps>> | null>>,
): Promise<void> {
  if (!autopilots.length) return;
  const inventory = await deviceAgentService.listDevices().catch(() => null);
  const agentReachable = inventory?.ok === true && Array.isArray(inventory.raw);
  const devices = new Map((agentReachable && inventory.raw ? inventory.raw : []).map((device) => [device.serial, device.state]));

  for (const ap of autopilots) {
    const targets = [
      ...(ap.socialAccountIds.length ? [{ id: { in: ap.socialAccountIds } }] : []),
      ...(ap.accountGroupId ? [{ accountGroupId: ap.accountGroupId }] : []),
    ];
    const accounts = await db.socialAccount.findMany({
      where: {
        tenantId: ap.tenantId, authMethod: 'device', deletedAt: null,
        platform: { in: (['tiktok', 'instagram'] as const).filter((platform) =>
          !ap.platforms.length || ap.platforms.includes(platform)) },
        ...(targets.length ? { OR: targets } : {}),
      },
      select: {
        id: true, accountName: true, platform: true, deviceId: true, isActive: true, lastError: true,
        healthScore: true, shadowBanDetected: true, warmupStatus: true,
        accountGroup: { select: { enforceWarmup: true } },
      },
      orderBy: [{ accountName: 'asc' }, { id: 'asc' }],
    });
    const onlineDevices = [...new Set(accounts.flatMap(({ deviceId }) =>
      deviceId && devices.get(deviceId) === 'device' ? [deviceId] : []))];
    const apps = await loadApps(onlineDevices);
    const report = accounts.map((account) => {
      const { id, accountName, platform, deviceId } = account;
      const blockers: string[] = [];
      if (!account.isActive) blockers.push('Аккаунт отключён');
      if (account.lastError?.startsWith(DEVICE_AUTH_REQUIRED)) blockers.push('Требуется вход на плате');
      if (account.shadowBanDetected) blockers.push('У аккаунта есть ограничение публикации');
      if (account.healthScore < ap.minHealth) blockers.push('Здоровье аккаунта ниже порога автопилота');
      if (account.warmupStatus === 'cold' && account.accountGroup?.enforceWarmup) blockers.push('В группе включено требование прогрева');
      if (!deviceId) blockers.push('Плата не привязана');
      else if (!agentReachable) blockers.push('Агент фермы недоступен');
      else if (devices.get(deviceId) !== 'device') blockers.push('Плата недоступна через ADB');
      else {
        const check = apps.get(deviceId);
        const installed = check?.ok ? check.apps[platform]?.installed : undefined;
        if (installed !== true) blockers.push(installed === false ? 'Приложение не установлено' : 'Агент ещё не подтвердил наличие приложения');
        const proxy = inventory?.proxyStatus?.[deviceId];
        if (proxy?.route !== 'proxy' || proxy.applyError) blockers.push('Агент не подтвердил маршрут через прокси платы');
      }
      return { id, accountName, platform, deviceId, blockers };
    });
    await db.autopilot.updateMany({
      where: { id: ap.id, status: 'preparing', updatedAt: ap.updatedAt },
      data: { preparationReport: { checkedAt: now.toISOString(), agentReachable, accounts: report } },
    });
  }
}
