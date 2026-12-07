import Koa from 'koa';
import Router from 'koa-router';
import request from 'supertest';

import { type OpenApiContext } from '#src/routes/swagger/utils/cached-document.js';
import { type AnonymousRouter } from '#src/routes/types.js';

const {
  default: openapiRoutes,
  buildManagementOpenApiDocument,
  buildExperienceOpenApiDocument,
  buildUserOpenApiDocument,
} = await import('./well-known.openapi.js');

const managementRouter = new Router();
managementRouter.get('/mock', () => ({}));

const experienceRouter = new Router();
experienceRouter.get('/experience/mock', () => ({}));

const userRouter = new Router();
userRouter.get('/my-account/mock', () => ({}));

const routers = {
  managementRouters: [managementRouter],
  experienceRouters: [experienceRouter],
  userRouters: [userRouter],
};

const createOpenApiRequest = () => {
  const openApiRouter: AnonymousRouter = new Router();
  openapiRoutes(openApiRouter, routers);

  const app = new Koa();
  app.use(openApiRouter.routes()).use(openApiRouter.allowedMethods());

  return request(app.callback());
};

const origin = 'http://logto.test';

describe('GET /.well-known/*.openapi.json', () => {
  it('should serve byte-identical documents on repeated requests', async () => {
    const openApiRequest = createOpenApiRequest();

    // The build functions only read `ctx` for the unit-test console warning.
    const documents = {
      '/.well-known/management.openapi.json': JSON.stringify(
        await buildManagementOpenApiDocument(
          routers.managementRouters,
          origin,
          {} as OpenApiContext
        )
      ),
      '/.well-known/experience.openapi.json': JSON.stringify(
        await buildExperienceOpenApiDocument(
          routers.experienceRouters,
          origin,
          {} as OpenApiContext
        )
      ),
      '/.well-known/user.openapi.json': JSON.stringify(
        await buildUserOpenApiDocument(routers.userRouters, origin, {} as OpenApiContext)
      ),
    };

    for (const [path, expected] of Object.entries(documents)) {
      // eslint-disable-next-line no-await-in-loop -- sequential requests by design
      const first = await openApiRequest.get(path).set('Host', 'logto.test');
      // eslint-disable-next-line no-await-in-loop -- sequential requests by design
      const second = await openApiRequest.get(path).set('Host', 'logto.test');

      expect(first.status).toEqual(200);
      expect(second.status).toEqual(200);
      expect(first.text).toEqual(expected);
      expect(second.text).toEqual(expected);
      expect(first.headers['content-type']).toMatch(/application\/json; charset=utf-8/);

      // eslint-disable-next-line no-await-in-loop -- sequential requests by design
      const notModified = await openApiRequest
        .get(path)
        .set('Host', 'logto.test')
        .set('If-None-Match', String(second.headers.etag));

      expect(notModified.status).toEqual(304);
      expect(notModified.text).toBeFalsy();
    }
  }, 180_000);
});
