-- A renter's paper left in a barrel after staff checked that rental in by hand:
-- scans don't read it as a new rental until it's been taken out (see libraryApplyScan).
ALTER TABLE libraryBarrels ADD COLUMN ignoredPapers TEXT NOT NULL DEFAULT '[]';
