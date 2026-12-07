import {
  createCachedOpenApiDocument,
  type OpenApiContext,
} from '#src/routes/swagger/utils/cached-document.js';
import {
  buildExperienceApiBaseDocument,
  buildManagementApiBaseDocument,
  getSupplementDocuments,
  assembleSwaggerDocument,
  buildUserApiBaseDocument,
} from '#src/routes/swagger/utils/documents.js';
import {
  buildRouterObjects,
  groupRoutesByPath,
  type UnknownRouter,
} from '#src/routes/swagger/utils/operation.js';
import { type AnonymousRouter } from '#src/routes/types.js';

type OpenApiRouters<R> = {
  managementRouters: R[];
  experienceRouters: R[];
  userRouters: UnknownRouter[];
};

/**
 * Build the OpenAPI document for the management APIs exposed under `.well-known`.
 *
 * @param origin The request origin to use as the server URL. Omit it to build the
 * request-independent document that is cached and reused across requests.
 * @param ctx The router context, used for logging and supplement validation.
 */
export const buildManagementOpenApiDocument = async <R extends UnknownRouter>(
  managementRouters: R[],
  origin: string | undefined,
  ctx: OpenApiContext
) => {
  const managementApiRoutes = buildRouterObjects(managementRouters, {
    guardCustomRoutes: true,
  });

  const { pathMap, tags } = groupRoutesByPath(managementApiRoutes);

  // Find supplemental documents
  const supplementDocuments = await getSupplementDocuments('routes', {
    excludeDirectories: ['experience', 'interaction', 'account', 'verification'],
  });
  const baseDocument = buildManagementApiBaseDocument(pathMap, tags, origin);

  const data = assembleSwaggerDocument(supplementDocuments, baseDocument, ctx);

  return {
    ...data,
    tags: data.tags?.slice().sort((tagA, tagB) => tagA.name.localeCompare(tagB.name)),
  };
};

/**
 * Build the OpenAPI document for the experience APIs exposed under `.well-known`.
 *
 * @param origin The request origin to use as the server URL. Omit it to build the
 * request-independent document that is cached and reused across requests.
 * @param ctx The router context, used for logging and supplement validation.
 */
export const buildExperienceOpenApiDocument = async <R extends UnknownRouter>(
  experienceRouters: R[],
  origin: string | undefined,
  ctx: OpenApiContext
) => {
  const experienceApiRoutes = buildRouterObjects(experienceRouters);
  const { pathMap, tags } = groupRoutesByPath(experienceApiRoutes);

  // Find supplemental documents
  const supplementDocuments = await getSupplementDocuments('routes', {
    includeDirectories: ['experience'],
  });
  const baseDocument = buildExperienceApiBaseDocument(pathMap, tags, origin);

  const data = assembleSwaggerDocument(supplementDocuments, baseDocument, ctx);

  return {
    ...data,
    tags: data.tags?.slice().sort((tagA, tagB) => tagA.name.localeCompare(tagB.name)),
  };
};

/**
 * Build the OpenAPI document for the user APIs exposed under `.well-known`.
 *
 * @param origin The request origin to use as the server URL. Omit it to build the
 * request-independent document that is cached and reused across requests.
 * @param ctx The router context, used for logging and supplement validation.
 */
export const buildUserOpenApiDocument = async (
  userRouters: UnknownRouter[],
  origin: string | undefined,
  ctx: OpenApiContext
) => {
  const userApiRoutes = buildRouterObjects(userRouters);
  const { pathMap, tags } = groupRoutesByPath(userApiRoutes);

  // Find supplemental documents
  const supplementDocuments = await getSupplementDocuments('routes', {
    includeDirectories: ['account', 'verification'],
  });
  const baseDocument = buildUserApiBaseDocument(pathMap, tags, origin);

  const data = assembleSwaggerDocument(supplementDocuments, baseDocument, ctx);

  return {
    ...data,
    tags: data.tags?.slice().sort((tagA, tagB) => tagA.name.localeCompare(tagB.name)),
  };
};

/**
 * Attach the `.well-known` OpenAPI routes. Each document is built once and cached; see
 * `createCachedOpenApiDocument` for the rationale.
 */
export default function openapiRoutes<T extends AnonymousRouter, R extends UnknownRouter>(
  router: T,
  { managementRouters, experienceRouters, userRouters }: OpenApiRouters<R>
) {
  const managementDocument = createCachedOpenApiDocument(async (ctx) =>
    buildManagementOpenApiDocument(managementRouters, undefined, ctx)
  );
  const experienceDocument = createCachedOpenApiDocument(async (ctx) =>
    buildExperienceOpenApiDocument(experienceRouters, undefined, ctx)
  );
  const userDocument = createCachedOpenApiDocument(async (ctx) =>
    buildUserOpenApiDocument(userRouters, undefined, ctx)
  );

  router.get('/.well-known/management.openapi.json', async (ctx, next) => {
    await managementDocument.serve(ctx);

    return next();
  });

  router.get('/.well-known/experience.openapi.json', async (ctx, next) => {
    await experienceDocument.serve(ctx);

    return next();
  });

  router.get('/.well-known/user.openapi.json', async (ctx, next) => {
    await userDocument.serve(ctx);

    return next();
  });
}
