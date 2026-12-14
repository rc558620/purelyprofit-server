/**
 * 提成明细 CSV 导出辅助：表头、汇总前缀行、数据行与 Prisma 行收敛。
 * 纯函数，无依赖注入，便于单测与被 service / 其他导出场景复用。
 */
import type { Prisma, CommissionRecordStatus } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import { formatShanghaiDateTime } from '../../../shared/shanghai-time.utils';
import type {
  CommissionRecordStatusValue,
  CommissionRecordRow,
} from './commission.types';
import type { CommissionRecordsSummaryDto } from './dto/commission-record.dto';

/**
 * 提成明细 CSV 表头（列结构与打印报表一致）。
 * 首列按门店自定义的服务人员称呼生成，避免多门店不同称呼互相串用。
 */
export function buildCommissionExportHeaders(
  technicianLabel: string,
): string[] {
  return [
    technicianLabel,
    '空间',
    '服务（每服务提成）',
    '提成金额(元)',
    '状态',
    '结账时间',
  ];
}

/** 提成状态中文标签（与前端 COMMISSION_STATUS_META 保持一致）。 */
const COMMISSION_STATUS_LABELS: Record<CommissionRecordStatusValue, string> = {
  pending: '待结账',
  settled: '已结账',
  included: '已计入工资',
  cancelled: '已作废',
};

/** Prisma 提成记录行（仅导出所需字段）。 */
export interface CommissionRecordDbRow {
  id: number;
  storeId: number;
  sessionId: number;
  spaceName: string;
  technicianId: number;
  technicianName: string;
  serviceIds: Prisma.JsonValue;
  serviceNames: Prisma.JsonValue;
  serviceCommissions: Prisma.JsonValue;
  commission: number;
  status: CommissionRecordStatus;
  settledAt: Date;
  month: string;
  createdAt: Date;
}

/** 汇总 + 月份 → CSV 前缀行（报表头 / 归属月份 / 统计汇总）。 */
export function buildCommissionExportPrefixRows(
  summary: CommissionRecordsSummaryDto,
  month: string | undefined,
): unknown[][] {
  const now = Date.now();
  return [
    ['提成明细报表', '', '', `导出时间: ${formatShanghaiDateTime(now)}`],
    [],
    ['归属月份', month ? `\t${month}` : '全部月份'],
    [],
    ['【统计汇总】'],
    [
      '已结账提成(元)',
      '待结账提成(元)',
      '已作废提成(元)',
      '总笔数',
      '已结账笔数',
      '待结账笔数',
      '已作废笔数',
    ],
    [
      summary.settledTotal,
      summary.pendingTotal,
      summary.cancelledTotal,
      summary.totalCount,
      summary.settledCount,
      summary.pendingCount,
      summary.cancelledCount,
    ],
    [],
    ['【提成明细】'],
  ];
}

/** 业务视图行 → CSV 数据行（金额分→元两位小数，\t 前缀防 Excel 类型转换）。 */
export function buildCommissionExportCsvRow(
  row: CommissionRecordRow,
): unknown[] {
  const serviceText = row.serviceNames
    .map((name, index) => {
      const serviceCommission = row.serviceCommissions[index];
      const serviceName = name || '未命名服务';
      return serviceCommission === undefined
        ? serviceName
        : `${serviceName}（¥${Money.fromDbCents(serviceCommission).toFixedOutputYuan()}）`;
    })
    .join('；');

  return [
    row.technicianName || '-',
    row.spaceName || '-',
    serviceText,
    `\t${Money.fromDbCents(row.commission).toFixedOutputYuan()}`,
    COMMISSION_STATUS_LABELS[row.status] ?? row.status,
    row.settledAt
      ? `\t${formatShanghaiDateTime(row.settledAt.getTime())}`
      : '-',
  ];
}

/** Prisma 行 → 业务视图行（serviceIds/serviceNames/serviceCommissions JSON 收敛）。 */
export function toCommissionRecordRow(
  row: CommissionRecordDbRow,
): CommissionRecordRow {
  return {
    id: row.id,
    storeId: row.storeId,
    sessionId: row.sessionId,
    spaceName: row.spaceName,
    technicianId: row.technicianId,
    technicianName: row.technicianName,
    serviceIds: Array.isArray(row.serviceIds)
      ? row.serviceIds
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0)
      : [],
    serviceNames: Array.isArray(row.serviceNames)
      ? row.serviceNames.flatMap((name) => {
          if (typeof name === 'string') {
            return [name];
          }
          if (typeof name === 'number') {
            return [String(name)];
          }
          return [];
        })
      : [],
    // 历史记录无拆分快照时回退为空数组（前端按服务名列表展示，不显示金额）
    serviceCommissions: Array.isArray(row.serviceCommissions)
      ? row.serviceCommissions.flatMap((commission) => {
          if (typeof commission === 'number' && Number.isFinite(commission)) {
            return [commission];
          }
          return [];
        })
      : [],
    commission: row.commission,
    status: row.status as CommissionRecordStatusValue,
    settledAt: row.settledAt,
    month: row.month,
    createdAt: row.createdAt,
  };
}
