import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RequestQuoteFromOrganizerDto } from './dto/request-quote-from-organizer.dto';
import { EMPTY_SPECS, specsOf } from './schemas/event-specs.schema';

describe('event specs', () => {
  it('reads a request written before specs existed as empty', () => {
    expect(specsOf(undefined)).toEqual(EMPTY_SPECS);
  });

  it('keeps a venue name only when the venue is booked', () => {
    expect(specsOf({ venue: 'need', venueName: 'Taj Krishna' }).venueName).toBe('');
    expect(specsOf({ venue: 'booked', venueName: ' Taj Krishna ' }).venueName).toBe('Taj Krishna');
  });

  it('accepts known values and refuses unknown ones', () => {
    const ok = plainToInstance(RequestQuoteFromOrganizerDto, {
      occasion: 'Wedding',
      organizerIds: ['64b7f0c2a1b2c3d4e5f60718'],
      specs: {
        venue: 'booked',
        venueName: 'Taj',
        setting: 'outdoor',
        timeOfDay: 'evening',
        style: 'Traditional',
      },
    });
    expect(validateSync(ok)).toHaveLength(0);

    const bad = plainToInstance(RequestQuoteFromOrganizerDto, {
      occasion: 'Wedding',
      organizerIds: ['64b7f0c2a1b2c3d4e5f60718'],
      specs: { venue: 'castle', timeOfDay: 'midnight' },
    });
    expect(validateSync(bad).length).toBeGreaterThan(0);
  });
});
