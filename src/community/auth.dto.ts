import { Transform, Type } from 'class-transformer';
import {
  Equals,
  IsEmail,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  ValidateNested,
  IsObject,
} from 'class-validator';
import { communityRulesVersion } from './community-rules';
import { type CodePurpose } from './auth-delivery';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

class ContactDto {
  @IsOptional() @Transform(trim) @IsEmail() @Length(3, 254) email?: string;
  @IsOptional() @Matches(/^\+[1-9]\d{7,14}$/) phone?: string;
}

export class AuthCodeDto extends ContactDto {
  @IsIn(['signup', 'login', 'recovery']) purpose!: CodePurpose;
}

class PasswordDto extends ContactDto {
  @IsString() @Length(10, 128) password!: string;
}

export class PasswordLoginDto extends PasswordDto {}

export class CodeLoginDto extends ContactDto {
  @IsUUID('4') challengeId!: string;
  @Matches(/^\d{6}$/) code!: string;
}

export class RecoverDto extends CodeLoginDto {
  @IsString()
  @Length(15, 128)
  @Matches(/^[\s\S]{0,128}$/, {
    message: 'Password exceeds the maximum length.',
  })
  password!: string;
}

export class VerifiedRegisterDto {
  @IsUUID('4') signupToken!: string;
  @IsInt() @Min(18) @Max(130) age!: number;
  @Equals(communityRulesVersion) rulesVersion!: string;
  @IsIn(['woman', 'man', 'other', 'undisclosed']) gender!: string;
  @IsOptional()
  @IsString()
  @Length(15, 128)
  @Matches(/^[\s\S]{0,128}$/)
  password?: string;
  @Transform(trim) @IsString() @Length(2, 50) name!: string;
  @IsOptional() @Transform(trim) @IsString() @Length(2, 100) city?: string;
  @IsOptional() @IsNumber() @Min(-90) @Max(90) latitude?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) longitude?: number;
}

export class AccountCodeDto extends ContactDto {
  @IsIn(['account', 'link']) purpose!: 'account' | 'link';
  @IsOptional() @IsUUID('4') accountToken?: string;
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ContactDto)
  target?: ContactDto;
}

export class AccountLinkDto extends CodeLoginDto {
  @IsUUID('4') accountToken!: string;
}

export class AccountPasswordDto {
  @IsUUID('4') accountToken!: string;
  @IsString() @Length(15, 128) @Matches(/^[\s\S]{0,128}$/) password!: string;
}

export class NativeChallengeDto {
  @IsIn(['apple', 'google']) provider!: 'apple' | 'google';
}
export class NativeLoginDto extends NativeChallengeDto {
  @IsUUID('4') nonce!: string;
  @IsString() @Length(1, 16000) token!: string;
  @IsOptional() @Transform(trim) @IsString() @Length(1, 100) name?: string;
  @IsOptional() @IsBoolean() adultConfirmed?: boolean;
  @IsOptional() @IsString() @Length(1, 40) rulesVersion?: string;
}
