package com.snailtools.shoplogger.gui;

import com.snailtools.shoplogger.ShopWorld;
import com.snailtools.shoplogger.WorldSelection;
import com.snailtools.shoplogger.gui.data.LibraryData;
import com.snailtools.shoplogger.gui.data.MatchUtil;
import com.snailtools.shoplogger.gui.data.RareIcons;
import com.snailtools.shoplogger.gui.data.WebDataClient;
import com.snailtools.shoplogger.gui.ui.Draw;
import com.snailtools.shoplogger.gui.ui.Section;
import com.snailtools.shoplogger.gui.ui.Theme;
import com.snailtools.shoplogger.gui.ui.UiButton;
import com.snailtools.shoplogger.gui.ui.UiField;
import com.snailtools.shoplogger.gui.ui.UiLinks;
import com.snailtools.shoplogger.gui.ui.UiScreen;
import com.snailtools.shoplogger.library.LibraryHighlight;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.input.MouseButtonEvent;
import net.minecraft.core.BlockPos;
import net.minecraft.network.chat.Component;
import net.minecraft.util.FormattedCharSequence;

import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * RentARare (Firefly) / Tool Library (Honeybee): every rare you can borrow,
 * whether a copy is in, who has the others and for how long, and a map of the
 * barrels (north up). Click a rare or a square and its barrel lights up in the
 * world. Library staff keep the data fresh with their add-on (GET /library).
 */
public class LibraryScreen extends UiScreen {

	private static final int ROW_H = 24;
	private static final int OK = 0xFF5BD17A;
	private static final String[] FILTERS = { "all", "available", "rented", "overdue", "missing" };
	private static final String[] FILTER_LABELS = { "All", "Available", "Rented", "Overdue", "Missing" };

	private static LibraryData cached;
	private static String cachedWorld;
	private static long cachedAt;

	private String world;
	private LibraryData data;
	private boolean loading, failed;
	private UiField search;
	private String filter = "all";
	private int scroll;
	private int floor;
	private String hoverRare;

	// layout, set in initContent()
	private int listX, listY, listW, listH, mapX, mapY, mapW, mapH, chipsY;
	private boolean showMap;

	// the map, rebuilt when the data or floor changes
	private final List<Column> columns = new ArrayList<>();
	private final List<int[]> floors = new ArrayList<>(); // {minY, maxY}

	private static final class Column {
		int x, z, y, maxY, floor;
		String dim;
		final List<LibraryData.Barrel> barrels = new ArrayList<>();
		int sx, sy, size; // on screen
	}

	/** A barrel changed (LibraryReports): the next open loads fresh data instead of the 30 s copy. */
	public static void invalidate() {
		cachedAt = 0;
	}

	public LibraryScreen(Screen parent) {
		super("Rare library", parent, Section.LIBRARY);
		ShopWorld w = WorldSelection.get();
		world = w == ShopWorld.HONEYBEE ? "honeybee" : w == ShopWorld.FIREFLY ? "firefly" : null;
	}

	/** The dashboard tile's line. */
	public static String blurb() {
		ShopWorld w = WorldSelection.get();
		if (w == ShopWorld.FIREFLY) return "Rares to borrow at /pw RentARare";
		if (w == ShopWorld.HONEYBEE) return "Tools to borrow at /pw tool_library";
		return "RentARare & the Tool Library";
	}

	private static String labelFor(String world) {
		return "honeybee".equals(world) ? "Tool Library" : "RentARare";
	}

	@Override
	protected String crumb() {
		return world == null ? "Rare library" : labelFor(world);
	}

