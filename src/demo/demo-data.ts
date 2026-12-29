/** Fictional local-preview data. These are not real travelers or advertised tours. */
export const demoPassword = 'EarthDemo2026!';
export const travelers = [
  {
    key: 'maya',
    age: 30,
    gender: 'woman',
    portrait: 'portrait-1.webp',
    name: 'Maya Chen',
    city: 'San Francisco',
    latitude: 37.8,
    longitude: -122.4,
  },
  {
    key: 'aarav',
    age: 29,
    gender: 'man',
    portrait: 'portrait-2.webp',
    name: 'Aarav Shah',
    city: 'Bengaluru',
    latitude: 13.0,
    longitude: 77.6,
  },
  {
    key: 'sam',
    age: 31,
    gender: 'other',
    portrait: 'portrait-3.webp',
    name: 'Sam Rivera',
    city: 'San Francisco',
    latitude: 37.7,
    longitude: -122.4,
  },
  {
    key: 'noor',
    age: 28,
    gender: 'woman',
    portrait: 'portrait-4.webp',
    name: 'Noor Hassan',
    city: 'San Francisco',
    latitude: 37.8,
    longitude: -122.5,
  },
  {
    key: 'noah',
    age: 32,
    gender: 'man',
    portrait: 'portrait-5.webp',
    name: 'Noah Brooks',
    city: 'San Francisco',
    latitude: 37.7,
    longitude: -122.5,
  },
  {
    key: 'iris',
    age: 29,
    gender: 'woman',
    portrait: 'portrait-6.webp',
    name: 'Iris Bennett',
    city: 'London',
    latitude: 51.5,
    longitude: -0.1,
  },
  {
    key: 'ethan',
    age: 34,
    gender: 'man',
    portrait: 'portrait-7.webp',
    name: 'Ethan Park',
    city: 'New York',
    latitude: 40.7,
    longitude: -74.0,
  },
  {
    key: 'lina',
    age: 27,
    gender: 'woman',
    portrait: 'portrait-8.webp',
    name: 'Lina Costa',
    city: 'Lisbon',
    latitude: 38.7,
    longitude: -9.1,
  },
  {
    key: 'mila',
    age: 30,
    gender: 'woman',
    portrait: 'portrait-9.webp',
    name: 'Mila Torres',
    city: 'San Francisco',
    latitude: 37.8,
    longitude: -122.4,
  },
  {
    key: 'simran',
    age: 26,
    gender: 'woman',
    portrait: null,
    name: 'Simran Kaur',
    city: 'Amritsar',
    latitude: 31.6,
    longitude: 74.9,
  },
  {
    key: 'harleen',
    age: 28,
    gender: 'woman',
    portrait: null,
    name: 'Harleen Singh',
    city: 'Tarn Taran',
    latitude: 31.5,
    longitude: 74.9,
  },
] as const;

