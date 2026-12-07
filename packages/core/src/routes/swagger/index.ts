import type Router from 'koa-router';
import { type OpenAPIV3 } from 'openapi-types';

import type { AnonymousRouter } from '../types.js';

import { createCachedOpenApiDocument, type OpenApiContext } from './utils/cached-document.js';
import {
  assembleSwaggerDocument,
  buildManagementApiBaseDocument,
  getSupplementDocuments,
} from './utils/documents.js';
import { buildRouterObjects, groupRoutesByPath } from './utils/operation.js';

/**
 * Build the OpenAPI document for the management APIs.
 *
 * @param allRouters All management API routers. This is used to generate the OpenAPI document.
 * @param origin The request origin to use as the server URL. Omit it to build the
 * request-independent document that is cached and reused across requests.
 * @param ctx The router context, used for logging and supplement validation.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const buildSwaggerDocument = async <R extends Router<unknown, any>>(
  allRouters: R[],
  origin: string | undefined,
  ctx: OpenApiContext
) => {
  const routes = buildRouterObjects(allRouters, { guardCustomRoutes: true });
  const { pathMap, tags } = groupRoutesByPath(routes);

  const supplementDocuments = await getSupplementDocuments('routes', {
    // Exclude interaction routes as they are deprecated.
    excludeDirectories: ['interaction'],
  });

  const baseDocument: OpenAPIV3.Document = buildManagementApiBaseDocument(pathMap, tags, origin);

  const data = assembleSwaggerDocument(supplementDocuments, baseDocument, ctx);

  return {
    ...data,
    tags: data.tags?.slice().sort((tagA, tagB) => tagA.name.localeCompare(tagB.name)),
  };
};

/**
 * Attach the `/swagger.json` route which returns the generated OpenAPI document for the
 * management APIs.
 *
 * The document is built once and cached; see `createCachedOpenApiDocument` for the rationale.
 *
 * @param router The router to attach the route to.
 * @param allRouters All management API routers. This is used to generate the OpenAPI document.
 */
// Keep using `any` to accept various custom context types.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default function swaggerRoutes<T extends AnonymousRouter, R extends Router<unknown, any>>(
  router: T,
  allRouters: R[]
) {
  const cachedDocument = createCachedOpenApiDocument(async (ctx) =>
    buildSwaggerDocument(allRouters, undefined, ctx)
  );

  router.get('/swagger.json', async (ctx, next) => {
    await cachedDocument.serve(ctx);

    return next();
  });
}
