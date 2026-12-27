import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateClubScanSessionDto } from './club-scan-ordering.dto';

/** 建会话入参契约：scanToken 与 qrToken 二选一，向后兼容旧两步链路 */
describe('CreateClubScanSessionDto 校验', () => {
  const validate = (payload: Record<string, unknown>): string[] =>
    validateSync(plainToInstance(CreateClubScanSessionDto, payload)).map(
      (err) => Object.keys(err.constraints ?? {}).join(','),
    );

  it('仅传 scanToken（旧链路）校验通过', () => {
    expect(validate({ scanToken: 'scan-token-1', guestCount: 2 })).toEqual([]);
  });

  it('仅传 qrToken（一步直传）校验通过', () => {
    expect(validate({ qrToken: 'qr-token-1', guestCount: 2 })).toEqual([]);
  });

  it('两者都不传时校验失败', () => {
    expect(validate({})).not.toEqual([]);
  });

  it('qrToken 超长（>1024）时校验失败', () => {
    expect(validate({ qrToken: 'a'.repeat(1025) })).not.toEqual([]);
  });
});
