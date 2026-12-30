package com.snailtools.shoplogger.gui.data;

import com.google.gson.Gson;
import com.google.gson.reflect.TypeToken;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;

/**
 * Counterpart to ShopUploader — no auth (all of these are the same public
 * unauthenticated endpoints the website itself calls), used to power the
 * in-game screens. Same HttpClient/Gson pattern as ShopUploader; the only
 * thing it sends is postJson (a library barrel you closed, LibraryReports).
 */
public final class WebDataClient {

	private static final String API_BASE = "https://snailcraft-trading-post.snailcraft-trading-post.workers.dev";
	private static final String SITE_BASE = "https://sctp.nl";

	private static final HttpClient CLIENT = HttpClient.newBuilder()
			.connectTimeout(Duration.ofSeconds(10))
			.build();
	private static final Gson GSON = new Gson();

	private WebDataClient() {}

	// Every screen that shows listings asks for them, so one download is kept
	// for LISTINGS_KEEP_MS (and while it's underway, everyone waits on that
	// one) instead of fetching all of them again each time. ?lite=1 leaves out
	// fields the mod never reads; the ETag means an unchanged list isn't sent again.
	private static final long LISTINGS_KEEP_MS = 60_000;
	private static CompletableFuture<List<Listing>> listings;
	private static long listingsAt;
	private static String listingsEtag;
	private static List<Listing> listingsLast;

	/**
	 * Every current listing, minus marketplace posts (the marketplace was
	 * removed; rares in an upcoming auction stay). Also refreshes
	 * AveragePrices, which listing rows show instead of each shop's own price.
	 * Each caller gets its own list.
	 */
	public static synchronized CompletableFuture<List<Listing>> fetchListings() {
		long now = System.currentTimeMillis();
		boolean usable = listings != null && !listings.isCompletedExceptionally()
				&& (!listings.isDone() || now - listingsAt < LISTINGS_KEEP_MS);
		if (!usable) {
			listingsAt = now;
			listings = downloadListings();
		}
		return listings.thenApply(java.util.ArrayList::new);
	}

	private static CompletableFuture<List<Listing>> downloadListings() {
		HttpRequest.Builder request = HttpRequest.newBuilder()
				.uri(URI.create(API_BASE + "/listings?lite=1"))
				.header("Accept-Encoding", "gzip")
				.GET()
				.timeout(Duration.ofSeconds(20));
		final List<Listing> last = listingsLast;
		if (listingsEtag != null && last != null) request.header("If-None-Match", listingsEtag);
		return CLIENT.sendAsync(request.build(), HttpResponse.BodyHandlers.ofByteArray())
				.thenApply(response -> {
					if (response.statusCode() == 304 && last != null) return last;
					if (response.statusCode() != 200) throw new RuntimeException("HTTP " + response.statusCode() + " for /listings");
					List<Listing> all = GSON.fromJson(bodyText(response), new TypeToken<List<Listing>>() {}.getType());
					List<Listing> out = new java.util.ArrayList<>(all.size());
					for (Listing l : all) if (!l.marketplace || "auction".equals(l.marketplaceType)) out.add(l);
					AveragePrices.update(out);
					synchronized (WebDataClient.class) {
						listingsEtag = response.headers().firstValue("ETag").orElse(null);
						listingsLast = out;
					}
					return out;
				});
	}

	/** The response as text, unpacking it when the server sent it gzipped. */
	private static String bodyText(HttpResponse<byte[]> response) {
		byte[] body = response.body();
		if (response.headers().firstValue("Content-Encoding").map(e -> e.equalsIgnoreCase("gzip")).orElse(false)) {
			try (java.util.zip.GZIPInputStream in = new java.util.zip.GZIPInputStream(new java.io.ByteArrayInputStream(body))) {
				body = in.readAllBytes();
			} catch (java.io.IOException e) {
				throw new java.io.UncheckedIOException(e);
			}
		}
		return new String(body, StandardCharsets.UTF_8);
	}

	/**
	 * The join ping (counts this player as a mod user, which the old watchlist
	 * join check used to do) plus the popup an admin may have set for mod users.
	 */
	public static CompletableFuture<ModPopup> fetchModJoin(String mcUsername) {
		String url = API_BASE + "/mod/join?mcUsername=" + URLEncoder.encode(mcUsername, StandardCharsets.UTF_8);
		return getJson(url, ModPopup.class);
	}

