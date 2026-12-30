-- Rent-a-Rare (Firefly, /pw RentARare) and the Tool Library (Honeybee, /pw tool_library).
-- Staff register the library's barrels with the RAR/TL staff add-on; the add-on scans them
-- (rare inside = available, a renamed paper = rented by that name) and the site shows it all.

CREATE TABLE IF NOT EXISTS libraryBarrels (
	id TEXT PRIMARY KEY,
	world TEXT NOT NULL,            -- firefly | honeybee
	dim TEXT NOT NULL DEFAULT 'minecraft:overworld',
	x INTEGER NOT NULL, y INTEGER NOT NULL, z INTEGER NOT NULL,
	rareName TEXT NOT NULL,         -- the rare this barrel holds (from the sign above it, editable)
	signText TEXT,                  -- the sign as read when it was added
	copies INTEGER NOT NULL DEFAULT 1, -- how many copies belong in this barrel
	present INTEGER NOT NULL DEFAULT 0, -- copies inside at the last scan
	papers TEXT NOT NULL DEFAULT '[]',  -- renter names on the papers inside at the last scan
	missing INTEGER NOT NULL DEFAULT 0, -- copies neither inside nor accounted for by a paper or a manual check-out
	missingSince TEXT,
	availableSince TEXT,
	unavailableSince TEXT,
	lastScanAt TEXT,
	lastScanBy TEXT,
	note TEXT,
	addedAt TEXT, addedBy TEXT, updatedAt TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS libraryBarrelsPos ON libraryBarrels (world, dim, x, y, z);

CREATE TABLE IF NOT EXISTS libraryRentals (
	id TEXT PRIMARY KEY,
	world TEXT NOT NULL,
	barrelId TEXT NOT NULL,
	rareName TEXT NOT NULL,
	person TEXT NOT NULL,
	personKey TEXT NOT NULL,
	outAt TEXT NOT NULL,
	inAt TEXT,
	source TEXT NOT NULL,           -- scan (a paper was found) | manual (staff checked it out)
	openedBy TEXT,
	closedBy TEXT,
	closeSource TEXT,               -- scan | manual
	note TEXT
);
CREATE INDEX IF NOT EXISTS libraryRentalsOpen ON libraryRentals (world, inAt);
CREATE INDEX IF NOT EXISTS libraryRentalsPerson ON libraryRentals (personKey);

CREATE TABLE IF NOT EXISTS libraryEvents (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	world TEXT NOT NULL,
	barrelId TEXT,
	rareName TEXT,
	type TEXT NOT NULL,             -- added | removed | edited | out | in | missing | found | manualOut | manualIn
	person TEXT,
	by TEXT,
	at TEXT NOT NULL,
	detail TEXT
);
CREATE INDEX IF NOT EXISTS libraryEventsWorld ON libraryEvents (world, at);
