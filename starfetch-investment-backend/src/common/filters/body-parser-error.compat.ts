import { HttpException, HttpStatus } from '@nestjs/common';
import { ERROR_CODES } from '../errors/error-codes';

/**
 * Request-body parser errors → their correct 4xx (A2-13 follow-up F-DEP-01, approved 2026-12).
 *
 * express/body-parser raise plain `http-errors` objects, not Nest HttpExceptions, so AllExceptionsFilter used to
 * answer them with a generic 500. They are recognised NARROWLY:
 *  - by the exact `type` string that body-parser / raw-body assign (a fixed allow-list below), or
 *  - for gzip/deflate bodies, by a zlib error `code` (Z_*) together with a numeric zlib `errno`, which is how
 *    body-parser re-throws a decompression failure.
 * The response status comes from THIS table, never from the exception's own `status`/`statusCode`, and the client
 * message is a fixed text: parser internals (positions, snippets of the body, zlib messages) are never echoed.
 * Anything not on the list keeps the previous behaviour (generic 500, logged).
 */
interface Mapping {
  status: number;
  code: string;
  message: string;
}

const MALFORMED: Mapping = { status: HttpStatus.BAD_REQUEST, code: ERROR_CODES.MALFORMED_REQUEST_BODY, message: 'The request body could not be read. Send valid JSON or form data.' };
const TOO_LARGE: Mapping = { status: HttpStatus.PAYLOAD_TOO_LARGE, code: ERROR_CODES.PAYLOAD_TOO_LARGE, message: 'The request body is too large.' };
const TOO_MANY: Mapping = { status: HttpStatus.PAYLOAD_TOO_LARGE, code: ERROR_CODES.TOO_MANY_PARAMETERS, message: 'The request contains too many parameters.' };
const UNSUPPORTED: Mapping = { status: HttpStatus.UNSUPPORTED_MEDIA_TYPE, code: ERROR_CODES.UNSUPPORTED_MEDIA_TYPE, message: 'The request body encoding or character set is not supported.' };

export const BODY_PARSER_ERROR_TYPES: Readonly<Record<string, Mapping>> = {
  'entity.parse.failed': MALFORMED,
  'querystring.parse.rangeError': MALFORMED,
  'request.size.invalid': MALFORMED,
  'request.aborted': MALFORMED,
  'entity.too.large': TOO_LARGE,
  'parameters.too.many': TOO_MANY,
  'encoding.unsupported': UNSUPPORTED,
  'charset.unsupported': UNSUPPORTED,
};

const ZLIB_CODES = new Set(['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT', 'Z_STREAM_ERROR']);

export function normalizeBodyParserError(exception: unknown): HttpException | undefined {
  if (!(exception instanceof Error) || exception instanceof HttpException) return undefined;
  const e = exception as Error & { type?: unknown; code?: unknown; errno?: unknown };
  let m: Mapping | undefined;
  if (typeof e.type === 'string' && Object.prototype.hasOwnProperty.call(BODY_PARSER_ERROR_TYPES, e.type)) m = BODY_PARSER_ERROR_TYPES[e.type];
  else if (typeof e.code === 'string' && ZLIB_CODES.has(e.code) && typeof e.errno === 'number') m = MALFORMED;
  if (!m) return undefined;
  return new HttpException({ code: m.code, message: m.message }, m.status);
}
