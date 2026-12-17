import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { PlatformMembershipAccessModule } from '../member/platform-membership/platform-membership-access.module';
import { StoreBusinessCapabilityModule } from '../stores/store-business-capability.module';
import { AuthAccountLookupService } from './auth-account-lookup.service';
import { AuthProfitAccountLookupService } from './auth-profit-account-lookup.service';
import { AuthBanGuardService } from './auth-ban-guard.service';
import { AuthMembershipLoginGuardService } from './auth-membership-login-guard.service';
import { AuthMembershipResolverService } from './auth-membership-resolver.service';
import { AuthMembershipQueryService } from './auth-membership-query.service';
import { AuthLegacyOwnerRepairService } from './auth-legacy-owner-repair.service';
import { AuthStaffActivationService } from './auth-staff-activation.service';
import { AuthUserCacheService } from './auth-user-cache.service';
import { AuthLastActiveService } from './auth-last-active.service';
import { AuthValidateContextService } from './auth-validate-context.service';
import { AuthAccountService } from './auth-account.service';
import { AuthAuthenticationService } from './auth-authentication.service';
import { AuthCapabilityService } from './auth-capability.service';
import { AuthCodeLoginService } from './auth-code-login.service';
import { AuthCodeService } from './auth-code.service';
import { AuthCodeVerifyService } from './auth-code-verify.service';
import { AuthSmsModeService } from './auth-sms-mode.service';
import { CaptchaTokenService } from './captcha-token.service';
import { AuthController } from './auth.controller';
import { SmsModeController } from './sms-mode.controller';
import { AuthLoginFailGuardService } from './auth-login-fail-guard.service';
import { AuthPasswordService } from './auth-password.service';
import { AuthPasswordOpsService } from './auth-password-ops.service';
import { AuthProfileService } from './auth-profile.service';
import { AuthPromoRecordService } from './auth-promo-record.service';
import { AuthWechatLoginService } from './auth-wechat-login.service';
import { AuthProductAuthService } from '../../shared/auth/auth-product-auth.service';
import { AuthService } from './auth.service';
import { AuthRefreshTokenService } from './auth-refresh-token.service';
import { AuthSessionService } from './auth-session.service';
import { AuthSmsService } from './auth-sms.service';
import { AuthRegisterStoreService } from './auth-register-store.service';
import { AuthRsaService } from './auth-rsa.service';
import { StoreInviteCodeService } from '../stores/store-invite-code.service';
import {
  ClubJwtAuthGuard,
  JwtAuthGuard,
  PulseJwtAuthGuard,
} from './guards/jwt-auth.guard';
import { JwtStrategy } from './strategies/jwt.strategy';

@Module({
  imports: [
    PassportModule,
    PlatformMembershipAccessModule,
    StoreBusinessCapabilityModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('jwt.secret'),
        signOptions: {
          expiresIn: (config.get<string>('jwt.expiresIn') ?? '7d') as
            | `${number}${'s' | 'm' | 'h' | 'd' | 'w' | 'y'}`
            | number,
        },
      }),
    }),
  ],
  controllers: [AuthController, SmsModeController],
  providers: [
    AuthService,
    AuthAccountService,
    AuthAccountLookupService,
    AuthProfitAccountLookupService,
    AuthBanGuardService,
    AuthMembershipLoginGuardService,
    AuthMembershipResolverService,
    AuthMembershipQueryService,
    AuthLegacyOwnerRepairService,
    AuthStaffActivationService,
    AuthUserCacheService,
    AuthLastActiveService,
    AuthValidateContextService,
    AuthAuthenticationService,
    AuthCapabilityService,
    AuthCodeLoginService,
    AuthCodeService,
    AuthCodeVerifyService,
    CaptchaTokenService,
    AuthLoginFailGuardService,
    AuthPasswordService,
    AuthPasswordOpsService,
    AuthProductAuthService,
    AuthProfileService,
    AuthPromoRecordService,
    AuthRefreshTokenService,
    AuthSessionService,
    AuthSmsModeService,
    AuthSmsService,
    AuthWechatLoginService,
    AuthRegisterStoreService,
    AuthRsaService,
    StoreInviteCodeService,
    JwtStrategy,
    JwtAuthGuard,
    ClubJwtAuthGuard,
    PulseJwtAuthGuard,
  ],
  exports: [
    AuthService,
    AuthProductAuthService,
    AuthAccountLookupService,
    AuthCodeService,
    AuthCodeVerifyService,
    CaptchaTokenService,
    AuthSessionService,
    AuthBanGuardService,
    AuthUserCacheService,
    AuthLegacyOwnerRepairService,
    AuthMembershipResolverService,
    AuthStaffActivationService,
    JwtAuthGuard,
    ClubJwtAuthGuard,
    PulseJwtAuthGuard,
    JwtModule,
    AuthRsaService,
  ],
})
export class AuthModule {}
