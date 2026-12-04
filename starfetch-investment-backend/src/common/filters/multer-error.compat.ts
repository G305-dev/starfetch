import { BadRequestException, HttpException, PayloadTooLargeException } from '@nestjs/common';

/**
 * multer ↔ @nestjs/platform-express 10.x compatibility (dependency remediation A2-13).
 *
 * `@nestjs/platform-express` 10.4.x translates multer errors into HTTP exceptions by matching the error *message*
 * text of multer 2.0.x (`transformException` in multer.utils.js). The security-patched multer (>= 2.4, pinned 2.5.0
 * through package.json `overrides`) renamed one message ("Unexpected field" → "Unexpected file field") and added new
 * error codes (LIMIT_FIELD_NESTING, LIMIT_FIELD_ARRAY_INDEX, INVALID_FIELD_NAME, STREAM_DESTROYED). Untranslated,
 * those would surface as raw `MulterError`s and be answered 500 INTERNAL_ERROR (and logged as unhandled) instead of a
 * client error.
 *
 * This maps any multer error by its stable `code` (multer documents: "check `err.code` rather than the message"),
 * reproducing the exact status and message Nest 10 + multer 2.0.2 produced, so every existing client contract
 * (413 FILE_TOO_LARGE, 400 VALIDATION_FAILED) is preserved. Errors already translated by Nest arrive as
 * HttpExceptions and never reach this function.
 */
const MULTER_413 = new Set(['LIMIT_FILE_SIZE']);

/** Messages identical to the ones Nest 10 + multer 2.0.2 returned, so client-visible text does not drift. */
const LEGACY_MESSAGE: Record<string, string> = {
  LIMIT_PART_COUNT: 'Too many parts',
  LIMIT_FILE_SIZE: 'File too large',
  LIMIT_FILE_COUNT: 'Too many files',
  LIMIT_FIELD_KEY: 'Field name too long',
  LIMIT_FIELD_VALUE: 'Field value too long',
  LIMIT_FIELD_COUNT: 'Too many fields',
  LIMIT_UNEXPECTED_FILE: 'Unexpected field',
  MISSING_FIELD_NAME: 'Field name missing',
  LIMIT_FIELD_NESTING: 'Field name nesting too deep',
  LIMIT_FIELD_ARRAY_INDEX: 'Field name array index too large',
  INVALID_FIELD_NAME: 'Invalid field name',
  STREAM_DESTROYED: 'File stream was destroyed',
};

export function isMulterError(exception: unknown): exception is Error & { code: string } {
  if (!(exception instanceof Error)) return false;
  const code = (exception as { code?: unknown }).code;
  return exception.name === 'MulterError' && typeof code === 'string';
}

/** Returns the HttpException a multer error must be answered with, or undefined for anything that is not one. */
export function normalizeMulterError(exception: unknown): HttpException | undefined {
  if (!isMulterError(exception)) return undefined;
  const message = LEGACY_MESSAGE[exception.code] ?? 'Invalid multipart request';
  return MULTER_413.has(exception.code) ? new PayloadTooLargeException(message) : new BadRequestException(message);
}
