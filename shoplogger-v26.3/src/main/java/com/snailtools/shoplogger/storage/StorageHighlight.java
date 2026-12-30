package com.snailtools.shoplogger.storage;

import com.snailtools.shoplogger.ChatFormat;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import net.minecraft.core.BlockPos;
import net.minecraft.network.chat.Component;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.phys.Vec3;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;

/**
 * "Where is it?": every container holding an item lights up (Settings › My
 * storage: a white glow through walls, a beacon beam, or both), and the line
 * above your hotbar names the nearest one's coordinates. Opening one of them
 * turns off just that one (or all of them, per Settings), and inside it the
 * slots holding the item are outlined. X turns everything off.
 *
 * Light up Litematica list (My storage, when the notepad has lines from
 * Litematica's material list): every container holding something still on
 * that list, green when it alone has all that's still needed of what it holds,
 * yellow when it only has part; inside, the slots with list items are outlined.
 */
public final class StorageHighlight {

	private StorageHighlight() {}

	public static final int GLOW_COLOR = 0xFFFFFFFF;
	/** Light up Litematica list: has all that's still needed of what it holds / only part of it. */
	public static final int FULL_COLOR = 0xFF3DFF6E, PARTIAL_COLOR = 0xFFFFD23D;
	private static final int SLOT_FILL = 0x50FFFFFF;
	private static final int SLOT_BORDER = 0xFFFFFFFF;

	private static final List<StorageIndex.Box> targets = new ArrayList<>();
	private static String label;
	/** The item being looked for (base item + exact name), for outlining its slots; null when it's containers, not an item. */
	private static String itemBase, itemName;
	/** Set once every lit container has been opened: the outlines stay until that container is closed. */
	private static boolean allFound;
	/** When allFound was set, and whether its container's window has shown up since (it arrives a moment after the click). */
	private static long allFoundAt;
	private static boolean sawWindow;
	/** Lighting up containers still waiting for their first read: each one goes dark once it's read, however that happens. */
	private static boolean waitingMode;
	private static int tickCount;
	/** Light up Litematica list: each lit container's colour, and the notepad lines whose slots get outlined (null otherwise). */
	private static final java.util.Map<StorageIndex.Box, Integer> colors = new java.util.IdentityHashMap<>();
	private static List<com.snailtools.shoplogger.notepad.Notepad.Need> needs;

	public static boolean isActive() { return !targets.isEmpty(); }

	/** Highlights the containers holding an item (baseItem null for a rare, by its name). */
	public static void showItem(String baseItem, String name) {
		show(name, StorageIndex.holding(baseItem, name));
	}

	/** Highlights the containers holding exactly this item (decorations in the name count), and outlines its slots once you open one. */
	public static void showExactItem(String baseItem, String name) {
		show(name, StorageIndex.holdingExactly(baseItem, name));
		if (!targets.isEmpty()) { itemBase = baseItem; itemName = name; }
	}

	/** The containers still waiting for their first read that are nearest to you. */
	public static void showNearestWaiting(int howMany) {
		Minecraft mc = Minecraft.getInstance();
		if (mc.player == null) return;
		String dim = StorageIndex.dimension();
		Vec3 eye = mc.player.getEyePosition();
		List<StorageIndex.Box> waiting = new ArrayList<>();
		for (StorageIndex.Box b : StorageIndex.boxes()) if (b.waiting() && b.dim.equals(dim)) waiting.add(b);
		if (waiting.isEmpty()) { ChatFormat.send(mc, ChatFormat.INFO, "No containers here are waiting for their first read."); return; }
		waiting.sort(Comparator.comparingDouble((StorageIndex.Box b) -> Vec3.atCenterOf(b.pos()).distanceTo(eye)));
		show("Waiting to be read", waiting.subList(0, Math.min(howMany, waiting.size())));
		waitingMode = !targets.isEmpty();
	}

	/** Every container holding something still on the notepad's Litematica lines: green has it all, yellow only part. */
	public static void showLitematica() {
		Minecraft mc = Minecraft.getInstance();
		List<com.snailtools.shoplogger.notepad.Notepad.Need> list = com.snailtools.shoplogger.notepad.Notepad.litematicaLeft();
		if (list.isEmpty()) { ChatFormat.send(mc, ChatFormat.INFO, "Nothing from Litematica's material list is left on your notepad."); return; }
		java.util.Map<StorageIndex.Box, Integer> col = litematicaColors(StorageIndex.all(), list);
		if (col.isEmpty()) { ChatFormat.send(mc, ChatFormat.INFO, "None of the materials still on your Litematica list are in My storage."); return; }
		show("Litematica list", new ArrayList<>(col.keySet()));
		if (targets.isEmpty()) return; // only elsewhere (another dimension, the ender chest): the chat lines said so
		colors.putAll(col);
		needs = list;
		litematicaLabel();
	}

