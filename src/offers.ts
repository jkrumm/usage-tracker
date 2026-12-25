// Dated provider offers on the Max windows (5 h and weekly): inside one, the same usage takes `factor` times its normal share.
// The fit brings an observation inside an offer back to the normal rate, and the stored weights carry the factor with
// its dates (usage.week_weights), so it is applied once. A change of the offer is a change of this list.

export interface Offer {
  from: Date
  to: Date
  factor: number
}

export const OFFERS: readonly Offer[] = [
  // Holiday 2026, five-hour and weekly limits (support.claude.com/en/articles/19096155): 21 December 11:00 PT to
  // 3 January 16:00 PT.
  { from: new Date('2026-12-21T19:00:00Z'), to: new Date('2027-01-04T00:00:00Z'), factor: 0.5 },
]
