import { Module } from '@nestjs/common';
import { InviteRushActivityController } from './invite-rush-activity.controller';
import { InviteRushActivityService } from './invite-rush-activity.service';

@Module({
  controllers: [InviteRushActivityController],
  providers: [InviteRushActivityService],
  exports: [InviteRushActivityService],
})
export class InviteRushActivityModule {}
