import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { UserRole } from '@prisma/client';
import { Response } from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';
import { PrismaService } from '../../src/infrastructure/database/prisma.service';
import { EMAIL_PROVIDER } from '../../src/modules/auth/email/email-provider';
import { FakeEmailProvider } from '../../src/modules/auth/email/fake-email.provider';
import { AccessTokenService } from '../../src/modules/auth/services/access-token.service';
import { FakeJointInvitationMailer } from '../../src/modules/joint/email/fake-invitation-mailer';
import { JOINT_INVITATION_MAILER } from '../../src/modules/joint/email/joint-invitation-mailer';
import { cleanA3Tables } from './a3-cleanup';
import { assertDestructiveTestDatabaseAllowed } from './e2e-db-guard';

export const REFRESH_COOKIE = 'sf_refresh';
export const CSRF_COOKIE = 'sf_csrf';

const TEST_RESET_APPEND_ONLY_GUARDS = [
  ['corporate_details_revisions', 'corporate_details_revisions_immutable_trigger'],
  ['corporate_profile_revisions', 'corporate_profile_revisions_append_only'],
  ['account_type_recovery_audits', 'account_type_recovery_audits_append_only'],
  ['verification_consent_events', 'verification_consent_events_immutable_trigger'],
  ['provider_verification_attempts', 'provider_verification_attempts_immutable_trigger'],
  ['provider_verification_evidence_events', 'provider_verification_evidence_events_immutable_trigger'],
  ['verification_documents', 'verification_documents_immutable_trigger'],
  ['verification_document_events', 'verification_document_events_immutable_trigger'],
  ['application_staff_review_events', 'application_staff_review_events_immutable_trigger'],
  ['onboarding_application_history', 'onboarding_application_history_no_mutation_trigger'],
  ['corporate_kyc_document_events', 'corporate_kyc_document_events_immutable_trigger'],
  ['corporate_application_submissions', 'corporate_application_submissions_immutable_trigger'],
  ['corporate_kyc_documents', 'corporate_kyc_documents_immutable_trigger'],
] as const;

const TEST_RESET_TRUNCATE_GUARDS = [
  ['joint_account_members', 'joint_account_members_no_truncate_trigger'],
  ['verification_rulesets', 'verification_rulesets_no_truncate_trigger'],
  ['verification_ruleset_versions', 'verification_ruleset_versions_no_truncate_trigger'],
  ['verification_subject_definitions', 'verification_subject_definitions_no_truncate_trigger'],
  ['verification_check_definitions', 'verification_check_definitions_no_truncate_trigger'],
  ['accepted_evidence_source_definitions', 'accepted_evidence_source_definitions_no_truncate_trigger'],
  ['conditional_document_requirement_definitions', 'conditional_document_requirement_definitions_no_truncate_trigger'],
  ['onboarding_application_ruleset_bindings', 'onboarding_application_ruleset_bindings_no_truncate_trigger'],
  ['application_ruleset_binding_events', 'application_ruleset_binding_events_no_truncate_trigger'],
  ['onboarding_application_ruleset_pins', 'onboarding_application_ruleset_pins_no_truncate_trigger'],
  ['application_verification_snapshots', 'application_verification_snapshots_no_truncate_trigger'],
  ['application_verification_subject_snapshots', 'application_verification_subject_snapshots_no_truncate_trigger'],
  ['application_verification_requirements', 'application_verification_requirements_no_truncate_trigger'],
  ['verification_consent_events', 'verification_consent_events_no_truncate_trigger'],
  ['provider_verification_attempts', 'provider_verification_attempts_no_truncate_trigger'],
  ['provider_verification_evidence_events', 'provider_verification_evidence_events_no_truncate_trigger'],
  ['verification_documents', 'verification_documents_no_truncate_trigger'],
  ['verification_document_events', 'verification_document_events_no_truncate_trigger'],
  ['application_staff_review_events', 'application_staff_review_events_no_truncate_trigger'],
  ['corporate_kyc_document_events', 'corporate_kyc_document_events_no_truncate_trigger'],
  ['corporate_application_submissions', 'corporate_application_submissions_no_truncate_trigger'],
  ['corporate_kyc_documents', 'corporate_kyc_documents_no_truncate_trigger'],
] as const;

