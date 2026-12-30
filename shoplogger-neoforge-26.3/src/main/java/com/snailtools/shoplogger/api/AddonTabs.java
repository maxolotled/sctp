package com.snailtools.shoplogger.api;

import net.minecraft.client.gui.screens.Screen;
import net.minecraft.world.item.ItemStack;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.BooleanSupplier;
import java.util.function.Function;
import java.util.function.Supplier;

/**
 * For add-ons (SCTP 3.2 and newer): an extra tab in the X-menu, in the top
 * bar and as a tile on the dashboard, placed just before Settings. Register
 * it once from the add-on's client initializer; `visible` is asked every time
 * the menu is built, so a tab can come and go (per world, per permission...).
 * The add-on's own screens should extend UiScreen with the tab's id, so the
 * tab lights up while they're open.
 */
public final class AddonTabs {

	private AddonTabs() {}

	public record Tab(String id, Supplier<String> label, Supplier<String> description, Supplier<ItemStack> icon,
			Function<Screen, Screen> factory, BooleanSupplier visible, Supplier<String> badge) {
		public String labelText() { return safe(label, id); }
		public String descriptionText() { return safe(description, ""); }
		public Screen open(Screen parent) { return factory.apply(parent); }
		public boolean isVisible() {
			try { return visible == null || visible.getAsBoolean(); } catch (RuntimeException e) { return false; }
		}
		public String badgeText() { return badge == null ? null : safe(badge, null); }
		private static String safe(Supplier<String> s, String fallback) {
			try { String v = s == null ? null : s.get(); return v == null ? fallback : v; } catch (RuntimeException e) { return fallback; }
		}
	}

	private static final List<Tab> TABS = new CopyOnWriteArrayList<>();

	/** Adds a tab; one with the same id replaces the old one. */
	public static void register(Tab tab) {
		TABS.removeIf(t -> t.id().equals(tab.id()));
		TABS.add(tab);
	}

	/** The tabs to show right now, in the order they were registered. */
	public static List<Tab> visible() {
		List<Tab> out = new ArrayList<>();
		for (Tab t : TABS) if (t.isVisible()) out.add(t);
		return out;
	}

	public static Tab byId(String id) {
		for (Tab t : TABS) if (t.id().equals(id)) return t;
		return null;
	}
}
