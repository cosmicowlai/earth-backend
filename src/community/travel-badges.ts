/** Earned from completed plans, equally for hosts and joined travelers. */
export const travelBadges = [
  {
    id: 'first-stamp',
    name: 'First Stamp',
    completedTripsRequired: 1,
    icon: 'stamp',
    description: 'Your first shared adventure is in the passport.',
  },
  {
    id: 'detour-darling',
    name: 'Detour Darling',
    completedTripsRequired: 3,
    icon: 'compass',
    description: 'Three completed trips. The scenic route is becoming a habit.',
  },
  {
    id: 'miles-and-mischief',
    name: 'Miles & Mischief',
    completedTripsRequired: 5,
    icon: 'road',
    description:
      'Five shared adventures. Professional memory-maker, amateur map-reader.',
  },
  {
    id: 'nomad-pro',
    name: 'Nomad Pro',
    completedTripsRequired: 25,
    icon: 'luggage',
    description:
      'Twenty-five completed trips. Packing light, collecting everything else.',
  },
  {
    id: 'planet-collector',
    name: 'Planet Collector',
    completedTripsRequired: 50,
    icon: 'globe',
    description:
      'Fifty completed trips. Your comfort zone now has a departure gate.',
  },
] as const;
export function badgesForCompletedTrips(count: number) {
  return travelBadges.filter((badge) => count >= badge.completedTripsRequired);
}
