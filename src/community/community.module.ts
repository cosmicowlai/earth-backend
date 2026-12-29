import { Billing } from './billing';
import { GeoFeed } from './geo-feed';
import { RecommendationService } from './recommendations';
import { PublicCompression } from './public-compression';
import { MessagingKeys } from './message-encryption';
import { PhotoModeration } from './moderation';
import { QuickiesService } from './quickies.service';
import { Module } from '@nestjs/common';
import { TripsModule } from '../trips/trips.module';
import { PrivateVerifications } from './private-verifications';
import { ProfilesService } from './profiles.service';
import { AuthService } from './auth.service';
import { CommunityService } from './community.service';
import { CommunityController } from './community.controller';
@Module({
  imports: [TripsModule],
  providers: [
    AuthService,
    Billing,
    ProfilesService,
    PrivateVerifications,
    CommunityService,
    QuickiesService,
    PhotoModeration,
    MessagingKeys,
    PublicCompression,
    RecommendationService,
    GeoFeed,
  ],
  controllers: [CommunityController],
})
export class CommunityModule {}
