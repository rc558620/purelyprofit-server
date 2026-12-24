import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { RedisModule } from '../../../redis/redis.module';
import { ClubScanOrderingModule } from '../../../purely-club/scan-ordering/club-scan-ordering.module';
import { SpaceSessionLivePreviewPublisherService } from './space-session-live-preview-publisher.service';

/**
 * 空间会话实时预览推送能力装配。
 *
 * 独立成模块，供商家端空间模块与 C 端自助下单模块共同复用同一发布器，
 * 避免两个业务模块互相 import 形成环。
 */
@Module({
  imports: [PrismaModule, RedisModule, ClubScanOrderingModule],
  providers: [SpaceSessionLivePreviewPublisherService],
  exports: [SpaceSessionLivePreviewPublisherService],
})
export class SpaceSessionLivePreviewModule {}
