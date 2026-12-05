-- The buyer's billing country (ISO 3166 alpha-2) as Dodo or Stripe report it, so a payment from someone the tracker
-- never saw (an ad blocker, paying from another device) still shows where they are.
ALTER TABLE payments ADD COLUMN country TEXT;