type DemoTrip = {
  key: string;
  host: (typeof travelers)[number]['key'];
  title: string;
  origin: string;
  location: string;
  description: string;
  photo?: string;
  localPhoto?: string;
  extraPhoto?: string;
  offset: number;
  days: number;
  budget: number;
  currency: string;
  groupSize: number;
  initialMembers: number;
  style: string;
  accommodation?: string;
  itinerary: string;
  transport: string;
};
export const trips: DemoTrip[] = [
  {
    key: 'tokyo',
    host: 'maya',
    title: 'Tokyo, one little neighborhood at a time',
    origin: 'San Francisco, USA',
    location: 'Tokyo, Japan',
    description:
      'A friend and I are heading to Tokyo for neighborhood walks, tiny coffee shops, and more ramen than we can reasonably justify. We have a loose plan and two open spots for travelers who like slow mornings and getting a little lost together.',
    photo: 'photo-1493976040374-85c8e12f0c0e',
    extraPhoto: 'photo-1536098561742-ca998e48cbcc',
    offset: 17,
    days: 8,
    budget: 1450,
    currency: 'USD',
    groupSize: 5,
    initialMembers: 2,
    style: 'Culture',
    accommodation: 'Hotel',
    itinerary:
      'Day 1: Meet, settle in, and find a neighborhood ramen shop.\nDays 2–3: Asakusa, galleries, and garden walks.\nDays 4–5: Coffee shops, vintage stores, and a flexible day trip.\nDays 6–8: Follow our favorites, share a farewell dinner, and head home.',
    transport: 'Flights booked separately; trains and walking in the city',
  },
  {
    key: 'bali',
    host: 'aarav',
    title: 'A slower kind of week in Bali',
    origin: 'Bengaluru, India',
    location: 'Bali, Indonesia',
    description:
      'Looking for a small crew for rice-field walks, a couple of beach afternoons, and good food in Ubud. I am traveling solo and would love to meet easygoing people. Some days are planned; others are for whatever feels right.',
    photo: 'photo-1537996194471-e657df975ab4',
    offset: 25,
    days: 7,
    budget: 780,
    currency: 'USD',
    groupSize: 4,
    initialMembers: 1,
    style: 'Relaxed',
    accommodation: 'Apartment',
    itinerary:
      'Day 1: Meet in Ubud and share dinner.\nDays 2–3: Rice terraces, local markets, and a cooking class.\nDays 4–5: Coast days and flexible cafe time.\nDays 6–7: A short walk, one last sunset, and departures.',
    transport: 'Shared local drivers; no scooter experience needed',
  },
  {
    key: 'yosemite',
    host: 'maya',
    title: 'Cabin mornings & trails near Yosemite',
    origin: 'San Francisco, USA',
    location: 'Yosemite, California, USA',
    description:
      'A small road trip from the Bay Area for forest trails, cabin cooking, and evenings around a board-game table. Two of us are already going. We will choose hikes that suit the group and leave plenty of time for the views.',
    photo: 'photo-1448375240586-882707db888b',
    offset: 9,
    days: 4,
    budget: 420,
    currency: 'USD',
    groupSize: 5,
    initialMembers: 2,
    style: 'Nature',
    accommodation: 'Apartment',
    itinerary:
      'Day 1: Meet in San Francisco, drive together, and cook dinner.\nDay 2: A gentle valley walk and picnic.\nDay 3: A group-selected trail or a relaxed cabin day.\nDay 4: Breakfast and the drive home.',
    transport: 'Shared rental car; fuel split between the group',
  },
  {
    key: 'tanzania',
    host: 'noor',
    title: 'Big skies & a small safari crew',
    origin: 'San Francisco, USA',
    location: 'Arusha, Tanzania',
    description:
      'We are two friends putting together a small wildlife-focused trip. Think early starts, quiet time watching animals, and evenings swapping photos. We will agree on a licensed local operator together before making any reservations.',
    photo: 'photo-1516426122078-c23e76319801',
    offset: 44,
    days: 8,
    budget: 2400,
    currency: 'USD',
    groupSize: 6,
    initialMembers: 2,
    style: 'Nature',
    accommodation: 'Mixed',
    itinerary:
      'Day 1: Meet in Arusha and review the plan.\nDays 2–6: Guided wildlife drives, with the exact route confirmed by our local operator.\nDay 7: A relaxed day and photo sharing.\nDay 8: Breakfast and departures.',
    transport:
      'Licensed guided safari vehicle; flights and transfers confirmed separately',
  },
  {
    key: 'dolomites',
    host: 'sam',
    title: 'Lake walks & mountain lunches',
    origin: 'San Francisco, USA',
    location: 'Dolomites, Italy',
    description:
      'Three friends, a mountain base, and a very flexible route through the Dolomites. We care more about a beautiful walk and a long lunch than chasing a summit. There is space for two more people who enjoy traveling at the same pace.',
    photo: 'photo-1476514525535-07fb3b4ae5f1',
    offset: 69,
    days: 6,
    budget: 1100,
    currency: 'EUR',
    groupSize: 5,
    initialMembers: 3,
    style: 'Adventure',
    accommodation: 'Apartment',
    itinerary:
      'Day 1: Meet at the regional train station and settle in.\nDays 2–4: Weather-appropriate walks, village visits, and shared lunches.\nDay 5: A free day to explore together or independently.\nDay 6: Breakfast and departures.',
    transport: 'Train connections and a shared rental car',
  },
  {
    key: 'lisbon',
    host: 'lina',
    title: 'Lisbon through little cafes & coastal walks',
    origin: 'Lisbon, Portugal',
    location: 'Lisbon & Sintra, Portugal',
    description:
      'I live in Lisbon and am planning a long weekend of my favorite cafes, viewpoints, and a day by the coast. Happy to welcome a few travelers who want a friendly local starting point, without a minute-by-minute itinerary.',
    photo: 'photo-1555881400-74d7acaacd8b',
    offset: 13,
    days: 4,
    budget: 360,
    currency: 'EUR',
    groupSize: 5,
    initialMembers: 1,
    style: 'City break',
    accommodation: 'Hostel',
    itinerary:
      'Day 1: Meet for coffee and a viewpoint walk.\nDay 2: Neighborhood wandering and a shared dinner.\nDay 3: A flexible Sintra or coastal day.\nDay 4: Market breakfast and goodbyes.',
    transport: 'Walking, trams, and regional trains',
  },
  {
    key: 'iceland',
    host: 'iris',
    title: 'A road trip with room for wonder',
    origin: 'London, United Kingdom',
    location: 'South Coast, Iceland',
    description:
      'Two of us are planning a thoughtful South Coast road trip. We will take daylight and road conditions seriously and keep the route flexible. Join for shared cooking, dramatic landscapes, and lots of photo stops.',
    photo: 'photo-1464822759023-fed622ff2c3b',
    offset: 53,
    days: 7,
    budget: 1650,
    currency: 'GBP',
    groupSize: 4,
    initialMembers: 2,
    style: 'Adventure',
    accommodation: 'Mixed',
    itinerary:
      'Day 1: Meet in Reykjavik and check conditions.\nDays 2–5: Explore an agreed South Coast route with daily weather checks.\nDay 6: A flexible extra day.\nDay 7: Return the car and depart.',
    transport: 'Shared rental vehicle; routes depend on safe road access',
  },
  {
    key: 'sydney',
    host: 'noah',
    title: 'Sydney swims, coastal walks & shared dinners',
    origin: 'San Francisco, USA',
    location: 'Sydney, Australia',
    description:
      'I am heading to Sydney on my own and would love company for coastal walks, markets, and a few relaxed beach days. No need to do everything together; let us make a comfortable base and see what we discover.',
    photo: 'photo-1506973035872-a4ec16b8e8d9',
    offset: 60,
    days: 9,
    budget: 1700,
    currency: 'AUD',
    groupSize: 4,
    initialMembers: 1,
    style: 'Relaxed',
    accommodation: 'Apartment',
    itinerary:
      'Day 1: Meet and stock the kitchen.\nDays 2–4: Harbor walks, markets, and coastal exploring.\nDays 5–7: Free days and optional group activities.\nDays 8–9: One last meal together and departures.',
    transport: 'Public transport and ferries; flights booked individually',
  },
  {
    key: 'kyoto',
    host: 'ethan',
    title: 'Kyoto for the curious & unhurried',
    origin: 'New York, USA',
    location: 'Kyoto, Japan',
    description:
      'A trip for people who like a little history with their morning coffee. We are two friends hoping to meet a few more travelers for temple walks, small restaurants, and quiet evenings. You are welcome to take solo time whenever you need.',
    photo: 'photo-1493976040374-85c8e12f0c0e',
    offset: 32,
    days: 6,
    budget: 1250,
    currency: 'USD',
    groupSize: 6,
    initialMembers: 2,
    style: 'Culture',
    accommodation: 'Hotel',
    itinerary:
      'Day 1: Meet at Kyoto Station and walk around the neighborhood.\nDays 2–4: Temples, craft shops, and food stops.\nDay 5: Optional day trip with the group.\nDay 6: Breakfast and departures.',
    transport: 'Local trains, buses, and walking',
  },
  {
    key: 'dubai',
    host: 'aarav',
    title: 'Old Dubai, desert evenings & a food trail',
    origin: 'Bengaluru, India',
    location: 'Dubai, United Arab Emirates',
    description:
      'A short break that balances the older neighborhoods with a desert evening and plenty of food. Two friends are already going, and we would love to share the plan with people who enjoy a mix of culture and downtime.',
    photo: 'photo-1512453979798-5ea266f8880c',
    offset: 39,
    days: 5,
    budget: 950,
    currency: 'USD',
    groupSize: 5,
    initialMembers: 2,
    style: 'City break',
    accommodation: 'Hotel',
    itinerary:
      'Day 1: Meet and try a neighborhood restaurant.\nDay 2: Creek-side walks, markets, and museums.\nDay 3: Optional licensed desert excursion.\nDay 4: Free time and a shared food trail.\nDay 5: Departures.',
    transport: 'Metro, walking, and licensed transfers',
  },
  {
    key: 'privacy-group',
    host: 'maya',
    title: 'San Francisco waterfront photo walk',
    origin: 'San Francisco',
    location: 'San Francisco',
    description:
      'A small group photo walk along the waterfront. Meet for coffee, then explore the piers and street scenes together.',
    photo: 'alpine-lake.jpg',
    offset: 38,
    days: 1,
    budget: 20,
    currency: 'USD',
    groupSize: 6,
    initialMembers: 1,
    style: 'City break',
    accommodation: 'None',
    itinerary:
      'Meet near the Ferry Building, walk the waterfront, and compare photos over lunch.',
    transport: 'Walking',
  },
  {
    key: 'privacy-pair',
    host: 'maya',
    title: 'San Francisco sketchbook afternoon',
    origin: 'San Francisco',
    location: 'San Francisco',
    description:
      'An afternoon sketching city scenes with one companion. Bring a notebook and take breaks to share ideas.',
    photo: 'alpine-lake.jpg',
    offset: 52,
    days: 1,
    budget: 15,
    currency: 'USD',
    groupSize: 2,
    initialMembers: 1,
    style: 'City break',
    accommodation: 'None',
    itinerary:
      'Meet at a café, spend an hour sketching, then share what we drew.',
    transport: 'Walking',
  },
  {
    key: 'amritsar-old-city',
    host: 'simran',
    title: 'Sketching the lanes of old Amritsar',
    origin: 'Amritsar, India',
    location: 'Amritsar, India',
    description:
      'Bring a sketchbook for a relaxed walk through the old city. We’ll stop to draw shopfronts and street scenes, then share what we made over chai.',
    localPhoto: 'sketching.webp',
    offset: 14,
    days: 1,
    budget: 400,
    currency: 'INR',
    groupSize: 5,
    initialMembers: 1,
    style: 'Culture',
    itinerary:
      'Meet near the old city entrance, take a few sketch breaks, then stop for chai.',
    transport: 'Walking',
  },
  {
    key: 'amritsar-breakfast',
    host: 'simran',
    title: 'Kulcha and chai in Amritsar',
    origin: 'Amritsar, India',
    location: 'Amritsar, India',
    description:
      'Join a small group for a slow breakfast and a walk through the market. We’ll split a few orders and leave time for everyone to browse.',
    localPhoto: 'coffee.webp',
    offset: 21,
    days: 1,
    budget: 600,
    currency: 'INR',
    groupSize: 6,
    initialMembers: 1,
    style: 'Relaxed',
    itinerary:
      'Meet for breakfast, stroll through the market, and finish with chai.',
    transport: 'Walking',
  },
  {
    key: 'amritsar-tarn-taran',
    host: 'harleen',
    title: 'An afternoon in Tarn Taran',
    origin: 'Amritsar, India',
    location: 'Tarn Taran, India',
    description:
      'A short day trip from Amritsar for a walk, a few photo stops, and a shared snack. We’ll meet in Tarn Taran and keep the pace easy.',
    localPhoto: 'rooftop.webp',
    offset: 28,
    days: 1,
    budget: 800,
    currency: 'INR',
    groupSize: 5,
    initialMembers: 1,
    style: 'Culture',
    itinerary:
      'Meet in Tarn Taran, explore on foot, and sit down together for a snack before heading home.',
    transport: 'Arrange your own ride to Tarn Taran, then walk together',
  },
];

