import 'reflect-metadata';
import http from 'node:http';
import { Controller, Get, Module, Res } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import type { ServerResponse } from 'node:http';
import { AllExceptionsFilter } from '../bootstrap/all-exceptions.filter';
import {
  runStreamingCsvReply,
  setCsvDownloadHeaders,
  writeCsvChunk,
} from './stream-export.utils';

let cancelFinished = false;

@Controller()
class StreamingTestController {
  @Get('success')
  async success(@Res({ passthrough: true }) reply: { raw: ServerResponse }) {
    await runStreamingCsvReply(reply, (raw) => {
      setCsvDownloadHeaders(raw, 'ok.csv');
      raw.write('a,b\r\n');
      raw.write('1,2\r\n');
      raw.end();
      return Promise.resolve();
    });
  }

  @Get('pre-header-error')
  async preHeaderError(
    @Res({ passthrough: true }) reply: { raw: ServerResponse },
  ) {
    await runStreamingCsvReply(reply, () =>
      Promise.reject(new Error('pre-header boom')),
    );
  }

  @Get('post-header-failure')
  async postHeaderFailure(
    @Res({ passthrough: true }) reply: { raw: ServerResponse },
  ) {
    await runStreamingCsvReply(reply, (raw) => {
      setCsvDownloadHeaders(raw, 'broken.csv');
      raw.write('a,b\r\n');
      raw.destroy();
      return Promise.resolve();
    });
  }

  @Get('post-header-throw')
  async postHeaderThrow(
    @Res({ passthrough: true }) reply: { raw: ServerResponse },
  ) {
    await runStreamingCsvReply(reply, (raw) => {
      setCsvDownloadHeaders(raw, 'broken.csv');
      raw.write('a,b\r\n');
      raw.destroy();
      return Promise.reject(new Error('post-header boom'));
    });
  }

  @Get('cancel-mid-stream')
  async cancelMidStream(
    @Res({ passthrough: true }) reply: { raw: ServerResponse },
  ) {
    cancelFinished = false;
    await runStreamingCsvReply(reply, async (raw) => {
      setCsvDownloadHeaders(raw, 'cancel.csv');
      for (let i = 0; i < 200; i += 1) {
        await writeCsvChunk(raw, 'x'.repeat(64 * 1024));
        if (raw.destroyed || raw.writableEnded) break;
      }
      cancelFinished = true;
    });
  }
}

@Module({ controllers: [StreamingTestController] })
class StreamingTestModule {}

type HttpResult = { status?: number; body?: string; errored: boolean };

const requestHttp = (
  port: number,
  path: string,
  abortAfterFirstChunk = false,
): Promise<HttpResult> =>
  new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
        if (abortAfterFirstChunk) {
          req.destroy();
        }
      });
      res.on('end', () =>
        resolve({ status: res.statusCode, body, errored: false }),
      );
      res.on('aborted', () => resolve({ errored: true }));
      res.on('error', () => resolve({ errored: true }));
    });
    req.on('error', () => resolve({ errored: true }));
  });

describe('CSV 流式响应 Fastify/Nest 生命周期', () => {
  let app: NestFastifyApplication;
  let port: number;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  beforeAll(async () => {
    process.on('unhandledRejection', onUnhandled);
    app = await NestFactory.create<NestFastifyApplication>(
      StreamingTestModule,
      new FastifyAdapter({ logger: false }),
      { logger: false },
    );
    app.useGlobalFilters(new AllExceptionsFilter(true));
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.getHttpServer().address() as { port: number }).port;
  });

  afterAll(async () => {
    await app.close();
    process.off('unhandledRejection', onUnhandled);
  });

  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(unhandled).toEqual([]);
  });

  it('正常导出返回完整 CSV', async () => {
    const result = await requestHttp(port, '/success');
    expect(result.status).toBe(200);
    expect(result.body).toContain('a,b');
    expect(result.body).toContain('1,2');
  });

  it('响应头前异常由全局过滤器返回 JSON 500', async () => {
    const result = await requestHttp(port, '/pre-header-error');
    expect(result.status).toBe(500);
    expect(JSON.parse(result.body ?? '{}')).toMatchObject({
      statusCode: 500,
    });
  });

  it('响应头后失败中断连接且不出现二次响应异常', async () => {
    const result = await requestHttp(port, '/post-header-failure');
    expect(result.errored).toBe(true);
  });

  it('响应头后抛错先 hijack 再交由异常过滤器，不产生 unhandledRejection', async () => {
    const result = await requestHttp(port, '/post-header-throw');
    expect(result.errored).toBe(true);
  });

  it('客户端中途取消时背压写入会解除等待并结束处理', async () => {
    const result = await requestHttp(port, '/cancel-mid-stream', true);
    expect(result.errored || result.status === 200).toBe(true);
    const deadline = Date.now() + 3000;
    while (!cancelFinished && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(cancelFinished).toBe(true);
  });
});