export interface TestApp {
  app: INestApplication;
  server: any; // supertest App (http.Server)
  prisma: PrismaService;
  mailer: FakeEmailProvider;
  jointMailer: FakeJointInvitationMailer;
}

/**
 * Admin A1 item 14: investor login now refuses non-INVESTOR users and the
 * access-token guard rejects a role claim that differs from the current DB
 * role. Tests that need a STAFF/ADMIN principal therefore log in as an
 * investor, elevate the user out-of-band (there is no staff-registration
 * surface) and receive an access token carrying the new role for the SAME
 * live session — exactly what an outstanding token would look like after a
 * role change. Role-based 403 coverage is preserved; nothing is weakened.
 */
export async function elevateAfterLogin(
  t: TestApp,
  userId: string,
  investorAccessToken: string,
  role: UserRole | 'STAFF' | 'ADMIN',
): Promise<string> {
  const tokens = t.app.get(AccessTokenService);
  const principal = await tokens.verify(investorAccessToken);
  if (principal.userId !== userId) throw new Error('elevateAfterLogin: token does not belong to the user.');
  await t.prisma.user.update({ where: { id: userId }, data: { role: role as UserRole } });
  return tokens.sign({ userId, sessionId: principal.sessionId, role: role as UserRole });
}

/** Boots the real AppModule with the EMAIL_PROVIDER driven to the test fake.
 * `extras.controllers` mounts test-only probe controllers (e.g. guard security
 * probes) — production routes are never modified by this hook. */
export async function createTestApp(
  extras: {
    controllers?: Parameters<typeof Test.createTestingModule>[0]['controllers'];
    imports?: Parameters<typeof Test.createTestingModule>[0]['imports'];
    providerOverrides?: Array<{ provide: unknown; useValue: unknown }>;
  } = {},
): Promise<TestApp> {
  const mailer = new FakeEmailProvider();
  const jointMailer = new FakeJointInvitationMailer();
  // Hardening T9 (H-13): opt-in least-privilege mode. When ADMIN_TEST_APP_DATABASE_URL is set, the APPLICATION
  // connects with that (non-owner) role while `prisma` returned to the test stays an owner connection for fixtures,
  // cleanup and CLI operations. Both URLs are fused to the loopback starfetch_test database.
  const ownerDatabaseUrl = process.env.DATABASE_URL;
  const appDatabaseUrl = withPoolSettingsFrom(process.env.ADMIN_TEST_APP_DATABASE_URL?.trim() || undefined, ownerDatabaseUrl);
  if (appDatabaseUrl) {
    assertDestructiveTestDatabaseAllowed(appDatabaseUrl);
    assertDestructiveTestDatabaseAllowed(ownerDatabaseUrl);
    process.env.DATABASE_URL = appDatabaseUrl;
  }
  let builder = Test.createTestingModule({
    imports: [AppModule, ...(extras.imports ?? [])],
    controllers: extras.controllers ?? [],
  });
  for (const override of extras.providerOverrides ?? []) {
    builder = builder.overrideProvider(override.provide as any).useValue(override.useValue);
  }
  let moduleFixture: TestingModule;
  let app: INestApplication;
  try {
    moduleFixture = await builder
      .overrideProvider(EMAIL_PROVIDER)
      .useValue(mailer)
      .overrideProvider(JOINT_INVITATION_MAILER)
      .useValue(jointMailer)
      .compile();

    app = moduleFixture.createNestApplication({ bodyParser: false });
    configureApp(app);
    await app.init();
  } finally {
    if (appDatabaseUrl) process.env.DATABASE_URL = ownerDatabaseUrl;
  }

  let prisma = moduleFixture.get(PrismaService);
  if (appDatabaseUrl) {
    try {
      prisma = await splitFixtureConnection(app, prisma, appDatabaseUrl, ownerDatabaseUrl!);
    } catch (error) {
      await app.close();
      throw error;
    }
  }

  return {
    app,
    server: app.getHttpServer(),
    prisma,
    mailer,
    jointMailer,
  };
}

