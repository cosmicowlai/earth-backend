/** A small, diverse catalog avoids unbounded or inconsistent free-text tags. */
export const interestGroups = [
  { category: 'Adventure', interests: ['Hiking', 'Camping', 'Diving'] },
  {
    category: 'Culture',
    interests: ['Art & museums', 'Architecture', 'Local history'],
  },
  { category: 'Food & drink', interests: ['Street food', 'Coffee', 'Cooking'] },
  { category: 'Nature', interests: ['Wildlife', 'Beaches', 'Stargazing'] },
  {
    category: 'Travel style',
    interests: ['Slow travel', 'Road trips', 'Photography'],
  },
];
export const allowedInterests = interestGroups.flatMap(
  (group) => group.interests,
);
