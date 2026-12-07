import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { maxUploadFileSize } from '@logto/schemas';
import { z } from 'zod';

import { createRequester } from '#src/utils/test-utils.js';

import koaGuard from './koa-guard.js';

const uploadFileGuard = z.object({
  filepath: z.string(),
  size: z.number(),
  mimetype: z.string(),
  originalFilename: z.string(),
});

const exists = async (filepath: string) => {
  try {
    await access(filepath);
    return true;
  } catch {
    return false;
  }
};

/**
 * These tests exercise the real `koa-body`/`formidable` parsing, unlike `koa-guard.test.ts`, which
 * mocks `koa-body`. They prove the guard's multipart limits and temp file cleanup apply to actual
 * uploads.
 */
describe('koaGuardMiddleware multipart parsing', () => {
  /** Set by the route handler when it runs, so a rejected upload can be told from a parsed one. */
  const handled: { filepath?: string } = {};

  const createUploadRequester = () =>
    createRequester({
      anonymousRoutes: (router) => {
        router.post(
          '/upload',
          koaGuard({ files: z.object({ file: uploadFileGuard.array().min(1) }) }),
          async (ctx) => {
            const files = ctx.request.files?.file;
            const file = Array.isArray(files) ? files[0] : files;

            if (file) {
              // eslint-disable-next-line @silverhand/fp/no-mutation -- record what the route saw
              handled.filepath = file.filepath;
            }

            ctx.body = { size: file?.size ?? 0 };
          }
        );
      },
    });

  afterEach(() => {
    // eslint-disable-next-line @silverhand/fp/no-mutation -- reset between tests
    handled.filepath = undefined;
  });

  it('should remove the temp file after the route handled the upload', async () => {
    const request = createUploadRequester();

    const response = await request
      .post('/upload')
      .attach('file', Buffer.from('content'), { filename: 'test.png', contentType: 'image/png' });

    expect(response.status).toBe(200);

    const { filepath } = handled;
    expect(filepath).not.toBeUndefined();
    expect(path.dirname(filepath ?? '')).toBe(tmpdir());
    expect(await exists(filepath ?? '')).toBe(false);
  });

  it('should reject an oversized upload at parse time without leaving a temp file behind', async () => {
    const request = createUploadRequester();

    const response = await request
      .post('/upload')
      .attach('file', Buffer.alloc(maxUploadFileSize + 1), {
        filename: 'large.png',
        contentType: 'image/png',
      });

    // The parse rejects with the `413` of the `guard.file_size_exceeded` translation; the route,
    // which could only run after the file was fully written, never saw the request.
    expect(response.status).toBe(413);
    expect(handled.filepath).toBeUndefined();
  });
});
