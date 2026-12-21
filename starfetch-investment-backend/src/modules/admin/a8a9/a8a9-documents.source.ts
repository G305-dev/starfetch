import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { ADMIN_ERROR, adminError } from '../core/admin-errors';
import { A8A9_BLOCKERS, DOCUMENT_ID_PREFIXES, DocumentFamily } from './a8a9.constants';
import { Tx, UUID_RE } from './a8a9-common';

/**
 * Phase A8 — the document register over the three EXISTING source tables (individual KYC, verification documents,
 * corporate KYC). No copy, no new storage: the admin layer only reads metadata and asks two ports.
 *
 *  - {@link DocumentEntitlementPort}: may this staff member see this source document? The production binding is the
 *    NOT-INTEGRATED port (every answer is "no"): the source review authorizers (individual KYC, corporate staff review)
 *    are DenyAll and were deliberately NOT replaced in A8. Result: the register is empty and every detail is 404.
 *  - {@link DocumentUrlSigner}: a ≤ 60 s signed URL for one object. The production binding is UNCONFIGURED (503
 *    DOCUMENT_STORAGE_UNAVAILABLE). File names, storage keys, version ids and hashes never leave this file.
 */
export const A8A9_DOCUMENT_ENTITLEMENT = Symbol('A8A9_DOCUMENT_ENTITLEMENT');
export const A8A9_DOCUMENT_URL_SIGNER = Symbol('A8A9_DOCUMENT_URL_SIGNER');

export interface DocumentRef {
  family: DocumentFamily;
  documentUuid: string;
  subjectKind: 'INDIVIDUAL' | 'CORPORATE';
  subjectId: string;
}

export interface DocumentEntitlementPort {
  /** False = not integrated (integration status NOT_INTEGRATED; nothing is listed or shown). */
  readonly integrated: boolean;
  allows(staffId: string, doc: DocumentRef): Promise<boolean>;
}

export interface DocumentUrlSigner {
  readonly configured: boolean;
  /** A signed GET URL valid for `ttlSeconds` (≤ 60). Never logged, never stored. */
  sign(input: { family: DocumentFamily; objectKey: string; objectVersionId: string | null; contentType: string | null; disposition: 'inline' | 'attachment'; ttlSeconds: number }): Promise<string>;
}

@Injectable()
export class NotIntegratedDocumentEntitlement implements DocumentEntitlementPort {
  readonly integrated = false;
  async allows(): Promise<boolean> {
    return false;
  }
}

@Injectable()
export class UnconfiguredDocumentUrlSigner implements DocumentUrlSigner {
  readonly configured = false;
  async sign(): Promise<string> {
    throw adminError(HttpStatus.SERVICE_UNAVAILABLE, ADMIN_ERROR.FEATURE_UNAVAILABLE, 'Document storage is not available.', { feature: 'DOCUMENTS', blockers: [A8A9_BLOCKERS.DOCUMENT_STORAGE_UNAVAILABLE] });
  }
}

export type Availability = 'AVAILABLE' | 'SCAN_PENDING' | 'SCAN_REJECTED' | 'DELETED' | 'UNKNOWN';

export interface DocumentRow extends DocumentRef {
  id: string;
  documentType: string | null;
  contentType: string | null;
  sizeBytes: number | null;
  availability: Availability;
  reviewStatus: string | null;
  uploadedAt: Date;
  version: number;
}

interface RawRow {
  family: DocumentFamily;
  uuid: string;
  subject_kind: 'INDIVIDUAL' | 'CORPORATE';
  subject_id: string;
  document_type: string | null;
  content_type: string | null;
  size_bytes: bigint | number | null;
  availability: Availability;
  review_status: string | null;
  uploaded_at: Date;
  version: number;
  object_key: string;
  object_version_id: string | null;
}

const PREFIX_FAMILY = Object.fromEntries(Object.entries(DOCUMENT_ID_PREFIXES).map(([f, p]) => [p, f])) as Record<string, DocumentFamily>;

export function parseDocumentId(id: string): { family: DocumentFamily; uuid: string } | null {
  const m = /^([a-z]+)_([0-9a-f-]{36})$/.exec(id);
  if (!m || !PREFIX_FAMILY[m[1]] || !UUID_RE.test(m[2])) return null;
  return { family: PREFIX_FAMILY[m[1]], uuid: m[2].toLowerCase() };
}

export const documentIdOf = (family: DocumentFamily, uuid: string) => `${DOCUMENT_ID_PREFIXES[family]}_${uuid}`;

