// Proves @nestjs/common 10.4.22 FileTypeValidator works with the overridden file-type 21 (ESM, dynamic import).
// Run from the backend directory: node scripts/security/check-file-type-validator.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { FileTypeValidator } = require('@nestjs/common');
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4f50000000049454e44ae426082', 'hex');
const v = new FileTypeValidator({ fileType: 'image/png' });
const ok = await v.isValid({ mimetype: 'image/png', buffer: png, size: png.length });
const spoofed = await v.isValid({ mimetype: 'image/png', buffer: Buffer.from('%PDF-1.7 not a png'), size: 18 });
const fileType = JSON.parse(readFileSync(new URL('../../node_modules/file-type/package.json', import.meta.url), 'utf8')).version;
console.log(JSON.stringify({ fileType, validPng: ok, spoofedRejected: !spoofed }));
process.exit(ok && !spoofed ? 0 : 1);