	@Override
	protected void initContent() {
		int x = contentX(), y = contentY(), w = contentW();
		if (world == null) {
			// world not detected yet: pick one
			int bw = 150;
			addRenderableWidget(new UiButton(width / 2 - bw - 4, y + 60, bw, 20, "RentARare · Firefly", UiButton.Style.PRIMARY, () -> pick("firefly")));
			addRenderableWidget(new UiButton(width / 2 + 4, y + 60, bw, 20, "Tool Library · Honeybee", UiButton.Style.PRIMARY, () -> pick("honeybee")));
			return;
		}
		if (data == null && !loading) load(false);

		int btnW = 64;
		search = new UiField(font, x, y, Math.min(260, w - btnW * 2 - 12), 20, "Find a rare or a player…", true);
		search.box.setResponder(s -> scroll = 0);
		addRenderableOnly(search.frame());
		addRenderableWidget(search.box);
		addRenderableWidget(new UiButton(x + w - btnW, y, btnW, 20, "sctp.nl ↗", UiButton.Style.GHOST,
				() -> UiLinks.open("https://sctp.nl/library/#" + world)).tooltip("Open this library on the website"));
		addRenderableWidget(new UiButton(x + w - btnW * 2 - 6, y, btnW, 20, "Refresh", UiButton.Style.SECONDARY, () -> load(true)));

		chipsY = y + 26;
		int top = chipsY + 22;
		showMap = w >= 380;
		listX = x;
		listY = top;
		listW = showMap ? Math.max(170, (int) (w * 0.44)) : w;
		listH = contentBottom() - top;
		mapX = listX + listW + 8;
		mapY = top;
		mapW = x + w - mapX;
		mapH = listH;
		layoutMap();
	}

	private void pick(String w) {
		world = w;
		rebuild();
	}

	private void load(boolean force) {
		long now = System.currentTimeMillis();
		if (!force && cached != null && world.equals(cachedWorld) && now - cachedAt < 30_000) {
			data = cached;
			buildColumns();
			return;
		}
		loading = true;
		failed = false;
		String w = world;
		WebDataClient.fetchLibrary(w).whenComplete((d, ex) -> minecraft.execute(() -> {
			if (!w.equals(world)) return;
			loading = false;
			if (ex != null || d == null) { failed = data == null; return; }
			data = d;
			cached = d; cachedWorld = w; cachedAt = System.currentTimeMillis();
			buildColumns();
			layoutMap();
		}));
	}

	// ---- data helpers ----------------------------------------------------

	private String query() {
		return search == null ? "" : search.value().trim();
	}

	private boolean inFilter(LibraryData.Rare r) {
		return switch (filter) {
			case "available" -> r.available > 0;
			case "rented" -> !r.rented.isEmpty();
			case "overdue" -> r.overdue > 0;
			case "missing" -> r.missing > 0;
			default -> true;
		};
	}

	private boolean matches(LibraryData.Rare r) {
		String q = query();
		if (q.isEmpty()) return true;
		if (MatchUtil.alphaOnly(r.name).contains(MatchUtil.alphaOnly(q))) return true;
		String ql = q.toLowerCase(Locale.ROOT);
		for (LibraryData.Rental x : r.rented) if (x.person != null && x.person.toLowerCase(Locale.ROOT).contains(ql)) return true;
		return false;
	}

	private List<LibraryData.Rare> shown() {
		List<LibraryData.Rare> out = new ArrayList<>();
		if (data == null) return out;
		for (LibraryData.Rare r : data.rares) if (inFilter(r) && matches(r)) out.add(r);
		return out;
	}

	private int count(String f) {
		if (data == null) return 0;
		String keep = filter;
		filter = f;
		int n = 0;
		for (LibraryData.Rare r : data.rares) if (inFilter(r)) n++;
		filter = keep;
		return n;
	}

	static String ago(String iso) {
		if (iso == null) return "";
		long ms;
		try { ms = System.currentTimeMillis() - Instant.parse(iso).toEpochMilli(); } catch (RuntimeException e) { return ""; }
		if (ms < 0) ms = 0;
		long m = ms / 60000, h = m / 60, d = h / 24;
		if (d >= 1) return d + "d" + (h % 24 != 0 ? " " + (h % 24) + "h" : "");
		if (h >= 1) return h + "h" + (m % 60 != 0 ? " " + (m % 60) + "m" : "");
		return Math.max(1, m) + "m";
	}

