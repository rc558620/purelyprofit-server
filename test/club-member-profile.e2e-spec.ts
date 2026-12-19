import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AuthBanGuardService } from '../src/purely-profit/auth/auth-ban-guard.service';
import { AuthLastActiveService } from '../src/purely-profit/auth/auth-last-active.service';
import { AuthMembershipResolverService } from '../src/purely-profit/auth/auth-membership-resolver.service';
import { AuthSessionService } from '../src/purely-profit/auth/auth-session.service';
import { AuthValidateContextService } from '../src/purely-profit/auth/auth-validate-context.service';
import { ClubJwtAuthGuard } from '../src/purely-profit/auth/guards/jwt-auth.guard';
import {
  type AuthenticatedUser,
  JwtStrategy,
} from '../src/purely-profit/auth/strategies/jwt.strategy';
import { ClubMemberController } from '../src/purely-club/member/club-member.controller';
import { ClubMemberService } from '../src/purely-club/member/club-member.service';
import { ClubCurrentStoreContextService } from '../src/purely-club/stores/club-current-store-context.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

const TEST_JWT_SECRET = 'club-member-test-secret';
const jwtService = new JwtService({ secret: TEST_JWT_SECRET });

describe('Club member profile routes (e2e)', () => {
  let app: INestApplication<App>;

  const prismaService = {
    user: {
      findUnique: jest.fn(),
    },
  };

  const authBanGuardService = {
    ensureUserNotBanned: jest.fn(),
  };
  const authMembershipResolverService = {
    resolveAuthenticatedMembership: jest.fn(),
  };

  const authSessionService = {
    getTokenVersion: jest.fn(),
    isSessionActive: jest.fn().mockResolvedValue(true),
  };

  // JwtStrategy 鉴权时会读用户缓存（getJson），未命中再回库并回填（setJson）。
  // 这里保持缓存未命中，让用例走真实的「查库 → 回填」路径。
  const redisService = {
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue('OK'),
  };

  const authValidateContextService = {
    load: jest.fn(
      async (payload: { sub: number; sid?: string }): Promise<unknown> => {
        await authBanGuardService.ensureUserNotBanned(payload.sub);
        const user = await prismaService.user.findUnique({
          where: { id: payload.sub },
        });
        return {
          user,
          currentTokenVersion: await authSessionService.getTokenVersion(
            payload.sub,
          ),
          sessionActive: payload.sid
            ? await authSessionService.isSessionActive(payload.sub, payload.sid)
            : true,
        };
      },
    ),
  };

  const clubMemberService = {
    getProfile: jest.fn(),
    updateAvatar: jest.fn(),
    updateNickname: jest.fn(),
  };

  const clubCurrentStoreContextService = {
    resolveCurrentContext: jest.fn(),
  };

  const clubUserRecord = {
    id: 201,
    email: 'club_phone_13800138000@purelyprofit.local',
    name: '俱乐部用户',
    createdAt: new Date('2026-05-12T00:00:00.000Z'),
    updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    lastActiveAt: null,
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [ClubMemberController],
      providers: [
        JwtStrategy,
        ClubJwtAuthGuard,
        {
          provide: ClubMemberService,
          useValue: clubMemberService,
        },
        {
          provide: PrismaService,
          useValue: prismaService,
        },
        {
          provide: RedisService,
          useValue: redisService,
        },
        {
          provide: ClubCurrentStoreContextService,
          useValue: clubCurrentStoreContextService,
        },
        {
          provide: AuthBanGuardService,
          useValue: authBanGuardService,
        },
        {
          provide: AuthMembershipResolverService,
          useValue: authMembershipResolverService,
        },
        {
          provide: AuthSessionService,
          useValue: authSessionService,
        },
        {
          provide: AuthValidateContextService,
          useValue: authValidateContextService,
        },
        {
          provide: AuthLastActiveService,
          useValue: { touch: jest.fn() },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'jwt.secret') {
                return TEST_JWT_SECRET;
              }
              if (key === 'pulse.devAccountEmails') {
                return [];
              }
              return undefined;
            }),
          },
        },
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    authBanGuardService.ensureUserNotBanned.mockResolvedValue(undefined);
    authMembershipResolverService.resolveAuthenticatedMembership.mockResolvedValue(
      null,
    );
    authSessionService.getTokenVersion.mockResolvedValue(0);
    prismaService.user.findUnique.mockResolvedValue(clubUserRecord);
    clubCurrentStoreContextService.resolveCurrentContext.mockResolvedValue({
      user: {
        id: 201,
        email: 'club_phone_13800138000@purelyprofit.local',
        phone: '13800138000',
        name: '俱乐部用户',
        createdAt: new Date('2026-05-12T00:00:00.000Z'),
        updatedAt: new Date('2026-05-13T00:00:00.000Z'),
        lastActiveAt: null,
        accountScope: 'purely_club',
        currentMembership: null,
      },
      store: {
        id: 11,
        name: '望京旗舰店',
        address: '北京市朝阳区望京 SOHO T3 B1',
        createdAt: new Date('2026-05-12T00:00:00.000Z'),
        updatedAt: new Date('2026-05-13T00:00:00.000Z'),
      },
    });
    clubMemberService.getProfile.mockResolvedValue({
      id: '201',
      phone: '13800138000',
      nickname: '俱乐部用户',
      avatar: 'https://cdn.example.com/avatar.png',
    });
    clubMemberService.updateAvatar.mockResolvedValue({
      id: '201',
      phone: '13800138000',
      nickname: '俱乐部用户',
      avatar: 'https://cdn.example.com/avatar-new.png',
    });
    clubMemberService.updateNickname.mockResolvedValue({
      id: '201',
      phone: '13800138000',
      nickname: '新昵称',
      avatar: 'https://cdn.example.com/avatar.png',
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /api/club/member/profile 未登录时返回 401', async () => {
    await request(app.getHttpServer())
      .get('/api/club/member/profile')
      .expect(401);
  });

  it('GET /api/club/member/profile 返回当前 purely-club 用户资料', async () => {
    await request(app.getHttpServer())
      .get('/api/club/member/profile')
      .set('Authorization', `Bearer ${createToken()}`)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toEqual({
          id: '201',
          phone: '13800138000',
          nickname: '俱乐部用户',
          avatar: 'https://cdn.example.com/avatar.png',
        });
      });

    expect(clubMemberService.getProfile).toHaveBeenCalledWith(
      expect.objectContaining<Partial<AuthenticatedUser>>({
        id: 201,
        phone: '13800138000',
        accountScope: 'purely_club',
      }),
    );
  });

  it('PATCH /api/club/member/profile/avatar 返回更新后的头像资料', async () => {
    await request(app.getHttpServer())
      .patch('/api/club/member/profile/avatar')
      .set('Authorization', `Bearer ${createToken()}`)
      .send({ avatar: 'https://cdn.example.com/avatar-new.png' })
      .expect(200)
      .expect(({ body }) => {
        expect(body).toEqual({
          id: '201',
          phone: '13800138000',
          nickname: '俱乐部用户',
          avatar: 'https://cdn.example.com/avatar-new.png',
        });
      });

    expect(clubMemberService.updateAvatar).toHaveBeenCalledWith(
      expect.objectContaining<Partial<AuthenticatedUser>>({
        id: 201,
        accountScope: 'purely_club',
      }),
      {
        avatar: 'https://cdn.example.com/avatar-new.png',
      },
    );
  });

  it('PATCH /api/club/member/profile/nickname 会裁剪空白并返回更新后的昵称资料', async () => {
    await request(app.getHttpServer())
      .patch('/api/club/member/profile/nickname')
      .set('Authorization', `Bearer ${createToken()}`)
      .send({ nickname: '  新昵称  ' })
      .expect(200)
      .expect(({ body }) => {
        expect(body.nickname).toBe('新昵称');
      });

    expect(clubMemberService.updateNickname).toHaveBeenCalledWith(
      expect.objectContaining<Partial<AuthenticatedUser>>({
        id: 201,
        accountScope: 'purely_club',
      }),
      {
        nickname: '新昵称',
      },
    );
  });

  it('PATCH /api/club/member/profile/nickname 超长昵称时返回 400', async () => {
    await request(app.getHttpServer())
      .patch('/api/club/member/profile/nickname')
      .set('Authorization', `Bearer ${createToken()}`)
      .send({ nickname: '这是一个超过二十个字符长度限制的昵称内容示例' })
      .expect(400);

    expect(clubMemberService.updateNickname).not.toHaveBeenCalled();
  });
});

function createToken(
  accountScope: 'purely_club' | 'purely_profit' = 'purely_club',
): string {
  return jwtService.sign({
    sub: 201,
    phone: '13800138000',
    accountScope,
    sessionVersion: 0,
  });
}
