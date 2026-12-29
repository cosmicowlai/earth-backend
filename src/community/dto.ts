import { moderationActions, type ModerationAction } from './report-moderation';
import { reactions } from './message-store';
import { Transform, Type } from 'class-transformer';
import {
  IsEmail,
  IsArray,
  ArrayMaxSize,
  ArrayUnique,
  IsUUID,
  Matches,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsObject,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';
import { allowedInterests } from './interests';
import { ValidationPipe } from '@nestjs/common';
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
export const requestDtoType = Symbol('request DTO');
export const validate = (expectedType: new () => object) =>
  Object.assign(
    new ValidationPipe({
      expectedType,
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
    { [requestDtoType]: expectedType },
  );
export class LoginDto {
  @Transform(trim) @IsEmail() @Length(3, 254) email!: string;
  @IsString() @Length(10, 128) password!: string;
}
export class RegisterDto extends LoginDto {
  @Transform(trim) @IsString() @Length(2, 50) name!: string;
  @IsOptional() @Transform(trim) @IsString() @Length(2, 100) city?: string;
  @IsOptional() @IsNumber() @Min(-90) @Max(90) latitude?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) longitude?: number;
}
export class MessageDto {
  @Transform(trim) @IsString() @Length(1, 2000) text!: string;
}
export class ChatReportDto extends MessageDto {
  @IsOptional() @IsInt() @Min(1) messageId?: number;
  @IsOptional() @Transform(trim) @IsString() @Length(1, 2000) excerpt?: string;
}
export class ReportDecisionDto {
  @IsIn(moderationActions) action!: ModerationAction;
  @IsOptional() @Transform(trim) @IsString() @Length(0, 2000) remarks?: string;
}
export class MessagingKeyDto {
  @Matches(/^[A-Za-z0-9_-]{87}$/) publicKey!: string;
}
export class EncryptedMessageDto {
  @Transform(trim) @IsString() @Length(1, 11000) text!: string;
}
export class ChatMessageDto extends EncryptedMessageDto {
  @IsOptional() @IsInt() @Min(1) replyTo?: number;
  @IsOptional() @IsUUID('4') clientMessageId?: string;
}
export class GroupMessageDto extends ChatMessageDto {
  @IsObject() keys!: Record<string, unknown>;
}
export class ProfileContactDto {
  @IsOptional() @Transform(trim) @IsString() @Length(1, 11000) text?: string;
}
export class MessageActionDto {
  @IsIn(['react', 'unsend', 'delete-for-you']) action!:
    'react' | 'unsend' | 'delete-for-you';
  @IsOptional() @IsIn(reactions) reaction?: (typeof reactions)[number] | null;
}
export class RequestDto extends EncryptedMessageDto {
  @IsInt() @Min(1) @Max(29) seats!: number;
}
export class DecisionDto {
  @IsIn(['accepted', 'declined']) status!: 'accepted' | 'declined';
  @IsOptional() @Transform(trim) @IsString() @Length(0, 11000) text?: string;
}
export class CitySearchDto {
  @Transform(trim) @IsString() @Length(2, 100) q!: string;
}

export class CityListsDto {
  @IsOptional() @Matches(/^[A-Z]{2}$/) country?: string;
  @IsOptional() @IsIn(['discover', 'quickies']) mode?: 'discover' | 'quickies';
  @IsOptional() @Transform(trim) @IsString() @Length(1, 100) selected?: string;
  @IsOptional() @Matches(/^[A-Z]{2}$/) selectedCountry?: string;
}

export class NearbyDto {
  @IsOptional() @Transform(trim) @IsString() @Length(0, 100) city?: string;
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;
}

export class PublisherDistanceQueryDto extends NearbyDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000000)
  offset?: number;
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  originCity?: string;
  @IsOptional()
  @Matches(/^[A-Z]{2}$/)
  originCountry?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(500)
  radiusKm?: number;
  @IsOptional()
  @IsIn(['true'])
  aroundYou?: 'true';
  @IsOptional()
  @IsIn(['true'])
  featured?: 'true';
}

export class SelectedCityDto {
  @Transform(trim) @IsString() @Length(1, 100) city!: string;
  @IsOptional() @Matches(/^[A-Z]{2}$/) countryCode?: string;
}

export class DiscoveryQueryDto extends PublisherDistanceQueryDto {
  @IsOptional()
  @IsIn(['true'])
  recommended?: 'true';
}

export class ProfileDto {
  @Transform(trim) @IsString() @Length(0, 1200) bio!: string;
  @IsArray()
  @ArrayMaxSize(5)
  @ArrayUnique()
  @IsIn(allowedInterests, { each: true })
  interests!: string[];
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? value.map((language: unknown) => trim({ value: language }))
      : value,
  )
  @IsArray()
  @ArrayMaxSize(20)
  @ArrayUnique()
  @IsString({ each: true })
  @Length(1, 60, { each: true })
  languages?: string[];
  @IsOptional() @Matches(/^\/api\/media\/[0-9a-f-]{36}$/) avatarUrl?:
    string | null;
  @IsOptional() @Matches(/^\/api\/media\/[0-9a-f-]{36}$/) coverUrl?:
    string | null;
}
export class ReviewDto {
  @IsUUID('4') tripId!: string;
  @IsInt() @Min(1) @Max(5) rating!: number;
  @Transform(trim) @IsString() @Length(20, 1000) text!: string;
}

export class ReviewPageDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10) limit = 5;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(1000000) offset = 0;
}

export class VerificationDecisionDto {
  @IsOptional() @Transform(trim) @IsString() @Length(10, 2000) reason?: string;
}

export class PlanReasonDto extends EncryptedMessageDto {
  @IsOptional() @IsObject() group?: {
    text: string;
    keys: Record<string, unknown>;
  };
}