/** Fictional joined travelers, added without changing existing request decisions. */
export const joinedTravelers = [
  { plan: 'tokyo', traveler: 'noah' },
  { plan: 'bali', traveler: 'sam' },
  { plan: 'yosemite', traveler: 'sam' },
  { plan: 'yosemite', traveler: 'noor' },
  { plan: 'tanzania', traveler: 'maya' },
  { plan: 'tanzania', traveler: 'ethan' },
  { plan: 'dolomites', traveler: 'iris' },
  { plan: 'lisbon', traveler: 'noah' },
  { plan: 'lisbon', traveler: 'aarav' },
  { plan: 'iceland', traveler: 'maya' },
  { plan: 'sydney', traveler: 'noor' },
  { plan: 'sydney', traveler: 'sam' },
  { plan: 'kyoto', traveler: 'maya' },
  { plan: 'kyoto', traveler: 'lina' },
  { plan: 'dubai', traveler: 'iris' },
  { plan: 'dubai', traveler: 'noah' },
] as const;

export const travelerProfiles: Record<
  (typeof travelers)[number]['key'],
  { bio: string; interests: string[] }
> = {
  maya: {
    bio: 'Slow neighborhood walks, little coffee shops, and a good mountain trail. I like flexible plans and making new friends along the way. Fictional preview traveler.',
    interests: ['Hiking', 'Coffee', 'Slow travel'],
  },
  aarav: {
    bio: 'A weekend on the road or a week by the sea: I am always up for shared meals and discovering somewhere new. Fictional preview traveler.',
    interests: ['Road trips', 'Cooking', 'Beaches'],
  },
  sam: {
    bio: 'Mountain mornings, local food, and plenty of photo stops. Happy to share the planning and leave room for a little spontaneity. Fictional preview traveler.',
    interests: ['Hiking', 'Photography', 'Street food'],
  },
  noor: {
    bio: 'I travel for the landscapes, the stories, and the people. I enjoy wildlife walks and long conversations over dinner. Fictional preview traveler.',
    interests: ['Wildlife', 'Photography', 'Cooking'],
  },
  noah: {
    bio: 'I love city gardens, a great neighborhood cafe, and an unhurried day at the coast. Small groups are my favorite way to travel. Fictional preview traveler.',
    interests: ['Architecture', 'Coffee', 'Beaches'],
  },
  iris: {
    bio: 'Thoughtful road trips, big skies, and nights under the stars. I am happiest with a flexible route and good company. Fictional preview traveler.',
    interests: ['Road trips', 'Stargazing', 'Hiking'],
  },
  ethan: {
    bio: 'Give me a local market, an art museum, and a day to explore on foot. I am always interested in the story behind a place. Fictional preview traveler.',
    interests: ['Art & museums', 'Local history', 'Street food'],
  },
  lina: {
    bio: 'Little cafes, coastal paths, and getting to know a city through its food. I like sharing favorite spots and finding new ones together. Fictional preview traveler.',
    interests: ['Coffee', 'Beaches', 'Slow travel'],
  },
  mila: {
    bio: 'I like waterfront walks, street photography, and unhurried afternoons with a sketchbook. Fictional preview traveler.',
    interests: ['Photography', 'Art & museums', 'Coffee'],
  },
  simran: {
    bio: 'I’m based in Amritsar and like sketching, market walks, and long breakfasts. Fictional preview traveler.',
    interests: ['Art & museums', 'Street food', 'Local history'],
  },
  harleen: {
    bio: 'I live in Tarn Taran and enjoy slow day trips, taking photos, and sharing snacks along the way. Fictional preview traveler.',
    interests: ['Photography', 'Slow travel', 'Local history'],
  },
};

