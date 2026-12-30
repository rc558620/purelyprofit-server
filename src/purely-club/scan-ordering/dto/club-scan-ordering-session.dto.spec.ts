import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateClubScanSessionDto } from './club-scan-ordering.dto';

/** 建会话入参契约：qrToken 必填直传（scanToken 两步链路与公开 /scan/resolve 已下线） */
describe('CreateClubScanSessionDto 校验', () => {
  const validate = (payload: Record<string, unknown>): string[] =>
    validateSync(plainToInstance(CreateClubScanSessionDto, payload)).map(
      (err) => Object.keys(err.constraints ?? {}).join(','),
    );

  it('传 qrToken（可附带 guestCount）校验通过', () => {
    expect(validate({ qrToken: 'qr-token-1', guestCount: 2 })).toEqual([]);
    expect(validate({ qrToken: 'qr-token-1' })).toEqual([]);
  });

  it('不传 qrToken 或仅传已下线的 scanToken 时校验失败', () => {
    expect(validate({})).not.toEqual([]);
    expect(validate({ scanToken: 'scan-token-1' })).not.toEqual([]);
  });

  it('qrToken 为空串或超长（>1024）时校验失败', () => {
    expect(validate({ qrToken: '' })).not.toEqual([]);
    expect(validate({ qrToken: 'a'.repeat(1025) })).not.toEqual([]);
  });
});
