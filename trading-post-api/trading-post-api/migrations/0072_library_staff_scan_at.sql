-- When staff last scanned each library barrel. Mod users' reports set lastScanAt too, so "not checked in a while" goes by this.
ALTER TABLE libraryBarrels ADD COLUMN lastStaffScanAt TEXT;
UPDATE libraryBarrels SET lastStaffScanAt = lastScanAt WHERE lastScanAt IS NOT NULL AND (lastScanBy IS NULL OR lastScanBy NOT LIKE '% (mod user)');