/**
 * A suite may size the application pool through DATABASE_URL (e.g. `connection_limit=12` for the concurrency
 * tests). The restricted app URL inherits those pool settings unless it sets them itself, so both modes run the
 * same scenario.
 */
function withPoolSettingsFrom(appUrl: string | undefined, sourceUrl: string | undefined): string | undefined {
  if (!appUrl || !sourceUrl) return appUrl;
  const app = new URL(appUrl);
  const source = new URL(sourceUrl);
  for (const name of ['connection_limit', 'pool_timeout']) {
    const v = source.searchParams.get(name);
    if (v !== null && !app.searchParams.has(name)) app.searchParams.set(name, v);
  }
  return app.toString();
}

/** Verifies the app really runs as the restricted role, then returns an owner connection for fixtures (closed with the app). */
async function splitFixtureConnection(
  app: INestApplication,
  appPrisma: PrismaService,
  appDatabaseUrl: string,
  ownerDatabaseUrl: string,
): Promise<PrismaService> {
  const expected = decodeURIComponent(new URL(appDatabaseUrl).username);
  const [identity] = await appPrisma.$queryRaw<Array<{ db_user: string; db: string }>>`SELECT current_user AS db_user, current_database() AS db`;
  if (identity?.db_user !== expected || identity.db_user === decodeURIComponent(new URL(ownerDatabaseUrl).username) || identity.db !== 'starfetch_test') {
    throw new Error(`ADMIN_TEST_APP_DATABASE_URL was not applied: the app connected as ${identity?.db_user ?? '?'} (expected ${expected}).`);
  }
  const fixture = new PrismaService({ getOrThrow: () => ownerDatabaseUrl } as unknown as ConfigService);
  await fixture.$connect();
  const close = app.close.bind(app);
  app.close = async () => {
    try {
      await close();
    } finally {
      await fixture.$disconnect();
    }
  };
  return fixture;
}

/** Removes all identity rows in FK-safe order (test isolation).
 * FAIL-CLOSED pre-merge safeguard: refuses to run unless the resolved
 * DATABASE_URL is the designated local starfetch_test database. */
