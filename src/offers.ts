// Dated provider offers on the Max weekly window: inside one, the same usage takes `factor` times its normal share.
// The fit brings an observation inside an offer back to the normal rate, and the stored weights carry the factor with
// its dates (usage.week_weights), so it is applied once. A change of the offer is a change of this list.

export interface Offer {
  from: Date
  to: Date
  factor: number
}

export const OFFERS: readonly Offer[] = [
  // The holiday offer: usage counts half until 4 January, 01:00 Berlin.
  { from: new Date('2026-12-21T00:00:00Z'), to: new Date('2027-01-04T00:00:00Z'), factor: 0.5 },
]
