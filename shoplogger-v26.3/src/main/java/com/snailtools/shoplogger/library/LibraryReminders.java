package com.snailtools.shoplogger.library;

import com.snailtools.shoplogger.ChatFormat;
import com.snailtools.shoplogger.WorldDetector;
import com.snailtools.shoplogger.config.Config;
import com.snailtools.shoplogger.gui.data.LibraryData;
import com.snailtools.shoplogger.gui.data.WebDataClient;
import net.minecraft.ChatFormatting;
import net.minecraft.client.Minecraft;
import net.minecraft.network.chat.ClickEvent;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.HoverEvent;
import net.minecraft.network.chat.MutableComponent;

import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;

/**
 * Return reminders: once a day, the first time you're on Snailcraft that day
 * (or when the date changes while you play), the rares you borrowed from
 * RentARare or the Tool Library that are due back today, or overdue, are
 * listed in chat. A rare is due the library's overdueDays (3) after your paper
 * went in, and it's yours when the paper has your Minecraft name on it. The
 * day is remembered per name, so rejoining doesn't repeat it. Off with
 * Settings > "Library return reminders".
 */
public final class LibraryReminders {

	private LibraryReminders() {}

	private static final String CONFIG_ENABLED = "library/reminders";
	private static final String CONFIG_DAY = "library/remindedOn/";
	private static final long RETRY_MS = 5 * 60_000L;
	private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("HH:mm", Locale.ROOT);
	private static final DateTimeFormatter DATE = DateTimeFormatter.ofPattern("EEE d MMM", Locale.ENGLISH);

	private static boolean checking;
	private static long nextTryAt;
	private static int tickCount;

	public static boolean isEnabled() {
		return Config.getOrCreate(CONFIG_ENABLED, Boolean.class, true);
	}

	public static void setEnabled(boolean value) {
		Config.update(CONFIG_ENABLED, value);
	}

	/** Same as the server's libraryPersonKey: a paper says "Steve", ".Steve" or "steve" alike. */
	static String personKey(String s) {
		String t = s == null ? "" : s.trim();
		if (t.startsWith(".") || t.startsWith("*")) t = t.substring(1);
		return t.toLowerCase(Locale.ROOT);
	}

	/** Every client tick (WatchlistJoinCheck.tick). */
	public static void tick(Minecraft mc) {
		if (tickCount++ % 40 != 0 || checking || !isEnabled()) return;
		// only on Snailcraft itself, a few seconds after joining so it isn't lost among the join messages
		if (mc.player == null || mc.player.tickCount < 100 || !WorldDetector.getInstance().isConfirmedThisSession()) return;
		if (System.currentTimeMillis() < nextTryAt) return;
		String self = mc.getUser().getName();
		if (self == null || self.isEmpty()) return;
		String today = LocalDate.now().toString();
		String key = CONFIG_DAY + personKey(self);
		if (today.equals(Config.get(key, String.class))) return;
		checking = true;
		CompletableFuture<LibraryData> rar = WebDataClient.fetchLibrary("firefly");
		CompletableFuture<LibraryData> tl = WebDataClient.fetchLibrary("honeybee");
		CompletableFuture.allOf(rar, tl).whenComplete((v, ex) -> mc.execute(() -> {
			checking = false;
			if (ex != null) { nextTryAt = System.currentTimeMillis() + RETRY_MS; return; }
			Config.update(key, today);
			List<Due> due = new ArrayList<>();
			collect(rar.join(), "RentARare", "/pw RentARare", self, due);
			collect(tl.join(), "Tool Library", "/pw tool_library", self, due);
			if (!due.isEmpty()) show(mc, due);
		}));
	}

	private record Due(String rare, String library, String warp, Instant dueAt, boolean overdue) {}

	private static void collect(LibraryData d, String library, String warp, String self, List<Due> out) {
		if (d == null || d.rares == null) return;
		String me = personKey(self);
		Instant now = Instant.now();
		LocalDate today = LocalDate.now();
		Duration lend = Duration.ofDays(Math.max(1, d.overdueDays));
		for (LibraryData.Rare r : d.rares) {
			for (LibraryData.Rental x : r.rented) {
				if (!me.equals(personKey(x.person)) || x.since == null) continue;
				Instant dueAt;
				try { dueAt = Instant.parse(x.since).plus(lend); } catch (RuntimeException e) { continue; }
				boolean overdue = !now.isBefore(dueAt);
				if (!overdue && dueAt.atZone(ZoneId.systemDefault()).toLocalDate().isAfter(today)) continue; // not due yet
				out.add(new Due(r.name, library, warp, dueAt, overdue));
			}
		}
	}

	private static String when(Due d) {
		ZonedDateTime at = d.dueAt().atZone(ZoneId.systemDefault());
		LocalDate today = LocalDate.now();
		if (!d.overdue()) return "due back today, by " + TIME.format(at);
		long days = Duration.between(d.dueAt(), Instant.now()).toDays();
		if (at.toLocalDate().equals(today)) return "overdue since " + TIME.format(at) + " today";
		long n = Math.max(1, days);
		return "overdue by " + n + (n == 1 ? " day" : " days") + " (was due " + DATE.format(at) + ")";
	}

	private static void show(Minecraft mc, List<Due> due) {
		if (mc.player == null) return;
		due.sort((a, b) -> a.dueAt().compareTo(b.dueAt()));
		boolean anyOverdue = due.stream().anyMatch(Due::overdue);
		if (due.size() == 1) {
			Due d = due.get(0);
			mc.player.sendSystemMessage(Component.empty().append(ChatFormat.prefixed(anyOverdue ? ChatFormat.ERROR : ChatFormat.INFO,
					"Return reminder: " + d.rare() + " from " + d.library() + " is " + when(d) + ". ")).append(warpLink(d.warp())));
			return;
		}
		mc.player.sendSystemMessage(ChatFormat.prefixed(anyOverdue ? ChatFormat.ERROR : ChatFormat.INFO,
				"Return reminder: " + due.size() + " rares you borrowed are due back:"));
		List<String> warps = new ArrayList<>();
		for (Due d : due) {
			mc.player.sendSystemMessage(Component.literal(" • " + d.rare() + " (" + d.library() + ") ").withStyle(ChatFormatting.WHITE)
					.append(Component.literal(when(d)).withStyle(d.overdue() ? ChatFormat.ERROR : ChatFormat.NEUTRAL)));
			if (!warps.contains(d.warp())) warps.add(d.warp());
		}
		MutableComponent line = Component.literal(" Bring them back: ").withStyle(ChatFormat.NEUTRAL);
		for (int i = 0; i < warps.size(); i++) {
			if (i > 0) line.append(Component.literal(" or ").withStyle(ChatFormat.NEUTRAL));
			line.append(warpLink(warps.get(i)));
		}
		mc.player.sendSystemMessage(line);
	}

	private static MutableComponent warpLink(String warp) {
		return Component.literal(warp).withStyle(s -> s.withColor(ChatFormatting.AQUA).withUnderlined(true)
				.withClickEvent(new ClickEvent.SuggestCommand(warp))
				.withHoverEvent(new HoverEvent.ShowText(Component.literal("Click to put " + warp + " in chat"))));
	}
}
