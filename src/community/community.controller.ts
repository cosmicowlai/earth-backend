import { appleConfigured, iosProviders } from './better-auth';
import { NativeChallengeDto, NativeLoginDto } from './auth.dto';
import { reportKinds, type ReportKind } from './content-safety';
import { Billing, type Product, type Currency } from './billing';
import sharp from 'sharp';
import { GeoFeed, feedOrigin } from './geo-feed';
import {
  cityLists,
  resolveLocation,
  searchLocationCities,
} from './location-lookup';
import {
  RecommendationService,
  roundDistance,
  sortByDistance,
} from './recommendations';
import {
  PublicCompression,
  type FeedRequest,
  type FeedResponse,
} from './public-compression';
import { photoFileLimit } from '../request-limits';
import { MessagingKeys } from './message-encryption';
import { moderateText, PhotoModeration } from './moderation';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { randomBytes } from 'node:crypto';
import { AuthService, cookieValue, type SessionRequest } from './auth.service';
import {
  PrivateVerifications,
  teamEarthThreadId,
  type VerificationDecision,
} from './private-verifications';
import { ProfilesService } from './profiles.service';
import { CommunityService } from './community.service';
import {
  DecisionDto,
  VerificationDecisionDto,
  PlanReasonDto,
  ProfileDto,
  ReviewDto,
  ReviewPageDto,
  MessageDto,
  ChatReportDto,
  ReportDecisionDto,
  EncryptedMessageDto,
  MessagingKeyDto,
  ChatMessageDto,
  GroupMessageDto,
  ProfileContactDto,
  MessageActionDto,
  CitySearchDto,
  CityListsDto,
  NearbyDto,
  DiscoveryQueryDto,
  SelectedCityDto,
  RequestDto,
  validate,
} from './dto';
import { authIdentity, smsCountries } from './auth-identity';
import {
  AccountCodeDto,
  AccountLinkDto,
  AccountPasswordDto,
  AuthCodeDto,
  CodeLoginDto,
  PasswordLoginDto,
  RecoverDto,
  VerifiedRegisterDto,
} from './auth.dto';
import { QuickiesService, QuickieDto } from './quickies.service';
import { CreateTripDto, TripFiltersDto } from '../trips/trip.dto';
import { SettingsDto } from './settings';

type Response = {
  cookie: (name: string, value: string, options: object) => void;
  setHeader: (name: string, value: string[]) => void;
};
const uuid = () => new ParseUUIDPipe({ version: '4' });
const cookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/',
  maxAge: 7 * 86400000,
});

