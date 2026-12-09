import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { PlanOccasion, PlanOccasionDocument } from './schemas/plan-occasion.schema';

/** The six illustrations the apps ship with (metadata's `art` choices). */
export const OCCASION_ARTS = [
  'wedding',
  'birthday',
  'housewarming',
  'naming',
  'anniversary',
  'corporate',
] as const;
export type OccasionArt = (typeof OCCASION_ARTS)[number];

export interface OccasionLook {
  /** Which bundled illustration/photo the apps draw for this occasion. */
  occasionArt: OccasionArt;
  /** The admin-uploaded photo for this occasion — '' when there is none. */
  occasionImageUrl: string;
}

const REFRESH_MS = 60_000;

/**
 * How an occasion looks, for any record that names one.
 *
 * Bookings and quote requests store the occasion as the words the customer
 * picked ("Naming ceremony"), not a metadata key, so the apps used to guess
 * the picture from the text. This resolves those words against the admin's
 * occasion metadata — by key or by label, ignoring case — and answers with
 * that occasion's `art` and photo. Words that match nothing fall back to a
 * keyword guess, then to the wedding art, so a card always has a picture.
 *
 * Held in memory and reloaded every minute: booking views are built
 * synchronously in many places, and an admin's edit showing up within a
 * minute is plenty.
 */
@Injectable()
export class OccasionLookService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OccasionLookService.name);
  private byName = new Map<string, OccasionLook>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @InjectModel(PlanOccasion.name)
    private readonly occasionModel: Model<PlanOccasionDocument>,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.reload();
    this.timer = setInterval(() => void this.reload(), REFRESH_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Re-read the occasion metadata. Never throws: a failed read keeps the last map. */
  async reload(): Promise<void> {
    try {
      const docs = await this.occasionModel.find().lean().exec();
      const next = new Map<string, OccasionLook>();
      for (const d of docs) {
        const look: OccasionLook = {
          occasionArt: toArt(d.art),
          occasionImageUrl: d.active === false ? '' : (d.image?.url ?? ''),
        };
        next.set(norm(d.key), look);
        next.set(norm(d.label), look);
      }
      this.byName = next;
    } catch (err) {
      this.logger.warn(`Could not load occasion metadata: ${String(err)}`);
    }
  }

  /** The look for an occasion named in words (a key or a label). */
  lookFor(occasion: string | null | undefined): OccasionLook {
    const text = norm(occasion);
    const exact = this.byName.get(text);
    if (exact) return exact;
    return { occasionArt: guessArt(text), occasionImageUrl: '' };
  }
}

const norm = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase();

function toArt(art: string | null | undefined): OccasionArt {
  const a = norm(art);
  return (OCCASION_ARTS as readonly string[]).includes(a) ? (a as OccasionArt) : 'wedding';
}

/** The apps' old text guess, for words the metadata does not know. */
export function guessArt(text: string): OccasionArt {
  const found = OCCASION_ARTS.find((key) => text.includes(key));
  if (found) return found;
  if (/marriage|nikah|reception|engagement|sangeet|haldi|mehendi/.test(text)) return 'wedding';
  if (/birth\s*day|bday/.test(text)) return 'birthday';
  if (/griha|house\s*warming|new home/.test(text)) return 'housewarming';
  if (/naamkaran|cradle|christening/.test(text)) return 'naming';
  if (/office|company|conference|team|corporate/.test(text)) return 'corporate';
  return 'wedding';
}
