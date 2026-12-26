import type { PulseAdminMemberDetailSnapshot } from './membership-admin-member-read.types';
import { buildPulseAdminMemberDetail } from './membership-admin-member-detail.builder';

/** 构造最小详情快照：只关心 remark 口径 */
const buildSnapshot = (
  banReason: string | null,
): PulseAdminMemberDetailSnapshot =>
  ({
    store: {
      id: 37,
      name: '测试门店1',
      contactPhone: null,
      createdAt: new Date('2026-08-03T04:53:49.505Z'),
      updatedAt: new Date('2026-12-18T21:37:06.848Z'),
      deletedAt: null,
      owner: {
        email: 'profit_phone_13619654040@purelyprofit.local',
        name: 'f0rest2012',
        realName: null,
        avatar: null,
        wechatPhone: null,
        lastActiveAt: null,
      },
    },
    profile: null,
    paidOrders: [],
    paidOrderTotals: {
      rechargeCount: 0,
      adminGrantCount: 0,
      totalRecharged: 0,
    },
    partner: null,
    promoCount: 0,
    subAccountSummary: {
      eligible: false,
      quota: 0,
      quotaMax: 0,
      enabled: false,
      usedCount: 0,
      availableCount: 0,
      roleSummary: [],
      slots: [],
    },
    lockedPrices: [],
    renewalPriceAdjustments: [],
    renewalPriceAdjustCount: 0,
    subAccountQuotaAudits: [],
    subAccountQuotaAuditCount: 0,
    planPrices: new Map(),
    banReason,
  }) as unknown as PulseAdminMemberDetailSnapshot;

describe('buildPulseAdminMemberDetail remark', () => {
  it('没有封禁原因时不伪造默认备注', () => {
    const detail = buildPulseAdminMemberDetail(buildSnapshot(null));

    expect(detail.remark).toBeUndefined();
  });

  it('封禁时保留封禁原因作为备注展示', () => {
    const detail = buildPulseAdminMemberDetail(buildSnapshot('违规操作'));

    expect(detail.remark).toBe('违规操作');
  });
});
