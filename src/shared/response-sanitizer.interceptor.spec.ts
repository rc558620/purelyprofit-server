import { of } from 'rxjs';
import { ExecutionContext } from '@nestjs/common';
import { ResponseSanitizerInterceptor } from './response-sanitizer.interceptor';

describe('ResponseSanitizerInterceptor', () => {
  let interceptor: ResponseSanitizerInterceptor;
  const mockContext = {} as unknown as ExecutionContext;
  const createHandler = (data: unknown) => ({
    handle: () => of(data),
  });

  beforeEach(() => {
    interceptor = new ResponseSanitizerInterceptor();
  });

  const getResult = <T>(data: T): T => {
    let result: T | undefined;
    interceptor.intercept(mockContext, createHandler(data)).subscribe((v) => {
      result = v as T;
    });
    return result as T;
  };

  it('移除嵌套对象中的 password 字段', () => {
    const data = {
      id: 1,
      name: '张三',
      user: { id: 1, name: '张三', password: 'hashed_secret' },
    };

    const result = getResult(data);

    expect(result.user.password).toBeUndefined();
    expect(result.user.name).toBe('张三');
  });

  it('移除嵌套对象中的 secret/privateKey/apiKey 字段', () => {
    const data = {
      config: {
        name: 'test',
        secret: 'my-secret',
        privateKey: '-----BEGIN...',
        apiKey: 'ak_123',
      },
    };

    const result = getResult(data);

    expect(result.config.secret).toBeUndefined();
    expect(result.config.privateKey).toBeUndefined();
    expect(result.config.apiKey).toBeUndefined();
    expect(result.config.name).toBe('test');
  });

  it('保留顶层 access_token 和 refresh_token', () => {
    const data = {
      access_token: 'eyJhbGci...',
      refresh_token: 'rt_abc123',
      expires_in: 604800,
      userId: 1,
    };

    const result = getResult(data);

    expect(result.access_token).toBe('eyJhbGci...');
    expect(result.refresh_token).toBe('rt_abc123');
    expect(result.expires_in).toBe(604800);
    expect(result.userId).toBe(1);
  });

  it('处理数组响应', () => {
    const data = [
      { id: 1, name: '张三', password: 'secret1' },
      { id: 2, name: '李四', password: 'secret2' },
    ];

    const result = getResult(data);

    expect(result).toHaveLength(2);
    expect(result[0].password).toBeUndefined();
    expect(result[0].name).toBe('张三');
    expect(result[1].password).toBeUndefined();
    expect(result[1].name).toBe('李四');
  });

  it('处理 null 和 undefined', () => {
    expect(getResult(null)).toBeNull();
    expect(getResult(undefined)).toBeUndefined();
  });

  it('处理原始值', () => {
    expect(getResult('hello')).toBe('hello');
    expect(getResult(42)).toBe(42);
    expect(getResult(true)).toBe(true);
  });

  it('深层嵌套也能正确脱敏', () => {
    const data = {
      store: {
        owner: {
          profile: {
            password: 'deep_secret',
            name: '王五',
          },
        },
      },
    };

    const result = getResult(data);

    expect(result.store.owner.profile.password).toBeUndefined();
    expect(result.store.owner.profile.name).toBe('王五');
  });

  it('hashedPassword 字段也被移除', () => {
    const data = {
      user: { id: 1, hashedPassword: 'bcrypt_hash' },
    };

    const result = getResult(data);

    expect(result.user.hashedPassword).toBeUndefined();
    expect(result.user.id).toBe(1);
  });

  it('包含大 Buffer 的对象原样透传且不遍历字节、不修改 Buffer', () => {
    const payload = Buffer.alloc(4096, 65);
    const data = { name: '报表附件元信息', payload };

    const result = getResult(data);

    expect(result).toBe(data);
    expect(result.payload).toBe(payload);
    expect(payload.length).toBe(4096);
    expect(payload[0]).toBe(65);
  });

  it('含循环引用的干净对象不爆栈并原样返回同一引用', () => {
    const data: { name: string; self?: unknown } = { name: 'clean' };
    data.self = data;

    expect(getResult(data)).toBe(data);
  });

  it('含循环引用且嵌套敏感字段的对象正确移除敏感字段且不爆栈', () => {
    const data: {
      name: string;
      password?: string;
      self?: unknown;
      child: { password?: string; label: string };
    } = {
      name: 'root',
      password: 'top-secret',
      child: { password: 'child-secret', label: '子节点' },
    };
    data.self = data;

    const result = getResult(data);

    expect(result).not.toBe(data);
    expect(result.name).toBe('root');
    expect(result.password).toBeUndefined();
    expect(result.child.password).toBeUndefined();
    expect(result.child.label).toBe('子节点');
    expect(result.self).toBe(result);
  });

  it('非 plain object（如 Date 实例）原样透传且不参与字段脱敏', () => {
    const createdAt = new Date('2026-12-27T00:00:00.000Z');
    expect(getResult(createdAt)).toBe(createdAt);

    const data = { createdAt, password: 'secret-value' };
    const result = getResult(data);
    expect(result.createdAt).toBe(createdAt);
    expect(result).not.toHaveProperty('password');
  });

  it('自定义 class 实例携带的敏感字段同样剥离，不留下安全盲区', () => {
    class AccountPayload {
      constructor(
        public name: string,
        public password?: string,
      ) {}
    }

    const nested = getResult({
      user: new AccountPayload('张三', 'nested-secret'),
    });
    expect(nested.user.password).toBeUndefined();
    expect(nested.user.name).toBe('张三');

    const rootDirty = getResult(new AccountPayload('王五', 'root-secret'));
    expect(rootDirty.password).toBeUndefined();
    expect(rootDirty.name).toBe('王五');

    class CleanAccountPayload {
      constructor(public name: string) {}
    }
    const clean = new CleanAccountPayload('李四');
    expect(getResult(clean)).toBe(clean);
  });

  it('Map、Set 等集合类实例原样透传且不被误转为空对象', () => {
    const map = new Map([['k', 'v']]);
    const set = new Set(['a']);
    const data = { map, set, password: 'secret-value' };

    const result = getResult(data);

    expect(result.map).toBe(map);
    expect(result.map.get('k')).toBe('v');
    expect(result.set).toBe(set);
    expect(result).not.toHaveProperty('password');
  });
});