	private static String statusLabel(String s) {
		return switch (s == null ? "" : s) {
			case "available" -> "Available";
			case "rented" -> "Rented out";
			case "missing" -> "Missing";
			case "unscanned" -> "Not scanned";
			case "empty" -> "No copies";
			case "unavailable" -> "Not in";
			default -> s;
		};
	}

	private static int statusColor(String s) {
		return switch (s == null ? "" : s) {
			case "available" -> OK;
			case "rented" -> Theme.WARN;
			case "missing", "unavailable" -> Theme.BAD;
			default -> Theme.MUTED;
		};
	}

	private static String subLine(LibraryData.Rare r) {
		if ("unscanned".equals(r.status)) return "Not scanned yet";
		List<String> bits = new ArrayList<>();
		if (r.copies > 1 || r.available > 0) bits.add(r.available + "/" + r.copies + " in");
		if (!r.rented.isEmpty()) {
			LibraryData.Rental x = r.rented.get(0);
			bits.add(x.person + " · " + ago(x.since) + (x.overdue ? " (overdue)" : "") + (r.rented.size() > 1 ? " +" + (r.rented.size() - 1) : ""));
		}
		if (r.missing > 0) bits.add(r.missing + " missing");
		if (r.available == 0 && r.unavailableSince != null && r.rented.isEmpty()) bits.add("out " + ago(r.unavailableSince));
		return String.join(" · ", bits);
	}

	private static String textureFor(String rare) {
		return RareIcons.textureFor(rare);
	}

	// ---- the map ---------------------------------------------------------

	private void buildColumns() {
		columns.clear();
		floors.clear();
		if (data == null) return;
		// one square per stack of barrels: same spot, a few blocks apart at most
		// (a Tool Library sign's two barrels); a barrel a floor up is its own square
		List<LibraryData.Barrel> sorted = new ArrayList<>(data.barrels);
		sorted.sort((a, b) -> a.y != b.y ? Integer.compare(a.y, b.y) : 0);
		Map<String, List<Column>> byKey = new LinkedHashMap<>();
		for (LibraryData.Barrel b : sorted) {
			List<Column> stack = byKey.computeIfAbsent(b.dim + "|" + b.x + "|" + b.z, k -> new ArrayList<>());
			Column c = null;
			for (Column s : stack) if (b.y - s.maxY <= 3) c = s;
			if (c == null) { c = new Column(); c.x = b.x; c.z = b.z; c.dim = b.dim; c.y = b.y; c.maxY = b.y; stack.add(c); columns.add(c); }
			c.maxY = Math.max(c.maxY, b.y);
			c.barrels.add(b);
		}
		List<Integer> ys = new ArrayList<>();
		for (Column c : columns) ys.add(c.y);
		ys.sort(Integer::compare);
		for (int y : ys) {
			int[] f = floors.isEmpty() ? null : floors.get(floors.size() - 1);
			if (f == null || y - f[1] > 3) floors.add(new int[] { y, y });
			else f[1] = y;
		}
		for (Column c : columns) {
			for (int i = 0; i < floors.size(); i++) if (c.y >= floors.get(i)[0] && c.y <= floors.get(i)[1]) c.floor = i;
		}
		// two stacks at one spot that end up on the same floor are one square
		Map<String, Column> spot = new LinkedHashMap<>();
		List<Column> merged = new ArrayList<>();
		for (Column c : columns) {
			Column m = spot.putIfAbsent(c.dim + "|" + c.x + "|" + c.z + "|" + c.floor, c);
			if (m == null) { merged.add(c); continue; }
			m.barrels.addAll(c.barrels);
			m.maxY = Math.max(m.maxY, c.maxY);
		}
		columns.clear();
		columns.addAll(merged);
		if (floor >= floors.size()) floor = 0;
	}