@Controller()
export class CommunityController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(Billing) private readonly billing: Billing,
    @Inject(CommunityService) private readonly community: CommunityService,
    @Inject(ProfilesService) private readonly profiles: ProfilesService,
    @Inject(PrivateVerifications)
    private readonly privateVerifications: PrivateVerifications,
    @Inject(QuickiesService) private readonly quickies: QuickiesService,
    @Inject(PhotoModeration) private readonly photoModeration: PhotoModeration,
    @Inject(MessagingKeys) private readonly messagingKeys: MessagingKeys,
    @Inject(PublicCompression)
    private readonly publicCompression: PublicCompression,
    @Inject(RecommendationService)
    private readonly recommendations: RecommendationService,
    @Inject(GeoFeed) private readonly geoFeed: GeoFeed,
  ) {}

  @Get('messaging-config')
  @Header('Cache-Control', 'no-store')
  messagingConfig() {
    return { encryptionEnabled: this.messagingKeys.enabled !== false };
  }

  @Get('messaging-keys/:id')
  messagingKey(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
  ) {
    this.auth.require(request);
    return this.messagingKeys.get(id);
  }

  @Post('messaging-keys/:id')
  registerMessagingKey(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(MessagingKeyDto)) input: MessagingKeyDto,
  ) {
    if (this.auth.require(request).id !== id)
      throw new ForbiddenException(
        'You can only register your own messaging key.',
      );
    return this.messagingKeys.register(id, input.publicKey);
  }

  @Get('billing/purchases')
  @Header('Cache-Control', 'no-store')
  purchases(@Req() request: SessionRequest) {
    return this.billing.purchases(this.auth.require(request).id);
  }

  @Post('billing/offers/:product')
  async billingOffer(
    @Param('product', new ParseEnumPipe({ boost: 'boost', magnet: 'magnet' }))
    product: Product,
    @Req() request: SessionRequest,
  ) {
    return (
      (await this.billing.offer(this.auth.require(request).id, product)) ?? {
        paymentRequired: false,
      }
    );
  }

  @Post('billing/checkout/:product/:currency')
  checkout(
    @Param('product', new ParseEnumPipe({ boost: 'boost', magnet: 'magnet' }))
    product: Product,
    @Param('currency', new ParseEnumPipe({ USD: 'USD', INR: 'INR' }))
    currency: Currency,
    @Req() request: SessionRequest,
  ) {
    return this.billing.checkout(
      this.auth.requireParticipant(request).id,
      product,
      currency,
    );
  }

  @Post('billing/confirm/:id')
  confirmCheckout(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
  ) {
    return this.billing.confirm(this.auth.require(request).id, id);
  }

  @Get('settings')
  @Header('Cache-Control', 'no-store')
  settings(@Req() request: SessionRequest) {
    return this.auth.settings(this.auth.require(request));
  }
  @Post('settings')
  saveSettings(
    @Req() request: SessionRequest,
    @Body(validate(SettingsDto)) input: SettingsDto,
  ) {
    const user = this.auth.require(request);
    if (input.magnetMode === true) this.auth.requireParticipant(request);
    return this.profiles.updateSettings(user, input);
  }
  @Get('settings/account')
  accountCredentials(@Req() request: SessionRequest) {
    return this.auth.accountCredentials(this.auth.require(request));
  }

  @Post('settings/account/code')
  @HttpCode(202)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  accountCode(
    @Req() request: SessionRequest,
    @Body(validate(AccountCodeDto)) input: AccountCodeDto,
  ) {
    return this.auth.issueAccountCode(
      this.auth.require(request),
      input,
      request,
    );
  }

  @Post('settings/account/verify')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  verifyAccount(
    @Req() request: SessionRequest,
    @Body(validate(CodeLoginDto)) input: CodeLoginDto,
  ) {
    return this.auth.verifyAccountCode(this.auth.require(request), input);
  }

  @Post('settings/account/contact')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  linkContact(
    @Req() request: SessionRequest,
    @Body(validate(AccountLinkDto)) input: AccountLinkDto,
  ) {
    return this.auth.linkAccountContact(this.auth.require(request), input);
  }

  @Post('settings/account/password')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async accountPassword(
    @Req() request: SessionRequest,
    @Body(validate(AccountPasswordDto)) input: AccountPasswordDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const user = this.auth.require(request);
    const session = await this.auth.updateAccountPassword(user, input, request);
    response.setHeader('Set-Cookie', session.cookies);
    return this.auth.accountCredentials(user);
  }

  @Get('settings/blocks')
  @Header('Cache-Control', 'no-store')
  blocks(@Req() request: SessionRequest) {
    return this.auth.blocks(this.auth.require(request));
  }
  @Post('settings/blocks/:id/block')
  block(@Req() request: SessionRequest, @Param('id', uuid()) id: string) {
    return this.community.blockPlanContact(this.auth.require(request), id);
  }
  @Post('settings/blocks/:id/unblock')
  unblock(@Req() request: SessionRequest, @Param('id', uuid()) id: string) {
    return this.auth.block(this.auth.require(request), id, false);
  }
  @Post('settings/forget-location')
  forgetLocation(@Req() request: SessionRequest) {
    return this.auth.forgetLocation(this.auth.require(request));
  }

  @Post('settings/delete-account')
  deleteAccount(@Req() request: SessionRequest) {
    return this.auth.deleteAccount(this.auth.require(request));
  }
  @Get('profiles/:id')
  @Header('Cache-Control', 'no-store')
  profile(@Param('id', uuid()) id: string, @Req() request: SessionRequest) {
    return this.profiles.profile(id, this.auth.current(request));
  }
  @Post('profiles/:id')
  updateProfile(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(ProfileDto)) input: ProfileDto,
  ) {
    const user = this.auth.requireParticipant(request);
    if (id !== user.id)
      throw new ForbiddenException('You can only edit your own profile.');
    moderateText(input.bio);
    this.photoModeration.checkAttachments(
      user.id,
      [input.avatarUrl, input.coverUrl].filter((url): url is string =>
        Boolean(url),
      ),
    );
    return this.profiles.update(id, user, input);
  }
  @Post('profiles/:id/verify-photo')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseInterceptors(
    FileInterceptor('photo', {
      limits: { fileSize: photoFileLimit, files: 1, fields: 0, parts: 2 },
    }),
  )
  verifyProfilePhoto(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @UploadedFile() file?: { buffer: Buffer },
  ) {
    return this.profiles.verifyPhoto(
      id,
      this.auth.requireParticipant(request),
      file?.buffer,
    );
  }
  @Get('profiles/:id/completed-trips')
  @Header('Cache-Control', 'no-store')
  completedTrips(
    @Param('id', uuid()) id: string,
    @Query(validate(ReviewPageDto)) query: ReviewPageDto,
  ) {
    return this.profiles.completedPage(id, query.offset, query.limit);
  }
  @Get('profiles/:id/reviews')
  @Header('Cache-Control', 'no-store')
  profileReviews(
    @Param('id', uuid()) id: string,
    @Query(validate(ReviewPageDto)) query: ReviewPageDto,
  ) {
    return this.profiles.reviews(id, query.offset, query.limit);
  }
  @Post('profiles/:id/reviews')
  review(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(ReviewDto)) input: ReviewDto,
  ) {
    const user = this.auth.requireParticipant(request);
    moderateText(input.text);
    return this.profiles.review(id, user, input);
  }
  @Post('reports/:kind/:id')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  reportPublicContent(
    @Param(
      'kind',
      new ParseEnumPipe(
        Object.fromEntries(reportKinds.map((kind) => [kind, kind])),
      ),
    )
    kind: ReportKind,
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(MessageDto)) input: MessageDto,
  ) {
    return this.community.reportPublicContent(
      kind,
      id,
      this.auth.require(request),
      input.text,
    );
  }
  @Post('profiles/:id/report')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  reportProfile(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(MessageDto)) input: MessageDto,
  ) {
    return this.profiles.report(id, this.auth.require(request), input.text);
  }
  @Post('profiles/:id/message-request')
  profileMessage(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(ProfileContactDto)) input: ProfileContactDto,
  ) {
    const user = this.auth.requireParticipant(request);
    const contact = this.profiles.messageContact(id, user);
    if (!contact)
      throw new ForbiddenException(
        'Messaging requires a shared activity or its publisher.',
      );
    if (contact.threadId) return { threadId: contact.threadId };
    if (contact.privateChat) return this.profiles.openPrivateChat(id, user);
    if (!contact.activityId || !input.text)
      throw new BadRequestException('Enter a message for the publisher.');
    this.messagingKeys.requireEncrypted(input.text);
    if (contact.kind === 'quickie')
      return {
        threadId: this.quickies.contact(contact.activityId, user, input.text)
          .id,
      };
    return this.community.startThread(contact.activityId, user, input.text);
  }
  @Post('message-requests/:id/respond')
  respondToMessage(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(DecisionDto)) input: DecisionDto,
  ) {
    const user = this.auth.requireParticipant(request);
    if (input.text) this.messagingKeys.requireEncrypted(input.text);
    return this.profiles.respond(id, user, input.status, input.text);
  }

  @Get('auth/social/config')
  @Header('Cache-Control', 'no-store')
  socialConfig() {
    return {
      apple: appleConfigured(),
      google: this.auth.googleConfigured(),
      ios: iosProviders(),
    };
  }

  @Post('auth/social/challenge')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  socialChallenge(
    @Body(validate(NativeChallengeDto)) input: NativeChallengeDto,
  ) {
    return this.auth.challenge(input.provider);
  }

  @Post('auth/social/ios')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async iosLogin(
    @Req() request: SessionRequest,
    @Body(validate(NativeLoginDto)) input: NativeLoginDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const session = await this.auth.nativeLogin(input, request);
    response.setHeader('Set-Cookie', session.cookies);
    return session.user;
  }

  @Get('auth/google/config')
  @Header('Cache-Control', 'no-store')
  googleConfig() {
    return { enabled: this.auth.googleConfigured() };
  }
  @Get('auth/config')
  authConfig() {
    return { smsCountries: smsCountries() };
  }
  @Post('auth/code')
  @HttpCode(202)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  requestCode(
    @Req() request: SessionRequest,
    @Body(validate(AuthCodeDto)) input: AuthCodeDto,
  ) {
    return this.auth.issueCode(input, request);
  }
  @Post('auth/signup/verify')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  verifySignup(@Body(validate(CodeLoginDto)) input: CodeLoginDto) {
    return this.auth.verifySignup(input);
  }
  @Post('auth/register')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async register(
    @Req() request: SessionRequest,
    @Body(validate(VerifiedRegisterDto)) input: VerifiedRegisterDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const session = await this.auth.completeSignup(input, request);
    response.setHeader('Set-Cookie', session.cookies);
    return session.user;
  }
  @Post('auth/login')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async login(
    @Req() request: SessionRequest,
    @Body(validate(PasswordLoginDto)) input: PasswordLoginDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const identity = authIdentity(input);
    const session = await this.auth.login(
      { email: identity.email, password: input.password },
      request,
      identity,
    );
    response.setHeader('Set-Cookie', session.cookies);
    return session.user;
  }
  @Post('auth/login/code')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  async loginWithCode(
    @Req() request: SessionRequest,
    @Body(validate(CodeLoginDto)) input: CodeLoginDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const session = await this.auth.loginWithCode(input, request);
    response.setHeader('Set-Cookie', session.cookies);
    return session.user;
  }
  @Post('auth/recover')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  recover(
    @Req() request: SessionRequest,
    @Body(validate(RecoverDto)) input: RecoverDto,
  ) {
    return this.auth.recover(input, request);
  }
  @Get('auth/me')
  @Header('Cache-Control', 'no-store')
  me(@Req() request: SessionRequest) {
    return { user: this.auth.currentWithLocation(request) };
  }
  @Post('auth/logout')
  async logout(
    @Req() request: SessionRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Set-Cookie', await this.auth.logout(request));
    return { loggedOut: true };
  }
  @Get('location/cities')
  @Throttle({ default: { limit: 90, ttl: 60_000 } })
  searchCities(@Query(validate(CitySearchDto)) query: CitySearchDto) {
    return searchLocationCities(query.q);
  }

  @Get('location/city-lists')
  locationCityLists(@Query(validate(CityListsDto)) query: CityListsDto) {
    return cityLists(
      query.country,
      query.mode,
      query.selected,
      query.selectedCountry,
    );
  }

  @Post('location/resolve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  resolveDeviceLocation(@Body(validate(NearbyDto)) input: NearbyDto) {
    const point = feedOrigin(input);
    if (!point)
      throw new BadRequestException('Provide latitude and longitude.');
    return resolveLocation(point);
  }

  @Post('auth/location')
  location(
    @Req() request: SessionRequest,
    @Body(validate(NearbyDto)) input: NearbyDto,
  ) {
    return this.community.saveLocation(this.auth.require(request), input);
  }

  @Post('location/selected-city')
  selectLocationCity(
    @Req() request: SessionRequest,
    @Body(validate(SelectedCityDto)) input: SelectedCityDto,
  ) {
    return this.recommendations.saveSelectedCity(
      this.auth.require(request),
      input,
    );
  }

  @Get('quickies')
  @Header('Cache-Control', 'no-store')
  async quickieList(
    @Query(validate(DiscoveryQueryDto)) query: DiscoveryQueryDto,
    @Req() request: FeedRequest,
    @Res() response: FeedResponse,
  ) {
    const viewer = this.auth.current(request);
    if (query.featured) {
      const items = this.quickies.list(undefined, viewer, undefined, {
        offset: query.offset ?? 0,
        featured: true,
      });
      return this.publicCompression.send(
        this.community.featurePlans('quickie', items, true),
        request,
        response,
      );
    }
    const origin = feedOrigin(query);
    if (
      query.aroundYou ||
      query.originCity !== undefined ||
      query.radiusKm !== undefined
    ) {
      const items = this.recommendations.withoutBlocked(
        this.quickies.list(query.city, viewer),
        viewer,
        (item) => item.publisher.id,
      );
      const feed = await this.recommendations.byPublisherDistance(
        items,
        viewer,
        query,
        origin,
      );
      return this.publicCompression.send(
        feed.slice(query.offset ?? 0, (query.offset ?? 0) + 100),
        request,
        response,
      );
    }
    if (!origin && !query.recommended) {
      const page = this.quickies.list(query.city, viewer, undefined, {
        offset: query.offset ?? 0,
        featured: false,
      });
      return this.publicCompression.send(page, request, response);
    }
    const { items } = await this.geoFeed.select(
      'quickie',
      origin,
      (ids) =>
        this.recommendations.withoutBlocked(
          this.quickies.list(origin ? undefined : query.city, viewer, ids),
          viewer,
          (item) => item.publisher.id,
        ),
      (item) => item.city,
    );
    const feed = query.recommended
      ? this.recommendations.rank(
          items,
          (item) => ({
            location: item.city,
            distanceKm: item.distanceKm,
            tags: item.tags,
            publisher: item.publisher,
          }),
          viewer,
          query,
        )
      : origin
        ? items.sort(sortByDistance)
        : items;
    return this.publicCompression.send(
      feed.slice(query.offset ?? 0, (query.offset ?? 0) + 100).map((item) => ({
        ...item,
        distanceKm: roundDistance(item.distanceKm),
      })),
      request,
      response,
    );
  }
  @Post('quickies')
  publishQuickie(
    @Req() request: SessionRequest,
    @Body(validate(QuickieDto)) input: QuickieDto,
  ) {
    const user = this.auth.requireParticipant(request);
    this.validateQuickie(input, user.id);
    return this.community.publishOnce(
      user,
      request.headers['idempotency-key'],
      'quickie',
      input,
      () => this.quickies.create(input, user),
    );
  }

  @Post('quickies/:id/change')
  changeQuickie(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(QuickieDto)) input: QuickieDto,
  ) {
    const user = this.auth.requireParticipant(request);
    this.validateQuickie(input, user.id);
    return this.community.changeQuickie(id, input, user);
  }

  private validateQuickie(input: QuickieDto, userId: string) {
    moderateText(input.title, input.description, input.city, input.price);
    this.photoModeration.checkAttachments(userId, input.photos ?? []);
  }
  @Get('quickies/:id')
  @Header('Cache-Control', 'no-store')
  quickieDetail(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    let visitor = cookieValue(request, 'earth_visitor');
    if (!visitor || !/^[a-f0-9]{64}$/.test(visitor)) {
      visitor = randomBytes(32).toString('hex');
      response.cookie('earth_visitor', visitor, cookieOptions());
    }
    return this.quickies.detail(id, this.auth.current(request), visitor);
  }
  @Get('quickies/:id/members')
  @Header('Cache-Control', 'no-store')
  quickieMembers(@Param('id', uuid()) id: string) {
    return this.quickies.members(id);
  }
  @Get('quickies/:id/requests')
  @Header('Cache-Control', 'no-store')
  quickieRequests(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
  ) {
    return this.quickies.requests(id, this.auth.require(request));
  }
  @Post('quickies/:id/join')
  joinQuickie(@Param('id', uuid()) id: string, @Req() request: SessionRequest) {
    return this.quickies.membership(
      id,
      this.auth.requireParticipant(request),
      true,
    );
  }
  @Post('quickies/:id/leave')
  leaveQuickie(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(PlanReasonDto)) input: PlanReasonDto,
  ) {
    return this.managePlan('quickies', id, 'leave', undefined, request, input);
  }
  @Post('quickies/:id/message')
  quickieMessage(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(EncryptedMessageDto)) input: EncryptedMessageDto,
  ) {
    const user = this.auth.requireParticipant(request);
    this.messagingKeys.requireEncrypted(input.text);
    return this.quickies.contact(id, user, input.text);
  }

  @Get('trips')
  @Header('Cache-Control', 'no-store')
  async list(
    @Query(validate(TripFiltersDto)) filters: TripFiltersDto,
    @Req() request: FeedRequest,
    @Res() response: FeedResponse,
  ) {
    const viewer = this.auth.current(request);
    const origin = feedOrigin(filters);
    const items = this.community.browse(filters, viewer);
    const byDistance = !!(
      origin ||
      filters.aroundYou ||
      filters.originCity !== undefined ||
      filters.radiusKm !== undefined
    );
    const feed = byDistance
      ? await this.recommendations.byPublisherDistance(
          items,
          viewer,
          filters,
          origin,
        )
      : items;
    const ranked = filters.featured
      ? this.community.featurePlans(
          'trip',
          feed.filter((trip) => trip.publisher),
          !byDistance,
        )
      : feed;
    const offset = filters.offset ?? 0;
    return this.publicCompression.send(
      byDistance ? ranked.slice(offset, offset + 100) : ranked,
      request,
      response,
    );
  }
  @Get('trips/nearby')
  @Header('Cache-Control', 'no-store')
  async nearby(
    @Query(validate(DiscoveryQueryDto)) query: DiscoveryQueryDto,
    @Req() request: SessionRequest,
  ) {
    const viewer = this.auth.current(request);
    const origin = feedOrigin(query);
    const cityFeed = origin
      ? null
      : this.community.nearbyByCity(query.city, viewer);
    const { items, nearby } = await this.geoFeed.select(
      'trip',
      origin,
      (ids) =>
        this.recommendations.withoutBlocked(
          cityFeed?.trips ?? this.community.browse({}, viewer, ids),
          viewer,
          (trip) => trip.publisher?.id,
        ),
      (trip) => trip.location,
    );
    const trips = query.recommended
      ? this.recommendations.rank(
          items,
          (trip) => ({
            location: trip.location,
            distanceKm: trip.distanceKm,
            tags: trip.tags ?? [],
            publisher: trip.publisher,
          }),
          viewer,
          query,
        )
      : origin
        ? items.sort(sortByDistance)
        : items;
    return {
      nearby: cityFeed?.nearby ?? nearby,
      locationAvailable: cityFeed?.locationAvailable ?? true,
      city: query.city ?? cityFeed?.city ?? viewer?.city ?? 'All',
      trips: trips.map((trip) => ({
        ...trip,
        distanceKm: roundDistance(trip.distanceKm),
      })),
    };
  }
  @Get('trips/:id')
  @Header('Cache-Control', 'no-store')
  detail(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    let visitor = cookieValue(request, 'earth_visitor');
    if (!visitor || !/^[a-f0-9]{64}$/.test(visitor)) {
      visitor = randomBytes(32).toString('hex');
      response.cookie('earth_visitor', visitor, cookieOptions());
    }
    return this.community.detail(id, this.auth.current(request), visitor);
  }
  @Get('trips/:id/members')
  @Header('Cache-Control', 'no-store')
  members(@Param('id', uuid()) id: string) {
    return this.community.members(id);
  }
  @Get('trips/:id/requests')
  @Header('Cache-Control', 'no-store')
  travelRequests(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
  ) {
    return this.community.requests(id, this.auth.require(request));
  }

  @Post('trips')
  create(
    @Req() request: SessionRequest,
    @Body(validate(CreateTripDto)) input: CreateTripDto,
  ) {
    const user = this.auth.requireParticipant(request);
    return this.community.publishOnce(
      user,
      request.headers['idempotency-key'],
      'trip',
      input,
      () => this.saveTrip(user, input),
    );
  }

  @Post('trips/:id/change')
  changeTrip(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(CreateTripDto)) input: CreateTripDto,
  ) {
    return this.saveTrip(this.auth.requireParticipant(request), input, id);
  }

  private saveTrip(
    user: ReturnType<AuthService['require']>,
    input: CreateTripDto,
    id?: string,
  ) {
    moderateText(
      input.title,
      input.origin,
      input.location,
      input.meetingPoint,
      input.description,
      input.itinerary,
      input.included,
      input.excluded,
      input.transport,
      input.languages,
      input.requirements,
    );
    this.photoModeration.checkAttachments(user.id, input.photos ?? []);
    return this.community.publish(input, user, id);
  }
  @Post('trips/:id/like')
  like(@Param('id', uuid()) id: string, @Req() request: SessionRequest) {
    return this.community.like(id, this.auth.requireParticipant(request));
  }
  @Post('trips/:id/request')
  travelRequest(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(RequestDto)) input: RequestDto,
  ) {
    const user = this.auth.requireParticipant(request);
    this.messagingKeys.requireEncrypted(input.text);
    return this.community.request(id, user, input);
  }
  @Post('trips/:id/message')
  contact(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(EncryptedMessageDto)) input: EncryptedMessageDto,
  ) {
    const user = this.auth.requireParticipant(request);
    this.messagingKeys.requireEncrypted(input.text);
    return this.community.startThread(id, user, input.text);
  }
  @Post('trips/:id/leave')
  leave(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(PlanReasonDto)) input: PlanReasonDto,
  ) {
    return this.managePlan('trips', id, 'leave', undefined, request, input);
  }
  @Get(':plans/:id/boost')
  @Header('Cache-Control', 'no-store')
  boostStatus(
    @Param('plans') plans: string,
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
  ) {
    return this.planBoost(plans, id, request, false);
  }

  @Post(':plans/:id/boost')
  @Header('Cache-Control', 'no-store')
  boostPlan(
    @Param('plans') plans: string,
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
  ) {
    return this.planBoost(plans, id, request, true);
  }

  private planBoost(
    plans: string,
    id: string,
    request: SessionRequest,
    activate: boolean,
  ) {
    if (plans !== 'trips' && plans !== 'quickies')
      throw new NotFoundException('Plan not found.');
    return this.community.planBoost(
      plans === 'trips' ? 'trip' : 'quickie',
      id,
      this.auth.requireParticipant(request),
      activate,
    );
  }

  @Get(':plans/:id/manage/:action')
  @Header('Cache-Control', 'no-store')
  noticeRecipients(
    @Param('plans') plans: string,
    @Param('id', uuid()) id: string,
    @Param('action') action: string,
    @Query('traveler') traveler: string | undefined,
    @Req() request: SessionRequest,
  ) {
    const [kind, operation] = this.planOperation(plans, action);
    return this.community.planNoticeRecipients(
      kind,
      id,
      this.auth.require(request),
      operation,
      traveler,
    );
  }

  @Post(':plans/:id/manage/:action')
  managePlan(
    @Param('plans') plans: string,
    @Param('id', uuid()) id: string,
    @Param('action') action: string,
    @Query('traveler') traveler: string | undefined,
    @Req() request: SessionRequest,
    @Body(validate(PlanReasonDto)) input: PlanReasonDto,
  ) {
    const [kind, operation] = this.planOperation(plans, action);
    return this.community.changePlanMembership(
      kind,
      id,
      this.auth.require(request),
      operation,
      input,
      this.messagingKeys.enabled === false,
      traveler,
    );
  }

  private planOperation(plans: string, action: string) {
    if (
      (plans !== 'trips' && plans !== 'quickies') ||
      (action !== 'cancel' && action !== 'leave' && action !== 'remove')
    )
      throw new BadRequestException('Invalid plan action.');
    return [plans === 'trips' ? 'trip' : 'quickie', action] as const;
  }

  @Get('plans')
  @Header('Cache-Control', 'no-store')
  plans(@Req() request: SessionRequest) {
    const user = this.auth.require(request);
    return {
      ...this.community.plans(user),
      joinedQuickies: this.quickies.joinedPlans(user),
      requestedQuickies: this.quickies.requestedPlans(user),
    };
  }

  @Post('photos')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @UseInterceptors(
    FileInterceptor('photo', {
      limits: { fileSize: photoFileLimit, files: 1, fields: 0, parts: 2 },
    }),
  )
  photo(
    @Req() request: SessionRequest,
    @UploadedFile() file?: { buffer: Buffer },
  ) {
    return this.community.upload(this.auth.requireParticipant(request), file);
  }
  @Get('media/:id')
  media(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Res()
    response: {
      setHeader: (name: string, value: string) => void;
      send: (data: Buffer) => void;
    },
  ) {
    const photo = this.community.photo(id, this.auth.current(request));
    response.setHeader('Content-Type', 'image/webp');
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(photo.data);
  }

  @Post('verification-requests')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseInterceptors(
    FileInterceptor('photo', {
      limits: { fileSize: photoFileLimit, files: 1, fields: 0, parts: 2 },
    }),
  )
  submitPrivateVerification(
    @Req() request: SessionRequest,
    @UploadedFile() file?: { buffer: Buffer },
  ) {
    return this.privateVerifications.submit(
      this.auth.requireParticipant(request).id,
      file?.buffer,
    );
  }

  @Get('moderation/reports')
  @Header('Cache-Control', 'no-store')
  moderationReports(@Req() request: SessionRequest) {
    const moderator = this.auth.require(request);
    const isModerator = this.privateVerifications.isModerator(moderator.id);
    return {
      isModerator,
      cases: isModerator ? this.community.moderationInbox(moderator.id) : [],
    };
  }

  @Post('moderation/reports/:id')
  resolveReport(
    @Req() request: SessionRequest,
    @Param('id', uuid()) id: string,
    @Body(validate(ReportDecisionDto)) input: ReportDecisionDto,
  ) {
    const moderator = this.auth.requireParticipant(request);
    if (!this.privateVerifications.isModerator(moderator.id))
      throw new ForbiddenException('Only moderators can resolve reports.');
    return this.community.resolveReport(
      id,
      moderator.id,
      input.action,
      input.remarks,
    );
  }

  @Get('verification-requests')
  verificationInbox(@Req() request: SessionRequest) {
    const { isModerator, requests } = this.privateVerifications.inbox(
      this.auth.require(request).id,
    );
    return {
      isModerator,
      requests: requests.map((item) => ({
        ...item,
        ...this.profiles.chatVerification(item.userId),
      })),
    };
  }

  @Get('verification-requests/:id/photo')
  verificationPhoto(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Res()
    response: {
      setHeader: (name: string, value: string) => void;
      send: (data: Buffer) => void;
    },
  ) {
    const photo = this.privateVerifications.photo(
      id,
      this.auth.require(request).id,
    );
    response.setHeader('Content-Type', 'image/jpeg');
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(photo);
  }

  @Post('verification-requests/:id/:decision')
  reviewVerification(
    @Param('id', uuid()) id: string,
    @Param(
      'decision',
      new ParseEnumPipe({ accepted: 'accepted', rejected: 'rejected' }),
    )
    decision: VerificationDecision,
    @Req() request: SessionRequest,
    @Body(validate(VerificationDecisionDto)) input: VerificationDecisionDto,
  ) {
    return this.privateVerifications.decide(
      id,
      this.auth.require(request).id,
      decision,
      input.reason,
    );
  }

  @Get('magnet/pulls')
  @Header('Cache-Control', 'no-store')
  pulls(@Req() request: SessionRequest) {
    const user = this.auth.require(request);
    return {
      enabled: this.auth.settings(user).magnetMode,
      threads: this.profiles.magnet.list(user.id),
    };
  }

  @Post('magnet/location')
  magnetLocation(
    @Req() request: SessionRequest,
    @Body(validate(NearbyDto)) point: NearbyDto,
  ) {
    const user = this.auth.requireParticipant(request);
    if (point.latitude == null || point.longitude == null)
      throw new BadRequestException('Provide latitude and longitude.');
    this.profiles.updateMagnetLocation(user, {
      latitude: point.latitude,
      longitude: point.longitude,
    });
    return { saved: true };
  }

  @Get('magnet/pulls/:id')
  @Header('Cache-Control', 'no-store')
  pull(@Param('id', uuid()) id: string, @Req() request: SessionRequest) {
    return this.profiles.magnet.detail(id, this.auth.require(request).id);
  }

  @Get('magnet/pulls/:id/profile')
  @Header('Cache-Control', 'no-store')
  pullProfile(@Param('id', uuid()) id: string, @Req() request: SessionRequest) {
    const user = this.auth.require(request);
    const { otherUser, messageRequest } = this.profiles.magnet.detail(
      id,
      user.id,
      false,
    );
    return {
      ...this.profiles.profile(otherUser.id, user),
      name: otherUser.name,
      avatarUrl: otherUser.avatarUrl,
      coverUrl: otherUser.coverUrl,
      messageContact: null,
      pullRequest: messageRequest ?? null,
    };
  }

  @Post('magnet/pulls/:id/request')
  requestPull(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(EncryptedMessageDto)) input: EncryptedMessageDto,
  ) {
    const user = this.auth.requireParticipant(request);
    this.messagingKeys.requireEncrypted(input.text);
    return this.profiles.magnet.request(id, user.id, input.text);
  }

  @Post('magnet/pulls/:id/respond')
  respondToPull(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(DecisionDto)) input: DecisionDto,
  ) {
    return this.profiles.respondToPull(
      id,
      this.auth.requireParticipant(request),
      input.status,
    );
  }

  @Get('magnet/pulls/:id/photo/:kind')
  async pullPhoto(
    @Param('id', uuid()) id: string,
    @Param('kind', new ParseEnumPipe({ avatar: 'avatar', cover: 'cover' }))
    kind: 'avatar' | 'cover',
    @Req() request: SessionRequest,
    @Res()
    response: {
      setHeader: (name: string, value: string) => void;
      send: (data: Buffer) => void;
    },
  ) {
    const user = this.auth.require(request);
    const photoUrl = this.profiles.magnet.photo(id, user.id, kind);
    const photo = this.community.photo(photoUrl.split('/').at(-1)!, user);
    // Keep the original resolution and blend in 75 percent of the blurred image.
    const softenedLayer = await sharp(photo.data)
      .removeAlpha()
      .blur(8)
      .png()
      .toBuffer();
    const overlay = await sharp(softenedLayer)
      .ensureAlpha(0.75)
      .png()
      .toBuffer();
    const blurred = await sharp(photo.data)
      .composite([{ input: overlay }])
      .webp()
      .toBuffer();
    this.profiles.magnet.photo(id, user.id, kind);
    response.setHeader('Content-Type', 'image/webp');
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(blurred);
  }

  @Get('messages')
  @Header('Cache-Control', 'no-store')
  inbox(@Req() request: SessionRequest, @Query('grouped') grouped?: string) {
    const user = this.auth.require(request);
    const threads =
      grouped === 'true'
        ? this.community.groupedInbox(user)
        : this.community.inbox(user);
    const badges = new Map<
      string,
      ReturnType<ProfilesService['chatVerification']>
    >();
    const decorated = threads.map((thread) => {
      if (!('otherUserId' in thread)) return thread;
      let verification = badges.get(thread.otherUserId);
      if (!verification) {
        verification = this.profiles.chatVerification(thread.otherUserId);
        badges.set(thread.otherUserId, verification);
      }
      return { ...thread, otherVerification: verification };
    });
    const teamEarth = this.privateVerifications.messageThread(user.id);
    if (!teamEarth) return decorated;
    return [teamEarth, ...decorated].sort((a, b) =>
      (b.last?.created_at ?? '').localeCompare(a.last?.created_at ?? ''),
    );
  }

  @Get(`messages/${teamEarthThreadId}`)
  @Header('Cache-Control', 'no-store')
  teamEarthConversation(@Req() request: SessionRequest) {
    return this.privateVerifications.conversation(
      this.auth.require(request).id,
    );
  }

  @Get('messages/:id')
  @Header('Cache-Control', 'no-store')
  conversation(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Query('grouped') grouped?: string,
    @Query('before') cursor?: string,
  ) {
    const before = cursor === undefined ? undefined : Number(cursor);
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
      throw new BadRequestException('Invalid message cursor.');
    const user = this.auth.require(request);
    const detail =
      grouped === 'true'
        ? this.community.groupedConversation(id, user, before)
        : this.community.conversation(id, user, false, before);
    if ('groupMembers' in detail) return detail;
    const otherUser = detail.otherUser as { id: string };
    return {
      ...detail,
      otherUser: {
        ...otherUser,
        ...this.profiles.chatVerification(otherUser.id),
      },
    };
  }
  @Post('messages/:id/hide')
  hideChat(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Query('grouped') grouped?: string,
  ) {
    const user = this.auth.require(request);
    return grouped === 'true'
      ? this.community.hideGroupedChat(id, user)
      : this.community.hideChat(id, user);
  }
  @Post('messages/:id/report')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  reportChat(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(ChatReportDto)) input: ChatReportDto,
  ) {
    return this.community.reportChat(
      id,
      this.auth.require(request),
      input.text,
      input.messageId,
      input.excerpt,
    );
  }
  @Post('messages/:id/items/:messageId')
  changeMessage(
    @Param('id', uuid()) id: string,
    @Param('messageId', ParseIntPipe) messageId: number,
    @Req() request: SessionRequest,
    @Body(validate(MessageActionDto)) input: MessageActionDto,
  ) {
    const user = this.auth.requireParticipant(request);
    return this.community.changeMessage(
      id,
      user,
      messageId,
      input.action === 'react'
        ? { action: 'react', reaction: input.reaction ?? null }
        : { action: input.action },
    );
  }

  @Post('messages/:id')
  send(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(ChatMessageDto)) input: ChatMessageDto,
  ) {
    const user = this.auth.requireParticipant(request);
    this.messagingKeys.requireEncrypted(input.text);
    return this.community.sendMessage(
      id,
      user,
      input.text,
      input.replyTo,
      input.clientMessageId,
    );
  }
  @Post('messages/:id/group')
  sendGroup(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(GroupMessageDto)) input: GroupMessageDto,
  ) {
    return this.community.sendGroup(
      id,
      this.auth.requireParticipant(request),
      input.text,
      input.keys,
      input.replyTo,
      input.clientMessageId,
      this.messagingKeys.enabled === false,
    );
  }
  @Post('activity-requests/:id/respond')
  respondToActivity(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(DecisionDto)) input: DecisionDto,
  ) {
    const user = this.auth.requireParticipant(request);
    if (input.text) this.messagingKeys.requireEncrypted(input.text);
    else if (input.status === 'declined')
      throw new BadRequestException('Enter a reason for declining.');
    return this.quickies.decide(id, user, input.status, input.text);
  }
  @Post('requests/:id/respond')
  respond(
    @Param('id', uuid()) id: string,
    @Req() request: SessionRequest,
    @Body(validate(DecisionDto)) input: DecisionDto,
  ) {
    const user = this.auth.requireParticipant(request);
    if (input.text) this.messagingKeys.requireEncrypted(input.text);
    return this.community.decide(id, user, input);
  }
}
