import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import Koa from 'koa';
import Router from 'koa-router';
import { type OpenAPIV3 } from 'openapi-types';
import request from 'supertest';

import { type OpenApiContext } from './cached-document.js';

const { jest } = import.meta;
const { createCachedOpenApiDocument } = await import('./cached-document.js');

const buildDocument = (): OpenAPIV3.Document => ({
  openapi: '3.0.1',
  info: { title: 'Test', version: '1.0.0' },
  paths: {},
  servers: [{ url: '/', description: 'Logto endpoint address.' }],
});

// Explicit listeners bound by `createApp` below, closed once in `afterAll` after the tests.
const servers: Server[] = [];

/**
 * Build a request agent against one explicit listener on an ephemeral port instead of letting
 * supertest manage a listener per request agent. supertest 7.3.1 closes its managed listener
 * once the agent's pending-request counter drains, so concurrent requests that have not
 * connected yet race the close and surface `ECONNRESET` under full-suite worker load; a listener
 * that stays open for the whole test keeps every request, sequential or concurrent, on one
 * stable server.
 */
const createApp = async (serve: (ctx: OpenApiContext) => Promise<void>) => {
  const router = new Router();
  router.get('/openapi.json', async (ctx, next) => {
    await serve(ctx);

    return next();
  });

  const app = new Koa();
  // Keep the expected 500 of the retry test from being logged.
  app.on('error', () => {
    // Intentionally empty.
  });
  app.use(router.routes()).use(router.allowedMethods());

  const server = app.listen(0, '127.0.0.1');
  const port = await new Promise<number>((resolve) => {
    server.once('listening', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
  // eslint-disable-next-line @silverhand/fp/no-mutating-methods -- collect the listener for afterAll teardown
  servers.push(server);

  return request(`http://127.0.0.1:${port}`);
};

afterAll(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

describe('createCachedOpenApiDocument', () => {
  it('should build the document once for concurrent first requests', async () => {
    const build = jest.fn(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });

      return buildDocument();
    });
    const cached = createCachedOpenApiDocument(build);
    const swaggerRequest = await createApp(cached.serve);

    const responses = await Promise.all(
      Array.from({ length: 5 }, async () =>
        swaggerRequest.get('/openapi.json').set('Host', 'concurrent.example')
      )
    );

    expect(build).toHaveBeenCalledTimes(1);

    for (const response of responses) {
      expect(response.status).toEqual(200);
      expect(response.text).toEqual(responses[0]?.text);
    }
  });

  it('should retry the build after a failure', async () => {
    const built = new Set<string>();
    const build = jest.fn(async () => {
      if (!built.has('built')) {
        built.add('built');
        throw new Error('Build failed.');
      }

      return buildDocument();
    });
    const cached = createCachedOpenApiDocument(build);
    const swaggerRequest = await createApp(cached.serve);

    const first = await swaggerRequest.get('/openapi.json');
    expect(first.status).toEqual(500);

    const second = await swaggerRequest.get('/openapi.json');
    expect(second.status).toEqual(200);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('should only substitute the server URL for each request origin', async () => {
    const build = jest.fn(async () => buildDocument());
    const cached = createCachedOpenApiDocument(build);
    const swaggerRequest = await createApp(cached.serve);

    const first = await swaggerRequest.get('/openapi.json').set('Host', 'a.example');
    const second = await swaggerRequest.get('/openapi.json').set('Host', 'b.example');

    expect(build).toHaveBeenCalledTimes(1);
    expect(first.body).toMatchObject({ servers: [{ url: 'http://a.example' }] });
    expect(second.body).toMatchObject({ servers: [{ url: 'http://b.example' }] });
    expect(first.body).toStrictEqual({
      ...second.body,
      servers: [{ url: 'http://a.example', description: 'Logto endpoint address.' }],
    });
  });

  it('should keep the cache bounded when the host changes on every request', async () => {
    const build = jest.fn(async () => buildDocument());
    const cached = createCachedOpenApiDocument(build);
    const swaggerRequest = await createApp(cached.serve);

    const hosts = Array.from({ length: 20 }, (_, index) => `host-${index}.example`);
    const responses = await Promise.all(
      hosts.map(async (host) => swaggerRequest.get('/openapi.json').set('Host', host))
    );

    expect(build).toHaveBeenCalledTimes(1);

    for (const [index, response] of responses.entries()) {
      expect(response.status).toEqual(200);
      expect(response.body).toMatchObject({
        servers: [{ url: `http://host-${index}.example` }],
      });
    }
  });

  it('should respond with 304 when the ETag matches', async () => {
    const build = jest.fn(async () => buildDocument());
    const cached = createCachedOpenApiDocument(build);
    const swaggerRequest = await createApp(cached.serve);

    // The explicit listener binds one ephemeral port for the whole test; the `Host` pin keeps
    // both requests on the same cached origin regardless of the bound port.
    const first = await swaggerRequest.get('/openapi.json').set('Host', 'etag.example');
    expect(first.status).toEqual(200);
    expect(first.headers.etag).toBeDefined();

    const second = await swaggerRequest
      .get('/openapi.json')
      .set('Host', 'etag.example')
      .set('If-None-Match', String(first.headers.etag));

    expect(second.status).toEqual(304);
    expect(second.text).toBeFalsy();
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('should respond to HEAD with the ETag', async () => {
    const build = jest.fn(async () => buildDocument());
    const cached = createCachedOpenApiDocument(build);
    const swaggerRequest = await createApp(cached.serve);

    const response = await swaggerRequest.head('/openapi.json');

    expect(response.status).toEqual(200);
    expect(response.headers.etag).toBeDefined();
    expect(build).toHaveBeenCalledTimes(1);
  });
});