	private void layoutMap() {
		if (!showMap || columns.isEmpty()) return;
		int top = mapY + 8 + (floors.size() > 1 ? 18 : 0);
		int bottom = mapY + mapH - 20;
		int minX = Integer.MAX_VALUE, maxX = Integer.MIN_VALUE, minZ = Integer.MAX_VALUE, maxZ = Integer.MIN_VALUE;
		for (Column c : columns) {
			if (c.floor != floor) continue;
			minX = Math.min(minX, c.x); maxX = Math.max(maxX, c.x);
			minZ = Math.min(minZ, c.z); maxZ = Math.max(maxZ, c.z);
		}
		if (minX == Integer.MAX_VALUE) return;
		int spanX = maxX - minX + 1, spanZ = maxZ - minZ + 1;
		int availW = mapW - 16, availH = bottom - top;
		int cell = Math.max(6, Math.min(24, Math.min(availW / spanX, availH / spanZ)));
		int gridW = spanX * cell, gridH = spanZ * cell;
		int ox = mapX + (mapW - gridW) / 2, oy = top + Math.max(0, (availH - gridH) / 2);
		for (Column c : columns) {
			c.size = cell;
			c.sx = ox + (c.x - minX) * cell;
			c.sy = oy + (c.z - minZ) * cell;
		}
	}

	private static String colStatus(Column c) {
		boolean scanned = false, rented = false, missing = false;
		for (LibraryData.Barrel b : c.barrels) {
			if (b.present > 0) return "available";
			if (b.lastScanAt != null) scanned = true;
			if (!b.rented.isEmpty()) rented = true;
			if (b.missing > 0) missing = true;
		}
		if (!scanned) return "unscanned";
		if (rented) return "rented";
		if (missing) return "missing";
		return "empty";
	}

	private Column columnAt(double mx, double my) {
		if (!showMap) return null;
		for (Column c : columns) {
			if (c.floor != floor) continue;
			if (mx >= c.sx && mx < c.sx + c.size - 1 && my >= c.sy && my < c.sy + c.size - 1) return c;
		}
		return null;
	}

	private void highlightRare(String name) {
		if (data == null) return;
		List<BlockPos> pos = new ArrayList<>();
		String dim = null;
		// prefer barrels with a copy in
		for (LibraryData.Barrel b : data.barrels) {
			if (!b.rareName.equalsIgnoreCase(name) || b.present <= 0) continue;
			pos.add(new BlockPos(b.x, b.y, b.z));
			dim = b.dim;
		}
		if (pos.isEmpty()) for (LibraryData.Barrel b : data.barrels) {
			if (!b.rareName.equalsIgnoreCase(name)) continue;
			pos.add(new BlockPos(b.x, b.y, b.z));
			dim = b.dim;
		}
		if (!pos.isEmpty()) LibraryHighlight.show(name, pos, dim);
	}

	private void highlightColumn(Column c) {
		List<BlockPos> pos = new ArrayList<>();
		for (LibraryData.Barrel b : c.barrels) pos.add(new BlockPos(b.x, b.y, b.z));
		LibraryHighlight.show(c.barrels.get(0).rareName, pos, c.dim);
	}