	/** Which containers hold something on the list, and their colour. */
	private static java.util.Map<StorageIndex.Box, Integer> litematicaColors(List<StorageIndex.Box> boxes, List<com.snailtools.shoplogger.notepad.Notepad.Need> list) {
		java.util.Map<StorageIndex.Box, Integer> out = new java.util.LinkedHashMap<>();
		for (StorageIndex.Box b : boxes) {
			boolean any = false, partial = false;
			for (com.snailtools.shoplogger.notepad.Notepad.Need n : list) {
				if (n.complete()) continue;
				int have = 0;
				for (StorageIndex.Item i : b.items) if (StorageIndex.matches(i, n.base, n.name)) have += i.c;
				if (have <= 0) continue;
				any = true;
				if (have < n.left()) partial = true;
			}
			if (any) out.put(b, partial ? PARTIAL_COLOR : FULL_COLOR);
		}
		return out;
	}

	private static void litematicaLabel() {
		int full = 0;
		for (StorageIndex.Box b : targets) if (colors.getOrDefault(b, GLOW_COLOR) == FULL_COLOR) full++;
		label = "Litematica list (" + full + " green, " + (targets.size() - full) + " yellow)";
	}

	public static void show(String what, List<StorageIndex.Box> boxes) {
		Minecraft mc = Minecraft.getInstance();
		clear();
		if (boxes.isEmpty()) { ChatFormat.send(mc, ChatFormat.INFO, what + " isn't in your storage."); return; }
		String dim = StorageIndex.dimension();
		List<StorageIndex.Box> elsewhere = new ArrayList<>();
		boolean ender = false;
		for (StorageIndex.Box b : boxes) {
			if (b.isEnder()) ender = true;
			else if (b.dim.equals(dim)) targets.add(b);
			else elsewhere.add(b);
		}
		label = what;
		mc.setScreenAndShow(null); // back to the world, where the highlight is
		if (ender) ChatFormat.send(mc, ChatFormat.INFO, what + ": also in your ender chest.");
		if (!elsewhere.isEmpty()) {
			StorageIndex.Box b = elsewhere.get(0);
			ChatFormat.send(mc, ChatFormat.INFO, what + ": " + elsewhere.size() + " container" + (elsewhere.size() == 1 ? "" : "s") + " in another dimension ("
					+ niceDim(b.dim) + ", first at " + b.where() + ").");
		}
		if (targets.isEmpty() && !ender && elsewhere.isEmpty()) ChatFormat.send(mc, ChatFormat.INFO, what + " isn't in your storage.");
		tickCount = 0;
	}

	/** X: everything off, the slot outlines too. */
	public static void clear() {
		targets.clear();
		label = null;
		itemBase = itemName = null;
		allFound = false;
		sawWindow = false;
		waitingMode = false;
		colors.clear();
		needs = null;
	}

	/** You opened a container: if it's one of the lit-up ones, it (or all of them) stops. */
	public static void onOpened(StorageIndex.Box box) {
		if (!targets.contains(box) && !(box.isEnder() && label != null)) return;
		if (StorageSettings.openStops() == StorageSettings.OpenStops.ALL || box.isEnder()) targets.clear();
		else targets.remove(box);
		if (targets.isEmpty()) {
			label = null;
			allFound = true; // the slot outlines stay while this container is open
			allFoundAt = System.currentTimeMillis();
			sawWindow = false;
		}
	}

	/** Every client tick: keeps the line above the hotbar up to date. */
	public static void tick(Minecraft mc) {
		if (allFound) {
			// keep the outlines until the window that was opened is closed again (it comes a moment after the click)
			if (mc.gui.screen() instanceof AbstractContainerScreen<?>) sawWindow = true;
			else if (sawWindow || System.currentTimeMillis() - allFoundAt > 4000L) clear();
		}
		if (!targets.isEmpty()) {
			// gone from My storage since (broken, taken out), or, when looking for unread ones, read by now
			java.util.List<StorageIndex.Box> known = StorageIndex.boxes();
			boolean before = !targets.isEmpty();
			targets.removeIf(b -> !known.contains(b) || (waitingMode && !b.waiting()));
			if (needs != null && tickCount % 20 == 0) {
				// what you've picked up since, and what the containers hold now: colours follow, empty ones go dark
				needs.removeIf(n -> n.complete() || !com.snailtools.shoplogger.notepad.Notepad.shopping().contains(n));
				java.util.Map<StorageIndex.Box, Integer> col = litematicaColors(targets, needs);
				targets.retainAll(col.keySet());
				colors.clear();
				colors.putAll(col);
				if (!targets.isEmpty()) litematicaLabel();
			}
			if (before && targets.isEmpty()) {
				if (waitingMode) ChatFormat.send(mc, ChatFormat.SUCCESS, "Those containers are all read now.");
				boolean outlines = (itemName != null || needs != null) && mc.gui.screen() instanceof AbstractContainerScreen<?>;
				if (outlines) { label = null; allFound = true; allFoundAt = System.currentTimeMillis(); sawWindow = true; }
				else clear();
			}
		}
		if (targets.isEmpty() || mc.player == null || mc.level == null) return;
		if (!StorageSettings.isEnabled() || !targets.get(0).dim.equals(StorageIndex.dimension())) { clear(); return; }
		if (tickCount++ % 10 != 0) return;
		Vec3 eye = mc.player.getEyePosition();
		StorageIndex.Box near = targets.get(0);
		for (StorageIndex.Box b : targets) if (Vec3.atCenterOf(b.pos()).distanceTo(eye) < Vec3.atCenterOf(near.pos()).distanceTo(eye)) near = b;
		int dist = (int) Math.round(Vec3.atCenterOf(near.pos()).distanceTo(eye));
		String more = targets.size() > 1 ? " (+" + (targets.size() - 1) + " more)" : "";
		mc.player.sendOverlayMessage(Component.literal(label + ": " + near.where() + " · " + dist + " blocks" + more + " · " + com.snailtools.shoplogger.ModKeys.menu() + " to stop"));
	}

