package com.snailtools.shoplogger.library;

import com.snailtools.shoplogger.ChatFormat;
import net.minecraft.client.Minecraft;
import net.minecraft.core.BlockPos;
import net.minecraft.network.chat.Component;
import net.minecraft.world.phys.Vec3;

import java.util.ArrayList;
import java.util.List;

/**
 * "Where's that barrel?": the RentARare / Tool Library barrels holding a rare
 * light up (a glow through walls and a beacon beam, see WorldHighlights), and
 * the line above your hotbar names the nearest one. Opening one of them, or
 * pressing X, turns it off. Public so add-ons can light barrels up too.
 */
public final class LibraryHighlight {

	private LibraryHighlight() {}

	public static final int COLOR = 0xFF6FE3C8;
	private static final long MAX_MS = 10 * 60 * 1000L;

	private static final List<BlockPos> targets = new ArrayList<>();
	private static String label;
	private static String dim;
	private static com.snailtools.shoplogger.ShopWorld world;
	private static long shownAt;
	private static int tickCount;

	public static boolean isShowing() { return !positions().isEmpty(); }

	/**
	 * Lights up these barrels (all in dimension `dimension`, e.g.
	 * "minecraft:overworld") and goes back to the world, where they are.
	 */
	public static void show(String what, List<BlockPos> positions, String dimension) {
		Minecraft mc = Minecraft.getInstance();
		clear();
		if (positions.isEmpty()) return;
		targets.addAll(positions);
		label = what;
		dim = dimension;
		world = com.snailtools.shoplogger.WorldSelection.get();
		shownAt = System.currentTimeMillis();
		tickCount = 0;
		mc.setScreenAndShow(null);
		if (mc.level != null && dimension != null && !dimension.equals(mc.level.dimension().identifier().toString())) {
			ChatFormat.send(mc, ChatFormat.INFO, what + " is in another dimension (" + dimension + ").");
		}
	}

	public static void clear() {
		targets.clear();
		label = null;
		dim = null;
		world = null;
	}

	/** You opened a block: if it's one of the lit-up barrels, they all go dark. */
	public static void onUse(BlockPos pos) {
		if (!targets.isEmpty() && targets.contains(pos)) clear();
	}

	public static List<BlockPos> positions() {
		Minecraft mc = Minecraft.getInstance();
		if (targets.isEmpty() || mc.level == null || dim == null || !dim.equals(mc.level.dimension().identifier().toString())) return List.of();
		if (world != com.snailtools.shoplogger.WorldSelection.get()) return List.of(); // the other world's library
		return List.copyOf(targets);
	}

	/** Every client tick: keeps the line above the hotbar up to date. */
	public static void tick(Minecraft mc) {
		if (targets.isEmpty() || mc.player == null || mc.level == null) return;
		if (System.currentTimeMillis() - shownAt > MAX_MS || world != com.snailtools.shoplogger.WorldSelection.get()) { clear(); return; }
		if (tickCount++ % 10 != 0) return;
		if (!dim.equals(mc.level.dimension().identifier().toString())) return;
		Vec3 eye = mc.player.getEyePosition();
		BlockPos near = targets.get(0);
		for (BlockPos p : targets) if (Vec3.atCenterOf(p).distanceTo(eye) < Vec3.atCenterOf(near).distanceTo(eye)) near = p;
		int dist = (int) Math.round(Vec3.atCenterOf(near).distanceTo(eye));
		String more = targets.size() > 1 ? " (+" + (targets.size() - 1) + " more)" : "";
		mc.player.sendOverlayMessage(Component.literal(label + ": " + near.getX() + " " + near.getY() + " " + near.getZ() + " · " + dist + " blocks" + more
				+ " · " + com.snailtools.shoplogger.ModKeys.menu() + " to stop"));
	}
}