	public static CompletableFuture<List<HistoryPoint>> fetchItemHistory(String itemKey) {
		String url = API_BASE + "/items/history?itemKey=" + URLEncoder.encode(itemKey, StandardCharsets.UTF_8);
		return getJson(url, new TypeToken<List<HistoryPoint>>() {}.getType());
	}

	public static CompletableFuture<List<VanillaItem>> fetchVanillaCatalog() {
		return getJson(SITE_BASE + "/data/vanilla-items.json", new TypeToken<List<VanillaItem>>() {}.getType());
	}

	public static CompletableFuture<List<RareItem>> fetchRareCatalog() {
		return getJson(SITE_BASE + "/data/rare-items.json", new TypeToken<List<RareItem>>() {}.getType());
	}

	/** Rare id -> the Minecraft item it's usually listed as in shops ("minecraft:elytra"), for searching rares by base item. */
	public static CompletableFuture<java.util.Map<String, String>> fetchRareBaseItems() {
		return getJson(API_BASE + "/rares/base-items", new TypeToken<java.util.Map<String, String>>() {}.getType());
	}

	public static CompletableFuture<List<SharedShop>> fetchSharedShops() {
		return getJson(API_BASE + "/shared-shops", new TypeToken<List<SharedShop>>() {}.getType());
	}

	public static CompletableFuture<RareRentals> fetchRareRentals() {
		return getJson(API_BASE + "/rare-items", RareRentals.class);
	}

	/** RentARare (world "firefly") or the Tool Library ("honeybee"). */
	public static CompletableFuture<LibraryData> fetchLibrary(String world) {
		return getJson(API_BASE + "/library?world=" + URLEncoder.encode(world, StandardCharsets.UTF_8), LibraryData.class);
	}

	public static CompletableFuture<List<MarketplaceListing>> fetchMarketplaceListings() {
		return getJson(API_BASE + "/marketplace/listings", new TypeToken<List<MarketplaceListing>>() {}.getType());
	}

	/** Also marks the returned notifications as delivered server-side — call at most once per join. */
	public static CompletableFuture<List<MarketplaceNotification>> fetchMarketplaceNotifications(String mcUsername) {
		String url = API_BASE + "/marketplace/notifications/for-mc?mcUsername=" + URLEncoder.encode(mcUsername, StandardCharsets.UTF_8);
		return getJson(url, new TypeToken<List<MarketplaceNotification>>() {}.getType());
	}

	public static CompletableFuture<UpdateNotice> fetchUpdateNotice() {
		return getJson(API_BASE + "/update-notice", UpdateNotice.class);
	}

	/** POSTs a JSON body to the API (no auth: public endpoints only, e.g. /library/report). Completes with the HTTP status. */
	public static CompletableFuture<Integer> postJson(String path, String json) {
		HttpRequest request = HttpRequest.newBuilder()
				.uri(URI.create(API_BASE + path))
				.header("Content-Type", "application/json")
				.POST(HttpRequest.BodyPublishers.ofString(json))
				.timeout(Duration.ofSeconds(15))
				.build();
		return CLIENT.sendAsync(request, HttpResponse.BodyHandlers.discarding()).thenApply(HttpResponse::statusCode);
	}

	/** Downloads raw bytes — used for item/avatar textures (not JSON). */
	public static CompletableFuture<byte[]> fetchBytes(String url) {
		HttpRequest request = HttpRequest.newBuilder()
				.uri(URI.create(url))
				.GET()
				.timeout(Duration.ofSeconds(15))
				.build();
		return CLIENT.sendAsync(request, HttpResponse.BodyHandlers.ofByteArray())
				.thenApply(response -> {
					if (response.statusCode() != 200) throw new RuntimeException("HTTP " + response.statusCode() + " for " + url);
					return response.body();
				});
	}

	private static <T> CompletableFuture<T> getJson(String url, java.lang.reflect.Type type) {
		HttpRequest request = HttpRequest.newBuilder()
				.uri(URI.create(url))
				.header("Accept-Encoding", "gzip")
				.GET()
				.timeout(Duration.ofSeconds(15))
				.build();
		return CLIENT.sendAsync(request, HttpResponse.BodyHandlers.ofByteArray())
				.thenApply(response -> {
					if (response.statusCode() != 200) throw new RuntimeException("HTTP " + response.statusCode() + " for " + url);
					return (T) GSON.fromJson(bodyText(response), type);
				});
	}
}
