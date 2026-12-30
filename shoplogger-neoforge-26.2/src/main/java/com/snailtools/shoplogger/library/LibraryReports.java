package com.snailtools.shoplogger.library;

import com.google.gson.Gson;
import com.snailtools.shoplogger.ShopWorld;
import com.snailtools.shoplogger.SilentScreenCoordinator;
import com.snailtools.shoplogger.WorldDetector;
import com.snailtools.shoplogger.WorldSelection;
import com.snailtools.shoplogger.config.Config;
import com.snailtools.shoplogger.gui.LibraryScreen;
import com.snailtools.shoplogger.gui.data.LibraryData;
import com.snailtools.shoplogger.gui.data.MatchUtil;
import com.snailtools.shoplogger.gui.data.WebDataClient;
import net.minecraft.client.Minecraft;
import net.minecraft.core.BlockPos;
import net.minecraft.core.component.DataComponents;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * RentARare / Tool Library barrels you open yourself: a moment after you close
 * one, what's in it (copies of its rare, and the names on the renamed papers)
 * goes to sctp.nl (POST /library/report). A rare you took out or brought back
 * then shows on the website and in the Library tab right away, without waiting
 * for library staff to walk past. Only barrels staff registered count, and the
 * server only opens and closes rentals from these reports (staff scans do the
 * rest). Off with Settings > "Library barrel updates".
 *
 * Same rules as My storage's StorageTracker: only a window of a barrel's shape
 * that opens right after your own click on it, never one that may belong to a
 * silent open that just let go.
 */
public final class LibraryReports {

	private LibraryReports() {}

	private static final String CONFIG_ENABLED = "library/reports";
	private static final long PENDING_MS = 3000L;
	private static final long AFTER_YIELD_MS = 2000L;
	private static final long REFRESH_MS = 5 * 60_000L;
	private static final long RETRY_MS = 60_000L;
	private static final int SEND_DELAY_TICKS = 20; // reopen it within a second and only the last contents go
	private static final Gson GSON = new Gson();

	// this world's registered barrels
	private static LibraryData known;
	private static String knownWorld;
	private static long knownAt;
	private static boolean loading;

	private static LibraryData.Barrel pending;
	private static long pendingAt;
	private static LibraryData.Barrel openBarrel;
	private static String openWorld;
	private static String openDim;
	private static AbstractContainerMenu openMenu;
	private static boolean dirty;
	private static Map<String, Object> lastRead;
	private static final Map<String, Map<String, Object>> outbox = new LinkedHashMap<>();
	private static int sendIn = -1;

	public static boolean isEnabled() {
		return Config.getOrCreate(CONFIG_ENABLED, Boolean.class, true);
	}

	public static void setEnabled(boolean value) {
		Config.update(CONFIG_ENABLED, value);
		if (!value) { pending = null; openMenu = null; openBarrel = null; outbox.clear(); sendIn = -1; }
	}

	/** "firefly" / "honeybee" for the world you're on, or null. */
	public static String world() {
		ShopWorld w = WorldSelection.get();
		return w == ShopWorld.FIREFLY ? "firefly" : w == ShopWorld.HONEYBEE ? "honeybee" : null;
	}

	/** A right-click on a block by you (InteractionMixin), never a scanner's own. */
	public static void onUse(BlockPos pos) {
		pending = null; // every click of yours replaces the one before
		Minecraft mc = Minecraft.getInstance();
		if (!isEnabled() || mc.level == null || known == null) return;
		String w = world();
		if (w == null || !w.equals(knownWorld) || !w.equals(known.world)) return;
		String dim = mc.level.dimension().identifier().toString();
		for (LibraryData.Barrel b : known.barrels) {
			if (b.x == pos.getX() && b.y == pos.getY() && b.z == pos.getZ() && dim.equals(b.dim)) {
				pending = b;
				pendingAt = System.currentTimeMillis();
				return;
			}
		}
	}

	/** A container's full contents arrived (ClientPlayNetworkHandlerMixin). */
	public static void onContent(int containerId) {
		Minecraft mc = Minecraft.getInstance();
		if (mc.player == null || mc.level == null) return;
		AbstractContainerMenu menu = mc.player.containerMenu;
		if (menu == null || menu.containerId != containerId) return;
		if (menu == openMenu) { read(); return; } // a refresh of the one that's open
		if (pending == null) return;
		if (SilentScreenCoordinator.isArmed()) { pending = null; return; } // a scanner's silent open, never yours
		LibraryData.Barrel b = pending;
		long at = pendingAt;
		pending = null;
		if (System.currentTimeMillis() - at > PENDING_MS) return;
		if (at - SilentScreenCoordinator.lastYieldAt() < AFTER_YIELD_MS) return; // may be the silent open's window
		if (!(menu instanceof ChestMenu chest) || chest.getRowCount() != 3) return; // not the barrel (or a plugin's own window)
		closeOpen();
		openBarrel = b;
		openWorld = knownWorld;
		openDim = mc.level.dimension().identifier().toString();
		openMenu = menu;
		read();
	}

