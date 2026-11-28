-- Secret Santa bot (run locally, see santa-bot/): which Discord message each
-- player has been sent, per type, and the Discord user it found for them.
-- discordIdFor is the Discord name on the entry when that user was found, so a
-- changed name is looked up again instead of reusing the old user.
ALTER TABLE santaEntries ADD COLUMN dmCheckAt TEXT;
ALTER TABLE santaEntries ADD COLUMN dmAssignedAt TEXT;
ALTER TABLE santaEntries ADD COLUMN discordId TEXT;
ALTER TABLE santaEntries ADD COLUMN discordIdFor TEXT;
