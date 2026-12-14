import { Controller, Delete, Get, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { WishlistService } from './wishlist.service';

/**
 * The signed-in customer's wishlist. Every route reads the account from the
 * token; none takes an account id, so no client can read or change anybody
 * else's list.
 */
@Controller('wishlist')
@UseGuards(RolesGuard)
export class WishlistController {
  constructor(private readonly wishlist: WishlistService) {}

  /** Organizers, packages and events, as cards. */
  @Get()
  list(@CurrentUser('userId') userId: string) {
    return this.wishlist.list(userId);
  }

  /** Only the ids — for the hearts on every other screen. */
  @Get('ids')
  ids(@CurrentUser('userId') userId: string) {
    return this.wishlist.ids(userId);
  }

  @Post(':kind/:id')
  add(@CurrentUser('userId') userId: string, @Param('kind') kind: string, @Param('id') id: string) {
    return this.wishlist.add(userId, kind, id);
  }

  @Delete(':kind/:id')
  remove(
    @CurrentUser('userId') userId: string,
    @Param('kind') kind: string,
    @Param('id') id: string,
  ) {
    return this.wishlist.remove(userId, kind, id);
  }
}
