import type { PrismaClient } from '@kmmzavod/db';

export class AccountArchiveConflict extends Error {}

export function archiveSocialAccount(db: PrismaClient, tenantId: string, id: string, erasedToken: string): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const account = await tx.socialAccount.findFirst({
      where: { id, tenantId },
      select: { deletedAt: true, proxyId: true },
    });
    if (!account) return false;
    if (account.deletedAt) return true;

    // Lock the same account row as the publication claim, preserving an upload that already started.
    const removed = await tx.socialAccount.updateMany({
      where: { id, tenantId, deletedAt: null, proxyId: account.proxyId },
      data: {
        deletedAt: new Date(), isActive: false, deviceId: null, sessionData: null,
        accessToken: erasedToken, refreshToken: null, expiresAt: null,
        proxyId: null, proxyUrl: null, lastError: null,
      },
    });
    if (!removed.count) throw new AccountArchiveConflict('Аккаунт изменился. Обновите список и повторите удаление.');
    const uploading = await tx.publishJob.findFirst({
      where: { socialAccountId: id, tenantId, status: 'uploading' },
      select: { id: true },
    });
    if (uploading) throw new AccountArchiveConflict('Публикация уже выполняется. Дождитесь её завершения.');

    if (account.proxyId) {
      await tx.proxy.updateMany({
        where: { id: account.proxyId, tenantId, assignedAccounts: { gt: 0 } },
        data: { assignedAccounts: { decrement: 1 } },
      });
    }
    return true;
  });
}
