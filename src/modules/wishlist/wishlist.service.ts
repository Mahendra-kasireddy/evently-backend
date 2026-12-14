import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { User, UserDocument } from '../user/schemas/user.schema';
import { OrganizerService } from '../organizer/organizer.service';
import { PackageService } from '../package/package.service';
import { CustomerPublicEventService } from '../public-event/customer-public-event.service';

/** What a wishlist can hold. The URL segment and the field on the account. */
export const WISHLIST_KINDS = {
  organizers: 'savedOrganizers',
  packages: 'savedPackages',
  events: 'savedEvents',
} as const;
export type WishlistKind = keyof typeof WISHLIST_KINDS;

export function isWishlistKind(kind: string): kind is WishlistKind {
  return Object.prototype.hasOwnProperty.call(WISHLIST_KINDS, kind);
}

type Ids = Record<WishlistKind, string[]>;

/**
 * The customer's wishlist: organizers, packages and public events.
 *
 * Kept as id arrays on the account (packages already were), read back
 * against the live documents so a card always shows today's name and price,
 * and anything retired since it was saved drops out rather than rendering as
 * a card that cannot be opened. Every route acts on the signed-in account
 * only — nothing here takes an account id.
 */
@Injectable()
export class WishlistService {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly organizers: OrganizerService,
    private readonly packages: PackageService,
    private readonly events: CustomerPublicEventService,
  ) {}

  /** Just the ids, newest first — enough for every heart to show its state. */
  async ids(userId: string): Promise<Ids> {
    this.assertId(userId, 'account');
    const user = await this.userModel
      .findById(userId)
      .select('savedOrganizers savedPackages savedEvents')
      .lean()
      .exec();
    if (!user) throw new NotFoundException('User not found');
    const read = (list?: Types.ObjectId[]) => (list ?? []).map((id) => id.toString()).reverse();
    return {
      organizers: read(user.savedOrganizers),
      packages: read(user.savedPackages),
      events: read(user.savedEvents),
    };
  }

  /** The full wishlist, as cards, newest save first. */
  async list(userId: string) {
    const ids = await this.ids(userId);
    const [organizers, packages, events] = await Promise.all([
      this.organizers.findPublicByIds(ids.organizers),
      this.packages.findActiveByIds(ids.packages),
      this.events.cardsByIds(ids.events),
    ]);
    return { organizers, packages, events };
  }

  /** Adds one. Idempotent: a second tap does not make a duplicate. */
  async add(userId: string, kind: string, itemId: string): Promise<{ saved: true }> {
    const field = this.fieldFor(kind);
    this.assertId(userId, 'account');
    this.assertId(itemId, 'item');
    // Checked first, so a wrong or retired id is a 404 rather than a
    // reference that silently populates to nothing later.
    if (!(await this.exists(kind as WishlistKind, itemId))) {
      throw new NotFoundException('Not found');
    }
    const updated = await this.userModel
      .findByIdAndUpdate(userId, { $addToSet: { [field]: new Types.ObjectId(itemId) } })
      .exec();
    if (!updated) throw new NotFoundException('User not found');
    return { saved: true };
  }

  /**
   * Removes one. No existence check: removing something retired since it was
   * saved is exactly the case that has to work.
   */
  async remove(userId: string, kind: string, itemId: string): Promise<{ saved: false }> {
    const field = this.fieldFor(kind);
    this.assertId(userId, 'account');
    this.assertId(itemId, 'item');
    const updated = await this.userModel
      .findByIdAndUpdate(userId, { $pull: { [field]: new Types.ObjectId(itemId) } })
      .exec();
    if (!updated) throw new NotFoundException('User not found');
    return { saved: false };
  }

  private async exists(kind: WishlistKind, id: string): Promise<boolean> {
    switch (kind) {
      case 'organizers':
        return (await this.organizers.findPublicByIds([id])).length > 0;
      case 'packages':
        return (await this.packages.findActiveByIds([id])).length > 0;
      case 'events':
        return this.events.isPublic(id);
    }
  }

  private fieldFor(kind: string): string {
    if (!isWishlistKind(kind)) throw new BadRequestException('Unknown wishlist kind');
    return WISHLIST_KINDS[kind];
  }

  private assertId(id: string, what: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException(`Invalid ${what} id`);
  }
}