	/** Inside a container screen: outlines the slots holding the item you're looking for (ScreenMixin). */
	public static void onScreenRender(Screen screen, GuiGraphicsExtractor g) {
		if ((itemName == null && needs == null) || !(screen instanceof AbstractContainerScreen<?> cs)) return;
		Minecraft mc = Minecraft.getInstance();
		if (mc.player == null) return;
		int left = com.snailtools.shoplogger.RareRentalHighlighter.screenField(cs, "leftPos");
		int top = com.snailtools.shoplogger.RareRentalHighlighter.screenField(cs, "topPos");
		for (Slot slot : cs.getMenu().slots) {
			if (slot.container == mc.player.getInventory()) continue;
			if (itemName != null ? !StorageIndex.holdsExactly(slot.getItem(), itemBase, itemName) : !holdsNeeded(slot.getItem())) continue;
			int x = left + slot.x, y = top + slot.y;
			g.fill(x, y, x + 16, y + 16, SLOT_FILL);
			g.fill(x - 1, y - 1, x + 17, y, SLOT_BORDER);
			g.fill(x - 1, y + 16, x + 17, y + 17, SLOT_BORDER);
			g.fill(x - 1, y, x, y + 16, SLOT_BORDER);
			g.fill(x + 16, y, x + 17, y + 16, SLOT_BORDER);
		}
	}

	/** The stack itself, or something inside it (a shulker box or bundle), is still on the Litematica list. */
	private static boolean holdsNeeded(net.minecraft.world.item.ItemStack stack) {
		List<com.snailtools.shoplogger.notepad.Notepad.Need> list = needs;
		if (list == null || stack.isEmpty()) return false;
		StorageIndex.Item it = new StorageIndex.Item(net.minecraft.core.registries.BuiltInRegistries.ITEM.getKey(stack.getItem()).toString(),
				com.snailtools.shoplogger.ShopEntryFactory.displayNameFor(stack), stack.getCount());
		for (com.snailtools.shoplogger.notepad.Notepad.Need n : list)
			if (!n.complete() && com.snailtools.shoplogger.notepad.Notepad.shopping().contains(n) && StorageIndex.matches(it, n.base, n.name)) return true;
		List<net.minecraft.world.item.ItemStack> inside = com.snailtools.shoplogger.ShopEntryFactory.readShulkerContents(stack);
		if (inside == null) inside = com.snailtools.shoplogger.ShopEntryFactory.readBundleContents(stack);
		if (inside != null) for (net.minecraft.world.item.ItemStack s : inside) if (holdsNeeded(s)) return true;
		return false;
	}

	/** The lit-up containers here, for the glow and beams (with colorOf). */
	public static List<StorageIndex.Box> targets() { return java.util.Collections.unmodifiableList(targets); }

	/** White, or green / yellow for Light up Litematica list. */
	public static int colorOf(StorageIndex.Box b) { return colors.getOrDefault(b, GLOW_COLOR); }

	public static List<BlockPos> positions() {
		List<BlockPos> out = new ArrayList<>();
		for (StorageIndex.Box b : targets) out.add(b.pos());
		return out;
	}

	/** True while something is lit up or outlined, so X turns it off before doing anything else. */
	public static boolean isShowing() { return isActive() || itemName != null || needs != null; }

	public static boolean glow() { return isActive() && StorageSettings.highlightStyle() != StorageSettings.HighlightStyle.BEAM; }
	public static boolean beam() { return isActive() && StorageSettings.highlightStyle() != StorageSettings.HighlightStyle.GLOW; }

	private static String niceDim(String dim) {
		String s = dim.contains(":") ? dim.substring(dim.indexOf(':') + 1) : dim;
		if (s.equals("overworld")) return "the overworld";
		if (s.equals("the_nether")) return "the Nether";
		if (s.equals("the_end")) return "the End";
		return s.replace('_', ' ').toLowerCase(Locale.ROOT);
	}
}
