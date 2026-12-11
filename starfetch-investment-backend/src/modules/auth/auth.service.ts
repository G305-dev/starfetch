import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InvestorProfile, PrimaryAccountType, Prisma, User, UserRole } from '@prisma/client';
import { ERROR_CODES } from '../../common/errors/error-codes';
import { maskEmail, normalizeEmail } from '../../common/utils/email-mask';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { AccessTokenService } from './services/access-token.service';
import { EmailVerificationService, IssuedChallenge } from './services/email-verification.service';
import { PasswordService } from './services/password.service';
import { SessionBundle, SessionService } from './services/session.service';

export interface SafeUser {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  emailVerified: boolean;
  role: UserRole;
  /** Safe account family; null means legacy classification requires review. */
  primaryAccountType?: PrimaryAccountType | null;
  /** Present only for the authenticated Corporate applicant. */
  companyName?: string;
  companyPhoneNumber?: string;
  /** Server-derived allowed contexts; never reflects a UI selector value. */
  authorizedContexts?: Array<'INDIVIDUAL' | 'CORPORATE' | 'JOINT'>;
  jointMembershipCount?: number;
}

export interface RegisterResult {
  data: {
    userId: string;
    verificationId: string;
    email: string;
    emailVerified: false;
    nextAction: 'VERIFY_EMAIL';
  };
}

export interface LoginResult {
  data: {
    accessToken: string;
    expiresInSeconds: number;
    user: SafeUser;
  };
  session: SessionBundle;
}

export interface RefreshResult {
  data: {
    accessToken: string;
    expiresInSeconds: number;
  };
  session: SessionBundle;
}