/** Separate historical fixtures keep upcoming demo plans and decisions intact. */
export const completedDemoPlans = [
  {
    key: 'lisbon-espresso',
    source: 'lisbon',
    host: 'lina',
    members: ['maya', 'sam', 'noor'],
    title: 'Lisbon, one espresso at a time',
    daysAgo: 180,
  },
  {
    key: 'kyoto-lanterns',
    source: 'kyoto',
    host: 'ethan',
    members: ['aarav', 'noah', 'iris'],
    title: 'Kyoto after the crowds',
    daysAgo: 150,
  },
  {
    key: 'alpine-detours',
    source: 'dolomites',
    host: 'sam',
    members: ['maya', 'iris', 'ethan'],
    title: 'Alpine detours & lake days',
    daysAgo: 120,
  },
  {
    key: 'bali-slow-days',
    source: 'bali',
    host: 'aarav',
    members: ['lina', 'noor', 'noah'],
    title: 'A slow week in Bali',
    daysAgo: 90,
  },
  {
    key: 'iceland-scenic',
    source: 'iceland',
    host: 'iris',
    members: ['maya', 'noor', 'ethan'],
    title: 'Iceland, the scenic way round',
    daysAgo: 60,
  },
  {
    key: 'tokyo-ramen',
    source: 'tokyo',
    host: 'maya',
    members: ['sam', 'noah'],
    title: 'Tokyo side streets & ramen stops',
    daysAgo: 30,
  },
  {
    key: 'yosemite-campfires',
    source: 'yosemite',
    host: 'maya',
    members: ['sam', 'iris'],
    title: 'Yosemite campfire catch-ups',
    daysAgo: 14,
  },
] as const;

export const sampleHostReviews = [
  'A thoughtful host who kept the plan clear and made room for everyone’s pace. The little local stops were the highlight.',
  'Great at bringing the group together. Everything felt relaxed, and there was always time for one more photo stop.',
  'Friendly, well prepared, and full of good ideas. I appreciated the clear shared costs and the flexible itinerary.',
  'A lovely trip with a welcoming crew. A few plans changed with the weather, but our host kept us informed and smiling.',
];
export const sampleTravelerReviews = [
  'Such easy company on the road. Pitched in with the planning, shared great stories, and made the group feel like old friends.',
  'A considerate travel companion with a brilliant eye for a scenic detour. Would happily share another adventure.',
  'Kind, punctual, and always up for trying something local. Our shared meals and long walks were a real highlight.',
  'Brought a positive spirit and helped keep the group organized. We had slightly different walking paces but found a good rhythm.',
];
