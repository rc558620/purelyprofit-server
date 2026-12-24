import { NotFoundException } from '@nestjs/common';
import { SpaceSessionStatus as PrismaSpaceSessionStatus } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  mapRenewRecordRows,
  mapSessionItemRows,
} from './space-sessions.mapper';
import { buildSpaceSessionSettlementMoney } from './space-session-settlement.shared';
import {
  resolveGrouponVoucherFacts,
  toGrouponVoucherFacts,
  type GrouponVoucherFacts,
} from './space-care-record-snapshot.shared';
import { isSpacePackageSession } from './space-session-package-settlement.shared';
import type {
  SpaceSessionItemRow,
  SpaceSessionRenewRecordRow,
  SpaceSessionSettlementRecord,
} from './space-sessions.types';

/**
 * 分钟桶宽度（毫秒）：与 `calcDurationMinutes` 的分钟刻度严格对齐。
 * 桶边界必须等于「整分」边界，否则桶内结算分钟数不恒定。
 */
export const LIVE_PREVIEW_BUCKET_MS = 60_000;

/**
 * live-preview 缓存体内允许保存的字段：只有结算金额与展示标签。
 *
 * `asOf` 刻意不在其中 —— 前端用它跑倒计时，必须每次实时取 `Date.now()`，
 * 缓存里存一份就会让倒计时在命中缓存时倒退。
 */
export interface LivePreviewAmounts {
  durationMinutes: number;
  durationLabel: string;
  timeCost: number;
  itemsCost: number;
  renewDeduction: number;
  prepaidDeduction: number;
  /** 自助下单已在线支付商品的抵扣合计（元），从待付总额中冲减 */
  selfOrderDeduction: number;
  /** 开台团购券券面金额（元），仅纯消费模式且开台用券时 > 0 */
  voucherConsumption: number;
  /** 空间套餐真实已付金额（元），仅套餐会话 > 0；只计入营业额口径，不抵现场应收 */
  packageConsumption: number;
  totalAmount: number;
  timeFeeMode?: string;
  countdownFeeMode?: string;
}

/**
 * 预览前置查询的轻量投影：只够算 bucket、做权限校验与状态校验，
 * 不连带 items / renewRecords 两个子表。
 */
export interface LivePreviewTarget {
  id: number;
  storeId: number;
  startTime: Date;
  /** 与结账口径同源；当前不参与分键，券码变更由门店 pattern 失效兜底 */
  prepaidVoucherCode: string | null;
  /** 绑定空间套餐券单 ID：非空时按套餐毫秒口径实时计算，不走分钟桶缓存 */
  voucherOrderId: number | null;
  /** 空间套餐锁定规则：非空同样视为套餐会话，必须与 voucherOrderId 同口径旁路分钟桶 */
  packageSpacePolicy: string | null;
}

/** 缓存未命中路径所需的完整会话行（含 items / renewRecords） */
type LivePreviewSettlementRow = SpaceSessionSettlementRecord & {
  sessionItems: SpaceSessionItemRow[];
  sessionRenewRecords: SpaceSessionRenewRecordRow[];
};

/** 计算实时预览所需的完整会话输入（单会话查询 / 事务返回记录 / 批量查询均满足） */
export type LivePreviewSessionInput = LivePreviewSettlementRow &
  Pick<LivePreviewTarget, 'voucherOrderId' | 'packageSpacePolicy'>;

/** 门店维度券码 → 团购券事实映射（批量预取，避免逐会话 N+1 查询） */
export type LivePreviewVoucherFactsByCode = ReadonlyMap<
  string,
  GrouponVoucherFacts
>;

/**
 * 计算 elapsed 分钟桶：`bucket = floor((now - startTime) / 60000)`。
 *
 * 时钟回拨 / startTime 在未来时兜底为 0，避免出现负 bucket 造成的键空间无限扩张。
 */
