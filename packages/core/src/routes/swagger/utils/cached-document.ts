import etag from 'etag';
import { type ExtendableContext } from 'koa';
import { type IRouterParamContext } from 'koa-router';
import { type OpenAPIV3 } from 'openapi-types';

import { getRequestOrigin } from '#src/utils/request.js';

import { buildServerUrl } from './documents.js';

/** The subset of a Koa router context an OpenAPI route handler works with. */
export type OpenApiContext = ExtendableContext & IRouterParamContext;

type CachedResponse = {
  body: string;
  etag: string;
};

/**
 * The maximum number of request origins to keep serialized documents for.
 *
 * The origin (`protocol://host`) is derived from the request's `Host` header, which is
 * attacker-controlled. Keep the cache bounded so a client cannot grow it without limit; a miss
 * only costs a serialization of the already-built document, never a rebuild.
 */
const maxCachedOrigins = 16;

/** The single cache slot of the lazily built, request-independent document. */
const documentKey = 'document';

type CachedOpenApiDocument = {
  /**
   * Get the OpenAPI document, building it on first use. Concurrent callers share the same
   * in-flight build, and a failed build is retried on the next call.
   */
  getDocument: (ctx: OpenApiContext) => Promise<OpenAPIV3.Document>;
  /** Serve the cached document on the given context, with ETag/304 support. */
  serve: (ctx: OpenApiContext) => Promise<void>;
};

/**
 * Wrap an OpenAPI document builder so that the expensive document assembly (walking every
 * registered router, reading and merging the `*.openapi.json` supplement files, pruning and
 * validating) happens once instead of on every request.
 *
 * The OpenAPI endpoints are unauthenticated and the assembly is synchronous, so rebuilding per
 * request blocked the whole Node process and allowed a trivial denial of service.
 *
 * The document itself is request-independent except for `servers[0].url`, which is derived from
 * the request origin. Build it once with the origin omitted, then substitute the URL into the
 * cached serialized body per origin.
 */
export const createCachedOpenApiDocument = (
  build: (ctx: OpenApiContext) => Promise<OpenAPIV3.Document>
): CachedOpenApiDocument => {
  // An empty map means "not built yet"; the in-flight promise is stored as-is so concurrent
  // first requests await the same build instead of starting their own.
  const documents = new Map<string, Promise<OpenAPIV3.Document>>();
  const responses = new Map<string, CachedResponse>();

  const buildDocument = async (ctx: OpenApiContext): Promise<OpenAPIV3.Document> => {
    try {
      return await build(ctx);
    } catch (error: unknown) {
      // Allow a later request to retry a failed build.
      documents.delete(documentKey);
      throw error;
    }
  };

  const getDocument = async (ctx: OpenApiContext): Promise<OpenAPIV3.Document> => {
    const pending = documents.get(documentKey);

    if (pending) {
      return pending;
    }

    // The build starts synchronously, so storing the promise before awaiting it is enough for
    // every concurrent caller to share the same one.
    const promise = buildDocument(ctx);
    documents.set(documentKey, promise);

    return promise;
  };

  const buildResponse = async (ctx: OpenApiContext, url: string): Promise<CachedResponse> => {
    const document = await getDocument(ctx);

    /**
     * Keep the key order of the cached document so the serialized body stays byte-identical to
     * a freshly built one (Koa serializes an object body with `JSON.stringify`).
     */
    const body = JSON.stringify({
      ...document,
      servers: document.servers?.map((server, index) =>
        index === 0 ? { ...server, url } : server
      ),
    });
    const cached = { body, etag: etag(JSON.stringify(body)) };

    if (responses.size >= maxCachedOrigins) {
      // Evict the oldest insertion; `Map` preserves insertion order.
      const oldestKey = responses.keys().next().value;

      if (oldestKey !== undefined) {
        responses.delete(oldestKey);
      }
    }

    responses.set(url, cached);

    return cached;
  };

  const serve = async (ctx: OpenApiContext) => {
    const url = buildServerUrl(getRequestOrigin(ctx.request));
    const cached = responses.get(url) ?? (await buildResponse(ctx, url));

    // `ctx.fresh` is only meaningful for a successful response; the status defaults to 404 here.
    ctx.status = 200;
    // Same value `koaBodyEtag` computes for the string body, so the middleware keeps it.
    ctx.response.etag = cached.etag;
    // A string body skips Koa's own `JSON.stringify`; set the content type explicitly.
    ctx.type = 'json';

    if (ctx.fresh) {
      ctx.status = 304;
      ctx.body = null;

      return;
    }

    ctx.body = cached.body;
  };

  return { getDocument, serve };
};
