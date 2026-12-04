import { Body, Controller, INestApplication, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { investorBodyParsers } from '../http/body-parsers';
import { MulterError, memoryStorage } from 'multer';
import request from 'supertest';
import { gzipSync } from 'node:zlib';
import { request as httpRequest } from 'node:http';
import { AddressInfo } from 'node:net';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { normalizeMulterError } from './multer-error.compat';

/**
 * Regression net for the dependency security remediation (A2-13: multer 2.5.0, body-parser 1.20.9, express 4.22.3,
 * qs 6.16.2 under @nestjs/platform-express 10.4.22).
 *
 * The upload routes are reproduced with the exact interceptor options of production
 * (CorporateKycDocumentsController: files 1, fields 1, parts 3, fieldSize 64, fieldNameSize 32, memory storage;
 * VerificationDocumentController: files 1, memory storage). `fileSize` is scaled down to 1 KiB so the cases stay fast;
 * the real 4 MiB → 413 FILE_TOO_LARGE contract is covered end-to-end in test/corporate-kyc-documents.e2e-spec.ts.
 * The body parsers are mounted exactly as in app.setup.ts (json 1mb, urlencoded extended 1mb) with the production
 * AllExceptionsFilter. Every malformed or over-limit input must produce its exact 4xx — never a 5xx (F-DEP-01).
 */
const FILE_LIMIT = 1024;
let bodyHits = 0;

@Controller('t')
class LimitsProbeController {
  @Post('kyc')
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: FILE_LIMIT, files: 1, fields: 1, parts: 3, fieldSize: 64, fieldNameSize: 32 },
  }))
  kyc(@UploadedFile() file: { size: number } | undefined, @Body() body: Record<string, unknown>) {
    return { size: file?.size ?? null, fields: Object.keys(body ?? {}) };
  }

  @Post('verification')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: FILE_LIMIT, files: 1 } }))
  verification(@UploadedFile() file: { size: number } | undefined, @Body() body: Record<string, unknown>) {
    return { size: file?.size ?? null, fields: Object.keys(body ?? {}) };
  }

  @Post('body')
  body(@Body() body: Record<string, unknown>) {
    bodyHits += 1;
    return { keys: Object.keys(body ?? {}) };
  }
}

