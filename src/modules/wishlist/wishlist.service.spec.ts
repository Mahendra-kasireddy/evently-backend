import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { WishlistService } from './wishlist.service';

const id = () => new Types.ObjectId().toString();

function setup(opts: { organizerExists?: boolean; eventPublic?: boolean } = {}) {
  const userId = id();
  const saved = {
    savedOrganizers: [new Types.ObjectId(), new Types.ObjectId()],
    savedPackages: [new Types.ObjectId()],
    savedEvents: [] as Types.ObjectId[],
  };
  const userModel = {
    findById: jest.fn(() => ({
      select: () => ({ lean: () => ({ exec: async () => saved }) }),
    })),
    findByIdAndUpdate: jest.fn(() => ({ exec: async () => ({ _id: userId }) })),
  };
  const organizers = {
    findPublicByIds: jest.fn(async (ids: string[]) =>
      opts.organizerExists === false ? [] : ids.map((i) => ({ id: i })),
    ),
  };
  const packages = { findActiveByIds: jest.fn(async () => []) };
  const events = {
    cardsByIds: jest.fn(async () => []),
    isPublic: jest.fn(async () => opts.eventPublic ?? true),
  };
  const service = new WishlistService(
    userModel as never,
    organizers as never,
    packages as never,
    events as never,
  );
  return { service, userId, saved, userModel, organizers, events };
}

describe('WishlistService', () => {
  it('returns ids newest first', async () => {
    const { service, userId, saved } = setup();
    const ids = await service.ids(userId);
    expect(ids.organizers).toEqual(saved.savedOrganizers.map(String).reverse());
    expect(ids.packages).toHaveLength(1);
    expect(ids.events).toEqual([]);
  });

  it('adds with $addToSet on the right field, for the caller only', async () => {
    const { service, userId, userModel } = setup();
    const organizerId = id();
    await expect(service.add(userId, 'organizers', organizerId)).resolves.toEqual({
      saved: true,
    });
    expect(userModel.findByIdAndUpdate).toHaveBeenCalledWith(userId, {
      $addToSet: { savedOrganizers: new Types.ObjectId(organizerId) },
    });
  });

  it('refuses an unknown kind and a bad id', async () => {
    const { service, userId } = setup();
    await expect(service.add(userId, 'users', id())).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.add(userId, 'events', 'nope')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('will not save what a customer cannot see', async () => {
    const { service, userId } = setup({ organizerExists: false, eventPublic: false });
    await expect(service.add(userId, 'organizers', id())).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.add(userId, 'events', id())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('removes without checking the item still exists', async () => {
    const { service, userId, userModel, events } = setup({ eventPublic: false });
    const eventId = id();
    await expect(service.remove(userId, 'events', eventId)).resolves.toEqual({ saved: false });
    expect(events.isPublic).not.toHaveBeenCalled();
    expect(userModel.findByIdAndUpdate).toHaveBeenCalledWith(userId, {
      $pull: { savedEvents: new Types.ObjectId(eventId) },
    });
  });
});
