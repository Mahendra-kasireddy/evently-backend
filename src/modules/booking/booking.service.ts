import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { OccasionLook, OccasionLookService, guessArt } from '../plan/occasion-look.service';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  Booking,
  BookingDocument,
  BookingStatus,
  BookingTaskStatus,
  ONGOING_BOOKING_STATUSES,
  AWAITING_ORGANIZER_STATUSES,
  ORGANIZER_RESPONSE_WINDOW_HOURS,
  AdvanceMethod,
  PaymentStatus,
  TaskAssignmentStatus,
} from './schemas/booking.schema';
import { CreateBookingDto } from './dto/create-booking.dto';
import { UpdateBookingDto } from './dto/update-booking.dto';
import { UpdateBookingStatusDto } from './dto/update-booking-status.dto';
import { CreateBookingTaskDto, UpdateBookingTaskDto } from './dto/booking-task.dto';
import { BookingSeed, QuoteService } from '../quote/quote.service';
import { CouponQuote, CouponService } from '../coupon/coupon.service';
import {
  PaymentOrder,
  PaymentOrderDocument,
  PaymentOrderStatus,
} from '../payment/schemas/payment-order.schema';
import { PaymentService } from '../payment/payment.service';
import { OrganizerService } from '../organizer/organizer.service';
import { SubvendorService } from '../subvendor/subvendor.service';
import { QuoteRequestStatus } from '../quote/schemas/quote-request.schema';
import { TIER_CONFIG, TIER_ORDER, computeEarnedTier } from '../organizer/tier-config';
import { NotificationService } from '../notification/notification.service';
import { NotificationType } from '../notification/schemas/notification.schema';
import {
  Invitation,
  InvitationDocument,
  InvitationStatus,
} from '../invitation/schemas/invitation.schema';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { Role } from '../../common/enums/role.enum';

/**
 * Shape consumed by the home "BOOKED" card (matches frontend BookedEventData).
 *
 * Built from any *live* booking — pending, confirmed or in progress. Pending is
 * included deliberately: a booking is created the moment the customer accepts a
 * quote and pays, but only the organizer can move it to confirmed, so excluding
 * pending meant the customer saw no booked event at all in the window between
 * their own payment and the organizer getting around to confirming.
 *
 * `status` travels with it so the badge and the copy can be honest about which
 * of those three it is, rather than implying the organizer has confirmed.
 */
export interface ActiveBookingView {
  id: string;
  ref: string;
  /** The occasion on its own — the date and place are their own fields. */
  title: string;
  description: string;
  /** "5 Sep 2026", '' when the booking somehow has no date. */
  dateLabel: string;
  location: string;
  /**
   * Headcount, read from the quote request this booking came from. A Booking
   * stores none of its own, so a booking with no request reports '' and the
   * card simply leaves it out rather than inventing a number.
   */
  guests: string;
  progress: number;
  daysToGo: number;
  status: BookingStatus;
  /** Whether the organizer has confirmed — drives the card's sub-line. */
  organizerConfirmed: boolean;
  organizerName: string;
  /** Enough to draw the organizer's avatar and open a thread with them. */
  organizerId: string;
  organizerInitials: string;
  organizerAvatarColor: string;
  /**
   * Distinct sub-vendors the organizer has put on this event.
   *
   * Counted from the booking's own task assignments, so it is the number of
   * people actually engaged — 0 for a booking nobody has staffed yet, which is
   * why the card drops the line rather than saying "managing 0 vendors".
   */
  vendorCount: number;
  steps: { label: string; done: boolean }[];
}

/** Organizer identity attached to a booking summary. */
export interface BookingOrganizerRef {
  id: string;
  name: string;
  initials: string;
  avatarColor: string;
  tier: string;
  rating: number;
}

/**
 * Latest live booking summary consumed by the Home "Current Event" resolver.
 *
 * Deliberately no longer extends ActiveBookingView: that shape is now composed
 * for the booked card specifically (derived title, status-aware copy, computed
 * milestones), while this one reports the booking's own stored fields. Sharing a
 * base type meant a change made for one silently altered the other.
 */
export interface LatestBookingSummary {
  id: string;
  ref: string;
  title: string;
  description: string;
  /** The booking's own occasion, location and fixed date. */
  occasion: string;
  location: string;
  eventDate: Date | undefined;
  /**
   * Guest count, read from the quote request this booking came from — a
   * Booking stores no headcount of its own, and inventing a number for a
   * confirmed event would be worse than leaving it blank.
   */
  guests: string;
  progress: number;
  daysToGo: number;
  steps: { label: string; done: boolean }[];
  status: BookingStatus;
  organizer: BookingOrganizerRef | null;
  /**
   * The brief this booking came from, when it came from one.
   *
   * Home reads it to recognise that a still-ACCEPTED request and this booking
   * are one event rather than two.
   */
  requestId: string | null;
  createdAt: Date | undefined;
  updatedAt: Date | undefined;
}

const STATUS_META: Record<BookingStatus, { label: string; progress: number }> = {
  [BookingStatus.PENDING]: {
    label: 'Booking placed',
    progress: 5,
  },
  [BookingStatus.AWAITING_ORGANIZER]: {
    label: 'Advance paid — awaiting organizer confirmation',
    progress: 20,
  },
  [BookingStatus.CONFIRMED]: { label: 'Organizer confirmed your booking', progress: 40 },
  [BookingStatus.IN_PROGRESS]: { label: 'Your event is now in progress', progress: 70 },
  [BookingStatus.COMPLETED]: { label: 'Event completed', progress: 100 },
  [BookingStatus.CANCELLED]: { label: 'Booking cancelled', progress: 0 },
  [BookingStatus.REJECTED]: { label: 'Organizer declined this booking', progress: 0 },
  [BookingStatus.EXPIRED]: {
    label: 'Organizer did not respond in time',
    progress: 0,
  },
};

const TERMINAL = [
  BookingStatus.COMPLETED,
  BookingStatus.CANCELLED,
  BookingStatus.REJECTED,
  BookingStatus.EXPIRED,
];

/**
 * The only transitions the API will make. Without this, `PATCH /booking/:id/status`
 * accepted any enum value from any live state — an organizer could jump a booking
 * straight from "awaiting confirmation" to "completed" without ever accepting it.
 */
const ALLOWED_TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  [BookingStatus.PENDING]: [
    BookingStatus.AWAITING_ORGANIZER,
    BookingStatus.CONFIRMED,
    BookingStatus.REJECTED,
    BookingStatus.CANCELLED,
    BookingStatus.EXPIRED,
  ],
  [BookingStatus.AWAITING_ORGANIZER]: [
    BookingStatus.CONFIRMED,
    BookingStatus.REJECTED,
    BookingStatus.CANCELLED,
    BookingStatus.EXPIRED,
  ],
  [BookingStatus.CONFIRMED]: [
    BookingStatus.IN_PROGRESS,
    BookingStatus.COMPLETED,
    BookingStatus.CANCELLED,
  ],
  [BookingStatus.IN_PROGRESS]: [BookingStatus.COMPLETED, BookingStatus.CANCELLED],
  [BookingStatus.COMPLETED]: [],
  [BookingStatus.CANCELLED]: [],
  [BookingStatus.REJECTED]: [],
  [BookingStatus.EXPIRED]: [],
};

/** The customer-facing checklist, in order. Index maps to `STEP_ORDER` below. */
const BOOKING_STEPS = [
  'Booking placed',
  'Advance paid',
  'Organizer confirmed',
  'Event in progress',
  'Completed',
];