describe('upload + body-parser limits after the dependency security upgrade (A2-13)', () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [LimitsProbeController] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    for (const parser of investorBodyParsers()) app.use(parser); // exactly what app.setup.ts mounts
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  const pdf = (n: number) => Buffer.alloc(n, 0x41);

  describe('multipart (corporate KYC limits)', () => {
    it('accepts a normal single-file upload', async () => {
      const res = await http().post('/t/kyc').attach('file', pdf(5), 'a.pdf').expect(201);
      expect(res.body).toEqual({ size: 5, fields: [] });
    });

    it('accepts a file of exactly limits.fileSize (multer >= 2.3 boundary semantics)', async () => {
      const res = await http().post('/t/kyc').attach('file', pdf(FILE_LIMIT), 'a.pdf').expect(201);
      expect(res.body.size).toBe(FILE_LIMIT);
    });

    it('rejects a file one byte over the limit with 413 FILE_TOO_LARGE', async () => {
      const res = await http().post('/t/kyc').attach('file', pdf(FILE_LIMIT + 1), 'a.pdf').expect(413);
      expect(res.body.error).toMatchObject({ code: 'FILE_TOO_LARGE', message: 'File too large' });
    });

    it('rejects an unexpected file field with 400 (multer 2.4 renamed the message Nest 10 matches on)', async () => {
      const res = await http().post('/t/kyc').attach('document', pdf(5), 'a.pdf').expect(400);
      expect(res.body.error).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Unexpected field' });
    });

    it('rejects a second file with 400', async () => {
      const res = await http().post('/t/kyc').attach('file', pdf(5), 'a.pdf').attach('file', pdf(5), 'b.pdf');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('accepts a field of exactly fieldSize and rejects fieldSize + 1', async () => {
      await http().post('/t/kyc').field('replacesDocumentId', 'x'.repeat(64)).attach('file', pdf(5), 'a.pdf').expect(201);
      const res = await http().post('/t/kyc').field('replacesDocumentId', 'x'.repeat(65)).attach('file', pdf(5), 'a.pdf');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects too many fields / parts and an over-long field name with 400', async () => {
      const tooManyFields = await http().post('/t/kyc').field('a', '1').field('b', '2').attach('file', pdf(5), 'a.pdf');
      expect(tooManyFields.status).toBe(400);
      const longName = await http().post('/t/kyc').field('n'.repeat(33), '1').attach('file', pdf(5), 'a.pdf');
      expect(longName.status).toBe(400);
    });

    it('rejects a malformed multipart body with 400', async () => {
      const res = await http()
        .post('/t/kyc')
        .set('Content-Type', 'multipart/form-data; boundary=XYZ')
        .send('--XYZ\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\nAAAA');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('multipart (verification-document limits: no field limits configured)', () => {
    it('accepts a normal upload', async () => {
      const res = await http().post('/t/verification').field('documentType', 'PASSPORT').attach('file', pdf(5), 'a.png').expect(201);
      expect(res.body).toEqual({ size: 5, fields: ['documentType'] });
    });

    it('never answers 5xx to hostile field names (deep nesting, huge array index)', async () => {
      const deep = await http().post('/t/verification').field(`a${'[x]'.repeat(5000)}`, '1').attach('file', pdf(5), 'a.png');
      expect(deep.status).toBeLessThan(500);
      const index = await http().post('/t/verification').field('a[99999999]', '1').attach('file', pdf(5), 'a.png');
      expect(index.status).toBeLessThan(500);
    });

    it('rejects an unexpected file field with 400, not 500', async () => {
      const res = await http().post('/t/verification').attach('upload', pdf(5), 'a.png');
      expect(res.status).toBe(400);
    });
  });

  describe('json / urlencoded parsers (app.setup.ts configuration)', () => {
    /** Raw HTTP so the client library cannot re-encode the body (superagent mangles Buffer + JSON content type). */
    const raw = (path: string, headers: Record<string, string | number>, body: Buffer | string) =>
      new Promise<{ status: number; body: string; ms: number }>((resolve, reject) => {
        const started = Date.now();
        const { port } = app.getHttpServer().address() as AddressInfo;
        const req = httpRequest({ port, path, method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, ms: Date.now() - started }));
        });
        req.on('error', reject);
        req.setTimeout(5000, () => req.destroy(new Error('timeout')));
        req.end(body);
      });

    beforeAll(async () => {
      if (!app.getHttpServer().listening) await app.listen(0, '127.0.0.1');
      bodyHits = 0;
    });

    it('parses a normal JSON body and a gzip-encoded one', async () => {
      await http().post('/t/body').send({ a: 1 }).expect(201, { keys: ['a'] });
      const gz = await raw('/t/body', { 'content-type': 'application/json', 'content-encoding': 'gzip' }, gzipSync('{"b":2}'));
      expect([gz.status, JSON.parse(gz.body)]).toEqual([201, { keys: ['b'] }]);
    });

    it('gzip with trailing garbage → 400 MALFORMED_REQUEST_BODY, promptly, handler never reached (GHSA-27r3-jxmh-p828)', async () => {
      const before = bodyHits;
      const res = await raw(
        '/t/body',
        { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        Buffer.concat([gzipSync('{"b":2}'), Buffer.alloc(64 * 1024, 0x41)]),
      );
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error.code).toBe('MALFORMED_REQUEST_BODY');
      expect(res.ms).toBeLessThan(5000);
      expect(bodyHits).toBe(before);
    });

    it('corrupt gzip → 400 without echoing zlib internals', async () => {
      const res = await raw('/t/body', { 'content-type': 'application/json', 'content-encoding': 'gzip' }, Buffer.from('not gzip at all'));
      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('MALFORMED_REQUEST_BODY');
      expect(res.body).not.toMatch(/incorrect header|Z_DATA|zlib/i);
    });

    it('malformed JSON → 400 MALFORMED_REQUEST_BODY with a fixed message (no parser position or body snippet)', async () => {
      const before = bodyHits;
      const res = await raw('/t/body', { 'content-type': 'application/json' }, '{"a": secret-value-xyz');
      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error).toMatchObject({ code: 'MALFORMED_REQUEST_BODY', message: 'The request body could not be read. Send valid JSON or form data.' });
      expect(res.body).not.toMatch(/secret-value|position|Unexpected token/i);
      expect(typeof body.error.requestId).toBe('string');
      expect(bodyHits).toBe(before);
    });

    it('oversize JSON (> 1mb) → 413 PAYLOAD_TOO_LARGE, handler never reached', async () => {
      const before = bodyHits;
      const res = await raw('/t/body', { 'content-type': 'application/json' }, `{"a":"${'x'.repeat(1024 * 1024)}"}`);
      expect(res.status).toBe(413);
      expect(JSON.parse(res.body).error.code).toBe('PAYLOAD_TOO_LARGE');
      expect(bodyHits).toBe(before);
    });

    it('urlencoded: bracket/comma arrays parse; > 1000 parameters → 413 TOO_MANY_PARAMETERS', async () => {
      await http().post('/t/body').type('form').send('a[]=x,y&b=1').expect(201, { keys: ['a', 'b'] });
      const before = bodyHits;
      const many = Array.from({ length: 1500 }, (_, i) => `a[]=${i}`).join('&');
      const res = await raw('/t/body', { 'content-type': 'application/x-www-form-urlencoded' }, many);
      expect(res.status).toBe(413);
      expect(JSON.parse(res.body).error.code).toBe('TOO_MANY_PARAMETERS');
      expect(bodyHits).toBe(before);
    });

    it('unsupported charset / content-encoding → 415 UNSUPPORTED_MEDIA_TYPE', async () => {
      const cs = await raw('/t/body', { 'content-type': 'application/json; charset=klingon' }, '{"a":1}');
      expect([cs.status, JSON.parse(cs.body).error.code]).toEqual([415, 'UNSUPPORTED_MEDIA_TYPE']);
      const enc = await raw('/t/body', { 'content-type': 'application/json', 'content-encoding': 'br-unknown' }, '{"a":1}');
      expect([enc.status, JSON.parse(enc.body).error.code]).toEqual([415, 'UNSUPPORTED_MEDIA_TYPE']);
    });
  });
});

describe('normalizeMulterError', () => {
  const codes = [
    'LIMIT_PART_COUNT', 'LIMIT_FILE_SIZE', 'LIMIT_FILE_COUNT', 'LIMIT_FIELD_KEY', 'LIMIT_FIELD_VALUE', 'LIMIT_FIELD_COUNT',
    'LIMIT_UNEXPECTED_FILE', 'MISSING_FIELD_NAME', 'LIMIT_FIELD_NESTING', 'LIMIT_FIELD_ARRAY_INDEX', 'INVALID_FIELD_NAME',
    'STREAM_DESTROYED', 'SOME_FUTURE_CODE',
  ];

  it.each(codes)('maps MulterError %s to a 4xx', (code) => {
    const mapped = normalizeMulterError(new MulterError(code, 'file'));
    expect(mapped).toBeDefined();
    expect(mapped!.getStatus()).toBe(code === 'LIMIT_FILE_SIZE' ? 413 : 400);
  });

  it('keeps the legacy Nest 10 message for the renamed LIMIT_UNEXPECTED_FILE', () => {
    expect(normalizeMulterError(new MulterError('LIMIT_UNEXPECTED_FILE', 'x'))!.message).toBe('Unexpected field');
  });

  it('ignores everything that is not a multer error', () => {
    expect(normalizeMulterError(new Error('Unexpected field'))).toBeUndefined();
    expect(normalizeMulterError({ name: 'MulterError', code: 'LIMIT_FILE_SIZE' })).toBeUndefined();
    expect(normalizeMulterError(undefined)).toBeUndefined();
  });
});

describe('normalizeBodyParserError (narrow recognition)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { normalizeBodyParserError } = require('./body-parser-error.compat') as typeof import('./body-parser-error.compat');
  const withProps = (props: Record<string, unknown>) => Object.assign(new Error('internal detail'), props);

  it('maps only the known body-parser types, with the status from its own table', () => {
    expect(normalizeBodyParserError(withProps({ type: 'entity.parse.failed', status: 418 }))!.getStatus()).toBe(400);
    expect(normalizeBodyParserError(withProps({ type: 'entity.too.large', status: 500 }))!.getStatus()).toBe(413);
    expect(normalizeBodyParserError(withProps({ type: 'parameters.too.many' }))!.getStatus()).toBe(413);
    expect(normalizeBodyParserError(withProps({ type: 'charset.unsupported' }))!.getStatus()).toBe(415);
  });

  it('ignores unknown types, arbitrary status/statusCode/expose properties, prototype keys and non-errors', () => {
    expect(normalizeBodyParserError(withProps({ status: 400, expose: true }))).toBeUndefined();
    expect(normalizeBodyParserError(withProps({ statusCode: 404, expose: true, type: 'something.else' }))).toBeUndefined();
    expect(normalizeBodyParserError(withProps({ type: 'constructor' }))).toBeUndefined();
    expect(normalizeBodyParserError(withProps({ type: 'stream.not.readable' }))).toBeUndefined();
    expect(normalizeBodyParserError({ type: 'entity.parse.failed' })).toBeUndefined();
    expect(normalizeBodyParserError(withProps({ code: 'Z_DATA_ERROR' }))).toBeUndefined(); // no zlib errno
    expect(normalizeBodyParserError(withProps({ code: 'Z_DATA_ERROR', errno: -3 }))!.getStatus()).toBe(400);
  });

  it('never exposes the original message', () => {
    const r = normalizeBodyParserError(withProps({ type: 'entity.parse.failed' }))!;
    expect(JSON.stringify(r.getResponse())).not.toContain('internal detail');
  });
});
