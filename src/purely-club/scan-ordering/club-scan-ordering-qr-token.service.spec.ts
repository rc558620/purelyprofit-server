import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubScanOrderingQrTokenService } from './club-scan-ordering-qr-token.service';

/**
 * 桌码权威校验测试（resolveVerifiedTableContext）。
 *
 * 覆盖核心业态与桌台保护场景：
 * 1. 餐饮门店 + 有效二维码 → 返回桌台与门店上下文（不写 Redis、不签发凭据）
 * 2. 非餐饮门店 → 拒绝
 * 3. 门店不存在 / 桌台禁用 / 清台中 / 桌码无效 → 拒绝
 */
describe('ClubScanOrderingQrTokenService - resolveVerifiedTableContext', () => {
  let service: ClubScanOrderingQrTokenService;

  const prismaService = {
    scanOrderingTableQrCode: {
      findFirst: jest.fn(),
    },
    store: {
      findUnique: jest.fn(),
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubScanOrderingQrTokenService,
        { provide: PrismaService, useValue: prismaService },
      ],
    }).compile();
    service = module.get<ClubScanOrderingQrTokenService>(
      ClubScanOrderingQrTokenService,
    );
  });

  const buildQrCodeResult = (overrides: Record<string, unknown> = {}) => ({
    storeId: 100,
    tableId: 1,
    table: {
      tableCode: 'T001',
      name: '1号桌',
      capacity: 4,
      status: 'empty',
      area: { name: '大厅' },
    },
    ...overrides,
  });

  it('餐饮门店 + 有效二维码 → 返回完整上下文（含 memberCareEnabled），不依赖 Redis', async () => {
    prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue(
      buildQrCodeResult(),
    );
    prismaService.store.findUnique.mockResolvedValue({
      businessMode: 'catering',
      memberCareEnabled: true,
    });

    const result = await service.resolveVerifiedTableContext('valid-qr-token');

    expect(result).toMatchObject({
      storeId: 100,
      tableId: 1,
      store: { id: 100, businessMode: 'catering', memberCareEnabled: true },
      table: { id: 1, tableCode: 'T001', area: { name: '大厅' } },
    });
  });

  it('非餐饮门店（general）的历史桌码 → 抛 NotFoundException 拒绝', async () => {
    prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue(
      buildQrCodeResult(),
    );
    prismaService.store.findUnique.mockResolvedValue({
      businessMode: 'general',
      memberCareEnabled: false,
    });

    await expect(
      service.resolveVerifiedTableContext('valid-old-qr-token'),
    ).rejects.toThrow(NotFoundException);
  });

  it('门店不存在 → 抛 NotFoundException 拒绝', async () => {
    prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue(
      buildQrCodeResult({ storeId: 9999 }),
    );
    prismaService.store.findUnique.mockResolvedValue(null);

    await expect(
      service.resolveVerifiedTableContext('valid-qr-token'),
    ).rejects.toThrow(NotFoundException);
  });

  it('桌台禁用或清台中 → 抛 ConflictException 拒绝', async () => {
    prismaService.store.findUnique.mockResolvedValue({
      businessMode: 'catering',
      memberCareEnabled: false,
    });
    for (const status of ['disabled', 'clearing']) {
      prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue(
        buildQrCodeResult({
          table: {
            tableCode: 'T001',
            name: '1号桌',
            capacity: 4,
            status,
            area: { name: '大厅' },
          },
        }),
      );

      await expect(
        service.resolveVerifiedTableContext('valid-qr-token'),
      ).rejects.toThrow(ConflictException);
    }
  });

  it('桌码不存在 / 失效 / 已过期（查询未命中）→ 抛 NotFoundException，不查门店', async () => {
    prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue(null);

    await expect(
      service.resolveVerifiedTableContext('invalid-qr-token'),
    ).rejects.toThrow(NotFoundException);
    expect(prismaService.store.findUnique).not.toHaveBeenCalled();
  });

  it('支持直接传入完整 /t/{token} URL（服务端兜底提取路径末段查 hash）', async () => {
    const token = 'NuSUjOX2ZBWZrLNx4C-nU-lCVKTAsL3xzLJNOkLlZvM';
    prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue(
      buildQrCodeResult(),
    );
    prismaService.store.findUnique.mockResolvedValue({
      businessMode: 'catering',
      memberCareEnabled: false,
    });

    await service.resolveVerifiedTableContext(
      `https://scan.chunlibao.cn/t/${token}`,
    );

    expect(
      prismaService.scanOrderingTableQrCode.findFirst,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tokenHash: expect.not.stringContaining('/'),
        }),
      }),
    );
  });
});
