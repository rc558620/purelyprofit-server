import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import { AlertModule } from '../../../shared/alert/alert.module';
import { AuditLogModule } from '../../../shared/audit-log.module';
import { RefundNotifyModule } from '../../../shared/refund-notify/refund-notify.module';
import { SelfOrderingManageModule } from './self-ordering-manage.module';
import { ProfitSelfOrderingManageController } from './self-ordering-manage.controller';
import { ProfitSelfOrderingManageService } from './self-ordering-manage.service';

describe('SelfOrderingManageModule 依赖装配', () => {
  it('模块可完整解析 Controller / Service / Guard 依赖（不连接真实 DB/Redis）', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              jwt: { secret: 'test-only-jwt-secret-0123456789abcdef' },
            }),
          ],
        }),
        AlertModule,
        AuditLogModule,
        RefundNotifyModule,
        SelfOrderingManageModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue({})
      .overrideProvider(RedisService)
      .useValue({})
      .compile();

    expect(moduleRef.get(ProfitSelfOrderingManageController)).toBeDefined();
    expect(moduleRef.get(ProfitSelfOrderingManageService)).toBeDefined();
    await moduleRef.close();
  }, 30_000);
});