	private List<FormattedCharSequence> columnTooltip(Column c) {
		List<FormattedCharSequence> out = new ArrayList<>();
		Map<String, List<LibraryData.Barrel>> byRare = new LinkedHashMap<>();
		for (LibraryData.Barrel b : c.barrels) byRare.computeIfAbsent(b.rareName, k -> new ArrayList<>()).add(b);
		for (Map.Entry<String, List<LibraryData.Barrel>> e : byRare.entrySet()) {
			int present = 0, copies = 0, missing = 0;
			boolean scanned = false;
			List<LibraryData.Rental> rented = new ArrayList<>();
			String since = null;
			for (LibraryData.Barrel b : e.getValue()) {
				present += b.present; copies += b.copies; missing += b.missing; rented.addAll(b.rented);
				if (b.lastScanAt != null) scanned = true;
				if (b.unavailableSince != null) since = b.unavailableSince;
			}
			out.add(Component.literal(e.getKey()).withColor(Theme.TEXT).getVisualOrderText());
			if (!scanned) out.add(Component.literal("Not scanned yet").withColor(Theme.MUTED).getVisualOrderText());
			else if (present > 0) out.add(Component.literal(present + " of " + copies + " available").withColor(OK).getVisualOrderText());
			else out.add(Component.literal("Not available" + (since != null ? " for " + ago(since) : "")).withColor(Theme.BAD).getVisualOrderText());
			for (LibraryData.Rental x : rented) {
				out.add(Component.literal("Rented by " + x.person + " · " + ago(x.since) + (x.overdue ? " (overdue)" : ""))
						.withColor(x.overdue ? Theme.BAD : Theme.WARN).getVisualOrderText());
			}
			if (missing > 0) out.add(Component.literal(missing + " missing").withColor(Theme.BAD).getVisualOrderText());
			StringBuilder where = new StringBuilder();
			for (LibraryData.Barrel b : e.getValue()) where.append(where.length() == 0 ? "" : " · ").append(b.x).append(' ').append(b.y).append(' ').append(b.z);
			out.add(Component.literal(where.toString()).withColor(Theme.FAINT).getVisualOrderText());
		}
		out.add(Component.literal("Click to light up this barrel").withColor(Theme.ACCENT).getVisualOrderText());
		return out;
	}

	// ---- drawing ---------------------------------------------------------