/**
 * Authentication/identity orchestration. Client-neutral: services know
 * nothing about cookies — the HTTP controller layer alone decides where the
 * refresh credential and CSRF token travel (browser cookies now; platform
 * secure storage for the future mobile app).
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly passwords: PasswordService,
    private readonly verification: EmailVerificationService,
    private readonly sessions: SessionService,
    private readonly accessTokens: AccessTokenService,
  ) {}

  /**
   * Applicant registration — atomically creates the INVESTOR-role auth user,
   * optional Individual InvestorProfile, and email-verification challenge.
   * CORPORATE is only onboarding intent and never a caller-controlled role.
   * Registration NEVER issues a session or marks email verified; STAFF/ADMIN
   * self-registration remains impossible.
   */
  async register(dto: RegisterDto): Promise<RegisterResult> {
    if ((dto.registrationType ?? 'INDIVIDUAL') === 'CORPORATE' && (dto.firstName !== undefined || dto.lastName !== undefined)) {
      throw new HttpException({ code: ERROR_CODES.VALIDATION_FAILED, message: 'Individual name fields are not accepted for Corporate registration.' }, HttpStatus.BAD_REQUEST);
    }
    if ((dto.registrationType ?? 'INDIVIDUAL') === 'INDIVIDUAL' && (dto.companyName !== undefined || dto.companyPhoneNumber !== undefined)) {
      throw new HttpException({ code: ERROR_CODES.VALIDATION_FAILED, message: 'Corporate applicant fields are not accepted for Individual registration.' }, HttpStatus.BAD_REQUEST);
    }
    const email = dto.email.trim();
    const normalizedEmail = normalizeEmail(email);
    const passwordHash = await this.passwords.hash(dto.password);

    let outcome: { user: User; challenge: IssuedChallenge };
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: { email, normalizedEmail, passwordHash, role: UserRole.INVESTOR, primaryAccountType: (dto.registrationType ?? 'INDIVIDUAL') === 'CORPORATE' ? PrimaryAccountType.CORPORATE : PrimaryAccountType.INDIVIDUAL },
        });
        if ((dto.registrationType ?? 'INDIVIDUAL') === 'CORPORATE') {
          if (!dto.companyName || !dto.companyPhoneNumber) {
            throw new HttpException(
              { code: ERROR_CODES.VALIDATION_FAILED, message: 'Company name and company phone number are required for Corporate registration.' },
              HttpStatus.BAD_REQUEST,
            );
          }
          await tx.corporateApplicantProfile.create({
            data: { userId: user.id, companyName: dto.companyName.trim(), companyPhoneNumber: dto.companyPhoneNumber.trim() },
          });
        } else {
          // The DTO requires these fields for the backwards-compatible default
          // Individual flow. Corporate auth users intentionally have no
          // InvestorProfile and acquire Corporate ownership only via O2.
          if (!dto.firstName || !dto.lastName) {
            throw new HttpException(
              { code: ERROR_CODES.VALIDATION_FAILED, message: 'First and last name are required for Individual registration.' },
              HttpStatus.BAD_REQUEST,
            );
          }
          await tx.investorProfile.create({
            data: { userId: user.id, firstName: dto.firstName.trim(), lastName: dto.lastName.trim() },
          });
        }
        const challenge = await this.verification.createChallenge(tx, user.id);
        return { user, challenge };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        // Same public outcome regardless of the existing account's state.
        throw new HttpException(
          { code: ERROR_CODES.CONFLICT, message: 'An account with this email address already exists.' },
          HttpStatus.CONFLICT,
        );
      }
      throw error;
    }

    // Post-commit delivery: account persists even if mail transport fails
    // (the client can use the resend endpoint).
    await this.verification.sendCode(outcome.user.email, outcome.challenge);
    this.logger.log(`Registered ${dto.registrationType === 'CORPORATE' ? 'corporate applicant' : 'individual investor'} ${outcome.user.id} (${maskEmail(email)}).`);

    return {
      data: {
        userId: outcome.user.id,
        verificationId: outcome.challenge.challengeId,
        email: maskEmail(email),
        emailVerified: false,
        nextAction: 'VERIFY_EMAIL',
      },
    };
  }

  async verifyEmail(verificationId: string, code: string) {
    const result = await this.verification.verify(verificationId, code);
    return { data: { ...result, nextAction: 'LOGIN' as const } };
  }

  async resendVerification(verificationId: string) {
    const result = await this.verification.resend(verificationId);
    return { data: result };
  }

  async login(dto: LoginDto): Promise<LoginResult> {
    const normalizedEmail = normalizeEmail(dto.email);
    const user = await this.prisma.user.findUnique({
      where: { normalizedEmail },
      include: { investorProfile: true, corporateApplicantProfile: true, jointMemberships: { select: { id: true } }, initiatedOnboardingApplications: { where: { kind: 'CORPORATE', ownerCorporateAccountId: { not: null } }, select: { id: true }, take: 100 }, investorDeactivation: { select: { id: true } } },
    });

    // Identical public outcome for unknown email vs wrong password, with
    // equalized Argon2 verification time (no user-existence oracle).
    const passwordOk = await this.passwords.verifyOrEqualize(user?.passwordHash, dto.password);
    // Admin A1 item 14: the investor login never authenticates a STAFF/ADMIN
    // user. Same generic 401 as a wrong password, decided after the
    // equalized Argon2 verification, so role is not an oracle either. Staff
    // authenticate only through /api/v1/admin/auth (password + MFA).
    // Admin A3: a deactivated investor (approved maker-checker deactivation) gets the same generic 401, decided after
    // the equalized verification, so deactivation is not an oracle either.
    if (!user || !passwordOk || user.role !== UserRole.INVESTOR || user.investorDeactivation) {
      throw new HttpException(
        { code: ERROR_CODES.INVALID_CREDENTIALS, message: 'We could not sign you in with those details.' },
        HttpStatus.UNAUTHORIZED,
      );
    }

    if (!user.emailVerifiedAt) {
      const verificationId = await this.verification.latestChallengeIdFor(user.id);
      throw new HttpException(
        {
          code: ERROR_CODES.EMAIL_NOT_VERIFIED,
          message: 'Please verify your email address before signing in.',
          context: {
            ...(verificationId ? { verificationId } : {}),
            email: maskEmail(user.email),
          },
        },
        HttpStatus.FORBIDDEN,
      );
    }

    const session = await this.sessions.establish(user.id);
    const accessToken = await this.accessTokens.sign({
      userId: user.id,
      role: user.role,
      sessionId: session.sessionId,
    });
    this.logger.log(`Login succeeded for ${maskEmail(user.email)} (session ${session.sessionId}).`);

    return {
      data: {
        accessToken,
        expiresInSeconds: this.accessTokens.ttlSeconds,
        user: this.safeUser(user),
      },
      session,
    };
  }

  async refresh(
    rawRefresh: string | undefined,
    csrfCookie: string | undefined,
    csrfHeader: string | undefined,
  ): Promise<RefreshResult> {
    const session = await this.sessions.rotate(rawRefresh, csrfCookie, csrfHeader);
    const user = await this.prisma.user.findUnique({ where: { id: session.userId }, include: { investorDeactivation: { select: { id: true } } } });
    if (!user) {
      throw new HttpException(INVALID_SESSION, HttpStatus.UNAUTHORIZED);
    }
    // Admin A3: a deactivated investor never refreshes; the session (and the credential just rotated) is revoked.
    if (user.investorDeactivation) {
      await this.sessions.revoke(session.sessionId, 'INVESTOR_DEACTIVATED');
      throw new HttpException(INVALID_SESSION, HttpStatus.UNAUTHORIZED);
    }
    // Admin A1 item 14: refresh never mints a STAFF/ADMIN access token. The
    // session (and the refresh credential just rotated) is revoked.
    if (user.role !== UserRole.INVESTOR) {
      await this.sessions.revoke(session.sessionId, 'NON_INVESTOR_REFRESH_DENIED');
      this.logger.warn(`Refresh denied for non-investor role; session ${session.sessionId} revoked.`);
      throw new HttpException(INVALID_SESSION, HttpStatus.UNAUTHORIZED);
    }
    const accessToken = await this.accessTokens.sign({
      userId: user.id,
      role: user.role,
      sessionId: session.sessionId,
    });
    return {
      data: { accessToken, expiresInSeconds: this.accessTokens.ttlSeconds },
      session,
    };
  }

  async logout(
    rawRefresh: string | undefined,
    csrfCookie: string | undefined,
    csrfHeader: string | undefined,
  ): Promise<void> {
    await this.sessions.terminate(rawRefresh, csrfCookie, csrfHeader);
  }

  /** Safe profile projection — never leaks hashes/normalized email/secrets. */
  safeUser(user: User & {
    investorProfile?: InvestorProfile | null;
    corporateApplicantProfile?: { companyName: string; companyPhoneNumber: string } | null;
    jointMemberships?: Array<{ id: string }>;
    initiatedOnboardingApplications?: Array<{ id: string }>;
  }): SafeUser {
    const contexts: Array<'INDIVIDUAL' | 'CORPORATE' | 'JOINT'> = [];
    const isInvestor = user.role === UserRole.INVESTOR;
    const canAccessIndividual =
      isInvestor &&
      user.primaryAccountType !== PrimaryAccountType.CORPORATE &&
      Boolean(user.investorProfile);

    const hasCorporateEvidence =
      Boolean(user.corporateApplicantProfile) ||
      (user.initiatedOnboardingApplications?.length ?? 0) > 0;

    const canAccessCorporate =
      isInvestor &&
      Boolean(user.emailVerifiedAt) &&
      user.primaryAccountType !== PrimaryAccountType.INDIVIDUAL &&
      (user.primaryAccountType === PrimaryAccountType.CORPORATE ||
        hasCorporateEvidence);

    const jointMembershipCount = user.jointMemberships?.length ?? 0;

    if (canAccessIndividual) contexts.push('INDIVIDUAL');
    if (canAccessCorporate) contexts.push('CORPORATE');
    if (canAccessIndividual && jointMembershipCount > 0) contexts.push('JOINT');
    return {
      id: user.id,
      // Corporate applicant accounts intentionally have no InvestorProfile;
      // keep the shared auth response shape stable with empty display names.
      firstName: user.investorProfile?.firstName ?? '',
      lastName: user.investorProfile?.lastName ?? '',
      email: user.email,
      emailVerified: Boolean(user.emailVerifiedAt),
      role: user.role,
      primaryAccountType: user.primaryAccountType ?? null,
      ...(user.corporateApplicantProfile ? {
        companyName: user.corporateApplicantProfile.companyName,
        companyPhoneNumber: user.corporateApplicantProfile.companyPhoneNumber,
      } : {}),
      authorizedContexts: contexts,
      jointMembershipCount,
    };
  }
}

const INVALID_SESSION = {
  code: ERROR_CODES.UNAUTHENTICATED,
  message: 'Session credential is invalid or expired. Please sign in again.',
} as const;