/** One SELECT per family, unioned. Only uploaded objects are listed. Availability is derived, never trusted from input. */
const UNION = Prisma.sql`
  SELECT 'INDIVIDUAL_KYC'::text AS family, d."id"::text AS uuid, 'INDIVIDUAL'::text AS subject_kind, d."investorUserId"::text AS subject_id,
         d."documentType"::text AS document_type, d."contentType"::text AS content_type, d."sizeBytes" AS size_bytes,
         CASE WHEN d."objectDeletedAt" IS NOT NULL OR d."status"::text IN ('REMOVED', 'REPLACED') THEN 'DELETED'
              WHEN d."scanStatus"::text = 'CLEAN' THEN 'AVAILABLE'
              WHEN d."scanStatus"::text = 'REJECTED' THEN 'SCAN_REJECTED'
              WHEN d."scanStatus"::text = 'PENDING' THEN 'SCAN_PENDING'
              ELSE 'UNKNOWN' END AS availability,
         d."manualReviewStatus"::text AS review_status, d."uploadedAt" AS uploaded_at, 1 AS version,
         d."storageKey"::text AS object_key, d."storageObjectVersionId"::text AS object_version_id
    FROM "individual_kyc_documents" d WHERE d."uploadedAt" IS NOT NULL
  UNION ALL
  SELECT 'VERIFICATION', v."id"::text, CASE WHEN a."kind"::text = 'CORPORATE' THEN 'CORPORATE' ELSE 'INDIVIDUAL' END, v."applicationId"::text,
         v."documentKindKey"::text, v."mediaType"::text, v."contentLength",
         CASE WHEN v."deletedAt" IS NOT NULL THEN 'DELETED' ELSE 'UNKNOWN' END,
         v."manualReviewStatus"::text, v."uploadedAt", v."version", v."objectKey"::text, v."storageObjectVersionId"::text
    FROM "verification_documents" v JOIN "onboarding_applications" a ON a."id" = v."applicationId" WHERE v."uploadedAt" IS NOT NULL
  UNION ALL
  SELECT 'CORPORATE_KYC', c."id"::text, 'CORPORATE', c."applicationId"::text, c."category"::text, c."contentType"::text, c."sizeBytes",
         'UNKNOWN', NULL, c."uploadedAt", c."version", c."storageObjectKey"::text, c."storageObjectVersionId"::text
    FROM "corporate_kyc_documents" c`;

function toRow(r: RawRow): DocumentRow & { objectKey: string; objectVersionId: string | null } {
  return {
    id: documentIdOf(r.family, r.uuid),
    family: r.family,
    documentUuid: r.uuid,
    subjectKind: r.subject_kind,
    subjectId: r.subject_id,
    documentType: r.document_type,
    contentType: r.content_type,
    sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
    availability: r.availability,
    reviewStatus: r.review_status,
    uploadedAt: r.uploaded_at,
    version: r.version,
    objectKey: r.object_key,
    objectVersionId: r.object_version_id,
  };
}

/** Maximum source rows inspected per list request (entitlement is decided per row by the port). */
export const DOCUMENT_SCAN_MAX = 2000;

@Injectable()
export class DocumentSource {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(A8A9_DOCUMENT_ENTITLEMENT) readonly entitlement: DocumentEntitlementPort,
    @Inject(A8A9_DOCUMENT_URL_SIGNER) readonly signer: DocumentUrlSigner,
  ) {}

  /** One document (with its private object coordinates) or null. */
  async find(db: Tx | PrismaService, opaqueId: string): Promise<(DocumentRow & { objectKey: string; objectVersionId: string | null }) | null> {
    const p = parseDocumentId(opaqueId);
    if (!p) return null;
    const rows = await db.$queryRaw<RawRow[]>`SELECT * FROM (${UNION}) u WHERE u.family = ${p.family} AND u.uuid = ${p.uuid}`;
    return rows[0] ? toRow(rows[0]) : null;
  }

  /** The document if it exists AND the staff member is entitled to it (otherwise null → 404, existence never revealed). */
  async findEntitled(db: Tx | PrismaService, staffId: string, opaqueId: string) {
    if (!this.entitlement.integrated) return null;
    const d = await this.find(db, opaqueId);
    if (!d || !(await this.entitlement.allows(staffId, d))) return null;
    return d;
  }

  /** Entitled page (newest first). Bounded scan; hasMore instead of a total (PII list). */
  async page(staffId: string, f: { family?: DocumentFamily; availability?: Availability; subjectId?: string }, page: number, pageSize: number): Promise<{ items: DocumentRow[]; hasMore: boolean }> {
    if (!this.entitlement.integrated) return { items: [], hasMore: false };
    const where: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (f.family) where.push(Prisma.sql`u.family = ${f.family}`);
    if (f.availability) where.push(Prisma.sql`u.availability = ${f.availability}`);
    if (f.subjectId) where.push(Prisma.sql`u.subject_id = ${f.subjectId}`);
    const skip = (page - 1) * pageSize;
    const out: DocumentRow[] = [];
    let seen = 0;
    let offset = 0;
    const chunk = 200;
    while (offset < DOCUMENT_SCAN_MAX) {
      const rows = await this.prisma.$queryRaw<RawRow[]>`SELECT * FROM (${UNION}) u WHERE ${Prisma.join(where, ' AND ')} ORDER BY u.uploaded_at DESC, u.family, u.uuid LIMIT ${chunk} OFFSET ${offset}`;
      for (const r of rows) {
        const d = toRow(r);
        if (!(await this.entitlement.allows(staffId, d))) continue;
        if (seen >= skip && out.length < pageSize + 1) out.push(d);
        seen += 1;
        if (out.length > pageSize) return { items: out.slice(0, pageSize), hasMore: true };
      }
      if (rows.length < chunk) break;
      offset += chunk;
    }
    return { items: out.slice(0, pageSize), hasMore: false };
  }
}

export function documentView(d: DocumentRow) {
  return {
    id: d.id,
    family: d.family,
    subjectKind: d.subjectKind,
    subjectId: d.subjectId,
    documentType: d.documentType,
    contentType: d.contentType,
    sizeBytes: d.sizeBytes,
    availability: d.availability,
    reviewStatus: d.reviewStatus,
    uploadedAt: d.uploadedAt.toISOString(),
    version: d.version,
    etag: `"${d.version}"`,
  };
}