	@Override
	protected void extractPage(GuiGraphicsExtractor g, int mouseX, int mouseY, float delta) {
		if (world == null) {
			Draw.centered(g, font, "Which library?", width / 2, contentY() + 30, Theme.TEXT);
			Draw.centered(g, font, "The mod hasn't seen which world you're on yet.", width / 2, contentY() + 44, Theme.MUTED);
			return;
		}
		// filter chips + totals
		int cx = contentX();
		for (int i = 0; i < FILTERS.length; i++) {
			String label = FILTER_LABELS[i] + " " + count(FILTERS[i]);
			boolean on = FILTERS[i].equals(filter);
			int w = font.width(label) + 12;
			boolean hover = mouseX >= cx && mouseX < cx + w && mouseY >= chipsY && mouseY < chipsY + 16;
			Draw.card(g, cx, chipsY, w, 16, on ? Theme.alpha(Theme.ACCENT, 0x33) : hover ? Theme.PANEL_ALT : Theme.PANEL, on ? Theme.ACCENT_DIM : Theme.LINE);
			Draw.text(g, font, label, cx + 6, chipsY + 4, on ? Theme.TEXT : Theme.MUTED);
			cx += w + 4;
		}
		if (data != null && contentX() + contentW() - cx > 120) {
			LibraryData.Totals t = data.totals;
			Draw.right(g, font, t.available + " in · " + t.rented + " out" + (t.overdue > 0 ? " · " + t.overdue + " overdue" : ""), contentX() + contentW(), chipsY + 4,
					t.overdue > 0 ? Theme.BAD : Theme.MUTED);
		}

		// the list
		Draw.card(g, listX, listY, listW, listH, Theme.PANEL, Theme.LINE_SOFT);
		List<LibraryData.Rare> rows = shown();
		boolean empty = data != null && rows.isEmpty();
		if (loading && data == null || failed || empty) {
			listState(g, listX, listY, listW, listH, loading && data == null, failed, empty,
					data != null && data.rares.isEmpty() ? "Nothing here yet" : "No rares match",
					data != null && data.rares.isEmpty() ? "Library staff haven't registered the barrels yet." : "Try another filter or search.");
		}
		hoverRare = null;
		int visible = Math.max(1, (listH - 4) / ROW_H);
		scroll = Math.max(0, Math.min(scroll, Math.max(0, rows.size() - visible)));
		g.enableScissor(listX + 1, listY + 1, listX + listW - 1, listY + listH - 1);
		for (int i = scroll; i < rows.size() && i < scroll + visible + 1; i++) {
			LibraryData.Rare r = rows.get(i);
			int ry = listY + 2 + (i - scroll) * ROW_H;
			boolean hover = mouseX >= listX && mouseX < listX + listW && mouseY >= ry && mouseY < ry + ROW_H && mouseY < listY + listH;
			if (hover) { Draw.round(g, listX + 2, ry, listW - 4, ROW_H - 1, Theme.PANEL_ALT); hoverRare = r.name; }
			Draw.iconSlot(g, listX + 4, ry + 2, 16, null, textureFor(r.name));
			String pill = statusLabel(r.status);
			int pw = Draw.pillWidth(font, pill);
			int textW = listW - 30 - pw - 10;
			Draw.text(g, font, Draw.trim(font, r.name, textW), listX + 26, ry + 3, Theme.TEXT);
			Draw.text(g, font, Draw.trim(font, subLine(r), textW), listX + 26, ry + 13, r.overdue > 0 || r.missing > 0 ? Theme.BAD : Theme.MUTED);
			Draw.pill(g, font, pill, listX + listW - 6 - pw, ry + 6, Theme.alpha(statusColor(r.status), 0x33), statusColor(r.status));
		}
		g.disableScissor();
		if (rows.size() > visible) {
			int barH = Math.max(12, listH * visible / rows.size());
			int barY = listY + (listH - barH) * scroll / Math.max(1, rows.size() - visible);
			Draw.rect(g, listX + listW - 3, barY, 2, barH, Theme.LINE);
		}
		if (hoverRare != null) {
			g.setTooltipForNextFrame(font, Component.literal("Click to light up its barrel"), mouseX, mouseY);
		}

		if (!showMap) return;
		// the map
		Draw.card(g, mapX, mapY, mapW, mapH, Theme.PANEL, Theme.LINE_SOFT);
		if (data == null) return;
		if (columns.isEmpty()) {
			Draw.emptyState(g, font, mapX, mapY, mapW, mapH, "No map yet", "Barrels show up here once staff register them.", Theme.MUTED);
			return;
		}
		if (floors.size() > 1) {
			int fx = mapX + 8;
			for (int i = 0; i < floors.size(); i++) {
				String label = "Floor " + (i + 1);
				int w = font.width(label) + 10;
				boolean on = i == floor;
				Draw.card(g, fx, mapY + 6, w, 14, on ? Theme.alpha(Theme.ACCENT, 0x33) : Theme.PANEL_ALT, on ? Theme.ACCENT_DIM : Theme.LINE);
				Draw.text(g, font, label, fx + 5, mapY + 9, on ? Theme.TEXT : Theme.MUTED);
				fx += w + 4;
			}
		}
		Draw.text(g, font, "N ↑", mapX + mapW - 22, mapY + 8, Theme.FAINT);
		String q = query();
		Column hover = columnAt(mouseX, mouseY);
		for (Column c : columns) {
			if (c.floor != floor) continue;
			String st = colStatus(c);
			int s = c.size - 1;
			int border = switch (st) { case "available" -> OK; case "unscanned" -> Theme.LINE; default -> Theme.BAD; };
			int fill = switch (st) {
				case "available" -> Theme.alpha(OK, 0x48);
				case "unscanned" -> Theme.PANEL_ALT;
				case "missing" -> Theme.alpha(Theme.BAD, 0x70);
				default -> Theme.alpha(Theme.BAD, 0x48);
			};
			boolean dim = false;
			if (!"all".equals(filter) || !q.isEmpty()) {
				dim = true;
				for (LibraryData.Barrel b : c.barrels) {
					for (LibraryData.Rare r : data.rares) if (r.name.equalsIgnoreCase(b.rareName) && inFilter(r) && matches(r)) dim = false;
				}
			}
			boolean lit = hoverRare != null && c.barrels.stream().anyMatch(b -> b.rareName.equalsIgnoreCase(hoverRare));
			if (dim && !lit) { fill = Theme.alpha(fill, 0x18); border = Theme.alpha(border, 0x40); }
			if (lit || c == hover) Draw.card(g, c.sx - 2, c.sy - 2, s + 4, s + 4, Theme.ACCENT, Theme.ACCENT);
			Draw.card(g, c.sx, c.sy, s, s, fill, border);
			if ("available".equals(st) && s >= 10) {
				String tex = textureFor(c.barrels.get(0).rareName);
				int is = s >= 18 ? 16 : 8;
				if (tex != null) Draw.remoteTexture(g, tex, c.sx + (s - is) / 2, c.sy + (s - is) / 2, is);
			}
			boolean overdue = c.barrels.stream().anyMatch(b -> b.rented.stream().anyMatch(x -> x.overdue));
			if (overdue) Draw.rect(g, c.sx - 1, c.sy - 1, 4, 4, Theme.BAD);
		}
		// legend
		int ly = mapY + mapH - 13, lx = mapX + 8;
		lx = legend(g, lx, ly, OK, "In");
		lx = legend(g, lx, ly, Theme.BAD, "Out");
		legend(g, lx, ly, Theme.LINE, "Not scanned");
		if (hover != null) g.setTooltipForNextFrame(columnTooltip(hover), mouseX, mouseY);
	}

