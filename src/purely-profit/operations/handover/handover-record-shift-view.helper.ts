import { EmployeeShiftType } from '@prisma/client';
import {
  SHIFT_TIME_FALLBACKS,
  buildShiftDateRange,
  extendShiftRangeToReference,
  toDisplayName,
  type HandoverRecordShiftRow,
  type RecordShiftSnapshot,
  type RecordViewContext,
  type ShiftDateRange,
} from './handover.shared';
import {
  findLatestStartedShift,
  findMatchingShift,
} from './handover-record-shift-matcher';

export type RecordShiftTimes = {
  startTime: string;
  endTime: string;
};

export type ShiftFallbackDayRange = {
  gte: Date;
  lte: Date;
};

/** 读取记录上的班次时间快照；缺失时无法组装班次视图，回退到时间窗口匹配。 */
export function readRecordShiftTimes(
  record: HandoverRecordShiftRow,
): RecordShiftTimes | null {
  const startTime = toDisplayName(record.shiftStartTimeSnapshot);
  const endTime = toDisplayName(record.shiftEndTimeSnapshot);
  if (!startTime || !endTime) {
    return null;
  }

  return { startTime, endTime };
}

/**
 * 快照关联班次是否可用：跨店或创建时间晚于交班记录的快照视为失效。
 * 批量路径与单条路径共用同一判定，避免两条链路的兜底口径分叉。
 */
export function isSnapshotShiftUsable(
  linkedShift: { storeId: number; createdAt: Date } | null | undefined,
  storeId: number,
  record: HandoverRecordShiftRow,
): boolean {
  if (!linkedShift) {
    return true;
  }

  return (
    linkedShift.storeId === storeId &&
    linkedShift.createdAt.getTime() <= record.createdAt.getTime()
  );
}

/** 由记录快照字段组装班次视图，批量与单条路径共用同一字段口径。 */
export function buildShiftSnapshotFromRecord(
  record: HandoverRecordShiftRow,
  times: RecordShiftTimes,
  shiftDate?: Date,
): RecordShiftSnapshot {
  return {
    employeeId: record.fromEmployeeId,
    employeeName:
      toDisplayName(record.fromEmployeeNameSnapshot) ??
      toDisplayName(record.fromEmployee?.name) ??
      null,
    shiftType: record.shiftTypeSnapshot ?? null,
    shiftName: toDisplayName(record.shiftNameSnapshot),
    date: shiftDate,
    startTime: times.startTime,
    endTime: times.endTime,
  };
}

/** 兜底匹配：优先时间区间覆盖，其次取已开始的最近班次。 */
export function pickEmployeeShiftFallback(
  shifts: RecordShiftSnapshot[],
  referenceDate: Date,
  record: HandoverRecordShiftRow,
): RecordShiftSnapshot | null {
  return (
    findMatchingShift(shifts, referenceDate, record.shiftTypeSnapshot) ??
    findLatestStartedShift(shifts, referenceDate, record.shiftTypeSnapshot)
  );
}

/** 全店班次兜底匹配：先按快照员工名收敛候选，再按时间覆盖 / 最近已开始匹配。 */
export function pickBestRecordShift(
  shifts: RecordShiftSnapshot[],
  referenceDate: Date,
  record: HandoverRecordShiftRow,
): RecordShiftSnapshot | null {
  if (shifts.length === 0) {
    return null;
  }

  const snapshotEmployeeName =
    toDisplayName(record.fromEmployeeNameSnapshot) ??
    toDisplayName(record.fromEmployee?.name);
  const nameScopedShifts = snapshotEmployeeName
    ? shifts.filter(
        (shift) => toDisplayName(shift.employeeName) === snapshotEmployeeName,
      )
    : shifts;
  const candidateShifts =
    nameScopedShifts.length > 0 ? nameScopedShifts : shifts;

  const dated = candidateShifts.map((s) => ({
    ...s,
    date: s.date ?? referenceDate,
  }));

  return (
    findMatchingShift(dated, referenceDate, record.shiftTypeSnapshot) ??
    findLatestStartedShift(dated, referenceDate, record.shiftTypeSnapshot) ??
    dated[0] ??
    null
  );
}

/** 按快照班次类型与时间构建统计区间，并延伸到本次交班基准时刻。 */
export function buildRecordShiftRange(
  baseDate: Date,
  shiftRecord: RecordShiftSnapshot | null,
  extendToReference?: Date,
): ShiftDateRange {
  const fallbackShiftType = shiftRecord?.shiftType ?? EmployeeShiftType.morning;
  const fallbackTime = SHIFT_TIME_FALLBACKS[fallbackShiftType];

  return extendShiftRangeToReference(
    buildShiftDateRange(
      shiftRecord?.startTime ?? fallbackTime.startTime,
      shiftRecord?.endTime ?? fallbackTime.endTime,
      baseDate,
    ),
    extendToReference ?? baseDate,
  );
}

/** 过滤落在兜底时间窗口内的班次（date 缺失的候选不参与匹配）。 */
export function filterShiftsInDayRange(
  shifts: readonly RecordShiftSnapshot[],
  dayRange: ShiftFallbackDayRange,
): RecordShiftSnapshot[] {
  return shifts.filter(
    (shift) =>
      shift.date !== undefined &&
      shift.date >= dayRange.gte &&
      shift.date <= dayRange.lte,
  );
}

/** 将统计区间起点收窄到区间内最近一次已完成交班的时刻。 */
export function narrowShiftRangeStart(
  context: RecordViewContext,
  handoverInstants: readonly Date[],
): RecordViewContext {
  const startAt = context.shiftRange.startAt.getTime();
  const referenceAt = context.referenceDate.getTime();
  if (startAt >= referenceAt) {
    return context;
  }

  const previous = handoverInstants.find((instant) => {
    const time = instant.getTime();
    return time > startAt && time < referenceAt;
  });
  if (!previous) {
    return context;
  }

  return {
    ...context,
    shiftRange: { ...context.shiftRange, startAt: previous },
  };
}
