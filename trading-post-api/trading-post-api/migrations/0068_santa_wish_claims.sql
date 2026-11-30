-- Secret Santa: a giver checks off what they're getting from their person's
-- wishlist, so someone with a Secret Santa in both value pools doesn't get the
-- same thing twice. wishKey is the item's kind|id-or-baseItem|lowercase name
-- (santaWishKey in worker.js). A claim only counts while giverId still gives
-- to recipientId (pairs can be regenerated), see handleSantaReveal.
CREATE TABLE santaWishClaims (
	eventId TEXT NOT NULL,
	recipientId TEXT NOT NULL,
	wishKey TEXT NOT NULL,
	giverId TEXT NOT NULL,
	claimedAt TEXT NOT NULL,
	PRIMARY KEY (eventId, recipientId, wishKey)
);
