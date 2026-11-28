import { Transform } from 'class-transformer';
import { IsEmail, IsIn, IsInt, IsString, IsUUID, Matches, MaxLength, Min, MinLength } from 'class-validator';
import { STEP_UP_OPERATIONS } from '../services/staff-mfa-management.service';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class StaffLoginDto {
  @Transform(trim)
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(256)
  password!: string;
}

export class MfaVerifyDto {
  @IsIn(['totp'])
  method!: string;

  @Matches(/^[0-9]{6}$/)
  code!: string;
}

export class RecoveryCodeDto {
  /** 12 base32 characters; hyphens/spaces and lower case are tolerated and normalised server-side. */
  @IsString()
  @Matches(/^[A-Za-z2-7]{4}[-\s]?[A-Za-z2-7]{4}[-\s]?[A-Za-z2-7]{4}$/)
  code!: string;
}

export class EnrolDto {
  @IsIn(['totp'])
  method!: string;

  @Matches(/^[0-9]{8}$/)
  enrolmentPin!: string;
}

export class EnrolConfirmDto {
  @IsUUID()
  enrolmentId!: string;

  @Matches(/^[0-9]{6}$/)
  code!: string;
}

export class StepUpStartDto {
  @IsIn(Object.values(STEP_UP_OPERATIONS))
  operation!: string;

  @IsIn(['staff_account', 'staff_mfa_factor'])
  targetType!: string;

  @IsUUID()
  targetId!: string;

  @IsInt()
  @Min(1)
  targetVersion!: number;

  /** Hex SHA-256 of the exact body bytes of the protected request (SHA-256 of "" for an empty body). */
  @Matches(/^[0-9a-f]{64}$/)
  payloadHash!: string;
}

export class StepUpVerifyDto {
  @IsUUID()
  challengeId!: string;

  @Matches(/^[0-9]{6}$/)
  code!: string;
}

export class InvitationTokenDto {
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  invitationToken!: string;
}

export class InvitationAcceptDto {
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  invitationToken!: string;

  @IsString()
  @MinLength(12)
  @MaxLength(256)
  password!: string;
}

export class PasswordResetRequestDto {
  @Transform(trim)
  @IsEmail()
  @MaxLength(254)
  email!: string;
}

export class PasswordResetCompleteDto {
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  resetToken!: string;

  @IsString()
  @MinLength(12)
  @MaxLength(256)
  newPassword!: string;

  /** Current authenticator code. Recovery codes are NOT accepted for reset (D-20: reset never bypasses MFA). */
  @Matches(/^[0-9]{6}$/)
  code!: string;
}
