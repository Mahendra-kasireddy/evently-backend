import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  EVENT_SETTINGS,
  TIMES_OF_DAY,
  VENUE_STATUSES,
  type EventSetting,
  type TimeOfDay,
  type VenueStatus,
} from '../schemas/event-specs.schema';

/** The event's specifics, as the Plan wizard collects them. All optional. */
export class EventSpecsDto {
  @IsOptional()
  @IsIn([...VENUE_STATUSES, ''])
  venue?: VenueStatus | '';

  @IsOptional()
  @IsString()
  @MaxLength(120)
  venueName?: string;

  @IsOptional()
  @IsIn([...EVENT_SETTINGS, ''])
  setting?: EventSetting | '';

  @IsOptional()
  @IsIn([...TIMES_OF_DAY, ''])
  timeOfDay?: TimeOfDay | '';

  @IsOptional()
  @IsString()
  @MaxLength(60)
  style?: string;
}