	/** You sent a command (ClientPlayNetworkHandlerMixin): a window it opens isn't the barrel you clicked. */
	public static void onCommand() {
		pending = null;
	}

	/** One slot of an open container changed (ClientPlayNetworkHandlerMixin). */
	public static void onSlotChanged(int containerId) {
		if (openMenu != null && openMenu.containerId == containerId) dirty = true;
	}

	/** Every client tick (WatchlistJoinCheck.tick). */
	public static void tick(Minecraft mc) {
		if (openMenu != null) {
			if (mc.player == null || mc.player.containerMenu != openMenu) closeOpen();
			else if (dirty) { dirty = false; read(); }
		}
		if (sendIn > 0 && --sendIn == 0) send();
		// keep this world's barrel list at hand (only on Snailcraft, and only while it's in use)
		String w = world();
		if (w == null || mc.player == null || loading || !isEnabled() || !WorldDetector.getInstance().isConfirmedThisSession()) return;
		long now = System.currentTimeMillis();
		if (w.equals(knownWorld) && now - knownAt < (known == null ? RETRY_MS : REFRESH_MS)) return;
		loading = true;
		knownWorld = w;
		knownAt = now;
		WebDataClient.fetchLibrary(w).whenComplete((d, ex) -> mc.execute(() -> {
			loading = false;
			if (!w.equals(knownWorld)) return;
			if (ex == null && d != null) known = d;
			else if (known != null && !w.equals(known.world)) known = null;
		}));
	}

	/** Counts the barrel's rare and reads the names on the renamed papers in it. */
	private static void read() {
		if (!(openMenu instanceof ChestMenu chest) || openBarrel == null) return;
		String rare = MatchUtil.alphaOnly(openBarrel.rareName);
		int present = 0;
		List<String> papers = new ArrayList<>();
		int slots = chest.getRowCount() * 9;
		for (int i = 0; i < slots && i < chest.slots.size(); i++) {
			ItemStack stack = chest.slots.get(i).getItem();
			if (stack.isEmpty()) continue;
			String name = stack.getHoverName().getString().replaceAll("(?i)§[0-9a-fk-or]", "").trim();
			if (!rare.isEmpty() && MatchUtil.alphaOnly(name).equals(rare)) { present += stack.getCount(); continue; }
			if (!stack.is(Items.PAPER) || !stack.has(DataComponents.CUSTOM_NAME) || name.isEmpty()) continue;
			for (int n = 0; n < Math.min(stack.getCount(), 8); n++) papers.add(name.length() > 40 ? name.substring(0, 40) : name);
		}
		Map<String, Object> m = new HashMap<>();
		m.put("world", openWorld);
		m.put("dim", openDim);
		m.put("x", openBarrel.x);
		m.put("y", openBarrel.y);
		m.put("z", openBarrel.z);
		m.put("present", present);
		m.put("papers", papers);
		lastRead = m;
	}

	/** The barrel was closed (or another window replaced it): its last contents go out in a moment. */
	private static void closeOpen() {
		if (openMenu != null && openBarrel != null) {
			read();
			if (lastRead != null) {
				outbox.put(openBarrel.id, lastRead);
				sendIn = SEND_DELAY_TICKS;
			}
		}
		openMenu = null;
		openBarrel = null;
		lastRead = null;
		dirty = false;
	}

	private static void send() {
		sendIn = -1;
		if (outbox.isEmpty()) return;
		Minecraft mc = Minecraft.getInstance();
		String self = mc.getUser().getName();
		List<Map<String, Object>> reports = new ArrayList<>(outbox.values());
		outbox.clear();
		for (Map<String, Object> r : reports) {
			r.put("mcUsername", self);
			WebDataClient.postJson("/library/report", GSON.toJson(r)).whenComplete((status, ex) -> mc.execute(() -> {
				if (ex != null || status == null || status != 200) return; // a staff scan catches up later
				LibraryScreen.invalidate();
				knownAt = 0; // the barrel list again soon, with what changed
			}));
		}
	}
}
