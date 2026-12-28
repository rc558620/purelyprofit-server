// C 端持卡视图映射：状态按有效期 / 剩余次数派生，到期时间如实返回 null
import type { ClubMemberCardSnapshot } from './club-cards.types';
import {
  toCardView,
  toUsageRecordView,
  toUsageTypeValue,
} from './club-cards.mapper';

const NOW = new Date('2026-11-02T12:00:00.000Z');

const buildSnapshot = (
  overrides: Partial<ClubMemberCardSnapshot>,
): ClubMemberCardSnapshot => ({
  id: 1,
  storeId: 2,
  planId: 3,
  cardNo: 'K202611020001',
  kind: 'times',
  nameSnapshot: '10 次畅打卡',
  status: 'active',
  startsAt: new Date('2026-10-01T00:00:00.000Z'),
  expiresAt: new Date('2027-04-01T00:00:00.000Z'),
  totalTimes: 10,
  remainTimes: 10,
  createdAt: new Date('2026-10-01T00:00:00.000Z'),
  ...overrides,
});

describe('toCardView 状态派生', () => {
  const base = { storeName: '望京店', now: NOW };

  it('次数卡剩余 0 次时派生为 usedUp，不依赖数据库翻转', () => {
    const view = toCardView({
      ...base,
      card: buildSnapshot({ remainTimes: 0 }),
    });

    expect(view.status).toBe('usedUp');
    expect(view.statusText).toBe('次数用尽');
  });

  it('时长卡已过到期时间时派生为 expired', () => {
    const view = toCardView({
      ...base,
      card: buildSnapshot({
        kind: 'yearly',
        totalTimes: null,
        remainTimes: null,
        expiresAt: new Date('2026-10-01T00:00:00.000Z'),
      }),
    });

    expect(view.status).toBe('expired');
    expect(view.remainDays).toBe(0);
  });

  it('次数用尽优先于过期：同时命中时给出 usedUp', () => {
    const view = toCardView({
      ...base,
      card: buildSnapshot({
        remainTimes: 0,
        expiresAt: new Date('2026-10-01T00:00:00.000Z'),
      }),
    });

    expect(view.status).toBe('usedUp');
  });

  it('数据库已置非 active 的状态不被派生覆盖', () => {
    const view = toCardView({
      ...base,
      card: buildSnapshot({ status: 'frozen' }),
    });

    expect(view.status).toBe('frozen');
  });

  it('不设到期的卡：expireAt 返回 null，剩余天数返回 null（不是 0）', () => {
    const view = toCardView({
      ...base,
      card: buildSnapshot({
        kind: 'yearly',
        totalTimes: null,
        remainTimes: null,
        expiresAt: null,
      }),
    });

    expect(view.expireAt).toBeNull();
    expect(view.remainDays).toBeNull();
    expect(view.status).toBe('active');
  });
});

describe('toUsageTypeValue', () => {
  it('手动调次与到期失效必须与办卡区分', () => {
    expect(toUsageTypeValue('adjust')).toBe('adjust');
    expect(toUsageTypeValue('expire')).toBe('expire');
    expect(toUsageTypeValue('purchase')).toBe('issue');
    expect(toUsageTypeValue('reserve')).toBe('consume');
    expect(toUsageTypeValue('release')).toBe('release');
  });

  it('作废独立成类，不混进 issue', () => {
    expect(toUsageTypeValue('void')).toBe('void');
  });
});

describe('作废卡 - 会员端可见性与信息边界', () => {
  const base = { storeName: '望京店', now: NOW };

  it('作废卡映射为 voided，文案「已作废」', () => {
    const view = toCardView({
      ...base,
      card: buildSnapshot({ status: 'voided' }),
    });

    expect(view.status).toBe('voided');
    expect(view.statusText).toBe('已作废');
  });

  it('作废是 DB 终态：不被次数用尽 / 已过期派生覆盖', () => {
    const view = toCardView({
      ...base,
      card: buildSnapshot({
        status: 'voided',
        remainTimes: 0,
        expiresAt: new Date('2020-01-01T00:00:00.000Z'),
      }),
    });

    expect(view.status).toBe('voided');
  });

  it('作废使用记录只给固定文案，不泄露门店内部原因', () => {
    const view = toUsageRecordView({
      tx: {
        id: 90,
        storeId: 2,
        changeType: 'void',
        status: 'done',
        deltaTimes: 0,
        afterTimes: 5,
        relatedSpaceNameSnapshot: null,
        relatedSaleOrderNo: null,
        // 门店内部作废原因：绝不能出现在会员端响应里
        remark: '顾客闹事，店长决定作废，已私下转账 200 元',
        createdAt: new Date('2026-11-02T10:00:00.000Z'),
      },
      storeName: '望京店',
    });

    expect(view.type).toBe('void');
    expect(view.description).toBe('门店作废');
    expect(view.description).not.toContain('私下转账');
    expect(view.description).not.toContain('店长');
  });

  it('作废记录不改变次数：changeTimes 恒为 0', () => {
    const view = toUsageRecordView({
      tx: {
        id: 91,
        storeId: 2,
        changeType: 'void',
        status: 'done',
        deltaTimes: 0,
        afterTimes: 5,
        relatedSpaceNameSnapshot: null,
        relatedSaleOrderNo: null,
        remark: '内部原因',
        createdAt: new Date('2026-11-02T10:00:00.000Z'),
      },
      storeName: '望京店',
    });

    expect(view.changeTimes).toBe(0);
    expect(view.remainTimesSnapshot).toBe(5);
  });
});

describe('使用记录文案与备注安全补充', () => {
  it('reserve 流水按 status 区分文案：done 显示开台核销（与 consume 徽标一致），pending 显示开台预扣', () => {
    const base = {
      id: 1,
      storeId: 2,
      changeType: 'reserve' as const,
      deltaTimes: -2,
      afterTimes: 8,
      relatedSpaceNameSnapshot: '台球1号台',
      relatedSaleOrderNo: null,
      remark: '开台预扣次数',
      createdAt: new Date('2026-11-02T10:00:00.000Z'),
    };
    expect(
      toUsageRecordView({
        tx: { ...base, status: 'done' as const },
        storeName: '店',
      }).description,
    ).toBe('开台核销 · 台球1号台');
    expect(
      toUsageRecordView({
        tx: { ...base, status: 'pending' as const },
        storeName: '店',
      }).description,
    ).toBe('开台预扣 · 台球1号台');
  });

  it('手动调次 adjust 不泄露门店内部 remark，只给方向性固定文案', () => {
    const base = {
      id: 2,
      storeId: 2,
      changeType: 'adjust' as const,
      status: 'done' as const,
      afterTimes: 9,
      relatedSpaceNameSnapshot: null,
      relatedSaleOrderNo: null,
      remark: '顾客闹事补偿内部协商',
      createdAt: new Date('2026-11-02T10:00:00.000Z'),
    };
    const plus = toUsageRecordView({
      tx: { ...base, deltaTimes: 1 },
      storeName: '店',
    });
    const minus = toUsageRecordView({
      tx: { ...base, deltaTimes: -1 },
      storeName: '店',
    });
    expect(plus.description).toBe('门店补增次数');
    expect(minus.description).toBe('门店扣减次数');
    expect(plus.description).not.toContain('协商');
  });
});