export function resolveLivePreviewBucket(
  startTimeMs: number,
  nowMs: number,
): number {
  return Math.max(
    0,
    Math.floor((nowMs - startTimeMs) / LIVE_PREVIEW_BUCKET_MS),
  );
}

/**
 * 桶内固定结算时点 = 桶起点 + 1ms。
 *
 * 为什么不用真实 `now`：`calcDurationMinutes` 用 `ceil` 向上取整，
 * `elapsed` 恰好等于桶起点（整分）时结果为 `bucket`、落在桶内其余位置时为
 * `bucket + 1`。取「桶起点 + 1ms」可以保证结果恒为 `bucket + 1`，
 * 既与真实 now 的分钟口径一致，又与真实毫秒无关 ⇒ 同桶金额恒定。
 */
export function resolveLivePreviewCheckoutAt(
  startTimeMs: number,
  bucket: number,
): number {
  return startTimeMs + bucket * LIVE_PREVIEW_BUCKET_MS + 1;
}

/**
 * 前置轻量查询：只取算 bucket / 鉴权所需字段。
 *
 * 校验口径与 `findActiveSessionForPreview` 完全一致：软删空间内的会话必须
 * 视为不存在，非 active 会话不可预览。禁止为了方便削弱这两个条件。
 */
export async function findLivePreviewTarget(
  prisma: PrismaService,
  sessionId: number,
): Promise<LivePreviewTarget> {
  const session = await prisma.spaceSession.findFirst({
    where: {
      id: sessionId,
      space: { deletedAt: null },
    },
    select: {
      id: true,
      storeId: true,
      startTime: true,
      status: true,
      prepaidVoucherCode: true,
      voucherOrderId: true,
      packageSpacePolicy: true,
    },
  });

  if (!session) {
    throw new NotFoundException('空间会话不存在');
  }

  if (session.status !== PrismaSpaceSessionStatus.active) {
    throw new NotFoundException('当前会话已结账，无法预览');
  }

  return session;
}

/**
 * 批量反查门店内开台券码对应的团购券事实（一次 findMany，供批量预览 / 分钟任务共用）。
 *
 * 券码缺失或查询结果缺失时映射里不存在该键，计算侧按无券口径处理。
 */
export async function loadLivePreviewVoucherFactsByCode(
  prisma: PrismaService,
  storeId: number,
  voucherCodes: Array<string | null | undefined>,
): Promise<Map<string, GrouponVoucherFacts>> {
  const codes = Array.from(
    new Set(
      voucherCodes
        .map((code) => code?.trim())
        .filter((code): code is string => Boolean(code)),
    ),
  );
  const factsByCode = new Map<string, GrouponVoucherFacts>();
  if (codes.length === 0) return factsByCode;

  const orders = await prisma.clubVoucherOrder.findMany({
    where: { storeId, voucherCode: { in: codes } },
    select: {
      voucherCode: true,
      productName: true,
      productPrice: true,
      productCostPrice: true,
    },
  });
  for (const order of orders) {
    const code = order.voucherCode?.trim();
    if (code) factsByCode.set(code, toGrouponVoucherFacts(order));
  }
  return factsByCode;
}

/** 解析单个会话的券事实：传入批量映射时直接命中，否则回退单条查询 */
const resolvePreviewVoucherFacts = async (
  prisma: PrismaService,
  session: LivePreviewSettlementRow,
  voucherFactsByCode?: LivePreviewVoucherFactsByCode,
): Promise<GrouponVoucherFacts | null> => {
  if (voucherFactsByCode) {
    const code = session.prepaidVoucherCode?.trim();
    return code ? (voucherFactsByCode.get(code) ?? null) : null;
  }
  return resolveGrouponVoucherFacts(
    prisma,
    session.storeId,
    session.prepaidVoucherCode,
  );
};

