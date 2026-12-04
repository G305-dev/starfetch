import { json, NextFunction, Request, RequestHandler, Response, urlencoded } from 'express';
import { normalizeBodyParserError } from '../filters/body-parser-error.compat';

/**
 * The investor request-body parsers (json + urlencoded, 1 MB each), with their errors translated AT THE SOURCE.
 *
 * Without this, NestJS (routes-resolver `mapExternalException`) turns a body-parser SyntaxError into
 * `BadRequestException(err.message)`, and the message echoes a fragment of the client's body ("Unexpected token …
 * \"{\"password\": …\" is not valid JSON") into the error envelope, while 413/415 parser errors became 500.
 * Only errors produced by THESE middleware are translated, by their known body-parser `type` (see
 * body-parser-error.compat.ts); everything else passes through unchanged.
 */
export const INVESTOR_BODY_LIMIT = '1mb';

function translated(mw: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => mw(req, res, (err?: unknown) => (err ? next(normalizeBodyParserError(err) ?? err) : next()));
}

export function investorBodyParsers(): RequestHandler[] {
  return [translated(json({ limit: INVESTOR_BODY_LIMIT })), translated(urlencoded({ extended: true, limit: INVESTOR_BODY_LIMIT }))];
}
