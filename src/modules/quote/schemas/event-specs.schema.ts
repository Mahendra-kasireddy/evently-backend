import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

/** Where the event is held, as far as the customer knows yet. */
export const VENUE_STATUSES = ['booked', 'need', 'home', 'unsure'] as const;
export const EVENT_SETTINGS = ['indoor', 'outdoor', 'both'] as const;
export const TIMES_OF_DAY = ['morning', 'afternoon', 'evening', 'night', 'full_day'] as const;

export type VenueStatus = (typeof VENUE_STATUSES)[number];
export type EventSetting = (typeof EVENT_SETTINGS)[number];
export type TimeOfDay = (typeof TIMES_OF_DAY)[number];

/**
 * The details an organizer needs to price an event beyond occasion, date,
 * place and headcount: whether there is a venue yet (and which), indoor or
 * outdoor, the time of day, and the style the customer has in mind.
 *
 * Every field is optional — '' is "not said" — so a brief written before
 * these existed reads the same as one where the customer skipped them.
 * Embedded (not referenced) on both the plan draft and the request, so the
 * organizer's copy never changes under them.
 */
@Schema({ _id: false })
export class EventSpecs {
  @Prop({ type: String, enum: [...VENUE_STATUSES, ''], default: '' })
  venue: VenueStatus | '';

  @Prop({ trim: true, default: '', maxlength: 120 })
  venueName: string;

  @Prop({ type: String, enum: [...EVENT_SETTINGS, ''], default: '' })
  setting: EventSetting | '';

  @Prop({ type: String, enum: [...TIMES_OF_DAY, ''], default: '' })
  timeOfDay: TimeOfDay | '';

  @Prop({ trim: true, default: '', maxlength: 60 })
  style: string;
}

export const EventSpecsSchema = SchemaFactory.createForClass(EventSpecs);

export const EMPTY_SPECS: EventSpecs = {
  venue: '',
  venueName: '',
  setting: '',
  timeOfDay: '',
  style: '',
};

/** A stored value, or the empty set for documents written before specs existed. */
export function specsOf(value: Partial<EventSpecs> | null | undefined): EventSpecs {
  return {
    venue: value?.venue ?? '',
    // A venue name only means something once a venue is booked.
    venueName: value?.venue === 'booked' ? (value?.venueName ?? '').trim() : '',
    setting: value?.setting ?? '',
    timeOfDay: value?.timeOfDay ?? '',
    style: (value?.style ?? '').trim(),
  };
}
