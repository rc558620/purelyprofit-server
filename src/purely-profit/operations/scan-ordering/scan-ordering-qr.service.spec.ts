import {
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { getHealthChecks, resetHealthChecks } from '../../../observability';
import { isProductionEnvironment } from '../../../shared/qr-public-url.utils';
import { ScanOrderingQrService } from './scan-ordering-qr.service';
import { ScanOrderingQrStore } from './scan-ordering-qr.store';
import { ScanOrderingQrTokenService } from './scan-ordering-qr-token.service';

// 用 mock 切换生产环境判定，避免在测试中改写环境变量（业务代码不得直接读取环境变量）。
jest.mock('../../../shared/qr-public-url.utils', () => {
  const actual = jest.requireActual<
    typeof import('../../../shared/qr-public-url.utils')
  >('../../../shared/qr-public-url.utils');
  const isProduction = jest.fn(() => false);
  return {
    ...actual,
    isProductionEnvironment: isProduction,
    resolveAllowPrivateNetwork: (override?: boolean): boolean =>
      override ?? !isProduction(),
  };
});

/**
 * 桌码二维码「长期有效性」保护测试。
 *
 * 覆盖三类会让已印刷物料不可逆失效的风险：
 * 1. 载荷为空仍出图（打印出来扫不出来，商家端却显示成功）；
 * 2. 密钥轮换后历史桌码解不开（重新下载 / 批量导出集体 500）；
 * 3. 域名配置错误被静默回退（运维以为生效了，实际出的是历史格式）。
 */
describe('ScanOrderingQrService - 已印刷物料保护', () => {
  const JWT_SECRET = 'test-jwt-secret';
  const TABLE_TOKEN = 'NuSUjOX2ZBWZrLNx4C-nU-lCVKTAsL3xzLJNOkLlZvM';

  const prismaService = {
    scanOrderingTable: { findFirst: jest.fn() },
    scanOrderingTableQrCode: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const redisService = { get: jest.fn(), set: jest.fn(), del: jest.fn() };
  const commerceAccessService = { resolveSingleStoreId: jest.fn() };

  /** 与服务端 encryptToken 一致的加密（iv.authTag.ciphertext） */
  const encrypt = (token: string, key: Buffer): string => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(token, 'utf8'),
      cipher.final(),
    ]);
    return [iv, cipher.getAuthTag(), ciphertext]
      .map((part) => part.toString('base64url'))
      .join('.');
  };

  const buildService = async (
    config: Record<string, string | undefined>,
  ): Promise<ScanOrderingQrService> => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ScanOrderingQrService,
        ScanOrderingQrStore,
        ScanOrderingQrTokenService,
        { provide: PrismaService, useValue: prismaService },
        { provide: RedisService, useValue: redisService },
        { provide: CommerceAccessService, useValue: commerceAccessService },
        {
          provide: ConfigService,
          useValue: { get: (key: string) => config[key] },
        },
      ],
    }).compile();
    return module.get<ScanOrderingQrService>(ScanOrderingQrService);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(isProductionEnvironment).mockReturnValue(false);
    resetHealthChecks();
    commerceAccessService.resolveSingleStoreId.mockResolvedValue(1);
    prismaService.scanOrderingTable.findFirst.mockResolvedValue({ id: 1 });
    // 启动自检默认「库里没有历史密文」，避免污染各用例的日志断言
    prismaService.scanOrderingTableQrCode.findMany.mockResolvedValue([]);
  });

  describe('载荷为空时拒绝出图', () => {
    it('解密出的 token 形态非法时抛错，不生成二维码图片', async () => {
      const key = createHash('sha256')
        .update(`scan-ordering-qr-token:${JWT_SECRET}`)
        .digest();
      prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue({
        id: 10,
        version: 1,
        // 非法 token：buildScanOrderingTableQrPayload 会返回空串
        tokenHash: createHash('sha256').update('short').digest('hex'),
        tokenCiphertext: encrypt('short', key),
      });

      const service = await buildService({ 'jwt.secret': JWT_SECRET });

      await expect(service.getCurrentQrCode({} as never, 1)).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });

  describe('生产环境禁止静默回退裸 token 桌码', () => {
    it('生产缺省域名时重新下载与建码均抛 503，且建码在写库前拦截不作废旧码', async () => {
      jest.mocked(isProductionEnvironment).mockReturnValue(true);
      const key = createHash('sha256')
        .update(`scan-ordering-qr-token:${JWT_SECRET}`)
        .digest();
      prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue({
        id: 10,
        tableId: 1,
        version: 1,
        tokenHash: createHash('sha256').update(TABLE_TOKEN).digest('hex'),
        tokenCiphertext: encrypt(TABLE_TOKEN, key),
      });
      const service = await buildService({
        'jwt.secret': JWT_SECRET,
        'club.scanQrBaseUrl': undefined,
      });
      await expect(service.getCurrentQrCode({} as never, 1)).rejects.toThrow(
        ServiceUnavailableException,
      );

      const freshService = await buildService({
        'jwt.secret': JWT_SECRET,
        'club.scanQrBaseUrl': 'scan.purelyprofit.com', // 无协议非法域名，同样拦截
      });
      await expect(freshService.createInitialQrCode(1, 1)).rejects.toThrow(
        ServiceUnavailableException,
      );
      expect(prismaService.$transaction).not.toHaveBeenCalled();
    });

    it('非生产环境未配置域名时仍回退裸 token，保证本机联调可用', async () => {
      const key = createHash('sha256')
        .update(`scan-ordering-qr-token:${JWT_SECRET}`)
        .digest();
      prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue({
        id: 10,
        tableId: 1,
        version: 1,
        tokenHash: createHash('sha256').update(TABLE_TOKEN).digest('hex'),
        tokenCiphertext: encrypt(TABLE_TOKEN, key),
      });
      const service = await buildService({
        'jwt.secret': JWT_SECRET,
        'club.scanQrBaseUrl': undefined,
      });

      await expect(
        service.getCurrentQrCode({} as never, 1),
      ).resolves.toMatchObject({
        id: 10,
        token: TABLE_TOKEN,
        qrCodeImageUrl: expect.stringContaining('data:image/png'),
      });
    });
  });

  describe('密钥轮换后历史桌码仍可解密', () => {
    it('上一代密钥（_PREVIOUS）能解开轮换前生成的密文', async () => {
      const previousKey = randomBytes(32);
      const currentKey = randomBytes(32);
      prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue({
        id: 10,
        version: 1,
        tokenHash: createHash('sha256').update(TABLE_TOKEN).digest('hex'),
        tokenCiphertext: encrypt(TABLE_TOKEN, previousKey),
      });

      const service = await buildService({
        'scanOrdering.qrTokenEncryptionKey': currentKey.toString('base64'),
        'scanOrdering.qrTokenEncryptionKeyPrevious':
          previousKey.toString('base64'),
      });

      const result = await service.getCurrentQrCode({} as never, 1);

      expect(result.token).toBe(TABLE_TOKEN);
    });

    it('全部候选密钥都解不开时给出可操作提示，排查细节只落日志', async () => {
      prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue({
        id: 10,
        version: 1,
        tokenHash: createHash('sha256').update(TABLE_TOKEN).digest('hex'),
        tokenCiphertext: encrypt(TABLE_TOKEN, randomBytes(32)),
      });

      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const service = await buildService({
        'scanOrdering.qrTokenEncryptionKey': randomBytes(32).toString('base64'),
      });

      let caught: unknown;
      try {
        await service.getCurrentQrCode({} as never, 1);
      } catch (error) {
        caught = error;
      }

      // 对外提示必须可操作，且不能暴露服务端环境变量名
      expect(caught).toBeInstanceOf(InternalServerErrorException);
      const response = (
        caught as InternalServerErrorException
      ).getResponse() as { message: string; code: string };
      expect(response.code).toBe('SCAN_QR_TOKEN_UNRECOVERABLE');
      expect(response.message).toContain('轮换二维码');
      expect(response.message).not.toContain(
        'SCAN_ORDERING_QR_TOKEN_ENCRYPTION_KEY',
      );

      // 排查线索（桌台 / 桌码 id + 应检查的配置）必须留在日志里
      expect(logger).toHaveBeenCalledWith(expect.stringContaining('tableId=1'));
      expect(logger).toHaveBeenCalledWith(
        expect.stringContaining('SCAN_ORDERING_QR_TOKEN_ENCRYPTION_KEY'),
      );
      logger.mockRestore();
    });

    it('密文与 tokenHash 错位时拒绝出图（图能扫但会解析到别的桌码）', async () => {
      const currentKey = randomBytes(32);
      prismaService.scanOrderingTableQrCode.findFirst.mockResolvedValue({
        id: 10,
        version: 1,
        tokenHash: createHash('sha256')
          .update('another-table-token')
          .digest('hex'),
        tokenCiphertext: encrypt(TABLE_TOKEN, currentKey),
      });

      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const service = await buildService({
        'scanOrdering.qrTokenEncryptionKey': currentKey.toString('base64'),
      });

      let caught: unknown;
      try {
        await service.getCurrentQrCode({} as never, 1);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(InternalServerErrorException);
      const response = (
        caught as InternalServerErrorException
      ).getResponse() as { message: string; code: string };
      expect(response.code).toBe('SCAN_QR_TOKEN_HASH_MISMATCH');
      expect(response.message).toContain('轮换二维码');
      expect(logger).toHaveBeenCalledWith(
        expect.stringContaining('密文与摘要错位'),
      );
      logger.mockRestore();
    });
  });

  describe('onModuleInit 配置告警', () => {
    it('域名非法被静默回退时记 error', async () => {
      jest.mocked(isProductionEnvironment).mockReturnValue(true);
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      const service = await buildService({
        'club.scanQrBaseUrl': 'http://localhost:3000',
        'scanOrdering.qrTokenEncryptionKey': randomBytes(32).toString('base64'),
      });
      await service.onModuleInit();

      expect(logger).toHaveBeenCalledWith(
        expect.stringContaining('SCAN_QR_BASE_URL'),
      );
      logger.mockRestore();
    });

    it('生产环境未显式配置加密密钥时记 error', async () => {
      jest.mocked(isProductionEnvironment).mockReturnValue(true);
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      const service = await buildService({
        'club.scanQrBaseUrl': 'https://scan.purelyprofit.com',
        'jwt.secret': JWT_SECRET,
      });
      await service.onModuleInit();

      expect(logger).toHaveBeenCalledWith(
        expect.stringContaining('SCAN_ORDERING_QR_TOKEN_ENCRYPTION_KEY'),
      );
      logger.mockRestore();
    });
  });

  describe('onModuleInit 密文自检（密钥轮换事故提前暴露）', () => {
    const currentKey = randomBytes(32);
    const hashOf = (token: string): string =>
      createHash('sha256').update(token).digest('hex');

    it('历史桌码解不开时记 error，并登记健康检查 error', async () => {
      prismaService.scanOrderingTableQrCode.findMany.mockResolvedValue([
        {
          id: 1,
          tableId: 41,
          tokenHash: hashOf(TABLE_TOKEN),
          tokenCiphertext: encrypt(TABLE_TOKEN, randomBytes(32)),
        },
        {
          id: 2,
          tableId: 42,
          tokenHash: hashOf(TABLE_TOKEN),
          tokenCiphertext: encrypt(TABLE_TOKEN, currentKey),
        },
      ]);
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      const service = await buildService({
        'club.scanQrBaseUrl': 'https://scan.purelyprofit.com',
        'scanOrdering.qrTokenEncryptionKey': currentKey.toString('base64'),
      });
      await service.onModuleInit();

      expect(logger).toHaveBeenCalledWith(
        expect.stringContaining('桌码密钥自检失败'),
      );
      expect(logger).toHaveBeenCalledWith(
        expect.stringContaining('tableId: 41'),
      );
      // 只审计当前有效桌码：已作废的历史版本按设计留在旧密钥下，不应永远报警
      expect(
        prismaService.scanOrderingTableQrCode.findMany,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tokenCiphertext: { not: null }, status: 'active' },
        }),
      );
      expect(getHealthChecks()).toContainEqual(
        expect.objectContaining({
          name: 'scan-ordering-qr-encryption-key',
          status: 'error',
          details: expect.stringContaining('undecryptable=1'),
        }),
      );
      logger.mockRestore();
    });

    it('密文与摘要错位时登记 error（能出图但会扫错桌）', async () => {
      prismaService.scanOrderingTableQrCode.findMany.mockResolvedValue([
        {
          id: 2,
          tableId: 42,
          tokenHash: hashOf('another-table-token'),
          tokenCiphertext: encrypt(TABLE_TOKEN, currentKey),
        },
      ]);
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      const service = await buildService({
        'club.scanQrBaseUrl': 'https://scan.purelyprofit.com',
        'scanOrdering.qrTokenEncryptionKey': currentKey.toString('base64'),
      });
      await service.onModuleInit();

      expect(getHealthChecks()).toContainEqual(
        expect.objectContaining({
          name: 'scan-ordering-qr-encryption-key',
          status: 'error',
          details: expect.stringContaining('hashMismatch=1'),
        }),
      );
      logger.mockRestore();
    });

    it('全部桌码可解密时登记 ok', async () => {
      prismaService.scanOrderingTableQrCode.findMany.mockResolvedValue([
        {
          id: 2,
          tableId: 42,
          tokenHash: hashOf(TABLE_TOKEN),
          tokenCiphertext: encrypt(TABLE_TOKEN, currentKey),
        },
      ]);
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      const service = await buildService({
        'club.scanQrBaseUrl': 'https://scan.purelyprofit.com',
        'scanOrdering.qrTokenEncryptionKey': currentKey.toString('base64'),
      });
      await service.onModuleInit();

      expect(logger).not.toHaveBeenCalled();
      expect(getHealthChecks()).toContainEqual(
        expect.objectContaining({
          name: 'scan-ordering-qr-encryption-key',
          status: 'ok',
        }),
      );
      logger.mockRestore();
    });

    it('周期性复检：修复后无需重启即可恢复绿色', async () => {
      const service = await buildService({
        'club.scanQrBaseUrl': 'https://scan.purelyprofit.com',
        'scanOrdering.qrTokenEncryptionKey': currentKey.toString('base64'),
      });
      jest.useFakeTimers();
      try {
        await service.onModuleInit();
        const callsAfterInit =
          prismaService.scanOrderingTableQrCode.findMany.mock.calls.length;

        await jest.advanceTimersByTimeAsync(300_000);

        expect(
          prismaService.scanOrderingTableQrCode.findMany.mock.calls.length,
        ).toBe(callsAfterInit + 1);
      } finally {
        service.onModuleDestroy();
        jest.useRealTimers();
      }
    });

    it('自检查询失败只记 warn，不阻断启动', async () => {
      prismaService.scanOrderingTableQrCode.findMany.mockRejectedValue(
        new Error('db down'),
      );
      const warnLogger = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      const service = await buildService({
        'club.scanQrBaseUrl': 'https://scan.purelyprofit.com',
        'scanOrdering.qrTokenEncryptionKey': currentKey.toString('base64'),
      });

      await expect(service.onModuleInit()).resolves.toBeUndefined();
      expect(warnLogger).toHaveBeenCalledWith(
        expect.stringContaining('db down'),
      );
      expect(getHealthChecks()).toContainEqual(
        expect.objectContaining({
          name: 'scan-ordering-qr-encryption-key',
          status: 'unknown',
        }),
      );
      warnLogger.mockRestore();
    });
  });
});
