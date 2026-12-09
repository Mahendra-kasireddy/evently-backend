import { OccasionLookService, guessArt } from './occasion-look.service';

const model = (docs: unknown[]) =>
  ({ find: () => ({ lean: () => ({ exec: async () => docs }) }) }) as never;

describe('OccasionLookService', () => {
  it('resolves an occasion by key or label, ignoring case, to its art and photo', async () => {
    const svc = new OccasionLookService(
      model([
        {
          key: 'sangeet',
          label: 'Sangeet Night',
          art: 'wedding',
          image: { url: '/uploads/s.jpg' },
          active: true,
        },
        { key: 'naming', label: 'Naming ceremony', art: 'naming', image: null, active: true },
      ]),
    );
    await svc.reload();
    expect(svc.lookFor('Sangeet Night')).toEqual({
      occasionArt: 'wedding',
      occasionImageUrl: '/uploads/s.jpg',
    });
    expect(svc.lookFor('  SANGEET ')).toEqual({
      occasionArt: 'wedding',
      occasionImageUrl: '/uploads/s.jpg',
    });
    expect(svc.lookFor('naming ceremony')).toEqual({ occasionArt: 'naming', occasionImageUrl: '' });
  });

  it('drops the photo of a retired occasion and repairs an unknown art', async () => {
    const svc = new OccasionLookService(
      model([
        { key: 'gala', label: 'Gala', art: 'confetti', image: { url: '/g.jpg' }, active: false },
      ]),
    );
    await svc.reload();
    expect(svc.lookFor('Gala')).toEqual({ occasionArt: 'wedding', occasionImageUrl: '' });
  });

  it('guesses from the words when the metadata does not know them', async () => {
    const svc = new OccasionLookService(model([]));
    await svc.reload();
    expect(svc.lookFor('Housewarming · 2026-11-30').occasionArt).toBe('housewarming');
    expect(svc.lookFor('Team offsite').occasionArt).toBe('corporate');
    expect(guessArt('')).toBe('wedding');
  });

  it('keeps the last map when a reload fails', async () => {
    let fail = false;
    const svc = new OccasionLookService({
      find: () => ({
        lean: () => ({
          exec: async () => {
            if (fail) throw new Error('down');
            return [{ key: 'birthday', label: 'Birthday', art: 'birthday', active: true }];
          },
        }),
      }),
    } as never);
    await svc.reload();
    fail = true;
    await svc.reload();
    expect(svc.lookFor('Birthday').occasionArt).toBe('birthday');
  });
});