export async function cleanDatabase(prisma: PrismaService): Promise<void> {
  assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
  await prisma.$transaction(async (tx) => {
    // URL shape is only a precondition. Confirm the live PostgreSQL endpoint's
    // identity on this transaction connection before any destructive statement.
    const identity = await tx.$queryRaw<Array<{ db: string; host: string; db_user: string }>>`
      SELECT current_database() AS db, host(inet_server_addr()) AS host, current_user AS db_user
    `;
    if (
      identity.length !== 1 ||
      identity[0].db !== 'starfetch_test' ||
      !['127.0.0.1', '::1'].includes(identity[0].host) ||
      identity[0].db_user !== 'starfetch_test_role'
    ) {
      throw new Error('Refusing cleanup: live PostgreSQL identity is not the designated isolated starfetch_test target.');
    }

    // Phase A3: account-of-record rows reference users/portfolios/approvals (RESTRICT) — emptied first.
    await cleanA3Tables(tx);

    // This helper is the only exception to the database TRUNCATE guards. It
    // runs solely after live DB identity verification inside this isolated test
    // transaction. These identifiers are compile-time constants, never input.
    for (const [table, trigger] of TEST_RESET_APPEND_ONLY_GUARDS) {
      await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
    }
    for (const [table, trigger] of TEST_RESET_TRUNCATE_GUARDS) {
      await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
    }

    // Newly protected provider/document/review rows must be deleted child-first
    // inside this identity-verified isolated-test transaction before their
    // immutable requirement/snapshot parents are reset.
    await tx.providerVerificationEvidenceEvent.deleteMany();
    await tx.providerVerificationAttempt.deleteMany();
    await tx.verificationConsentEvent.deleteMany();
    await tx.applicationStaffReviewEvent.deleteMany();
    await tx.verificationDocumentEvent.deleteMany();
    await tx.verificationDocument.deleteMany();
    // Corporate KYC document audit/submission rows reference documents, which
    // reference applications and users: delete child-first.
    await tx.corporateKycDocumentEvent.deleteMany();
    await tx.corporateApplicationSubmission.deleteMany();
    await tx.corporateKycDocument.deleteMany();

    // Keep all cleanup in one transaction. The canonical-details guard is
    // deferred until commit; deleting the detail row and then its application
    // atomically satisfies that invariant without weakening the production DB
    // constraint or leaving partially-cleaned test state.
    // Published synthetic versions are immutable by row triggers. TRUNCATE is
    // confined to this positively-identified local test DB reset; all tables
    // that reference one another are listed together to retain FK checks.
    await tx.$executeRaw`TRUNCATE TABLE
      "provider_verification_evidence_events",
      "provider_verification_attempts",
      "verification_consent_events",
      "verification_document_events",
      "verification_documents",
      "application_staff_review_events",
      "application_verification_requirements",
      "application_verification_subject_snapshots",
      "application_verification_snapshots",
      "application_ruleset_binding_events",
      "onboarding_application_ruleset_pins",
      "onboarding_application_ruleset_bindings",
      "accepted_evidence_source_definitions",
      "verification_check_definitions",
      "verification_subject_definitions",
      "conditional_document_requirement_definitions",
      "verification_ruleset_versions",
      "verification_rulesets"
    `;
    for (const [table, trigger] of TEST_RESET_TRUNCATE_GUARDS) {
      await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
    }
    await tx.corporateDraftIdempotencyKey.deleteMany();
    await tx.corporateDraftCreation.deleteMany();
    await tx.corporateProfileRevision.deleteMany();
    await tx.corporateProfile.deleteMany();
    await tx.accountTypeRecoveryAudit.deleteMany();
    await tx.corporateApplicantProfile.deleteMany();
    await tx.onboardingApplicationHistory.deleteMany();
    await tx.corporateDetailsRevision.deleteMany();
    await tx.corporateOnboardingDetails.deleteMany();
    await tx.onboardingApplication.deleteMany();
    await tx.corporateAccount.deleteMany();

    // Phase 3B joint tables first (children of users/joint_accounts). The
    // joint-account row is deleted AFTER portfolios:Portfolio→JointAccount is
    // ON DELETE RESTRICT by design.
    await tx.jointAccountInvitation.deleteMany();
    await tx.jointAccountMember.deleteMany();
    await tx.holding.deleteMany();
    await tx.transaction.deleteMany();
    await tx.portfolio.deleteMany();
    await tx.jointAccount.deleteMany();
    await tx.refreshToken.deleteMany();
    await tx.authSession.deleteMany();
    await tx.emailVerificationChallenge.deleteMany();
    await tx.investorProfile.deleteMany();
    await tx.user.deleteMany();
    for (const [table, trigger] of TEST_RESET_APPEND_ONLY_GUARDS) {
      await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
    }
  }, { maxWait: 5_000, timeout: 60_000 });
}

export interface ParsedCookie {
  value: string;
  flags: string;
}

/** name → { value, raw-flag-string } from a supertest response's Set-Cookie. */
export function cookieJar(res: Response): Map<string, ParsedCookie> {
  const jar = new Map<string, ParsedCookie>();
  const headers = res.headers['set-cookie'] as unknown as string[] | undefined;
  for (const header of headers ?? []) {
    const [pair, ...flags] = header.split(';');
    const eq = pair.indexOf('=');
    jar.set(pair.slice(0, eq).trim(), {
      value: decodeURIComponent(pair.slice(eq + 1).trim()),
      flags: flags.join(';'),
    });
  }
  return jar;
}