	private int legend(GuiGraphicsExtractor g, int x, int y, int color, String label) {
		Draw.card(g, x, y, 7, 7, Theme.alpha(color, 0x60), color);
		Draw.text(g, font, label, x + 10, y, Theme.MUTED);
		return x + 10 + font.width(label) + 10;
	}

	@Override
	protected void extractOverlay(GuiGraphicsExtractor g, int mouseX, int mouseY, float delta) {
		if (world == null || data == null || data.barrels.isEmpty()) return;
		String last = null;
		for (LibraryData.Barrel b : data.barrels) if (b.lastScanAt != null && (last == null || b.lastScanAt.compareTo(last) > 0)) last = b.lastScanAt;
		if (last != null && showMap) Draw.right(g, font, "scanned " + ago(last) + " ago", mapX + mapW - 6, mapY + mapH - 13, Theme.FAINT);
	}

	// ---- input -----------------------------------------------------------

	@Override
	public boolean mouseClicked(MouseButtonEvent event, boolean doubleClick) {
		double mx = event.x(), my = event.y();
		if (world != null && event.button() == 0) {
			// filter chips
			if (my >= chipsY && my < chipsY + 16) {
				int cx = contentX();
				for (int i = 0; i < FILTERS.length; i++) {
					int w = font.width(FILTER_LABELS[i] + " " + count(FILTERS[i])) + 12;
					if (mx >= cx && mx < cx + w) { filter = FILTERS[i]; scroll = 0; return true; }
					cx += w + 4;
				}
			}
			// floors
			if (showMap && floors.size() > 1 && my >= mapY + 6 && my < mapY + 20) {
				int fx = mapX + 8;
				for (int i = 0; i < floors.size(); i++) {
					int w = font.width("Floor " + (i + 1)) + 10;
					if (mx >= fx && mx < fx + w) { floor = i; layoutMap(); return true; }
					fx += w + 4;
				}
			}
			// a rare in the list
			if (mx >= listX && mx < listX + listW && my >= listY + 2 && my < listY + listH) {
				List<LibraryData.Rare> rows = shown();
				int i = scroll + (int) ((my - listY - 2) / ROW_H);
				if (i >= 0 && i < rows.size()) { highlightRare(rows.get(i).name); return true; }
			}
			// a square on the map
			Column c = columnAt(mx, my);
			if (c != null) { highlightColumn(c); return true; }
		}
		return super.mouseClicked(event, doubleClick);
	}

	@Override
	public boolean mouseScrolled(double mouseX, double mouseY, double scrollX, double scrollY) {
		if (mouseX >= listX && mouseX < listX + listW && mouseY >= listY && mouseY < listY + listH) {
			scroll += scrollY > 0 ? -1 : 1;
			if (scroll < 0) scroll = 0;
			return true;
		}
		return super.mouseScrolled(mouseX, mouseY, scrollX, scrollY);
	}
}