/**
 * 预览金额加载（缓存未命中路径）：给定桶内固定时点结算一次。
 *
 * 同一 bucket 下必须得到逐字段相同的金额；跨 bucket 由键版本保证换键回源。
 */
export async function buildLivePreviewAmounts(
  prisma: PrismaService,
  session: LivePreviewSettlementRow,
  bucket: number,
  checkoutAtOverrideMs?: number,
  voucherFactsByCode?: LivePreviewVoucherFactsByCode,
): Promise<LivePreviewAmounts> {
  const items = mapSessionItemRows(session.sessionItems);
  const renewRecords = mapRenewRecordRows(session.sessionRenewRecords);
  // 纯消费模式开台用券时，券面会额外生成一条正向消费行，
  // 展示名取团购商品名、利润按「券面 - 商品成本快照」计算
  const voucherFacts = await resolvePreviewVoucherFacts(
    prisma,
    session,
    voucherFactsByCode,
  );

  const settlement = buildSpaceSessionSettlementMoney({
    session,
    checkoutAt:
      checkoutAtOverrideMs ??
      resolveLivePreviewCheckoutAt(session.startTime.getTime(), bucket),
    payload: {},
    items,
    renewRecords,
    voucherProductName: voucherFacts?.productName ?? null,
    voucherCost: voucherFacts ?? undefined,
  });

  return {
    durationMinutes: settlement.durationMinutes,
    durationLabel: settlement.durationLabel,
    timeCost: settlement.timeCostMoney.toOutputYuan(),
    itemsCost: settlement.itemsCostMoney.toOutputYuan(),
    renewDeduction: settlement.renewDeductionMoney.toOutputYuan(),
    prepaidDeduction: settlement.prepaidDeductionMoney.toOutputYuan(),
    selfOrderDeduction: settlement.selfOrderDeductionMoney.toOutputYuan(),
    voucherConsumption: settlement.voucherConsumptionMoney.toOutputYuan(),
    packageConsumption: settlement.packageConsumptionMoney.toOutputYuan(),
    totalAmount: settlement.totalAmountMoney.toOutputYuan(),
    ...(settlement.timeFeeMode ? { timeFeeMode: settlement.timeFeeMode } : {}),
    ...(settlement.countdownFeeMode
      ? { countdownFeeMode: settlement.countdownFeeMode }
      : {}),
  };
}

/** 实时预览会话查询所需的关联数据（与单会话接口取数口径一致） */
export const LIVE_PREVIEW_SESSION_INCLUDE = {
  space: {
    select: {
      id: true,
      name: true,
      enableDirtyRoom: true,
      type: {
        select: {
          name: true,
        },
      },
    },
  },
  sessionItems: {
    orderBy: { sortOrder: 'asc' as const },
  },
  sessionRenewRecords: {
    orderBy: { id: 'asc' as const },
  },
} as const;

/**
 * 统一口径计算会话实时预览（单会话接口 / 推送 / 快照共用）。
 *
 * - 空间套餐按毫秒口径实时结算（不使用分钟桶，避免整点前提前计费）；
 * - 普通会话按 elapsed 分钟桶结算，桶内金额恒定。
 */
export async function computeLivePreviewSnapshot(
  prisma: PrismaService,
  session: LivePreviewSessionInput,
  nowMs: number,
  voucherFactsByCode?: LivePreviewVoucherFactsByCode,
): Promise<LivePreviewAmounts & { asOf: number }> {
  if (isSpacePackageSession(session)) {
    const amounts = await buildLivePreviewAmounts(
      prisma,
      session,
      0,
      nowMs,
      voucherFactsByCode,
    );
    return { asOf: nowMs, ...amounts };
  }
  const bucket = resolveLivePreviewBucket(session.startTime.getTime(), nowMs);
  const amounts = await buildLivePreviewAmounts(
    prisma,
    session,
    bucket,
    undefined,
    voucherFactsByCode,
  );
  return { asOf: nowMs, ...amounts };
}
