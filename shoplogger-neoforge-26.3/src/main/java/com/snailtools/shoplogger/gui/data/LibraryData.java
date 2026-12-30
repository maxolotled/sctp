package com.snailtools.shoplogger.gui.data;

import java.util.List;

/**
 * Shape of GET /library?world=firefly|honeybee: RentARare (Firefly) or the
 * Tool Library (Honeybee). Library staff register the barrels and their mods
 * read them; every copy inside is available, every renamed paper is one copy
 * rented out by that name.
 */
public class LibraryData {
	public String world;
	public String label;
	public String updatedAt;
	public int overdueDays = 3;
	public List<Barrel> barrels = List.of();
	public List<Rare> rares = List.of();
	public Totals totals = new Totals();

	public static class Totals {
		public int rares, copies, available, rented, overdue, missing;
	}

	public static class Rental {
		public String person;
		public String since;
		public boolean overdue;
	}

	public static class Barrel {
		public String id;
		public int x, y, z;
		public String dim;
		public String rareName;
		public int copies, present, missing;
		public String missingSince, availableSince, unavailableSince, lastScanAt;
		public List<Rental> rented = List.of();
		public String status;
	}

	public static class Rare {
		public String name;
		public int copies, available, missing, overdue;
		public List<Rental> rented = List.of();
		public List<String> barrels = List.of();
		public String status;
		public String unavailableSince, missingSince;
	}
}
