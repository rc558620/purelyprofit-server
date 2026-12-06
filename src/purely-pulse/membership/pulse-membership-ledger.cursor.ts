import { ConflictException } from '@nestjs/common';
import type { GetPulseMembershipLedgerQueryDto } from './dto/pulse-membership-ledger.query.dto';
import { PULSE_DEV_LEDGER_DEFAULT_LIMIT } from './dto/pulse-membership-ledger.query.dto';

export interface LedgerCursor {
  createdAt: Date;
  id: number;
}

export interface LedgerPagination {
  cursor?: LedgerCursor;
  limit: number;
}

/** `(createdAt, id)` 倒序游标：解析失败直接 409，避免静默回落到第一页。 */
export function resolveLedgerPagination(
  query: GetPulseMembershipLedgerQueryDto | undefined,
): LedgerPagination {
  const limit = query?.limit ?? PULSE_DEV_LEDGER_DEFAULT_LIMIT;
  if (!query?.cursor) {
    return { limit };
  }

  const matched = /^(\d+)_(\d+)$/.exec(query.cursor);
  if (!matched) {
    throw new ConflictException('cursor 格式不合法');
  }

  const createdAtMs = Number(matched[1]);
  const id = Number(matched[2]);
  if (
    !Number.isSafeInteger(createdAtMs) ||
    !Number.isSafeInteger(id) ||
    createdAtMs <= 0 ||
    id <= 0
  ) {
    throw new ConflictException('cursor 格式不合法');
  }

  return { cursor: { createdAt: new Date(createdAtMs), id }, limit };
}

export function encodeLedgerCursor(
  row: Pick<LedgerCursor, 'createdAt' | 'id'> | null,
): string | null {
  return row ? `${row.createdAt.getTime()}_${row.id}` : null;
}
