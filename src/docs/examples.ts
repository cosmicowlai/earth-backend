import { communityRulesVersion } from '../community/community-rules';
import { developmentCode } from '../community/auth-codes';
import { demoPassword } from '../demo/demo-data';

export const exampleId = '11111111-1111-4111-8111-111111111111';
const email = 'traveler@example.com';
const phone = '+12025550123';
const coordinates = { latitude: 37.8, longitude: -122.4 };
const code = { challengeId: exampleId, code: developmentCode };
const accountToken = exampleId;
const city = 'San Francisco';
const text = 'Hello! I’m interested in the plan.';
const reason = 'I can no longer make the dates for this plan.';
const future = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const trip = {
  title: 'Weekend on the California coast',
  origin: city,
  location: 'Monterey',
  organizer: 'Maya Chen',
  startDate: future(30),
};
const quickie = {
  title: 'Coffee and a walk',
  city,
  description: 'Meet for coffee and an easy walk around the neighborhood.',
};

export const bodyExamples: Record<string, Record<string, object>> = {
  MessagingKeyDto: {
    replaceWithBrowserKey: {
      publicKey: 'Replace with the test browser’s P-256 public key',
    },
  },
  SettingsDto: {
    privacy: { profilePicture: true, lastSeen: false },
    notifications: { notifications: true },
  },
  AuthCodeDto: {
    emailSignup: { email, purpose: 'signup' },
    smsSignup: { phone, purpose: 'signup' },
    emailLogin: { email: 'maya@demo.earth.test', purpose: 'login' },
    smsRecovery: { phone, purpose: 'recovery' },
  },
  AccountCodeDto: {
    verifyEmail: { email: 'maya@demo.earth.test', purpose: 'account' },
    startLink: {
      email: 'maya@demo.earth.test',
      purpose: 'account',
      target: { phone },
    },
    sendLinkCode: { phone, purpose: 'link', accountToken },
  },
  CodeLoginDto: {
    emailCode: { email, ...code },
    smsCode: { phone, ...code },
  },
  AccountLinkDto: {
    linkPhone: { phone, ...code, accountToken },
    linkEmail: { email, ...code, accountToken },
  },
  AccountPasswordDto: {
    updatePassword: { accountToken, password: 'Example password for tests' },
  },
  PasswordLoginDto: {
    seededDemo: { email: 'maya@demo.earth.test', password: demoPassword },
    mobile: { phone, password: 'Example password for tests' },
  },
  RecoverDto: {
    emailRecovery: { email, ...code, password: 'Example recovered password' },
    smsRecovery: { phone, ...code, password: 'Example recovered password' },
  },
  VerifiedRegisterDto: {
    minimal: {
      signupToken: exampleId,
      name: 'Test Traveler',
      age: 29,
      rulesVersion: communityRulesVersion,
      gender: 'undisclosed',
    },
    withPasswordAndLocation: {
      signupToken: exampleId,
      name: 'Test Traveler',
      age: 29,
      rulesVersion: communityRulesVersion,
      gender: 'woman',
      password: 'Example password for tests',
      city,
      ...coordinates,
    },
  },
  NearbyDto: {
    sanFrancisco: coordinates,
    bengaluru: { latitude: 13, longitude: 77.6 },
  },
  SelectedCityDto: {
    cityOnly: { city },
    withCountry: { city, countryCode: 'US' },
  },
  ProfileDto: {
    minimal: { bio: '', interests: [] },
    withLanguages: {
      bio: 'I enjoy day trips and exploring new cities.',
      interests: [],
      languages: ['English', 'Mandarin'],
      avatarUrl: null,
      coverUrl: null,
    },
  },
  ReviewDto: {
    tripReview: {
      tripId: exampleId,
      rating: 5,
      text: 'A considerate companion throughout the trip.',
    },
  },
  MessageDto: {
    report: { text: 'Spam or scam: Repeated unsolicited promotion.' },
  },
  ProfileContactDto: { existingContact: {}, newContact: { text } },
  DecisionDto: {
    accept: { status: 'accepted' },
    decline: { status: 'declined', text: reason },
  },
  CreateTripDto: {
    minimal: trip,
    withOptions: {
      ...trip,
      endDate: future(32),
      groupSize: 6,
      budget: 240,
      currency: 'USD',
      tags: ['Nature'],
      meetingPoint: 'Main station',
      transport: 'Car',
      description: 'A relaxed weekend exploring the California coast.',
    },
  },
  QuickieDto: {
    minimal: quickie,
    scheduled: {
      ...quickie,
      date: future(14),
      time: '10:30',
      type: 'Cafe Hopping',
      tags: ['Cafe Hopping'],
      price: 'Pay your own way',
      groupSize: 4,
      womenOnly: false,
    },
  },
  EncryptedMessageDto: { localPlaintext: { text } },
  RequestDto: { oneSeat: { text, seats: 1 } },
  ChatMessageDto: {
    localPlaintext: { text },
    withReply: { text, replyTo: 1, clientMessageId: exampleId },
  },
  GroupMessageDto: {
    localPlaintext: { text, keys: {}, clientMessageId: exampleId },
  },
  MessageActionDto: {
    react: { action: 'react', reaction: null },
    unsend: { action: 'unsend' },
    hideForMe: { action: 'delete-for-you' },
  },
  PlanReasonDto: {
    localPlaintext: { text: reason },
    withGroupNotice: { text: reason, group: { text: reason, keys: {} } },
  },
  VerificationDecisionDto: {
    approve: {},
    reject: {
      reason:
        'The photo is too dark to review. Please submit a clearer selfie.',
    },
  },
};

export const queryExamples: Record<string, Record<string, unknown>> = {
  CitySearchDto: { q: 'Bengaluru' },
  CityListsDto: {
    country: 'IN',
    mode: 'discover',
    selected: 'Bengaluru',
    selectedCountry: 'IN',
  },
  DiscoveryQueryDto: { city, recommended: 'true' },
  TripFiltersDto: {
    destination: 'Monterey',
    minBudget: 0,
    maxBudget: 500,
    currency: 'USD',
    categories: ['Nature'],
    openOnly: 'true',
  },
  ReviewPageDto: { limit: 5, offset: 0 },
};