/** Which checklist index each status has reached. */
const STEP_ORDER: Partial<Record<BookingStatus, number>> = {
  [BookingStatus.PENDING]: 0,
  [BookingStatus.AWAITING_ORGANIZER]: 1,
  [BookingStatus.CONFIRMED]: 2,
  [BookingStatus.IN_PROGRESS]: 3,
  [BookingStatus.COMPLETED]: 4,
};

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    @InjectModel(Booking.name) private readonly bookingModel: Model<BookingDocument>,
    /*
     * The invitation model, not InvitationModule: the invitation service already
     * depends on the booking schema, so importing the module here would be a
     * cycle. Only the approval status is read, and only for the home card.
     */
    @InjectModel(Invitation.name) private readonly invitationModel: Model<InvitationDocument>,
    private readonly quoteService: QuoteService,
    private readonly organizerService: OrganizerService,
    private readonly subvendorService: SubvendorService,
    private readonly notificationService: NotificationService,
    private readonly couponService: CouponService,
    /*
     * The payment record, not PaymentModule: payments depend on bookings, so
     * importing the module back would be a cycle. Read-only here.
     */
    @InjectModel(PaymentOrder.name)
    private readonly paymentOrderModel: Model<PaymentOrderDocument>,
    /*
     * Payments depend on bookings and bookings now depend on payments — a
     * booking that dies has to give the advance back. `forwardRef` is how Nest
     * resolves that pair; the alternative was a refund nobody triggers.
     */
    @Inject(forwardRef(() => PaymentService))
    private readonly paymentService: PaymentService,
    /*
     * The occasion's art and photo from the admin metadata. Optional so a
     * test module without PlanModule still builds; views then carry the
     * text guess.
     */
    @Optional() private readonly occasionLook?: OccasionLookService,
  ) {}

  /** `occasionArt` + `occasionImageUrl` for a booking's occasion words. */
  private lookOf(occasion: string | null | undefined): OccasionLook {
    return (
      this.occasionLook?.lookFor(occasion) ?? {
        occasionArt: guessArt((occasion ?? '').trim().toLowerCase()),
        occasionImageUrl: '',
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private toObjectId(id: string): Types.ObjectId {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Booking not found');
    return new Types.ObjectId(id);
  }

  private daysUntil(date: Date): number {
    const ms = date.getTime() - Date.now();
    return Math.max(0, Math.ceil(ms / (1000 * 60 * 60 * 24)));
  }

  private static generateRef(): string {
    const year = new Date().getFullYear();
    const rand = Math.floor(1000 + Math.random() * 9000);
    return `EVT-${year}-${rand}`;
  }

  private async notifyUser(
    userId: Types.ObjectId | string | null | undefined,
    title: string,
    body: string,
    link = '/workspace',
  ): Promise<void> {
    if (!userId) return;
    try {
      await this.notificationService.create(
        userId.toString(),
        title,
        body,
        NotificationType.BOOKING,
        link,
      );
    } catch (err) {
      this.logger.warn(`Booking notification failed: ${String(err)}`);
    }
  }

  /** Notify the organizer's owning user (if the profile is linked to an account). */
  private async notifyOrganizer(
    organizerId: Types.ObjectId | undefined,
    title: string,
    body: string,
    link?: string,
  ): Promise<void> {
    if (!organizerId) return;
    try {
      const profile = await this.organizerService.findById(organizerId.toString());
      await this.notifyUser(profile.user, title, body, link);
    } catch (err) {
      this.logger.warn(`Organizer booking notification failed: ${String(err)}`);
    }
  }

  /** Notify the sub-vendor's owning user (if the profile still exists). */
  private async notifySubVendor(
    subVendorId: Types.ObjectId | undefined,
    title: string,
    body: string,
  ): Promise<void> {
    if (!subVendorId) return;
    try {
      const profile = await this.subvendorService.findById(subVendorId.toString());
      await this.notifyUser(profile.user, title, body, '/subvendor/home');
    } catch (err) {
      this.logger.warn(`Sub-vendor task notification failed: ${String(err)}`);
    }
  }

  /**
   * The checklist, with "Advance paid" told from the money rather than the
   * status.
   *
   * The stored steps are ticked by status order, which assumed the advance was
   * taken before the organizer heard of the booking. A cash booking enters the
   * same status with nothing paid, so the list ticked "Advance paid" over a
   * payment panel saying nothing had been — the customer was told two
   * opposite things on one screen. Paid is what the record says was paid.
   */
  private stepsWithPayment(b: BookingDocument): { label: string; done: boolean }[] {
    const advancePaid =
      (b.paymentStatus ?? PaymentStatus.UNPAID) !== PaymentStatus.UNPAID || (b.amountPaid ?? 0) > 0;
    return (b.steps ?? []).map((step) => {
      const plain = { label: step.label, done: step.done };
      if (step.label !== BOOKING_STEPS[1]) return plain;
      if (advancePaid) return { ...plain, done: true };
      return {
        label: b.advanceMethod === AdvanceMethod.CASH ? 'Advance due in cash' : step.label,
        done: false,
      };
    });
  }

  private detailView(b: BookingDocument): Record<string, unknown> {
    const org = b.organizer as unknown as Record<string, unknown> | undefined;
    const organizer =
      org && typeof org === 'object' && 'name' in org
        ? {
            id: (org._id as Types.ObjectId).toString(),
            name: org.name,
            initials: org.initials,
            avatarColor: org.avatarColor,
            tier: org.tier,
            rating: org.rating,
          }
        : null;
    const cust = b.customer as unknown as Record<string, unknown> | undefined;
    const customer =
      cust && typeof cust === 'object' && 'name' in cust
        ? { id: (cust._id as Types.ObjectId).toString(), name: cust.name }
        : null;
    /*
     * Legacy rows predate the stored snapshot; they fall back to the old
     * hardcoded 30% so an existing booking still renders a sane split.
     */
    const advancePercentage = b.advancePercentage || 30;
    const advanceAmount = b.advanceAmount || Math.round((b.amount * advancePercentage) / 100);
    return {
      id: b._id.toString(),
      ref: b.ref,
      title: b.title,
      description: b.description,
      occasion: b.occasion,
      ...this.lookOf(b.occasion),
      location: b.location,
      eventDate: b.eventDate,
      daysToGo: this.daysUntil(b.eventDate),
      amount: b.amount,
      /*
       * What the booking would have cost, and what a coupon took off it. Older
       * rows predate the field and report the amount itself, so a receipt never
       * claims a saving of the whole booking.
       */
      originalAmount: b.originalAmount || b.amount,
      couponCode: b.couponCode ?? '',
      couponDiscount: b.couponDiscount ?? 0,
      advanceAmount,
      advancePercentage,
      /** How the advance is being settled — 'cash' is owed to the organizer, not taken here. */
      advanceMethod: b.advanceMethod ?? AdvanceMethod.ONLINE,
      balanceAmount: Math.max(0, b.amount - advanceAmount),
      paymentStatus: b.paymentStatus ?? PaymentStatus.UNPAID,
      amountPaid: b.amountPaid ?? 0,
      advancePaidAt: b.advancePaidAt ?? null,
      organizerRespondBy: b.organizerRespondBy ?? null,
      declineReason: b.declineReason ?? '',
      progress: b.progress,
      steps: this.stepsWithPayment(b),
      tasks: b.tasks.map((t) => ({
        id: (t as unknown as { _id: Types.ObjectId })._id.toString(),
        title: t.title,
        status: t.status,
        assigneeName: t.assigneeName,
        subVendorId: t.subVendorId ? t.subVendorId.toString() : null,
        assignmentStatus: t.assignmentStatus,
        amount: t.amount,
        dueDate: t.dueDate ?? null,
        photoProof: t.photoProof,
      })),
      timeline: b.timeline,
      status: b.status,
      organizer,
      customer,
      quotationId: b.quotation ? b.quotation.toString() : null,
      // The quote request this booking came from — the link My Events uses to
      // show the request, its responses and this booking as one event.
      requestId: b.request ? b.request.toString() : null,
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
    };
  }

  private async organizerProfileId(userId: string): Promise<Types.ObjectId> {
    const profile = await this.organizerService.findByUser(userId);
    if (!profile) {
      throw new ForbiddenException('No organizer profile is linked to your account');
    }
    return profile._id;
  }

  // ---------------------------------------------------------------------------
  // Home card (reused by the home module) — the customer's live booking
  // ---------------------------------------------------------------------------

  /** Statuses a customer would call "my booked event". */
  private static readonly LIVE_BOOKING_STATUSES = [
    BookingStatus.PENDING,
    BookingStatus.AWAITING_ORGANIZER,
    BookingStatus.CONFIRMED,
    BookingStatus.IN_PROGRESS,
  ];

  /** "28 Dec 2026" — the event date as the card titles it. */
  private static dateLabel(d: Date | undefined): string {
    if (!d) return '';
    const t = new Date(d);
    if (Number.isNaN(t.getTime())) return '';
    return t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  /**
   * The four milestones the home card shows, each resolved from real state — no
   * placeholder ticks:
   *
   *   Organizer booked   the booking exists at all (the customer chose and paid)
   *   Vendors locked     organizer confirmed AND every sub-vendor they assigned
   *                      has accepted (an assignment still pending is not locked)
   *   Invitation         the guest invitation has been approved by the customer
   *   Final walkthrough  delivery has started, i.e. the event is under way
   */
  private bookedMilestones(
    booking: BookingDocument,
    invitationApproved: boolean,
  ): { label: string; done: boolean }[] {
    const confirmed =
      booking.status === BookingStatus.CONFIRMED ||
      booking.status === BookingStatus.IN_PROGRESS ||
      booking.status === BookingStatus.COMPLETED;
    const assigned = (booking.tasks ?? []).filter((t) => t.subVendorId);
    const vendorsLocked =
      confirmed &&
      assigned.length > 0 &&
      assigned.every((t) => t.assignmentStatus === TaskAssignmentStatus.ACCEPTED);
    const underway =
      booking.status === BookingStatus.IN_PROGRESS || booking.status === BookingStatus.COMPLETED;

    return [
      { label: 'Organizer booked', done: true },
      { label: 'Vendors locked', done: vendorsLocked },
      { label: 'Invitation', done: invitationApproved },
      { label: 'Final walkthrough', done: underway },
    ];
  }

  /**
   * Every live booking behind Home's rich "BOOKED" card, newest first.
   *
   * This was a `findOne`, and a customer with a wedding in March and a
   * housewarming in June saw only one of them as a card — the other was
   * demoted to a one-line row among their "other events", which is the
   * treatment a brief still collecting quotes gets. A paid booking is not that.
   * Home decides how many to draw; the service says what exists.
   */
  async getActiveListForUser(userId: string): Promise<ActiveBookingView[]> {
    const bookings = await this.bookingModel
      .find({
        customer: new Types.ObjectId(userId),
        status: { $in: BookingService.LIVE_BOOKING_STATUSES },
      })
      .populate('organizer', 'name initials avatarColor')
      .sort({ createdAt: -1 })
      .exec();

    // In parallel: each view reads its own brief and invitation, and doing
    // those in sequence would make Home's latency scale with booking count.
    return Promise.all(bookings.map((booking) => this.toActiveView(booking)));
  }

  /**
   * The newest live booking, or null. Kept for the callers that want exactly
   * one — it is the first of {@link getActiveListForUser}, same ordering.
   */
  async getActiveForUser(userId: string): Promise<ActiveBookingView | null> {
    const [newest] = await this.getActiveListForUser(userId);
    return newest ?? null;
  }

  /** One live booking, as Home's booked card wants to read it. */
  private async toActiveView(booking: BookingDocument): Promise<ActiveBookingView> {
    const org = booking.organizer as unknown as {
      _id?: Types.ObjectId;
      name?: string;
      initials?: string;
      avatarColor?: string;
    } | null;
    const organizerName =
      org && typeof org === 'object' && typeof org.name === 'string' && org.name.trim()
        ? org.name.trim()
        : 'Your organizer';

    const invitation = await this.invitationModel
      .findOne({ booking: booking._id }, { status: 1 })
      .lean()
      .exec();
    // Compared against the enum rather than a bare string: this is the only
    // read of invitation status outside the invitation module, so a rename
    // there should fail the build here instead of silently never ticking.
    const invitationApproved = invitation?.status === InvitationStatus.APPROVED;

    const steps = this.bookedMilestones(booking, invitationApproved);
    const confirmed = !(AWAITING_ORGANIZER_STATUSES as BookingStatus[]).includes(booking.status);

    const occasion = (booking.occasion ?? '').trim();
    const date = BookingService.dateLabel(booking.eventDate);

    /*
     * The originating brief, only for its guest count — a Booking stores no
     * headcount. A booking with no request (older rows) reports none, and the
     * card leaves the fact out rather than guessing at one.
     */
    let guests = '';
    if (booking.request) {
      const brief = await this.quoteService.getRequestBrief(booking.request.toString());
      guests = brief?.guests ?? '';
    }

    /*
     * Distinct sub-vendors on this event, however many tasks each of them has.
     * Counting tasks instead would report "managing 9 vendors" for three people
     * with three jobs apiece.
     */
    const vendorCount = new Set(
      (booking.tasks ?? [])
        .filter((task) => task.subVendorId)
        .map((task) => task.subVendorId!.toString()),
    ).size;

    /*
     * The sub-line says who is running the event and what is outstanding. Until
     * the organizer confirms, saying they are "managing every vendor" would be
     * untrue — the booking is paid for but not yet accepted on their side.
     */
    const description = !confirmed
      ? `${organizerName} has your booking and will confirm it shortly. Review the plan and track progress in one workspace.`
      : booking.status === BookingStatus.IN_PROGRESS
        ? `${organizerName} is running your event today. Follow the timeline and approvals in one workspace.`
        : `${organizerName} is managing every vendor. Review the plan, approve your invitation, and track progress — all in one workspace.`;

    return {
      id: booking._id.toString(),
      ref: booking.ref,
      // The occasion alone: the date, the place and the headcount are their
      // own fields now, so the card can set them in their own type sizes.
      title: occasion || 'Your event',
      description,
      dateLabel: date,
      location: (booking.location ?? '').trim(),
      guests,
      /*
       * Derived from the milestones above rather than the status-stepped
       * `booking.progress`, so the ring and the ticks under it can never
       * disagree — a card reading "82% ready" with nothing ticked is a bug the
       * customer can see.
       */
      progress: Math.round((steps.filter((s) => s.done).length / steps.length) * 100),
      daysToGo: this.daysUntil(booking.eventDate),
      status: booking.status,
      organizerConfirmed: confirmed,
      organizerName,
      organizerId: org?._id ? org._id.toString() : '',
      organizerInitials: org?.initials ?? '',
      organizerAvatarColor: org?.avatarColor ?? '',
      vendorCount,
      steps,
    };
  }

  /** Non-terminal statuses — a booking Home should still be following. */
  private static readonly TERMINAL_BOOKING_STATUSES = [
    BookingStatus.CANCELLED,
    BookingStatus.REJECTED,
    BookingStatus.COMPLETED,
  ];

  /**
   * Every *live* booking for the Home "Current Event" resolver — any non-
   * terminal status (pending → confirmed → in_progress), newest first. Terminal
   * bookings (completed, cancelled, rejected) are excluded so Home only
   * reflects live events; completed ones live in My Events history.
   *
   * This used to be a `findOne`, and that was the bug: a customer with three
   * confirmed bookings had two of them invisible on Home, because the feed
   * could only ever be handed one. Home ranks and slices what it shows; the
   * service's job is to say what exists.
   *
   * Reuses the bookings collection consumed by the workspace — no duplicated data.
   */
  async getAllLiveForUser(userId: string): Promise<LatestBookingSummary[]> {
    const bookings = await this.bookingModel
      .find({
        customer: new Types.ObjectId(userId),
        status: { $nin: BookingService.TERMINAL_BOOKING_STATUSES },
      })
      .populate('organizer', 'name initials avatarColor tier rating')
      .sort({ createdAt: -1 })
      .exec();

    // Mapped in parallel: each summary needs its brief's guest count, and doing
    // those in sequence would make Home's latency scale with the customer's
    // booking count.
    return Promise.all(bookings.map((booking) => this.toBookingSummary(booking)));
  }

  /**
   * The newest live booking, or null. Kept for callers that genuinely want one
   * — it is the first of {@link getAllLiveForUser}, by the same ordering.
   */
  async getLatestForUser(userId: string): Promise<LatestBookingSummary | null> {
    const [latest] = await this.getAllLiveForUser(userId);
    return latest ?? null;
  }

  /** One booking document, as the Home resolver wants to read it. */
  private async toBookingSummary(booking: BookingDocument): Promise<LatestBookingSummary> {
    const org = booking.organizer as unknown as Record<string, unknown> | undefined;
    const organizer =
      org && typeof org === 'object' && 'name' in org
        ? {
            id: (org._id as Types.ObjectId).toString(),
            name: String(org.name ?? ''),
            initials: String(org.initials ?? ''),
            avatarColor: String(org.avatarColor ?? ''),
            tier: String(org.tier ?? ''),
            rating: typeof org.rating === 'number' ? org.rating : 0,
          }
        : null;

    /*
     * The originating brief, only for its guest count. Skipped entirely for a
     * booking with no request (older/seeded rows), which then reports no guest
     * count rather than a made-up one.
     */
    let guests = '';
    if (booking.request) {
      const seed = await this.quoteService.getRequestBrief(booking.request.toString());
      guests = seed?.guests ?? '';
    }

    return {
      id: booking._id.toString(),
      ref: booking.ref,
      title: booking.title,
      description: booking.description,
      occasion: booking.occasion ?? '',
      ...this.lookOf(booking.occasion),
      location: booking.location ?? '',
      eventDate: booking.eventDate,
      guests,
      progress: booking.progress,
      daysToGo: this.daysUntil(booking.eventDate),
      steps: booking.steps,
      status: booking.status,
      organizer,
      requestId: booking.request ? booking.request.toString() : null,
      createdAt: booking.createdAt,
      updatedAt: booking.updatedAt,
    };
  }

  /**
   * True when a booking already exists for the given quote request (any status).
   * Lets the Home resolver treat an accepted quote whose booking was already
   * created — including one that later completed — as no longer "current".
   */
  async existsForRequest(userId: string, requestId: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(requestId)) return false;
    const count = await this.bookingModel
      .countDocuments({
        customer: new Types.ObjectId(userId),
        request: new Types.ObjectId(requestId),
      })
      .exec();
    return count > 0;
  }

  // ---------------------------------------------------------------------------
  // Customer — create / read
  // ---------------------------------------------------------------------------

  /** Create a booking from an accepted quotation. Idempotent per quotation. */
  /**
   * Turns an accepted quotation into a booking, once the advance is paid.
   *
   * `paymentOrderId` is the paid Razorpay order that bought it. While no
   * gateway is configured it may be omitted and the old behaviour stands —
   * calling this endpoint *is* the payment, as it has been since before there
   * was anything to pay with. The moment Razorpay keys exist, a booking
   * without a verified payment is refused, on web and mobile alike.
   */
  async createFromQuotation(
    userId: string,
    dto: CreateBookingDto,
    paymentOrderId?: string,
    advanceMethod: AdvanceMethod = AdvanceMethod.ONLINE,
  ): Promise<Record<string, unknown>> {
    await this.assertPaidFor(userId, dto.quotationId, paymentOrderId);
    const seed = await this.quoteService.getBookingSeed(userId, dto.quotationId);

    // Idempotency: one booking per quotation.
    const existing = await this.bookingModel
      .findOne({ quotation: this.toObjectId(dto.quotationId) })
      .populate('organizer', 'name initials avatarColor tier rating')
      .exec();
    if (existing) return this.detailView(existing);

    const eventDate = this.deriveEventDate(seed.when);
    const title = seed.occasion
      ? `${seed.occasion}${seed.when ? ` · ${seed.when}` : ''}`
      : 'Your event';

    const placedAt = new Date();
    const respondBy = new Date(
      placedAt.getTime() + ORGANIZER_RESPONSE_WINDOW_HOURS * 60 * 60 * 1000,
    );

    /*
     * The coupon is re-judged here, against the amount read from the quotation
     * a moment ago — not against anything the checkout screen sent. A code that
     * was valid when the customer applied it can have expired, been disabled or
     * been exhausted in between, and this is the last point at which that can
     * still be caught. A refusal fails the booking rather than quietly charging
     * full price, because the customer pressed a button that said a discounted
     * total on it.
     */
    const quote = dto.couponCode
      ? await this.couponService.evaluate(
          {
            customerId: seed.customerId,
            organizerId: seed.organizerId,
            amount: seed.amount,
          },
          dto.couponCode,
        )
      : null;

    const amount = quote ? quote.finalAmount : seed.amount;
    const advanceAmount = Math.round((amount * seed.advancePercentage) / 100);

    /*
     * The booking's id is minted here so the coupon can be spent before the
     * booking is written. Claiming the usage slot is the step that can lose a
     * race, so it happens first: if the last slot has just gone, nothing has
     * been created and the customer gets an error instead of a booking whose
     * discount was never recorded. If the booking write then fails, the
     * redemption is reversed and the slot handed straight back.
     */
    const bookingId = new Types.ObjectId();
    if (quote) {
      await this.couponService.redeem({
        quote,
        customerId: seed.customerId,
        bookingId: bookingId.toString(),
        organizerId: seed.organizerId,
      });
    }

    const created = await this.createBookingDocument({
      bookingId,
      seed,
      quote,
      amount,
      advanceAmount,
      eventDate,
      title,
      placedAt,
      respondBy,
      advanceMethod,
    }).catch(async (error: unknown) => {
      if (quote) await this.couponService.releaseForBooking(bookingId.toString());
      throw error;
    });

    await this.notifyUser(
      created.customer,
      'Advance paid — awaiting organizer 🎉',
      `We received your advance for ${created.ref}. Your organizer has ${ORGANIZER_RESPONSE_WINDOW_HOURS}h to confirm.`,
      `/booking-details/${created._id.toString()}`,
    );
    await this.notifyOrganizer(
      created.organizer,
      'New booking to confirm',
      `A customer paid the advance for their ${seed.occasion || 'event'} (${created.ref}). Accept or decline within ${ORGANIZER_RESPONSE_WINDOW_HOURS}h.`,
      `/organizer/events/${created._id.toString()}`,
    );

    const populated = await created.populate('organizer', 'name initials avatarColor tier rating');
    return this.detailView(populated);
  }

  /**
   * Refuses a booking that nobody paid for.
   *
   * The check is skipped entirely while Razorpay is unconfigured, so nothing
   * breaks before the keys land; once they do, this is the door. A payment
   * that belongs to another customer, another quotation, or that was never
   * captured is not a payment for this booking.
   */
  private async assertPaidFor(
    userId: string,
    quotationId: string,
    paymentOrderId?: string,
  ): Promise<void> {
    const gatewayLive = Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
    if (!gatewayLive) return;

    // A booking that already exists was paid for the first time round; the
    // caller is retrying, and refusing now would strand them.
    const existing = await this.bookingModel
      .exists({ quotation: this.toObjectId(quotationId) })
      .exec();
    if (existing) return;

    if (!paymentOrderId || !Types.ObjectId.isValid(paymentOrderId)) {
      throw new ForbiddenException('This booking has not been paid for.');
    }

    const order = await this.paymentOrderModel.findById(paymentOrderId).exec();
    /*
     * CASH_DUE counts here, and only here.
     *
     * The gate exists so a client cannot conjure a booking by calling an
     * endpoint — it asks "did this customer really go through checkout for
     * this quotation". A cash order is that record: the customer chose to pay
     * the organizer directly, and the server wrote the order itself. What it
     * is NOT is money received, which is why the booking it produces stays
     * UNPAID until the organizer confirms.
     */
    const settled =
      order?.status === PaymentOrderStatus.PAID || order?.status === PaymentOrderStatus.CASH_DUE;
    if (
      !order ||
      !settled ||
      order.customer.toString() !== userId ||
      order.quotation.toString() !== quotationId
    ) {
      throw new ForbiddenException('This booking has not been paid for.');
    }
  }

  /** The booking row itself, once the money on it has been settled. */
  private async createBookingDocument(input: {
    bookingId: Types.ObjectId;
    seed: BookingSeed;
    quote: CouponQuote | null;
    amount: number;
    advanceAmount: number;
    eventDate: Date;
    title: string;
    placedAt: Date;
    respondBy: Date;
    advanceMethod: AdvanceMethod;
  }): Promise<BookingDocument> {
    const {
      bookingId,
      seed,
      quote,
      amount,
      advanceAmount,
      eventDate,
      title,
      placedAt,
      respondBy,
      advanceMethod,
    } = input;
    const cash = advanceMethod === AdvanceMethod.CASH;

    return this.bookingModel.create({
      _id: bookingId,
      customer: new Types.ObjectId(seed.customerId),
      organizer: seed.organizerId ? new Types.ObjectId(seed.organizerId) : undefined,
      quotation: new Types.ObjectId(seed.quotationId),
      request: seed.requestId ? new Types.ObjectId(seed.requestId) : undefined,
      ref: BookingService.generateRef(),
      title,
      occasion: seed.occasion,
      location: seed.where,
      description: `${seed.occasion || 'Event'} for ${seed.guests || 'your guests'}.`.trim(),
      eventDate,
      amount,
      originalAmount: seed.amount,
      coupon: quote ? new Types.ObjectId(quote.couponId) : null,
      couponCode: quote ? quote.code : '',
      couponDiscount: quote ? quote.discountAmount : 0,
      /*
       * Online, creating the booking IS the advance payment: the customer
       * reaches here only once the gateway has settled, so the payment axis is
       * closed here and the booking axis moves to AWAITING_ORGANIZER — paid,
       * but not yet accepted by anyone.
       *
       * In cash, no money has moved. The booking is real and the organizer has
       * been asked to answer, but the advance is still owed and recording it
       * as paid would put a figure in the customer's payments screen, and in
       * the organizer's earnings, that nobody has handed over.
       */
      advancePercentage: seed.advancePercentage,
      advanceAmount,
      advanceMethod,
      amountPaid: cash ? 0 : advanceAmount,
      paymentStatus: cash ? PaymentStatus.UNPAID : PaymentStatus.ADVANCE_PAID,
      ...(cash ? {} : { advancePaidAt: placedAt }),
      organizerRespondBy: respondBy,
      progress: STATUS_META[BookingStatus.AWAITING_ORGANIZER].progress,
      status: BookingStatus.AWAITING_ORGANIZER,
      steps: BOOKING_STEPS.map((label, i) => ({ label, done: i <= 1 })),
      timeline: [
        {
          status: BookingStatus.PENDING,
          label: STATUS_META[BookingStatus.PENDING].label,
          at: placedAt,
        },
        {
          status: BookingStatus.AWAITING_ORGANIZER,
          label: STATUS_META[BookingStatus.AWAITING_ORGANIZER].label,
          note: [
            cash
              ? `Advance of ₹${advanceAmount.toLocaleString('en-IN')} to be paid in cash to the organizer.`
              : `Advance of ₹${advanceAmount.toLocaleString('en-IN')} received.`,
            quote
              ? `Coupon ${quote.code} saved ₹${quote.discountAmount.toLocaleString('en-IN')}.`
              : '',
          ]
            .filter(Boolean)
            .join(' '),
          at: placedAt,
        },
      ],
    });
  }

  /**
   * `when` is whatever the customer typed/picked on the request — the real
   * Plan wizard sends a full date (e.g. "2026-12-20"), while older/seed data
   * used a bare day-month label (e.g. "28 Dec"). Try the full date first,
   * then fall back to appending the current year for the short form.
   */
  private deriveEventDate(when: string): Date {
    if (when) {
      const direct = new Date(when);
      if (!Number.isNaN(direct.getTime()) && direct.getTime() > Date.now()) return direct;

      const withYear = new Date(`${when} ${new Date().getFullYear()}`);
      if (!Number.isNaN(withYear.getTime()) && withYear.getTime() > Date.now()) return withYear;
    }
    // Fallback: 30 days out, so daysToGo is sensible when 'when' isn't parseable.
    return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  }

  /** All of the customer's bookings, newest first (history). */
  async findMine(userId: string): Promise<Record<string, unknown>[]> {
    const bookings = await this.bookingModel
      .find({ customer: new Types.ObjectId(userId) })
      .populate('organizer', 'name initials avatarColor tier rating')
      .sort({ createdAt: -1 })
      .exec();
    await Promise.all(bookings.map((b) => this.expireIfOverdue(b)));
    return bookings.map((b) => this.detailView(b));
  }

  // ---------------------------------------------------------------------------
  // Organizer — read / execution board / dashboard / calendar
  // ---------------------------------------------------------------------------

  /** All bookings for the organizer's own profile, newest event first. */
  async findForOrganizer(userId: string): Promise<Record<string, unknown>[]> {
    const profileId = await this.organizerProfileId(userId);
    const bookings = await this.bookingModel
      .find({ organizer: profileId })
      .populate('customer', 'name')
      .sort({ eventDate: 1 })
      .exec();
    await Promise.all(bookings.map((b) => this.expireIfOverdue(b)));
    return bookings.map((b) => this.detailView(b));
  }

  /** Home dashboard: real stats + today's tasks + the week ahead + new enquiries. */
  async getDashboard(userId: string): Promise<Record<string, unknown>> {
    const profileId = await this.organizerProfileId(userId);
    const [profile, bookings, incoming] = await Promise.all([
      this.organizerService.findById(profileId.toString()),
      this.bookingModel.find({ organizer: profileId }).populate('customer', 'name').exec(),
      this.quoteService.listIncoming(userId),
    ]);

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const in7Days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const endOfToday = new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000);

    const activeBookings = bookings.filter((b) =>
      (ONGOING_BOOKING_STATUSES as BookingStatus[]).includes(b.status),
    );
    const earningsBetween = (start: Date, end: Date): number =>
      bookings
        .filter(
          (b) =>
            b.status !== BookingStatus.CANCELLED &&
            b.status !== BookingStatus.REJECTED &&
            b.createdAt &&
            b.createdAt >= start &&
            b.createdAt < end,
        )
        .reduce((sum, b) => sum + b.amount, 0);

    // Bucketed by when the booking was made (createdAt), not the event date —
    // events are often booked months ahead, so an eventDate-based "this
    // month" would rarely match the deal actually closing this month.
    const monthEarnings = earningsBetween(monthStart, nextMonthStart);
    const lastMonthEarnings = earningsBetween(lastMonthStart, monthStart);
    const monthEarningsChangePercent =
      lastMonthEarnings > 0
        ? Math.round(((monthEarnings - lastMonthEarnings) / lastMonthEarnings) * 100)
        : null;

    const todaysTasks = bookings.flatMap((b) =>
      b.tasks
        .filter((t) => t.dueDate && t.dueDate >= startOfToday && t.dueDate < endOfToday)
        .map((t) => ({
          id: (t as unknown as { _id: Types.ObjectId })._id.toString(),
          bookingId: b._id.toString(),
          title: t.title,
          status: t.status,
        })),
    );

    const next7Days = bookings
      .filter(
        (b) =>
          b.eventDate >= startOfToday &&
          b.eventDate <= in7Days &&
          b.status !== BookingStatus.CANCELLED &&
          b.status !== BookingStatus.REJECTED,
      )
      .map((b) => {
        const cust = b.customer as unknown as Record<string, unknown> | undefined;
        return {
          id: b._id.toString(),
          eventDate: b.eventDate,
          title: b.title,
          customerName: cust && 'name' in cust ? String(cust.name ?? '') : '',
        };
      });

    const pendingEnquiries = incoming
      .filter(
        (r) =>
          !r.myQuotation &&
          r.status !== QuoteRequestStatus.CANCELLED &&
          r.status !== QuoteRequestStatus.CLOSED,
      )
      .slice(0, 5);

    return {
      newEnquiries: pendingEnquiries.length,
      activeBookings: activeBookings.length,
      monthEarnings,
      monthEarningsChangePercent,
      avgRating: profile.rating,
      todaysTasks,
      next7Days,
      pendingEnquiries,
    };
  }

  /** Bookings + blocked dates for the calendar, this organizer's own view. */
  async getCalendar(userId: string): Promise<Record<string, unknown>> {
    const profileId = await this.organizerProfileId(userId);
    const [profile, bookings] = await Promise.all([
      this.organizerService.findById(profileId.toString()),
      this.bookingModel
        .find({
          organizer: profileId,
          status: { $nin: [BookingStatus.CANCELLED, BookingStatus.REJECTED] },
        })
        .populate('customer', 'name')
        .exec(),
    ]);

    const bookedDates = bookings.map((b) => {
      const cust = b.customer as unknown as Record<string, unknown> | undefined;
      return {
        date: b.eventDate,
        bookingId: b._id.toString(),
        title: b.title,
        customerName: cust && 'name' in cust ? String(cust.name ?? '') : '',
        // Venue, so the calendar's day panel can say where the event is
        // without refetching the whole booking.
        location: b.location,
        amount: b.amount,
        status: b.status,
      };
    });

    return {
      bookedDates,
      blockedDates: profile.busyDates,
    };
  }

  /** Organizer's sub-vendor list enriched with real per-organizer task stats. */
  async getSubVendorsForOrganizer(userId: string): Promise<Record<string, unknown>[]> {
    const orgId = await this.organizerProfileId(userId);
    const links = await this.subvendorService.listForOrganizer(userId);
    const svIds = links
      .map((l) => (l as { subVendor: { id: string } | null }).subVendor?.id)
      .filter((id): id is string => !!id)
      .map((id) => new Types.ObjectId(id));
    if (!svIds.length) return links.map((l) => ({ ...l, eventsCount: 0, performancePercent: 0 }));

    const bookings = await this.bookingModel
      .find({ organizer: orgId, 'tasks.subVendorId': { $in: svIds } })
      .exec();

    const statsBySv = new Map<string, { accepted: number; done: number }>();
    bookings.forEach((b) => {
      b.tasks.forEach((t) => {
        if (!t.subVendorId || t.assignmentStatus !== TaskAssignmentStatus.ACCEPTED) return;
        const key = t.subVendorId.toString();
        const entry = statsBySv.get(key) ?? { accepted: 0, done: 0 };
        entry.accepted += 1;
        if (t.status === BookingTaskStatus.DONE) entry.done += 1;
        statsBySv.set(key, entry);
      });
    });

    return links.map((l) => {
      const svId = (l as { subVendor: { id: string } | null }).subVendor?.id;
      const stats = svId ? statsBySv.get(svId) : undefined;
      return {
        ...l,
        eventsCount: stats?.done ?? 0,
        performancePercent:
          stats && stats.accepted ? Math.round((stats.done / stats.accepted) * 100) : 0,
      };
    });
  }

  /** Toggle a manually-blocked date on the organizer's own calendar. */
  async setDateBlocked(userId: string, date: Date, blocked: boolean): Promise<string[]> {
    const profileId = await this.organizerProfileId(userId);
    const profile = await this.organizerService.findById(profileId.toString());
    const day = date.toISOString().slice(0, 10);
    const already = (profile.busyDates ?? []).some(
      (d) => new Date(d).toISOString().slice(0, 10) === day,
    );

    if (blocked && !already) {
      profile.busyDates = [...(profile.busyDates ?? []), date];
    } else if (!blocked && already) {
      profile.busyDates = (profile.busyDates ?? []).filter(
        (d) => new Date(d).toISOString().slice(0, 10) !== day,
      );
    }
    await profile.save();
    return profile.busyDates.map((d) => new Date(d).toISOString().slice(0, 10));
  }

  /**
   * Badges & tiers — live-computed from real bookings/profile data (events
   * count is *always* counted fresh here rather than trusting a stored
   * counter, since nothing else in the codebase increments one). Auto-
   * promotes the stored tier when requirements are newly met, so the
   * (already customer-facing) tier badge reflects real progress.
   */
  async getBadgeStatus(userId: string): Promise<Record<string, unknown>> {
    const profileId = await this.organizerProfileId(userId);
    const profile = await this.organizerService.findById(profileId.toString());
    const events = await this.bookingModel.countDocuments({
      organizer: profileId,
      status: BookingStatus.COMPLETED,
    });

    const stats = {
      events,
      avgRating: profile.rating,
      trainingStage: profile.trainingStage,
      complaints: profile.complaintsCount,
    };
    const earned = computeEarnedTier(stats);
    if (TIER_ORDER.indexOf(earned) > TIER_ORDER.indexOf(profile.tier)) {
      profile.tier = earned;
      await profile.save();
    }

    const current = TIER_CONFIG[profile.tier];
    const next = current.next ? TIER_CONFIG[current.next] : null;

    return {
      currentTier: profile.tier,
      commissionRate: current.commissionRate,
      events,
      avgRating: profile.rating,
      trainingStage: profile.trainingStage,
      complaintsCount: profile.complaintsCount,
      nextTier: next?.tier ?? null,
      nextRequirements: next?.requirements ?? null,
      tierLadder: TIER_ORDER.map((t) => ({
        tier: t,
        commissionRate: TIER_CONFIG[t].commissionRate,
      })),
    };
  }

  /** Earnings dashboard — totals, monthly trend, event mix, and a transaction ledger. */
  async getEarnings(userId: string): Promise<Record<string, unknown>> {
    const profileId = await this.organizerProfileId(userId);
    const [profile, bookings] = await Promise.all([
      this.organizerService.findById(profileId.toString()),
      this.bookingModel
        .find({
          organizer: profileId,
          status: {
            $in: [BookingStatus.CONFIRMED, BookingStatus.IN_PROGRESS, BookingStatus.COMPLETED],
          },
        })
        .populate('customer', 'name')
        .sort({ eventDate: -1 })
        .exec(),
    ]);

    const rate = TIER_CONFIG[profile.tier].commissionRate;
    const totalEarned = bookings.reduce((sum, b) => sum + b.amount, 0);
    const commission = Math.round(totalEarned * rate);
    const netPayout = totalEarned - commission;
    const paidNet = bookings
      .filter((b) => b.status === BookingStatus.COMPLETED)
      .reduce((sum, b) => sum + Math.round(b.amount * (1 - rate)), 0);
    const pendingPayout = netPayout - paidNet;

    // Monthly trend: this month and the 5 before it.
    const now = new Date();
    const months = Array.from({ length: 6 }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - (5 - i), 1);
      return { year: d.getFullYear(), month: d.getMonth() };
    });
    // Bucketed by createdAt (when the deal closed) — see monthEarnings note
    // in getDashboard for why eventDate would misrepresent the trend.
    const monthlyEarnings = months.map(({ year, month }) => {
      const start = new Date(year, month, 1);
      const end = new Date(year, month + 1, 1);
      const total = bookings
        .filter((b) => b.createdAt && b.createdAt >= start && b.createdAt < end)
        .reduce((sum, b) => sum + b.amount, 0);
      return { label: start.toLocaleDateString('en-GB', { month: 'short' }), amount: total };
    });

    // Event mix by occasion, % of booking count.
    const mixCounts = new Map<string, number>();
    bookings.forEach((b) => {
      const key = b.occasion || 'Other';
      mixCounts.set(key, (mixCounts.get(key) ?? 0) + 1);
    });
    const eventMix = Array.from(mixCounts.entries()).map(([occasion, count]) => ({
      occasion,
      percent: bookings.length ? Math.round((count / bookings.length) * 100) : 0,
    }));

    const transactions = bookings.map((b) => {
      const cust = b.customer as unknown as Record<string, unknown> | undefined;
      const net = Math.round(b.amount * (1 - rate));
      return {
        id: b._id.toString(),
        ref: b.ref,
        customerName: cust && 'name' in cust ? String(cust.name ?? '') : '',
        eventDate: b.eventDate,
        amount: b.amount,
        commission: b.amount - net,
        net,
        payoutStatus: b.status === BookingStatus.COMPLETED ? 'paid' : 'pending',
      };
    });

    return {
      totalEarned,
      commission,
      netPayout,
      pendingPayout,
      commissionRate: rate,
      monthlyEarnings,
      eventMix,
      transactions,
    };
  }

  // ---------------------------------------------------------------------------
  // Organizer — execution tasks
  // ---------------------------------------------------------------------------

  private async loadOwnedBooking(userId: string, bookingId: string): Promise<BookingDocument> {
    const profileId = await this.organizerProfileId(userId);
    const booking = await this.bookingModel
      .findOne({ _id: this.toObjectId(bookingId), organizer: profileId })
      .exec();
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }

  async addTask(
    userId: string,
    bookingId: string,
    dto: CreateBookingTaskDto,
  ): Promise<Record<string, unknown>> {
    const profileId = await this.organizerProfileId(userId);
    const booking = await this.loadOwnedBooking(userId, bookingId);

    let assigneeName = dto.assigneeName ?? '';
    let subVendorId: Types.ObjectId | undefined;
    let assignmentStatus = TaskAssignmentStatus.UNASSIGNED;
    if (dto.subVendorId) {
      const sv = await this.subvendorService.assertLinked(profileId, dto.subVendorId);
      subVendorId = sv._id;
      assigneeName = sv.fullName;
      assignmentStatus = TaskAssignmentStatus.PENDING;
    }

    booking.tasks.push({
      title: dto.title,
      status: BookingTaskStatus.TODO,
      assigneeName,
      subVendorId,
      assignmentStatus,
      amount: dto.amount ?? 0,
      dueDate: dto.dueDate,
      photoProof: null,
    } as BookingDocument['tasks'][number]);
    await booking.save();

    if (subVendorId) {
      await this.notifySubVendor(
        subVendorId,
        'New task from an organizer',
        `You've been assigned "${dto.title}" for ${booking.title}. Accept or decline it.`,
      );
    }
    return this.detailView(booking);
  }

  async updateTask(
    userId: string,
    bookingId: string,
    taskId: string,
    dto: UpdateBookingTaskDto,
  ): Promise<Record<string, unknown>> {
    const profileId = await this.organizerProfileId(userId);
    const booking = await this.loadOwnedBooking(userId, bookingId);
    const task = booking.tasks.find(
      (t) => (t as unknown as { _id: Types.ObjectId })._id.toString() === taskId,
    );
    if (!task) throw new NotFoundException('Task not found');
    if (dto.title !== undefined) task.title = dto.title;
    if (dto.status !== undefined) task.status = dto.status;
    if (dto.dueDate !== undefined) task.dueDate = dto.dueDate;
    if (dto.amount !== undefined) task.amount = dto.amount;
    if (dto.photoProof !== undefined) {
      task.photoProof = {
        url: dto.photoProof.url,
        key: dto.photoProof.key,
        originalName: dto.photoProof.originalName ?? '',
      };
    }

    let newlyAssigned: Types.ObjectId | undefined;
    if (dto.subVendorId !== undefined) {
      if (dto.subVendorId === null) {
        task.subVendorId = undefined;
        task.assignmentStatus = TaskAssignmentStatus.UNASSIGNED;
        if (dto.assigneeName === undefined) task.assigneeName = '';
      } else {
        const sv = await this.subvendorService.assertLinked(profileId, dto.subVendorId);
        task.subVendorId = sv._id;
        task.assigneeName = sv.fullName;
        task.assignmentStatus = TaskAssignmentStatus.PENDING;
        newlyAssigned = sv._id;
      }
    } else if (dto.assigneeName !== undefined) {
      task.assigneeName = dto.assigneeName;
    }

    await booking.save();

    if (newlyAssigned) {
      await this.notifySubVendor(
        newlyAssigned,
        'New task from an organizer',
        `You've been assigned "${task.title}" for ${booking.title}. Accept or decline it.`,
      );
    }
    return this.detailView(booking);
  }

  async removeTask(
    userId: string,
    bookingId: string,
    taskId: string,
  ): Promise<Record<string, unknown>> {
    const booking = await this.loadOwnedBooking(userId, bookingId);
    booking.tasks = booking.tasks.filter(
      (t) => (t as unknown as { _id: Types.ObjectId })._id.toString() !== taskId,
    ) as BookingDocument['tasks'];
    await booking.save();
    return this.detailView(booking);
  }

  // ---------------------------------------------------------------------------
  // Sub-vendor — my tasks / accept-decline / status updates
  // ---------------------------------------------------------------------------

  private async subVendorProfileId(userId: string): Promise<Types.ObjectId> {
    const profile = await this.subvendorService.findByUser(userId);
    if (!profile) throw new ForbiddenException('No sub-vendor profile is linked to your account');
    return profile._id;
  }

  /** Every task across all bookings assigned to this sub-vendor. */
  async findTasksForSubVendor(userId: string): Promise<Record<string, unknown>[]> {
    const svId = await this.subVendorProfileId(userId);
    const bookings = await this.bookingModel
      .find({ 'tasks.subVendorId': svId })
      .populate('organizer', 'name initials avatarColor')
      .exec();

    return bookings.flatMap((b) => {
      const org = b.organizer as unknown as Record<string, unknown> | undefined;
      const organizer =
        org && typeof org === 'object' && 'name' in org
          ? {
              id: (org._id as Types.ObjectId).toString(),
              name: String(org.name ?? ''),
              initials: String(org.initials ?? ''),
              avatarColor: String(org.avatarColor ?? ''),
            }
          : null;
      return b.tasks
        .filter((t) => t.subVendorId && t.subVendorId.toString() === svId.toString())
        .map((t) => ({
          id: (t as unknown as { _id: Types.ObjectId })._id.toString(),
          bookingId: b._id.toString(),
          bookingRef: b.ref,
          bookingTitle: b.title,
          eventDate: b.eventDate,
          location: b.location,
          organizer,
          title: t.title,
          status: t.status,
          assignmentStatus: t.assignmentStatus,
          amount: t.amount,
          dueDate: t.dueDate ?? null,
          photoProof: t.photoProof,
        }));
    });
  }

  private findOwnTask(
    booking: BookingDocument,
    taskId: string,
    svId: Types.ObjectId,
  ): BookingDocument['tasks'][number] {
    const task = booking.tasks.find(
      (t) =>
        (t as unknown as { _id: Types.ObjectId })._id.toString() === taskId &&
        t.subVendorId &&
        t.subVendorId.toString() === svId.toString(),
    );
    if (!task) throw new NotFoundException('Task not found');
    return task;
  }

  /** Sub-vendor accepts or declines a pending task assignment. */
  async respondToTaskAssignment(
    userId: string,
    bookingId: string,
    taskId: string,
    accept: boolean,
  ): Promise<Record<string, unknown>> {
    const svId = await this.subVendorProfileId(userId);
    const booking = await this.bookingModel.findById(this.toObjectId(bookingId)).exec();
    if (!booking) throw new NotFoundException('Booking not found');
    const task = this.findOwnTask(booking, taskId, svId);

    task.assignmentStatus = accept ? TaskAssignmentStatus.ACCEPTED : TaskAssignmentStatus.DECLINED;
    await booking.save();

    await this.notifyOrganizer(
      booking.organizer,
      accept ? 'Sub-vendor accepted a task' : 'Sub-vendor declined a task',
      `${task.assigneeName} ${accept ? 'accepted' : 'declined'} "${task.title}" for ${booking.title}.`,
    );
    return this.detailView(booking);
  }

  /** Performance & payments (P-14) — real, derived from this sub-vendor's own task history. */
  async getSubVendorPerformance(userId: string): Promise<Record<string, unknown>> {
    const svId = await this.subVendorProfileId(userId);
    const bookings = await this.bookingModel
      .find({ 'tasks.subVendorId': svId })
      .populate('organizer', 'name')
      .exec();

    const accepted = bookings.flatMap((b) =>
      b.tasks
        .filter((t) => t.subVendorId?.toString() === svId.toString())
        .filter((t) => t.assignmentStatus === TaskAssignmentStatus.ACCEPTED)
        .map((t) => ({ task: t, booking: b })),
    );
    const done = accepted.filter((a) => a.task.status === BookingTaskStatus.DONE);
    const doneWithDueDate = done.filter((a) => a.task.dueDate);
    const onTime = doneWithDueDate.filter(
      (a) => a.task.updatedAt && a.task.dueDate && a.task.updatedAt <= a.task.dueDate,
    );

    const onTimeRate = doneWithDueDate.length
      ? (onTime.length / doneWithDueDate.length) * 100
      : 100;
    const completionRate = accepted.length ? (done.length / accepted.length) * 100 : 0;
    const photoProofRate = done.length
      ? (done.filter((a) => a.task.photoProof).length / done.length) * 100
      : 0;
    const avgRating = await this.subvendorService.avgRating(svId);
    const ratingPercent = avgRating * 20;
    const performanceScore = Math.round(
      (onTimeRate + completionRate + photoProofRate + ratingPercent) / 4,
    );

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1);

    const payments = accepted
      .filter((a) => a.task.amount > 0)
      .map((a) => {
        const org = a.booking.organizer as unknown as Record<string, unknown> | undefined;
        const status =
          a.task.status !== BookingTaskStatus.DONE
            ? 'pending'
            : a.booking.status === BookingStatus.COMPLETED
              ? 'paid'
              : 'processing';
        return {
          bookingId: a.booking._id.toString(),
          taskId: (a.task as unknown as { _id: Types.ObjectId })._id.toString(),
          event: a.booking.title,
          organizerName: org && 'name' in org ? String(org.name ?? '') : '',
          amount: a.task.amount,
          status,
          eventDate: a.booking.eventDate,
        };
      });

    const lifetimeEarned = payments.reduce((sum, p) => sum + p.amount, 0);
    const pendingPayout = payments
      .filter((p) => p.status !== 'paid')
      .reduce((sum, p) => sum + p.amount, 0);
    // Bucketed by when the task was assigned (createdAt) — see monthEarnings
    // note above for why the event date would misrepresent "this month".
    const thisMonthEarned = accepted
      .filter(
        (a) =>
          a.task.createdAt && a.task.createdAt >= monthStart && a.task.createdAt < nextMonthStart,
      )
      .reduce((sum, a) => sum + a.task.amount, 0);

    return {
      performanceScore,
      scoreBreakdown: {
        onTimeDeliveryRate: Math.round(onTimeRate),
        taskCompletionRate: Math.round(completionRate),
        photoProofSubmissionRate: Math.round(photoProofRate),
        avgOrganizerRating: Math.round(ratingPercent),
      },
      thisMonthEarned,
      pendingPayout,
      lifetimeEarned,
      payments: payments.sort((a, b) => b.eventDate.getTime() - a.eventDate.getTime()),
    };
  }

  /** Sub-vendor updates their own accepted task's status / photo proof. */
  async updateTaskAsSubVendor(
    userId: string,
    bookingId: string,
    taskId: string,
    dto: Pick<UpdateBookingTaskDto, 'status' | 'photoProof'>,
  ): Promise<Record<string, unknown>> {
    const svId = await this.subVendorProfileId(userId);
    const booking = await this.bookingModel.findById(this.toObjectId(bookingId)).exec();
    if (!booking) throw new NotFoundException('Booking not found');
    const task = this.findOwnTask(booking, taskId, svId);
    if (task.assignmentStatus !== TaskAssignmentStatus.ACCEPTED) {
      throw new ForbiddenException('Accept this task before updating it');
    }

    if (dto.status !== undefined) task.status = dto.status;
    if (dto.photoProof !== undefined) {
      task.photoProof = {
        url: dto.photoProof.url,
        key: dto.photoProof.key,
        originalName: dto.photoProof.originalName ?? '',
      };
    }
    await booking.save();
    return this.detailView(booking);
  }

  private async loadBooking(id: string): Promise<BookingDocument> {
    const booking = await this.bookingModel
      .findById(this.toObjectId(id))
      .populate('organizer', 'name initials avatarColor tier rating user')
      .exec();
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }

  /** A booking visible to its customer, the owning organizer, or an admin. */
  async findOne(actor: AuthUser, id: string): Promise<Record<string, unknown>> {
    const booking = await this.loadBooking(id);
    await this.assertCanView(booking, actor);
    await this.expireIfOverdue(booking);
    return this.detailView(booking);
  }

  // ---------------------------------------------------------------------------
  // Authorization
  // ---------------------------------------------------------------------------

  private isOwner(booking: BookingDocument, actor: AuthUser): boolean {
    return booking.customer.toString() === actor.userId;
  }

  private isAdmin(actor: AuthUser): boolean {
    return actor.roles?.includes(Role.ADMIN) ?? false;
  }

  private async isOwningOrganizer(booking: BookingDocument, actor: AuthUser): Promise<boolean> {
    if (!booking.organizer) return false;
    const org = booking.organizer as unknown as { _id?: Types.ObjectId; user?: Types.ObjectId };
    // organizer may be populated (has user) or a bare id — resolve the owning user.
    if (org.user) return org.user.toString() === actor.userId;
    const profile = await this.organizerService.findByUser(actor.userId);
    return !!profile && profile._id.toString() === booking.organizer.toString();
  }

  private async assertCanView(booking: BookingDocument, actor: AuthUser): Promise<void> {
    if (this.isOwner(booking, actor) || this.isAdmin(actor)) return;
    if (await this.isOwningOrganizer(booking, actor)) return;
    throw new ForbiddenException('You cannot access this booking');
  }

  // ---------------------------------------------------------------------------
  // Update / status transitions
  // ---------------------------------------------------------------------------

  async update(
    actor: AuthUser,
    id: string,
    dto: UpdateBookingDto,
  ): Promise<Record<string, unknown>> {
    const booking = await this.loadBooking(id);
    const canManage = this.isAdmin(actor) || (await this.isOwningOrganizer(booking, actor));
    if (!canManage && !this.isOwner(booking, actor)) {
      throw new ForbiddenException('You cannot edit this booking');
    }
    if (dto.description !== undefined) booking.description = dto.description;
    if (dto.eventDate !== undefined) booking.eventDate = dto.eventDate;
    if (dto.progress !== undefined) booking.progress = dto.progress;
    if (dto.steps !== undefined) booking.steps = dto.steps;
    await booking.save();
    return this.detailView(booking);
  }

  /** Transition a booking's status, enforcing who may make which change. */
  /**
   * The organizer says the cash advance reached them.
   *
   * Only they can say it. The customer tapping "I paid" would move a figure in
   * the organizer's own earnings on the customer's word alone, and the whole
   * reason a cash booking starts UNPAID is that nobody but the person holding
   * the money knows whether it arrived.
   *
   * Idempotent: a second call on an already-settled advance returns the
   * booking rather than crediting it twice.
   */
  async confirmCashAdvance(actor: AuthUser, id: string): Promise<Record<string, unknown>> {
    const booking = await this.loadBooking(id);

    const manager = this.isAdmin(actor) || (await this.isOwningOrganizer(booking, actor));
    if (!manager) {
      throw new ForbiddenException('Only the organizer can confirm a cash advance');
    }
    if (booking.advanceMethod !== AdvanceMethod.CASH) {
      throw new ForbiddenException('This booking’s advance was not to be paid in cash');
    }
    if (booking.paymentStatus !== PaymentStatus.UNPAID) {
      return this.detailView(booking);
    }

    const receivedAt = new Date();
    booking.paymentStatus = PaymentStatus.ADVANCE_PAID;
    booking.advancePaidAt = receivedAt;
    booking.amountPaid = booking.advanceAmount;
    booking.timeline.push({
      status: booking.status,
      label: 'Cash advance received',
      note: `The organizer confirmed ₹${booking.advanceAmount.toLocaleString('en-IN')} received in cash.`,
      at: receivedAt,
    });
    await booking.save();

    await this.paymentOrderModel
      .updateOne(
        { quotation: booking.quotation, status: PaymentOrderStatus.CASH_DUE },
        { status: PaymentOrderStatus.PAID, paidAt: receivedAt },
      )
      .exec();

    await this.notifyUser(
      booking.customer.toString(),
      'Cash advance confirmed',
      `Your organizer confirmed the ₹${booking.advanceAmount.toLocaleString('en-IN')} advance. The balance is due before your event.`,
      `/bookings/${booking._id.toString()}`,
    );

    return this.detailView(booking);
  }

  async updateStatus(
    actor: AuthUser,
    id: string,
    dto: UpdateBookingStatusDto,
  ): Promise<Record<string, unknown>> {
    const booking = await this.loadBooking(id);
    await this.expireIfOverdue(booking);

    if (TERMINAL.includes(booking.status)) {
      throw new ForbiddenException(`This booking is already ${booking.status}`);
    }

    const owner = this.isOwner(booking, actor);
    const manager = this.isAdmin(actor) || (await this.isOwningOrganizer(booking, actor));

    if (dto.status === BookingStatus.CANCELLED) {
      // Either party may cancel while the booking is still cancellable.
      if (!owner && !manager) throw new ForbiddenException('You cannot cancel this booking');
    } else {
      // Confirm / decline / progress / complete are organizer/admin actions.
      if (!manager) throw new ForbiddenException('Only the organizer can update this booking');
    }

    if (!ALLOWED_TRANSITIONS[booking.status].includes(dto.status)) {
      throw new ForbiddenException(`A ${booking.status} booking cannot move to ${dto.status}`);
    }

    const meta = STATUS_META[dto.status];
    booking.status = dto.status;
    // A decline keeps the organizer's reason on the booking so the customer
    // sees why, not just that it happened.
    if (dto.status === BookingStatus.REJECTED) {
      booking.declineReason = dto.note?.trim() ?? '';
    }
    if (meta.progress > 0 || dto.status === BookingStatus.COMPLETED) {
      booking.progress = meta.progress;
    }
    // Confirming closes the response window — nothing left to expire.
    if (dto.status === BookingStatus.CONFIRMED) {
      booking.organizerRespondBy = undefined;
    }
    booking.timeline.push({
      status: dto.status,
      label: meta.label,
      note: dto.note ?? '',
      at: new Date(),
    });
    this.syncSteps(booking);
    await booking.save();

    /*
     * A booking that was cancelled, declined or never answered did not become
     * an event, so the coupon spent on it goes back to the customer. Without
     * this a one-per-person coupon is burnt by an organizer who simply said no.
     */
    if (TERMINAL.includes(dto.status)) {
      await this.couponService.releaseForBooking(booking._id.toString());
      // The event is not happening, so the advance goes back.
      await this.paymentService.refundForBooking(booking._id.toString(), dto.status);
    }

    await this.emitTransitionNotifications(booking, dto.status);
    return this.detailView(booking);
  }

  /**
   * Lapse a booking the organizer never answered. There is no scheduler in this
   * service, so the deadline is enforced the moment anyone reads the booking —
   * which is the only time the state actually matters to someone.
   */
  private async expireIfOverdue(booking: BookingDocument): Promise<boolean> {
    if (!(AWAITING_ORGANIZER_STATUSES as BookingStatus[]).includes(booking.status)) return false;
    if (!booking.organizerRespondBy || booking.organizerRespondBy.getTime() > Date.now()) {
      return false;
    }
    booking.status = BookingStatus.EXPIRED;
    booking.progress = STATUS_META[BookingStatus.EXPIRED].progress;
    booking.timeline.push({
      status: BookingStatus.EXPIRED,
      label: STATUS_META[BookingStatus.EXPIRED].label,
      note: 'The organizer did not accept or decline inside the response window.',
      at: new Date(),
    });
    await booking.save();
    // Same reasoning as a cancellation: no event happened, so the coupon is
    // not spent and the advance is not earned. See `updateStatus`.
    await this.couponService.releaseForBooking(booking._id.toString());
    await this.paymentService.refundForBooking(booking._id.toString(), 'expired');
    await this.notifyUser(
      booking.customer,
      'Organizer did not respond',
      `Booking ${booking.ref} expired because the organizer did not confirm in time. Your advance is eligible for a refund.`,
      `/booking-details/${booking._id.toString()}`,
    );
    return true;
  }

  /** Marks the checklist steps done up to the current status. */
  private syncSteps(booking: BookingDocument): void {
    const reached = STEP_ORDER[booking.status];
    // Cancelled / declined / expired never advance the checklist.
    if (reached === undefined) return;
    // Older bookings were created with the pre-payment four-step checklist;
    // rebuild against the canonical list so indexes and labels always agree.
    const steps =
      booking.steps.length === BOOKING_STEPS.length
        ? booking.steps
        : BOOKING_STEPS.map((label) => ({ label, done: false }));
    booking.steps = steps.map((s, i) => ({ ...s, done: i <= reached }));
  }

  private async emitTransitionNotifications(
    booking: BookingDocument,
    status: BookingStatus,
  ): Promise<void> {
    const ref = booking.ref;
    switch (status) {
      case BookingStatus.CONFIRMED:
        await this.notifyUser(
          booking.customer,
          'Organizer confirmed',
          `Your organizer confirmed booking ${ref}. Your event is locked in.`,
          `/booking-details/${booking._id.toString()}`,
        );
        break;
      case BookingStatus.IN_PROGRESS:
        await this.notifyUser(
          booking.customer,
          'Event in progress',
          `Booking ${ref} is now in progress.`,
        );
        break;
      case BookingStatus.COMPLETED:
        await this.notifyUser(
          booking.customer,
          'Event completed 🎉',
          `Booking ${ref} is complete. We hope it was wonderful!`,
        );
        await this.notifyOrganizer(
          booking.organizer,
          'Event completed',
          `Booking ${ref} is marked complete.`,
        );
        break;
      case BookingStatus.CANCELLED:
        await this.notifyUser(
          booking.customer,
          'Booking cancelled',
          `Booking ${ref} has been cancelled.`,
        );
        await this.notifyOrganizer(
          booking.organizer,
          'Booking cancelled',
          `Booking ${ref} has been cancelled.`,
        );
        break;
      case BookingStatus.REJECTED:
        await this.notifyUser(
          booking.customer,
          'Organizer declined your booking',
          booking.declineReason
            ? `Booking ${ref} was declined: ${booking.declineReason}`
            : `Booking ${ref} was declined by the organizer.`,
          `/booking-details/${booking._id.toString()}`,
        );
        break;
      default:
        break;
    }
  }

  /** Hard-delete a booking the customer owns (only while pending/cancelled/rejected). */
  async remove(userId: string, id: string): Promise<void> {
    const booking = await this.bookingModel
      .findOne({ _id: this.toObjectId(id), customer: new Types.ObjectId(userId) })
      .exec();
    if (!booking) throw new NotFoundException('Booking not found');
    if (
      ![
        BookingStatus.PENDING,
        BookingStatus.CANCELLED,
        BookingStatus.REJECTED,
        BookingStatus.EXPIRED,
      ].includes(booking.status)
    ) {
      throw new ForbiddenException('Only a pending or closed booking can be deleted');
    }
    await booking.deleteOne();
  }
}
