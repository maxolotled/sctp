-- /stats/world used to add up every day's stats on every cache miss (millions
-- of rows each time: two thirds of all D1 reads). Days more than a couple of
-- days old don't change anymore, so the daily cron adds them up once and keeps
-- the totals here (freezeWorldStats in worker.js); only the last few days are
-- added up live, through the (world, date) indexes below.

-- per world and day, from itemDailyStats
CREATE TABLE IF NOT EXISTS worldStatsDays (
	world TEXT NOT NULL,
	date TEXT NOT NULL,
	listings INTEGER,
	stock REAL,
	distinctItems INTEGER,
	PRIMARY KEY (world, date)
);

-- sellers per world and day, from sellerItemDailyStats
CREATE TABLE IF NOT EXISTS worldSellerDays (
	world TEXT NOT NULL,
	date TEXT NOT NULL,
	sellers INTEGER,
	PRIMARY KEY (world, date)
);

-- confirmed sales per world and item, added up over the frozen days
CREATE TABLE IF NOT EXISTS worldItemSold (
	world TEXT NOT NULL,
	itemKey TEXT NOT NULL,
	itemName TEXT,
	totalSold REAL,
	PRIMARY KEY (world, itemKey)
);

-- which days the three tables above cover (date <= through). One row, id 1.
CREATE TABLE IF NOT EXISTS statsFrozen (
	id INTEGER PRIMARY KEY,
	through TEXT NOT NULL,
	frozenAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_item_daily_world_date ON itemDailyStats(world, date);
CREATE INDEX IF NOT EXISTS idx_seller_item_daily_world_date ON sellerItemDailyStats(world, date);
