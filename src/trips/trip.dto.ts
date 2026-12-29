import { PublisherDistanceQueryDto } from '../community/dto';
import { Transform, Type } from 'class-transformer';
import {
  IsString,
  Length,
  Matches,
  IsInt,
  Min,
  Max,
  IsBoolean,
  IsIn,
  IsOptional,
  IsUUID,
  IsNumber,
  MaxLength,
  IsArray,
  ArrayMaxSize,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
export const currencies = ['USD', 'EUR', 'GBP', 'INR', 'AUD', 'JPY'] as const;
export const styles = [
  'Adventure',
  'Relaxed',
  'Culture',
  'Nature',
  'City break',
  'Nightlife',
  'Spiritual',
  'International',
] as const;
export const stays = [
  'Hostel',
  'Hotel',
  'Apartment',
  'Camping',
  'Mixed',
] as const;

export class CreateTripDto {
  @IsOptional() @IsBoolean() womenOnly?: boolean;
  @Transform(trim)
  @IsString()
  @Length(5, 100)
  title!: string;

  @Transform(trim)
  @IsString()
  @Length(2, 100)
  location!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(2, 160)
  meetingPoint?: string;

  @Transform(trim)
  @IsString()
  @Length(2, 50)
  organizer!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(20, 2000)
  description?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(10, 3000)
  itinerary?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(0, 1000)
  included?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(0, 1000)
  excluded?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(2, 200)
  transport?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(2, 100)
  languages?: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  startDate!: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  endDate?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  budget?: number | null;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  costAccommodation?: number | null;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  costTransport?: number | null;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  costFood?: number | null;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @IsIn(
    [
      'Group trip',
      'Road trip',
      'Nature',
      'Adventure',
      'Culture',
      'City break',
      'Relaxed',
    ],
    { each: true },
  )
  tags?: string[];
  @IsOptional()
  @IsIn(currencies)
  currency?: string;
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(30)
  groupSize?: number;
  @IsOptional()
  @IsIn(styles)
  style?: string;
  @IsOptional()
  @IsIn(stays)
  accommodation?: string;
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  requirements?: string;
  @IsOptional()
  @IsUUID('4')
  travelerKey?: string;
  @Transform(trim)
  @IsString()
  @Length(2, 100)
  origin!: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @Matches(/^\/api\/media\/[0-9a-f-]{36}$/, { each: true })
  photos?: string[];
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(29)
  initialMembers?: number;
}

export class TripFiltersDto extends PublisherDistanceQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  minBudget?: number;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(100) origin?: string;
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  destination?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2)
  @Max(30)
  maxPeople?: number;
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.split(',') : value,
  )
  @IsArray()
  @ArrayMaxSize(5)
  @IsIn(['Nature', 'Adventure', 'Nightlife', 'Spiritual', 'International'], {
    each: true,
  })
  categories?: string[];
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(5)
  minRating?: number;
  @IsOptional() @IsIn(['Car', 'Flight', 'Bike', 'Bus', 'Train']) mode?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  location?: string;
  @IsOptional()
  @IsIn(currencies)
  currency?: string;
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(10000000)
  maxBudget?: number;
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(366)
  maxDays?: number;
  @IsOptional()
  @IsIn(styles)
  style?: string;
  @IsOptional()
  @IsIn(stays)
  accommodation?: string;
  @IsOptional()
  @IsIn(['true', 'false'])
  openOnly?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(29)
  members?: number;
}

export class JoinTripDto {
  @IsUUID('4')
  travelerKey!: string;
  @Transform(trim)
  @IsString()
  @Length(2, 50)
  name!: string;
}
export class LeaveTripDto {
  @IsUUID('4')
  travelerKey!: string;
}
