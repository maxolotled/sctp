import { makeHunt } from "./hunt.js";

// Snailcraft Trading Post API — backed by Cloudflare D1. Both writes AND
// public reads go through this Worker (reads are edge-cached for
// CACHE_TTL_SECONDS so most requests never touch D1 at all).
//
// Public (Authorization: Bearer <API_KEY>):
//   POST /listings                -> upserts into the listings table. Rejected (426) if the
//     uploading mod's modVersion is below MIN_UPLOAD_VERSION — see handleUploadListings.
//   POST /reports                 -> appends to reports
//   POST /suggestions             body: {title, details, submitterName?} -> appends to suggestions
//   POST /bug-reports             body: {title, details, area: "website"|"mod", world?, pageUrl?, submitterName?} -> appends to bugReports
//   POST /player-reports          body: {reportedUsername, world, reason, details, reporterName?} -> appends to playerReports
//   POST /shared-shop-requests    -> appends to sharedShopRequests
//
// Public, unauthenticated, cached (CACHE_TTL_SECONDS at the edge):
//   GET /listings          -> full listings array
//     ?mapart=1 also appends one pseudo-listing per mapart gallery piece (mapartGallery: true,
//     currency "display") — used only by the website's listings table. Filled-map shop
//     scans are ignored on upload (maps live in the mapart gallery instead).
//   GET /shared-shops      -> approved shared-shop entries
//   GET /rare-items        -> {firefly: [...], honeybee: [...]} (a world with registered library barrels: the rares on them)
//   GET /library?world=    -> Rent-a-Rare / Tool Library: barrels, rares, who has what (see "rare library" below)
//   GET /faq               -> faq entries
//   GET /world-tiles/v1/<level>/<x>_<z>.webp -> Firefly world map tile (from R2, see handleWorldTile)
//   GET /update-notice     -> {enabled, minVersion, message} — the mod checks this on
//     join and prints `message` to chat if its own version is below minVersion (see
//     UpdateNoticeCheck in the mod and the "updateNotice" permission bucket below).
//   GET /roadmap           -> {fields, lists, cards} — server-side proxy of the public
//     Trello roadmap board + its Amazing Fields Power-Up data, see roadmap/index.html.
//
// Note: there's deliberately no server-rendered share/embed page — the site's Share
// buttons (index.html, marketplace/index.html, 404.html) link straight back to a real
// sctp.nl page (?listing=<id>, #listing=/#job=, /items/<slug>, /s/<world>/<seller>)
// instead of a page hosted on this Worker's own domain. That gives up a real Discord/
// etc. embed (static GitHub Pages can't generate per-listing og:tags), traded
// deliberately for every shared link being a real, same-site page.
//
// Admin auth (see requireAdminAuth): Authorization: Bearer <session token
// from POST /admin/login>, limited to whichever permission bucket each route
// requires unless the logged-in admin is a head admin. The old shared
// ADMIN_KEY secret is no longer accepted anywhere — real accounts replaced
// it entirely once the first head admin existed (env.ADMIN_KEY itself is
// unused by this file now; the Cloudflare secret can be deleted).
//
//   POST /admin/login                        body: {username, password} -> {token, isHeadAdmin, permissions, expiresAt}
//
// Head-admin-only (or master key) — managing other admin accounts:
//   POST /admin/admins/create                body: {username, password, permissions: [...], isHeadAdmin?} -- isHeadAdmin true mints another head admin (also how the very first one gets created, via the master key)
//   GET  /admin/admins                       ?username=<exact> looks up one account; omitted -> every account (see handleAdminListAdmins)
//   POST /admin/admins/update-permissions    body: {id, permissions: [...]}
//   POST /admin/admins/delete                body: {id}
//   POST /admin/run-snapshot                 -> forces an item-history snapshot + full listings.json dump to R2 now (see the daily cron below)
//   GET  /admin/snapshots                    -> {dates: [...]}, every date with a stored R2 dump
//   GET  /admin/snapshots?date=YYYY-MM-DD    -> that day's full listings.json (see snapshotListingsToR2)
//
// Any logged-in admin (own account only, unless caller is head admin):
//   POST /admin/admins/change-password       body: {id?, oldPassword?, newPassword} -- id omitted = self; oldPassword required unless a head admin is resetting someone else's
//
// Any logged-in account, self-service (see account/index.html):
//   GET  /account/me                         -> {username, isHeadAdmin, mcUsername, mcVerified, contactDiscord, contactTimezone}
//   POST /account/contact-info               body: {contactDiscord?, contactTimezone?} -- free text, shown to the other party once a trade is confirmed (see contactInfoText)
//
// Self-service registration (see register/index.html and /verify at the repo root):
//   POST /account/register/direct            body: {mcUsername, password} -> {token, ...} (logs them in immediately)
//     Currently what the website actually uses — takes the typed username on trust
//     (mcVerified: 0), no real login check. See handleDirectRegistration.
//   POST /account/register/start             body: {mcUsername} -> {code, joinAddress, expiresAt}
//   GET  /account/register/status?code=      (public, polled by the website) -> {verified, mcUsername}
//   POST /account/register/complete          body: {code, password} -> {token, ...} (logs them in immediately)
//   POST /account/register/verify-callback   (VERIFY_SERVER_SECRET only, called by java_server.py) body: {code, mcUsername, mcUuid?}
//   GET  /account/register/find-pending      (VERIFY_SERVER_SECRET only, called by bedrock_bridge.py) ?mcUsername= -> {code}
//     The 5 routes above implement the real join-a-server verification flow — not
//     currently wired up to the frontend (see /account/register/direct), but left
//     intact so it's a frontend swap, not a rebuild, to turn verification back on.
//
// Mapart catalog (see 0017_mapart.sql). Scanned item-frame maparts come from the
// temporary mapart-scanner mod; owners (verified accounts that have claimed a piece)
// and head admins manage them.
//   GET  /mapart                             (public, cached) -> every mapart
//   GET  /mapart/by-slug?slug=               (public, resolves old slugs too) -> one mapart
//   GET  /mapart/image?id=                   (public) -> the stitched PNG from R2
//   POST /mapart/upload                      (API_KEY) body: {world, maps:[{leadMapId, rawName, width, height, partMapIds, png(base64)}]}
//   GET  /mapart/mine                        (verified account) -> its claimed maparts
//   POST /mapart/claim | /mapart/abandon     (verified account) body: {id}
//   POST /mapart/update                      (owner, head admin, or "manageMapart") body: {id, title?, artist?, whereToBuy?, notForSale?, category?, keywords? (array or comma string, max 5), mapType? ("flat"|"staircased"|""), world?} — "manageMapart" holders may only touch artist/world/category
//   POST /mapart/report                      (API_KEY, like POST /reports) body: {id, reason: "wrong_artist"|"wrong_world"|"wrong_category"|"inappropriate_image", details?} -> lands in the `reports` queue as listingKey "mapart:<id>", handled by "manageMapart"
//   POST /mapart/like                        (any account) body: {id, like: true|false} -> {likes}; every public mapart response carries `likes`
//   GET  /mapart/my-likes                    (any account) -> {ids: [...]} the pieces you liked
//   GET  /collection/mine, POST /collection/set {kind: "rare"|"mapart", world, ids[], owned, list?: "wish"}, POST /collection/privacy {private}   (any account) — personal collections, per world
//   GET  /collection/public?username=        (public) -> {username, private, items?, wishes?}
//   POST /mod/login {username}           (public)       — in-game Rare-dle sign-in by Minecraft name; returns a session that only works on /raredle/*
//   GET  /raredle/state, POST /raredle/guess {itemId}, POST /raredle/practice/new + mode=practice on state/guess (any account), GET /raredle/leaderboard (public) — the daily Rare-dle game; the answer never leaves the Worker until a game is finished. POST /raredle/reset exists but is QA-only (RAREDLE_ALLOW_RESET is false live).
//   GET  /profile?username=                  (public, cached 2m) -> mapart (as artist/commissioner/owner), commission info, collection summary, marketplace history, jobRating (thumbs up/down summed across every job they've posted)
//   POST /account/commission                 (verified account) body: {open, info?, discord?} — shown on the profile's Mapart tab
//   GET  /mapart/of-the-day                  (public) one random piece per UTC day; POST /admin/mapart/otd/reroll ("manageMapart") body: {id?} picks another
//   POST /mapart/search-image                (public) body: {hash} 64-hex difference hash from mapart-search.js -> closest pieces; POST /admin/mapart/build-index ("manageMapart") indexes not-yet-hashed pieces in small batches
//   GET  /stats/mine now also returns hints: {restock[], reprice[], undercut[]}
//   POST /mapart/submit                      (verified account) body: {title, world, width, height, png(base64, exactly width*128 x height*128), artist?, category?, keywords?, mapType?, whereToBuy?, notForSale?}
//   POST /mapart/delete-own                  (verified account) body: {id} — only pieces the account uploaded itself
//   POST /mapart/takedown | /mapart/takedown/cancel   (verified owner) body: {id, reason?} — asks a head admin to delete the piece for good and block re-uploads
//   GET  /admin/mapart/takedowns, POST /admin/mapart/takedowns/resolve {id, action: approve|deny}   (head admin only)
//   POST /admin/mapart/split {id, ownedIndexes?, dryRun?} ("manageMapart") splits a wrongly-merged piece into its 1x1 maps — see handleAdminSplitMapart
//   GET  /store/listings                     (verified account) -> {seller, manual[], scanned[] (read-only), scannedTotal, manualCap}
//   POST /store/listings/add | /update | /delete   (verified account; manual listings of its own MC username only, max 100)
//   POST /admin/mapart/delete {id}           (head admin or "manageMapart"; also the "approve" of an inappropriate_image report)
//   GET  /admin/mapart, POST /admin/mapart/assign {id, username}   (head admin only)
//   POST /admin/mapart/rederive  (head admin only) re-runs artist/title detection on unclaimed, unedited pieces
// Verification links — single-use, expiring, head-admin generated:
//   POST /admin/verification-links/create {mcUsername, days?}, GET /admin/verification-links, POST /admin/verification-links/revoke {token}   (head admin only)
//   GET  /verify-link/info?token=            (public) -> {mcUsername, expiresAt}
//   POST /verify-link/redeem                 (public) body: {token, mode: "register"|"link", username?, password} -> session
// Password reset links — same single-use/expiring/head-admin-generated shape as
// verification links above, but for an existing account's password (no email
// sending here — the admin sends the link to the player some other way):
//   POST /admin/password-reset-links/create {username, days?}, GET /admin/password-reset-links, POST /admin/password-reset-links/revoke {token}   (head admin only)
//   GET  /password-reset-link/info?token=    (public) -> {username, expiresAt}
//   POST /password-reset-link/redeem         (public) body: {token, newPassword} -> session
//
// Forms — a small custom form builder, entirely separate from every other
// content type here. See ADMIN-ONLY below for the "manageForms" bucket
// (create/edit/list/delete forms + view responses); these are the PUBLIC
// routes anyone filling out a form actually hits:
//   GET  /forms/get?slug=<slug>              -> {id, title, description, questions, requireLogin,
//     responsePolicy, status, closesAt, responseLimit, responsesSoFar, confirmationMessage} for an
//     OPEN form; a draft/closed form 404s here unless the caller has "manageForms" (lets the
//     admin preview before publishing) — see handleGetPublicForm.
//   GET  /forms/my-response?slug=<slug>&token=<respondentToken>   -> {exists, answers?, submittedAt?,
//     updatedAt?} for the caller's own prior response, if any — token is only used when logged
//     out (Authorization header takes priority when present). Lets the public page pre-fill an
//     editable form, or show a locked form's own answers read-only.
//   POST /forms/submit    body: {slug, answers: {questionId: value}, respondentToken?} -> {ok,
//     confirmationMessage, updated} — updated is true when this overwrote an existing response
//     (see responsePolicy "oncePerRespondentEditable" in recordFormResponse).
//
// Permission bucket "reports":
//   GET  /admin/reports
//   POST /admin/reports/resolve              body: {id, action: "approve"|"deny"|"edit", field?, value?}
//   POST /admin/listings/remove              body: {rowKey} -> instant delete, no report record (website's Remove button)
//   POST /admin/listings/ban                 body: {rowKey, reason?} -> ban this item from this seller for good (both worlds) + delete it; reports can do the same via action "ban"
//   GET  /admin/listings/bans, POST /admin/listings/unban {id}   ("reports") — see bannedListings (migration 0045)
// Permission bucket "sharedShopRequests":
//   GET  /admin/shared-shop-requests
//   POST /admin/shared-shop-requests/resolve body: {id, action: "approve"|"deny"}
// Permission bucket "faq":
//   GET  /admin/faq
//   POST /admin/faq/add                      body: {question, answer}
//   POST /admin/faq/update                   body: {id, question, answer}
//   POST /admin/faq/delete                   body: {id}
// Permission bucket "manualListings":
//   POST /admin/listings/manual-add          body: {seller, world, entries: [{itemName, price, currency, position, priceLabel?}]}
//   GET  /admin/listings/manual              -> lists manually-added listings (lastSeen "M001" etc instead of a timestamp)
//   POST /admin/listings/manual-delete       body: {id}  -> id is the "M001"-style identifier
//   POST /admin/listings/delete-shop         body: {seller, world?} -> deletes every listing for a seller (world omitted = both)
// Permission bucket "blockedSellers":
//   GET  /admin/blocked-sellers
//   POST /admin/blocked-sellers/add          body: {username, reason?} -> blocks a seller; strips their existing listings immediately
//   POST /admin/blocked-sellers/remove       body: {username}
// Permission bucket "updateNotice":
//   GET  /admin/update-notice                -> current config {enabled, minVersion, message, updatedAt, updatedBy}
//   POST /admin/update-notice/set            body: {enabled, minVersion, message}
// Permission bucket "siteNotice":
//   GET  /admin/site-notice, POST /admin/site-notice/set {enabled, level, message, linkUrl?, linkLabel?} — the homepage banner (public: GET /site-notice)
//   GET  /admin/mod-popup, POST /admin/mod-popup/set {enabled, heading, message, buttonLabel?, url?} — the 3.1+ mod's join popup (public: GET /mod/join)
// Permission bucket "maintenance":
//   GET  /admin/maintenance, POST /admin/maintenance/set {enabled, reason?} — maintenance mode: the website shows
//        only an "under maintenance" screen, except to accounts with any admin permission (public: GET /maintenance).
//        The API itself (and so the mod) keeps working.
// Permission bucket "suggestions":
//   GET  /admin/suggestions
//   POST /admin/suggestions/delete           body: {id}
// Permission bucket "bugReports":
//   GET  /admin/bug-reports
//   POST /admin/bug-reports/delete           body: {id}
// Permission bucket "playerReports":
//   GET  /admin/player-reports
//   POST /admin/player-reports/resolve       body: {id, action: "ban"|"remove"|"none"} -> ban blocks the seller
//     (both worlds, permanent until unblocked); remove wipes just their listings in the
//     reported world (not banned, can sell again); none dismisses with no side effect.
// Permission bucket "manageForms" (see "Forms" above for the public routes):
//   POST /admin/forms/create   body: {slug, title, description?, questions, requireLogin, responsePolicy,
//     status?, closesAt?, responseLimit?, confirmationMessage?} -> full form (slug must be unique,
//     [a-z0-9-]+, 2-64 chars)
//   GET  /admin/forms                        -> every form, metadata + responseCount only (no questions/responses)
//   GET  /admin/forms/get?id=<id>            -> one form's full definition, for editing
//   POST /admin/forms/update   body: {id, ...same fields as create}
//   POST /admin/forms/set-status              body: {id, status: "draft"|"open"|"closed"}
//   POST /admin/forms/delete                  body: {id} -> also deletes every response
//   GET  /admin/forms/responses?id=<id>&format=json|csv (default json)  -> every response, raw
//   POST /admin/forms/responses/delete        body: {id} -> delete one response (moderation)
//   GET  /admin/forms/summary?id=<id>         -> per-question aggregates for the Summary tab
//     (option counts for choice/rating types, min/avg/max for number, a raw value list for text/date)
//
// GET /items/history?itemKey=<key> (public, cached 1hr) -> daily price/stock/seller
//   history for one item. itemKey is "v:<baseItem>|<exact display name>" (lowercased)
//   for vanilla items. Populated by a daily cron trigger (see wrangler.toml), not
//   by any upload — see computeDailySnapshots() below.
// GET /stats/item?itemKey=<key> (public, cached 1hr) -> all-time totals (estimated units
//   sold, distinct sellers ever) per world, the latest day's snapshot, a daily sold-units
//   trend (soldTrend, per world) and a combined daily average (avgSoldPerDay).
// GET /stats/world?world=Firefly|Honeybee (public, cached 1hr) -> world-wide daily trend
//   (listings/stock/distinct items/sellers) + every item ever sold here, sorted by units
//   sold (estimated) — not just a top-N, so the /stats page can search the full list.
// GET /stats/mine (any logged-in account with a verified linked MC username) -> that
//   seller's own shop stats: active listings, best sellers, sales trend, all estimated
//   from listing-snapshot deltas — see computeSellerItemStats' doc comment for why.
//
// Marketplace — every site account (admin or plain marketplace user) is a
// row in `admins`; "admin" just means isHeadAdmin or a non-empty permissions
// array. POST /admin/login is the one shared login for everyone.
//   POST /admin/admins/set-mc (head-admin only)   body: {id, mcUsername, mcVerified} -> manually link + verify an account's MC username
//   GET  /marketplace/listings (public, cached)   -> active selling/lookingFor posts with bid summaries
//     + bidHistory (amount/currency/message/status/createdAt, never bidderAccountId — full
//     bidder identity is only ever visible to the listing's own owner, via /marketplace/mine)
//   POST /marketplace/listings/create             body: {type: "selling"|"lookingFor", itemName, baseItem?, world: "Firefly"|"Honeybee"|"Cross-world", quantity, notes?, askingPrice?, askingCurrency?, startingBid?, startingBidCurrency?, budget?, budgetCurrency?}
//     -> currency fields must be one of MARKETPLACE_CURRENCIES ("diamond"|"diamondblock"|"diamondstack" — dia/db/stx in the UI)
//   POST /marketplace/listings/cancel             body: {id} -> owner only
//   POST /marketplace/listings/renew              body: {id} -> owner only; active or expired -> active, expiresAt = now + 14 days
//   POST /marketplace/bids/place                  body: {listingId, amount, currency, message?} -> currency must be one of MARKETPLACE_CURRENCIES
//     works on both "selling" (a buyer's bid) and "lookingFor" (a seller offering to sell at that price) listings
//   POST /marketplace/bids/withdraw                body: {bidId} -> bidder only
//   POST /marketplace/bids/accept                 body: {bidId} -> listing owner only, rejects every other pending bid
//   POST /marketplace/bids/reject                 body: {bidId} -> listing owner only
//   GET  /marketplace/mine                        -> caller's own listings + bids placed + bids received
//   GET  /marketplace/notifications                -> caller's own notifications
//   POST /marketplace/notifications/mark-read      body: {ids: [...]} or {} for "mark all"
//   GET  /marketplace/notifications/for-mc?mcUsername=<name> (public, no session — the MOD calls this on join)
//     -> undelivered notifications for a VERIFIED account only, marks them delivered
//     also the basis for unique-mod-user tracking (see recordModUserPing/modUserPings) —
//     every mod install hits this on every join, account or no account, so it doubles
//     as a live per-player ping without needing any mod update.
//   GET  /admin/mod-user-stats                     (head admin only) -> {total, activeLast7d, activeLast30d, trackingSince}
//   GET  /admin/marketplace/listings?username=<exact> (empty/missing -> []), POST /admin/marketplace/listings/remove (permission "marketplaceListings")
//
// Jobs/tasks marketplace — deliberately simpler than the item listings above
// (see 0015_marketplace_jobs.sql): no bidding, "I'm interested" is a single
// action that reveals contact info to both sides immediately.
//   GET  /marketplace/jobs (public, cached)        -> active hiring/forHire posts
//   POST /marketplace/jobs/create                  body: {type: "hiring"|"forHire", title, description?, world, rewardAmount?, rewardCurrency?, deadline?}
//   POST /marketplace/jobs/interest                body: {jobId, message?} -> records interest, returns {contactInfo} for the poster, notifies the poster with the responder's contact info
//   POST /marketplace/jobs/close                   body: {id, status: "fulfilled"|"cancelled"} -> poster only
//   POST /marketplace/jobs/review                  body: {jobId, vote: 1|-1|0, comment?} -> thumbs up/down (+ optional text, max 500) on someone else's job post, 0 removes your review; GET /marketplace/jobs returns each job's {thumbsUp, thumbsDown}, GET /marketplace/mine returns your own as {myJobReviews: {jobId: vote}, myJobReviewComments: {jobId: comment}}
//   GET  /marketplace/jobs/reviews?jobId=          -> public list of {reviewer, vote, comment, createdAt}, newest first
//   POST /marketplace/jobs/renew                   body: {id} -> poster only; active or expired -> active, expiresAt = now + 14 days
//   GET  /marketplace/mine also returns {jobs, myJobInterests, jobInterestsReceived} (the last one includes contactInfo directly — see handleGetMyMarketplace)
// Active selling/lookingFor listings are also merged straight into GET
// /listings (see handleGetListings) — tagged marketplace/marketplaceType/
// marketplaceListingId — so they show up in the site's normal listings
// table/search/item pages and the mod's /search + watchlist check for free.
// Listings auto-expire 14 days after creation (expireOldMarketplaceListings,
// piggybacking the daily cron) if never fulfilled/cancelled.

const BANNED_ITEMS = ["minecraft:diamond", "minecraft:diamond_block", "diamond", "diamondblock"];

// "wrong_world" is a pre-existing site bug fix bundled in here: index.html's
// report modal has always sent this value for its "Wrong World" radio option,
// but it was missing from this set — that reason 400'd on submit.
const REPORT_REASONS = new Set(["scam", "wrong_info", "wrong_world", "shop_gone", "inappropriate", "other"]);
const BUG_REPORT_AREAS = new Set(["website", "mod"]);
const PLAYER_REPORT_REASONS = new Set(["scamming", "inappropriate_content", "spam", "other"]);
const EDITABLE_LISTING_FIELDS = new Set([
	"itemName", "baseItem", "price", "priceLabel", "stackSize",
	"amount", "stacksInStock", "currency", "seller", "world", "position", "bundled",
]);

// ---- forms (see the "Forms" doc-comment block above) ----
const FORM_QUESTION_TYPES = new Set(["short_text", "paragraph", "multiple_choice", "checkboxes", "dropdown", "number", "date", "rating", "yes_no"]);
const FORM_CHOICE_TYPES = new Set(["multiple_choice", "checkboxes", "dropdown"]); // these carry an `options` array
const FORM_STATUSES = new Set(["draft", "open", "closed"]);
const FORM_RESPONSE_POLICIES = new Set(["unlimited", "oncePerRespondentEditable", "oncePerRespondentLocked"]);
const FORM_SLUG_RE = /^[a-z0-9-]{2,64}$/;
const FORM_MAX_QUESTIONS = 50;
const FORM_RATING_MAX_SPAN = 10; // e.g. 1-10 at most — keeps the summary chart sane

const CACHE_TTL_SECONDS = 120;
// Item history only changes once a day (see the scheduled handler at the
// bottom of this file), so there's no point re-querying D1 every 30s for it.
const HISTORY_CACHE_TTL_SECONDS = 3600;

// Same convention as index.html/404.html/list/index.html's price sort/filter
// logic and the mod's Listing.java — real player-market rates: 64 iron = 1
// diamond, 18 gold = 1 diamond, 1 netherite ingot = 18 diamonds. Block
// variants use the standard 9-per-block crafting ratio. Currencies outside
// this map (emerald, coal, ...) default to 1:1, same as everywhere else.
const CURRENCY_VALUE = {
	diamond: 1, diamondblock: 9, diamondstack: 576, // diamondstack = 64 diamond blocks — marketplace-only currency, see MARKETPLACE_CURRENCIES
	iron: 1 / 64, ironingot: 1 / 64, ironblock: 9 / 64,
	gold: 1 / 18, goldingot: 1 / 18, goldblock: 9 / 18,
	netherite: 18, netheriteingot: 18, netheriteblock: 162,
};

// Marketplace price/bid fields are a fixed 3-option dropdown (dia/db/stx in
// the UI) rather than free text — unlike real shop-sign currencies (which
// come from whatever a player actually wrote on a sign), a marketplace post
// is hand-entered so there's no reason to allow arbitrary strings here.
const MARKETPLACE_CURRENCIES = new Set(["diamond", "diamondblock", "diamondstack"]);
const MARKETPLACE_WORLDS = new Set(["Firefly", "Honeybee", "Cross-world"]);
function priceInDiamonds(r) {
	const mult = CURRENCY_VALUE[String(r.currency || "").toLowerCase()];
	return r.price * (mult || 1);
}

function alphaOnly(s) {
	return String(s || "").toLowerCase().replace(/[^a-z]/g, "");
}

function isBannedItem(baseItem, itemName) {
	const b = String(baseItem || "").toLowerCase().replace(/[^a-z:_]/g, "");
	const n = String(itemName || "").toLowerCase().replace(/[^a-z]/g, "");
	return BANNED_ITEMS.includes(b) || BANNED_ITEMS.includes(n);
}

// Mod versions before the English-names fix uploaded vanilla item names in
// the player's game language: a German client sent "Truhe" instead of
// "Chest", a British one "Grey Wool" instead of "Gray Wool". That split
// listings and broke catalog, search and watchlist matches. Look every
// incoming name up in itemNameTranslations (all Minecraft languages, see
// migration 0040 / scripts/build-item-name-translations.js) and store the US
// English name. Custom names (rares) are never in the table, so they pass
// through untouched. One batched query per 50 distinct names.
const ENCHANTMENT_GROUP = "*enchantment";
const ENCHANT_PART = /^(.*?)( (?:[IVX]+|\d+))?$/; // "Schärfe V" -> "Schärfe", " V"

async function englishItemNames(env, rows) {
	const itemId = (r) => String(r.baseItem || "").toLowerCase().replace(/^minecraft:/, "");
	const isBook = (r) => itemId(r) === "enchanted_book";

	const names = new Set();
	for (const r of rows) {
		const name = String(r.itemName || "");
		if (isBook(r)) for (const part of name.split(", ")) names.add(ENCHANT_PART.exec(part)[1]);
		else names.add(name);
	}
	names.delete("");

	const english = new Map(); // foreign name + "\u0000" + group -> English name
	for (const chunk of chunkArray([...names], MAX_QUERY_PARAMS_PER_CHUNK)) {
		const { results } = await env.DB.prepare(
			`SELECT foreignName, baseItem, englishName FROM itemNameTranslations WHERE foreignName IN (${chunk.map(() => "?").join(",")})`
		).bind(...chunk).all();
		for (const t of results) english.set(t.foreignName + "\u0000" + t.baseItem, t.englishName);
	}
	if (english.size === 0) return rows;

	return rows.map((r) => {
		const name = String(r.itemName || "");
		if (isBook(r)) {
			// "Schärfe V, Haltbarkeit III" -> "Sharpness V, Unbreaking III"
			let changed = false;
			const parts = name.split(", ").map((part) => {
				const m = ENCHANT_PART.exec(part);
				const en = english.get(m[1] + "\u0000" + ENCHANTMENT_GROUP);
				if (!en) return part;
				changed = true;
				return en + (m[2] || "");
			});
			return changed ? { ...r, itemName: parts.join(", ") } : r;
		}
		const en = english.get(name + "\u0000" + itemId(r));
		return en ? { ...r, itemName: en } : r;
	});
}

function rowKey(r) {
	// World is part of the key because the same seller can run independent
	// shops on both Firefly and Honeybee. bulk/bundled are part of it too so
	// a seller selling both a normal-priced stack AND a bulk/bundled batch of
	// the same item ends up as two distinct rows instead of one overwriting
	// the other — see migrate-rowkeys-bulk-bundled.sql for the one-time
	// migration this required when the key changed shape.
	return `${r.world}|${r.seller}|${r.baseItem}|${r.itemName}|${r.bulk ? 1 : 0}|${r.bundled ? 1 : 0}`.toLowerCase();
}

// Currency string (from a shop sign's line 3) -> the item id it actually
// pays with — mirrors ShopEntryFactory's CURRENCY_ITEM_IDS in the mod.
// Defense-in-depth here for older mod versions that upload without the
// client-side filter yet: a shop's own payment item should never also show
// up as something it's selling (e.g. an "ironingot" shop that also happens
// to stock loose iron ingots shouldn't list "1 Iron Ingot for 1 Iron Ingot").
const CURRENCY_ITEM_IDS = {
	diamond: "minecraft:diamond",
	diamondblock: "minecraft:diamond_block",
	iron: "minecraft:iron_ingot",
	ironingot: "minecraft:iron_ingot",
	ironblock: "minecraft:iron_block",
	gold: "minecraft:gold_ingot",
	goldingot: "minecraft:gold_ingot",
	goldblock: "minecraft:gold_block",
	emerald: "minecraft:emerald",
	emeraldblock: "minecraft:emerald_block",
	netherite: "minecraft:netherite_ingot",
	netheriteingot: "minecraft:netherite_ingot",
	netheriteblock: "minecraft:netherite_block",
	coal: "minecraft:coal",
};
function isPaymentItem(baseItem, currency) {
	const mapped = CURRENCY_ITEM_IDS[String(currency || "").toLowerCase()];
	return !!mapped && mapped === String(baseItem || "").toLowerCase();
}

function rowTimestamp(r) {
	const t = Date.parse(r.lastSeen);
	return isNaN(t) ? (r._uploadedAt || 0) : t;
}

// Sellers kept out of every price statistic (daily snapshots and price history,
// seller stats, confirmed sales, shop hints, estimates, Secret Santa values and
// where-to-buy). Their listings still show in searches. The treasure hunt's
// TheShellkeeper sells junk at puzzle prices and "not for sale" stock at 64
// diamond blocks, which would skew everything.
const STATS_EXCLUDED_SELLERS = ["theshellkeeper"];
const STATS_SELLER_SQL = `lower(seller) NOT IN (${STATS_EXCLUDED_SELLERS.map((x) => "'" + x + "'").join(",")})`;
function isStatsExcludedSeller(seller) {
	return STATS_EXCLUDED_SELLERS.includes(String(seller || "").toLowerCase());
}

function positionKey(world, position) {
	return `${world}|${position}`.toLowerCase();
}

function corsHeaders() {
	return {
		"Access-Control-Allow-Origin": "*",
		"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
		"Access-Control-Allow-Headers": "Content-Type, Authorization",
	};
}

function json(data, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json", ...corsHeaders() },
	});
}

function isAuthorized(request, key) {
	if (!key) return false; // secret not configured yet — refuse rather than compare against "undefined"
	const auth = request.headers.get("Authorization") || "";
	return auth === `Bearer ${key}`;
}

// Cloudflare's edge Cache API — a hit here never touches D1 at all. Cache key
// ignores the query string so old cache-busting `?t=` params (if any client
// still sends one) can't fragment the cache.
// ttlSeconds is part of the signature (not just the header) because the
// query string is now part of the cache key (see below) — endpoints like
// /items/history that take a distinguishing query param (itemKey) need
// every distinct value cached separately, not collapsed into one entry.
// Bump this to force every cachedGet() entry to miss once, on the next
// deploy — an escape hatch for a bad/stale cached response (e.g. one that
// got cached empty right before real data landed) without waiting out the TTL.
const CACHE_EPOCH = "5"; // bumped: mapart split tool changes the mapart list

async function cachedGet(request, ctx, ttlSeconds, computeFn) {
	const cache = caches.default;
	const cacheUrl = new URL(request.url);
	cacheUrl.searchParams.set("__ce", CACHE_EPOCH);
	const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

	const hit = await cache.match(cacheKey);
	if (hit) return hit;

	const data = await computeFn();
	const response = json(data);
	response.headers.set("Cache-Control", `public, max-age=${ttlSeconds}`);
	ctx.waitUntil(cache.put(cacheKey, response.clone()));
	return response;
}

// Mod versions older than this can have false-reported a still-stocked shop
// as gone. Two separate bugs, both in ShopAutoScanner#forgetGoneShops:
//   - <1.2.3: a not-yet-loaded client chunk was treated as "confirmed empty".
//   - <1.2.4: even with the chunk itself loaded, the shop's sign sits on an
//     adjacent block that can be in a *different*, still-loading chunk —
//     SignFinder.find() would transiently return null and the shop got wiped
//     on the very first failed check. 1.2.4 requires two consecutive failed
//     checks (5+ seconds apart) before actually removing a shop.
// Their scannedPositions-driven removals are not trustworthy below MIN_
// TRUSTED_PRUNE_VERSION, so they're ignored; regular add/update rows are
// unaffected and still processed normally either way.
const MIN_TRUSTED_PRUNE_VERSION = "1.2.4";

// Hard floor: an upload from below this version is rejected outright (see
// handleUploadListings) rather than partially trusted. Since this is above
// MIN_TRUSTED_PRUNE_VERSION, every upload that gets past this gate is
// automatically also trusted for scannedPositions pruning.
// 2.2.1: older versions could log another screen's contents (your own chest,
// an NPC menu...) as a shop's stock, i.e. ghost items — see CHANGELOG 2.2.1.
const MIN_UPLOAD_VERSION = "2.2.1";

// Compares dot-separated numeric version strings, e.g. isVersionAtLeast("1.2.10", "1.2.3") -> true.
// Missing/unparseable segments count as 0, so an unknown or malformed version is never trusted.
function isVersionAtLeast(version, min) {
	const a = String(version || "").split(".").map((n) => parseInt(n, 10));
	const b = String(min || "").split(".").map((n) => parseInt(n, 10));
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const av = Number.isFinite(a[i]) ? a[i] : 0;
		const bv = Number.isFinite(b[i]) ? b[i] : 0;
		if (av !== bv) return av > bv;
	}
	return true;
}

// Real Minecraft usernames: 1-16 chars, letters/digits/underscore only.
function isValidUsername(name) {
	return /^[A-Za-z0-9_]{1,16}$/.test(String(name || ""));
}

function chunkArray(arr, size) {
	const out = [];
	for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
	return out;
}
// SQLite/D1 cap how many bound `?` parameters a single statement can have —
// a big scan-session upload can easily produce more distinct rows/positions
// than that limit, so the IN(...)/OR-chain lookups below run in chunks of
// this size instead of one unbounded query (see handleUploadListings).
const MAX_QUERY_PARAMS_PER_CHUNK = 50;

// Shared upsert logic for writing a row into `listings` — used by handleUploadListings.
function buildListingUpsertStmt(env, key, r) {
	// availableSince and id are intentionally NOT in the ON CONFLICT...DO
	// UPDATE SET list below — SQLite only applies the bound value on a
	// genuine INSERT; an existing row keeps whatever it already had
	// regardless of what's bound here. For id specifically, this is what
	// makes it a stable per-listing identifier (see 0016_listing_ids.sql) —
	// a listing that gets re-uploaded/updated keeps the same shareable id.
	const availableSince = r.submittedAt || new Date().toISOString();
	return env.DB.prepare(
		`INSERT INTO listings (rowKey, id, itemName, baseItem, bulk, bundled, mixedContents, price, priceLabel, stackSize, amount, stacksInStock, currency, seller, world, position, lastSeen, availableSince, missingStreak)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
		 ON CONFLICT(rowKey) DO UPDATE SET
		   itemName=excluded.itemName, baseItem=excluded.baseItem, bulk=excluded.bulk, bundled=excluded.bundled,
		   mixedContents=excluded.mixedContents, price=excluded.price, priceLabel=excluded.priceLabel,
		   stackSize=excluded.stackSize, amount=excluded.amount, stacksInStock=excluded.stacksInStock,
		   currency=excluded.currency, seller=excluded.seller, world=excluded.world,
		   position=excluded.position, lastSeen=excluded.lastSeen, missingStreak=0`
	).bind(
		key, newId(), r.itemName, r.baseItem, r.bulk ? 1 : 0, r.bundled ? 1 : 0, r.mixedContents ? 1 : 0,
		r.price, r.priceLabel, r.stackSize, r.amount, r.stacksInStock,
		r.currency, r.seller, r.world, r.position, r.lastSeen, availableSince
	);
}

async function getBlockedSellerSet(env, sellers) {
	const keys = [...new Set(sellers.map((s) => String(s || "").toLowerCase()))].filter(Boolean);
	if (keys.length === 0) return new Set();
	const blocked = new Set();
	for (const chunk of chunkArray(keys, MAX_QUERY_PARAMS_PER_CHUNK)) {
		const placeholders = chunk.map(() => "?").join(",");
		const res = await env.DB.prepare(`SELECT usernameKey FROM blockedSellers WHERE usernameKey IN (${placeholders})`).bind(...chunk).all();
		for (const row of res.results) blocked.add(row.usernameKey);
	}
	return blocked;
}

// Banned listings (migration 0045): one item from one seller, matched on
// seller + item name (case-insensitive), both worlds, every bulk/bundled
// variant. Returns a Set of "seller\u0000itemName" keys (lowercased) for the
// sellers given, so an upload batch costs one query per 50 sellers.
async function getBannedListingSet(env, sellers) {
	const keys = [...new Set(sellers.map((s) => String(s || "").toLowerCase()))].filter(Boolean);
	const banned = new Set();
	for (const chunk of chunkArray(keys, MAX_QUERY_PARAMS_PER_CHUNK)) {
		const placeholders = chunk.map(() => "?").join(",");
		const res = await env.DB.prepare(`SELECT sellerKey, itemNameKey FROM bannedListings WHERE sellerKey IN (${placeholders})`).bind(...chunk).all();
		for (const row of res.results) banned.add(row.sellerKey + "\u0000" + row.itemNameKey);
	}
	return banned;
}
function bannedListingKey(seller, itemName) {
	return String(seller || "").toLowerCase() + "\u0000" + String(itemName || "").trim().toLowerCase();
}
/** For manual listings: the first of these item names that's banned for this seller, or null. */
async function firstBannedItem(env, seller, itemNames) {
	const banned = await getBannedListingSet(env, [seller]);
	return itemNames.find((n) => banned.has(bannedListingKey(seller, n))) || null;
}

// Rare-item catalog name set, fetched from the live site (the Worker has no
// local copy of data/rare-items.json) and cached in module scope for
// RARE_NAMES_CACHE_TTL_MS — same "fetch cross-origin, cache briefly"
// approach computeDailySnapshots() already uses for the item-lang table.

// ---------------- admin auth: multi-account + granular permissions ----------------
//
// Admins are real accounts (username + password) with a session token from
// POST /admin/login. A head admin has full access to everything; everyone
// else is limited to whichever of these permission buckets they've been
// granted. The old shared ADMIN_KEY master-key bypass was removed once real
// accounts existed — see requireAnyAdmin.
const ADMIN_PERMISSION_BUCKETS = new Set([
	"reports", "sharedShopRequests", "faq", "manualListings", "blockedSellers", "marketplaceListings", "updateNotice",
	"suggestions", "bugReports", "playerReports", "manageMapart", "manageForms", "auctions", "siteNotice", "secretSanta", "shortLinks", "hunt", "maintenance", "rareLibrary",
]);

// Ranks bids for a seller's convenience using the shared CURRENCY_VALUE
// table above (see priceInDiamonds) — amounts/currencies are always shown
// and stored as-is, never silently combined into one converted number.
function marketplaceValueInDiamonds(amount, currency) {
	const mult = CURRENCY_VALUE[String(currency || "").toLowerCase()];
	return (amount || 0) * (mult === undefined ? 1 : mult);
}
const ADMIN_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // fixed 24h, not sliding — re-login after
const PBKDF2_ITERATIONS = 100000;

function bufToHex(buf) {
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function hexToBuf(hex) {
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
	return bytes.buffer;
}
// Manual constant-time comparison — Web Crypto has no built-in for arbitrary
// buffers/hex strings, and a plain === would leak timing info about how many
// leading characters matched.
function timingSafeEqualHex(a, b) {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}
function newSaltHex() {
	return bufToHex(crypto.getRandomValues(new Uint8Array(16)).buffer);
}
function newToken() {
	return bufToHex(crypto.getRandomValues(new Uint8Array(32)).buffer);
}
async function hashPassword(password, saltHex) {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{ name: "PBKDF2", salt: hexToBuf(saltHex), iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
		key,
		256
	);
	return bufToHex(bits);
}
async function verifyPassword(password, saltHex, expectedHashHex) {
	const actual = await hashPassword(password, saltHex);
	return timingSafeEqualHex(actual, expectedHashHex);
}

/** Base auth: a valid unexpired session -> { ok, admin } / { ok:false, response }. */
async function requireAnyAdmin(request, env) {
	const auth = request.headers.get("Authorization") || "";
	const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
	if (!token) return { ok: false, response: json({ error: "Unauthorized" }, 401) };

	const session = await env.DB.prepare("SELECT * FROM adminSessions WHERE token = ?").bind(token).first();
	if (!session || Date.parse(session.expiresAt) < Date.now()) {
		return { ok: false, response: json({ error: "Unauthorized" }, 401) };
	}
	// A scoped session (see POST /mod/login) only works on its own part of the API.
	if (session.scope && !new URL(request.url).pathname.startsWith("/" + session.scope + "/")) {
		return { ok: false, response: json({ error: "Unauthorized" }, 401) };
	}
	const admin = await env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(session.adminId).first();
	if (!admin) return { ok: false, response: json({ error: "Unauthorized" }, 401) };
	return { ok: true, admin };
}

/** permission === null means "head admin (or master key) only" — e.g. admin management, run-snapshot. */
async function requireAdminAuth(request, env, permission) {
	const base = await requireAnyAdmin(request, env);
	if (!base.ok) return base;
	if (base.admin.isHeadAdmin) return base;
	if (permission === null) return { ok: false, response: json({ error: "Forbidden" }, 403) };
	let perms = [];
	try { perms = JSON.parse(base.admin.permissions || "[]"); } catch (e) { /* treat as no permissions */ }
	if (!perms.includes(permission)) return { ok: false, response: json({ error: "Forbidden" }, 403) };
	return base;
}

/** Passes if the account holds at least one of `permissions` (head admins always pass). Adds `perms` (the account's own list) so callers can tell which one(s) matched. */
async function requireAnyPermission(request, env, permissions) {
	const base = await requireAnyAdmin(request, env);
	if (!base.ok) return base;
	let perms = [];
	try { perms = JSON.parse(base.admin.permissions || "[]"); } catch (e) { /* treat as no permissions */ }
	if (base.admin.isHeadAdmin) return { ...base, perms: [...permissions] };
	if (!permissions.some((p) => perms.includes(p))) return { ok: false, response: json({ error: "Forbidden" }, 403) };
	return { ...base, perms };
}

async function handleAdminLogin(request, env) {
	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const username = String(body.username || "").trim();
	const password = String(body.password || "");
	if (!username || !password) return json({ error: "username and password are required" }, 400);

	// Case-insensitive: "Steve" and "steve" are the same login (uniqueness is
	// enforced the same way at every account-creation path — see the other
	// lower(username) lookups below).
	const admin = await env.DB.prepare("SELECT * FROM admins WHERE lower(username) = lower(?)").bind(username).first();
	if (!admin || !(await verifyPassword(password, admin.passwordSalt, admin.passwordHash))) {
		return json({ error: "Invalid username or password" }, 401);
	}

	const token = newToken();
	const now = new Date();
	const expiresAt = new Date(now.getTime() + ADMIN_SESSION_TTL_MS).toISOString();
	await env.DB.prepare("INSERT INTO adminSessions (token, adminId, createdAt, expiresAt) VALUES (?, ?, ?, ?)")
		.bind(token, admin.id, now.toISOString(), expiresAt).run();

	let permissions = [];
	try { permissions = JSON.parse(admin.permissions || "[]"); } catch (e) { /* ignore */ }
	// Every account logs in through here now, admin or not — permissions
	// being empty and isHeadAdmin false just means "a plain marketplace
	// account", not an error. mcUsername/mcVerified let the frontend show a
	// verified checkmark and decide whether in-game notification delivery
	// applies to this account.
	return json({
		token, username: admin.username, isHeadAdmin: !!admin.isHeadAdmin, permissions, expiresAt,
		mcUsername: admin.mcUsername || null, mcVerified: !!admin.mcVerified,
	});
}

async function handleAdminCreateAdmin(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const username = String(body.username || "").trim();
	const password = String(body.password || "");
	const permissions = Array.isArray(body.permissions) ? body.permissions.filter((p) => ADMIN_PERMISSION_BUCKETS.has(p)) : [];
	// Only reachable by an existing head admin (or the master key) per the
	// requireAdminAuth(..., null) check above, so it's safe to let the caller
	// mint another head admin — most importantly, this is also how the very
	// first named head admin gets created (via the master key, since no
	// admins row exists yet to be a head admin the normal way).
	const isHeadAdmin = body.isHeadAdmin === true;
	// Plain marketplace accounts go through this exact same endpoint now —
	// just with isHeadAdmin/permissions left at their defaults (false/[]).
	// mcUsername can be set here, but mcVerified always starts false — see
	// handleAdminSetMc, a deliberate separate action, never implied by creation.
	const mcUsername = body.mcUsername ? String(body.mcUsername).trim() : null;
	if (!username) return json({ error: "username is required" }, 400);
	if (password.length < 8) return json({ error: "password must be at least 8 characters" }, 400);

	const existing = await env.DB.prepare("SELECT id FROM admins WHERE lower(username) = lower(?)").bind(username).first();
	if (existing) return json({ error: "Username already exists" }, 409);

	const id = crypto.randomUUID();
	const salt = newSaltHex();
	const hash = await hashPassword(password, salt);
	const createdAt = new Date().toISOString();

	try {
		await env.DB.prepare(
			"INSERT INTO admins (id, username, passwordHash, passwordSalt, isHeadAdmin, permissions, createdAt, createdBy, mcUsername, mcVerified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)"
		).bind(id, username, hash, salt, isHeadAdmin ? 1 : 0, JSON.stringify(permissions), createdAt, auth.admin.username, mcUsername).run();
		return json({ ok: true, id, isHeadAdmin });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

// Head-admin-only: link/relink an account's Minecraft username and set
// whether it's actually been verified (manual process for now — see the
// project notes; there's no automated proof-of-ownership flow yet).
async function handleAdminSetMc(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const id = String(body.id || "");
	if (!id) return json({ error: "id is required" }, 400);
	const mcUsername = body.mcUsername ? String(body.mcUsername).trim() : null;
	const mcVerified = body.mcVerified === true;

	if (mcVerified && mcUsername) {
		const holder = await env.DB.prepare(
			"SELECT id FROM admins WHERE mcVerified = 1 AND id != ? AND lower(ltrim(mcUsername, '.')) = lower(ltrim(?, '.'))"
		).bind(id, mcUsername).first();
		if (holder) return json({ error: "Another account is already verified as that Minecraft username." }, 409);
	}

	const res = await env.DB.prepare("UPDATE admins SET mcUsername = ?, mcVerified = ? WHERE id = ?")
		.bind(mcUsername, mcVerified ? 1 : 0, id).run();
	if (res.meta.changes === 0) return json({ error: "Account not found" }, 404);
	if (mcVerified && mcUsername) await mapartAutoClaimSweep(env, id, mcUsername);
	return json({ ok: true });
}

// ?username=<exact> looks up just that one account (admin.html's account
// search bar) — with self-registration now live (see /account/register/*),
// this table is every player who's ever registered, not just a handful of
// staff, so "list everyone" isn't something the UI should default to
// anymore. The no-param behavior is kept for any other caller, but
// admin.html itself never calls it without a username now.
async function handleAdminListAdmins(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	const url = new URL(request.url);
	const username = (url.searchParams.get("username") || "").trim();

	const { results } = username
		? (await env.DB.prepare(
			"SELECT id, username, isHeadAdmin, permissions, createdAt, createdBy, mcUsername, mcVerified FROM admins WHERE lower(username) = ?"
		).bind(username.toLowerCase()).all())
		: (await env.DB.prepare(
			"SELECT id, username, isHeadAdmin, permissions, createdAt, createdBy, mcUsername, mcVerified FROM admins ORDER BY createdAt"
		).all());
	return json(results.map((r) => ({ ...r, isHeadAdmin: !!r.isHeadAdmin, mcVerified: !!r.mcVerified, permissions: JSON.parse(r.permissions || "[]") })));
}

async function handleAdminUpdatePermissions(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const id = String(body.id || "");
	const permissions = Array.isArray(body.permissions) ? body.permissions.filter((p) => ADMIN_PERMISSION_BUCKETS.has(p)) : [];
	if (!id) return json({ error: "id is required" }, 400);

	const res = await env.DB.prepare("UPDATE admins SET permissions = ? WHERE id = ? AND isHeadAdmin = 0")
		.bind(JSON.stringify(permissions), id).run();
	if (res.meta.changes === 0) return json({ error: "Admin not found (or is a head admin, whose permissions can't be edited)" }, 404);
	return json({ ok: true });
}

async function handleAdminDeleteAdmin(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const id = String(body.id || "");
	if (!id) return json({ error: "id is required" }, 400);

	const target = await env.DB.prepare("SELECT isHeadAdmin FROM admins WHERE id = ?").bind(id).first();
	if (!target) return json({ error: "Admin not found" }, 404);
	if (target.isHeadAdmin) return json({ error: "Can't delete a head admin" }, 400);

	await env.DB.prepare("DELETE FROM adminSessions WHERE adminId = ?").bind(id).run();
	await env.DB.prepare("DELETE FROM admins WHERE id = ?").bind(id).run();
	return json({ ok: true });
}

async function handleAdminChangePassword(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	if (!auth.admin.id) return json({ error: "The master key has no account to change a password for" }, 400);

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const newPassword = String(body.newPassword || "");
	if (newPassword.length < 8) return json({ error: "newPassword must be at least 8 characters" }, 400);

	const targetId = body.id ? String(body.id) : auth.admin.id;
	const changingSelf = targetId === auth.admin.id;
	if (!changingSelf && !auth.admin.isHeadAdmin) {
		return json({ error: "Only a head admin can change another admin's password" }, 403);
	}

	if (changingSelf) {
		const oldPassword = String(body.oldPassword || "");
		if (!(await verifyPassword(oldPassword, auth.admin.passwordSalt, auth.admin.passwordHash))) {
			return json({ error: "Current password is incorrect" }, 401);
		}
	} else {
		const target = await env.DB.prepare("SELECT id FROM admins WHERE id = ?").bind(targetId).first();
		if (!target) return json({ error: "Admin not found" }, 404);
	}

	const salt = newSaltHex();
	const hash = await hashPassword(newPassword, salt);
	await env.DB.prepare("UPDATE admins SET passwordHash = ?, passwordSalt = ? WHERE id = ?").bind(hash, salt, targetId).run();
	await env.DB.prepare("DELETE FROM adminSessions WHERE adminId = ?").bind(targetId).run(); // force re-login everywhere
	return json({ ok: true });
}

// ---------------- account settings (self-service, any logged-in account) ----------------

async function handleGetAccountMe(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	const a = auth.admin;
	return json({
		username: a.username, isHeadAdmin: !!a.isHeadAdmin,
		mcUsername: a.mcUsername || null, mcVerified: !!a.mcVerified,
		contactDiscord: a.contactDiscord || null, contactTimezone: a.contactTimezone || null,
		commission: { open: !!a.commissionOpen, info: a.commissionInfo || "", discord: a.commissionDiscord || "" },
	});
}

// contactDiscord/contactTimezone are free text the account owner sets
// themselves (unlike mcUsername, which only a head admin can set/verify) —
// shown to a bid's other party once a trade is actually confirmed, see
// contactInfoText. Deliberately no "personal info" validation here beyond
// length; the warning against it lives in the account settings UI copy.
async function handleSetAccountContactInfo(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	if (!auth.admin.id) return json({ error: "The master key has no account to set contact info for" }, 400);

	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const contactDiscord = body.contactDiscord ? String(body.contactDiscord).trim().slice(0, 100) : null;
	const contactTimezone = body.contactTimezone ? String(body.contactTimezone).trim().slice(0, 100) : null;

	await env.DB.prepare("UPDATE admins SET contactDiscord = ?, contactTimezone = ? WHERE id = ?")
		.bind(contactDiscord, contactTimezone, auth.admin.id).run();
	return json({ ok: true, contactDiscord, contactTimezone });
}

// ---------------- self-service registration (see /verify at the repo root) ----------------
//
// Registration flow: POST /account/register/start (website) -> a code, the
// player joins <code>.verify.sctp.nl in Minecraft -> the standalone verify
// server (NOT this Worker — a separate always-on Python process, since a
// Cloudflare Worker can't hold a raw listening TCP socket open) completes a
// real Mojang-authenticated login (or, for Bedrock, a Geyser-authenticated
// one) and calls back here -> website polls GET /account/register/status
// until verified -> POST /account/register/complete with a chosen password
// actually creates the account, logged in immediately (mcVerified from the
// very first second, no head-admin step needed).
//
// The two endpoints the verify server itself calls are gated behind
// VERIFY_SERVER_SECRET (a Cloudflare secret, distinct from every other
// auth boundary in this file) rather than a real player's session token —
// this whole flow's security rests on that secret staying private, same as
// API_KEY/ADMIN_KEY already do for their own boundaries.

const REGISTRATION_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I — easy to misread when copying into a MC server address
const REGISTRATION_TTL_MS = 10 * 60 * 1000; // 10 minutes

function newRegistrationCode() {
	let out = "";
	const bytes = crypto.getRandomValues(new Uint8Array(6));
	for (const b of bytes) out += REGISTRATION_CODE_CHARS[b % REGISTRATION_CODE_CHARS.length];
	return out;
}

function isAuthorizedVerifyServer(request, env) {
	return isAuthorized(request, env.VERIFY_SERVER_SECRET);
}

// A bare MC username, or one Bedrock "." prefix — see WatchedItem-style
// convention notes elsewhere in this file for why Bedrock accounts always
// carry that prefix (matches Floodgate's own default on the real server).
function isValidClaimedMcUsername(name) {
	const bare = String(name || "").replace(/^\./, "");
	return isValidUsername(bare);
}

async function handleStartRegistration(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const claimedMcUsername = String(body.mcUsername || "").trim();
	if (!isValidClaimedMcUsername(claimedMcUsername)) {
		return json({ error: "That doesn't look like a valid Minecraft username (Bedrock accounts: include the leading '.')" }, 400);
	}

	let code;
	for (let attempt = 0; attempt < 5; attempt++) {
		code = newRegistrationCode();
		const existing = await env.DB.prepare("SELECT code FROM pendingRegistrations WHERE code = ?").bind(code).first();
		if (!existing) break;
		code = null;
	}
	if (!code) return json({ error: "Couldn't generate a registration code, please try again" }, 502);

	const now = new Date();
	await env.DB.prepare(
		"INSERT INTO pendingRegistrations (code, claimedMcUsername, verified, createdAt, expiresAt) VALUES (?, ?, 0, ?, ?)"
	).bind(code, claimedMcUsername, now.toISOString(), new Date(now.getTime() + REGISTRATION_TTL_MS).toISOString()).run();

	return json({ code, joinAddress: `${code}.verify.sctp.nl`, expiresAt: new Date(now.getTime() + REGISTRATION_TTL_MS).toISOString() });
}

// Called by java_server.py once a real Mojang login succeeds, or by
// bedrock_bridge.py once it's matched an Xbox-authenticated connection to a
// pending code via handleFindPendingRegistration below.
async function handleRegistrationVerifyCallback(request, env) {
	if (!isAuthorizedVerifyServer(request, env)) return json({ error: "Unauthorized" }, 401);
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const code = String(body.code || "").toUpperCase();
	const mcUsername = String(body.mcUsername || "").trim();
	const mcUuid = body.mcUuid ? String(body.mcUuid) : null;
	if (!code || !mcUsername) return json({ error: "code and mcUsername are required" }, 400);

	const pending = await env.DB.prepare("SELECT * FROM pendingRegistrations WHERE code = ?").bind(code).first();
	if (!pending) return json({ error: "Unknown or expired code" }, 404);
	if (Date.parse(pending.expiresAt) < Date.now()) return json({ error: "Code expired" }, 410);

	await env.DB.prepare("UPDATE pendingRegistrations SET mcUsername = ?, mcUuid = ?, verified = 1 WHERE code = ?")
		.bind(mcUsername, mcUuid, code).run();
	return json({ ok: true });
}

// Bedrock-only — see bedrock_bridge.py's docstring for why there's no
// per-connection code to read the way the Java path has one. Matches by
// whatever the player typed on the website in step 1 (claimedMcUsername),
// since the real mcUsername column is still NULL at this point.
async function handleFindPendingRegistration(request, env) {
	if (!isAuthorizedVerifyServer(request, env)) return json({ error: "Unauthorized" }, 401);
	const url = new URL(request.url);
	const mcUsername = (url.searchParams.get("mcUsername") || "").trim();
	if (!mcUsername) return json({ error: "mcUsername is required" }, 400);

	const pending = await env.DB.prepare(
		"SELECT code FROM pendingRegistrations WHERE lower(claimedMcUsername) = ? AND verified = 0 AND expiresAt > ? ORDER BY createdAt DESC LIMIT 1"
	).bind(mcUsername.toLowerCase(), new Date().toISOString()).first();
	if (!pending) return json({ error: "No pending registration for that username" }, 404);
	return json({ code: pending.code });
}

// Public — the website polls this while the player goes and joins the verify server.
async function handleGetRegistrationStatus(request, env) {
	const url = new URL(request.url);
	const code = (url.searchParams.get("code") || "").trim().toUpperCase();
	if (!code) return json({ error: "code is required" }, 400);

	const pending = await env.DB.prepare("SELECT verified, mcUsername, expiresAt FROM pendingRegistrations WHERE code = ?").bind(code).first();
	if (!pending) return json({ error: "Unknown code" }, 404);
	if (Date.parse(pending.expiresAt) < Date.now()) return json({ error: "Code expired" }, 410);
	return json({ verified: !!pending.verified, mcUsername: pending.mcUsername || null });
}

// The actual account-creation step, once verified — the chosen password is
// the only new input; the login username IS the verified Minecraft
// username (no separate username to pick, matching the site's own
// 3-step "enter mc username, join server, pick password" flow exactly).
async function handleCompleteRegistration(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const code = String(body.code || "").trim().toUpperCase();
	const password = String(body.password || "");
	if (!code) return json({ error: "code is required" }, 400);
	if (password.length < 8) return json({ error: "password must be at least 8 characters" }, 400);

	const pending = await env.DB.prepare("SELECT * FROM pendingRegistrations WHERE code = ?").bind(code).first();
	if (!pending) return json({ error: "Unknown code" }, 404);
	if (Date.parse(pending.expiresAt) < Date.now()) return json({ error: "Code expired, please start again" }, 410);
	if (!pending.verified || !pending.mcUsername) return json({ error: "Not verified yet — join the server first" }, 400);

	const existing = await env.DB.prepare("SELECT id FROM admins WHERE lower(username) = lower(?)").bind(pending.mcUsername).first();
	if (existing) return json({ error: "An account for this Minecraft username already exists — log in instead, or ask a head admin for help." }, 409);

	const id = crypto.randomUUID();
	const salt = newSaltHex();
	const hash = await hashPassword(password, salt);
	const now = new Date().toISOString();
	await env.DB.prepare(
		"INSERT INTO admins (id, username, passwordHash, passwordSalt, isHeadAdmin, permissions, createdAt, createdBy, mcUsername, mcVerified) VALUES (?, ?, ?, ?, 0, '[]', ?, 'self-registration', ?, 1)"
	).bind(id, pending.mcUsername, hash, salt, now, pending.mcUsername).run();
	await env.DB.prepare("DELETE FROM pendingRegistrations WHERE code = ?").bind(code).run();

	// Log them in immediately — "done" should mean done, not "now go log in separately".
	const token = newToken();
	const expiresAt = new Date(Date.now() + ADMIN_SESSION_TTL_MS).toISOString();
	await env.DB.prepare("INSERT INTO adminSessions (token, adminId, createdAt, expiresAt) VALUES (?, ?, ?, ?)")
		.bind(token, id, now, expiresAt).run();

	return json({ token, username: pending.mcUsername, isHeadAdmin: false, permissions: [], expiresAt, mcUsername: pending.mcUsername, mcVerified: true });
}

// The real join-a-verify-server flow (handleStartRegistration/
// handleRegistrationVerifyCallback/handleCompleteRegistration above) is
// temporarily bypassed on the website — register/index.html calls this
// instead, taking the typed Minecraft username on trust (mcVerified: 0)
// rather than confirming it via a real login. The old verified flow's
// routes/tables are untouched so re-enabling it later is just a frontend
// swap back, not a backend rebuild.
async function handleDirectRegistration(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const mcUsername = String(body.mcUsername || "").trim();
	const password = String(body.password || "");
	if (!isValidClaimedMcUsername(mcUsername)) {
		return json({ error: "That doesn't look like a valid Minecraft username (Bedrock accounts: include the leading '.')" }, 400);
	}
	if (password.length < 8) return json({ error: "password must be at least 8 characters" }, 400);

	const existing = await env.DB.prepare("SELECT id FROM admins WHERE lower(username) = lower(?)").bind(mcUsername).first();
	if (existing) return json({ error: "An account for this Minecraft username already exists — log in instead, or ask a head admin for help." }, 409);

	const id = crypto.randomUUID();
	const salt = newSaltHex();
	const hash = await hashPassword(password, salt);
	const now = new Date().toISOString();
	await env.DB.prepare(
		"INSERT INTO admins (id, username, passwordHash, passwordSalt, isHeadAdmin, permissions, createdAt, createdBy, mcUsername, mcVerified) VALUES (?, ?, ?, ?, 0, '[]', ?, 'self-registration-unverified', ?, 0)"
	).bind(id, mcUsername, hash, salt, now, mcUsername).run();

	// Log them in immediately — "done" should mean done, not "now go log in separately".
	const token = newToken();
	const expiresAt = new Date(Date.now() + ADMIN_SESSION_TTL_MS).toISOString();
	await env.DB.prepare("INSERT INTO adminSessions (token, adminId, createdAt, expiresAt) VALUES (?, ?, ?, ?)")
		.bind(token, id, now, expiresAt).run();

	return json({ token, username: mcUsername, isHeadAdmin: false, permissions: [], expiresAt, mcUsername: mcUsername, mcVerified: false });
}

// ---------------- blocked sellers ----------------

async function handleAdminListBlockedSellers(request, env) {
	const auth = await requireAdminAuth(request, env, "blockedSellers");
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT * FROM blockedSellers ORDER BY blockedAt DESC").all();
	return json(results);
}

// Shared by handleAdminBlockSeller and handleAdminResolvePlayerReport's "ban"
// action so both write through the exact same block-and-wipe logic.
async function blockSellerAndWipe(env, username, reason, blockedBy) {
	const usernameKey = username.toLowerCase();
	await env.DB.prepare(
		`INSERT INTO blockedSellers (usernameKey, username, reason, blockedAt, blockedBy) VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(usernameKey) DO UPDATE SET username=excluded.username, reason=excluded.reason, blockedAt=excluded.blockedAt, blockedBy=excluded.blockedBy`
	).bind(usernameKey, username, reason, new Date().toISOString(), blockedBy).run();

	// A block takes effect immediately, not just for future uploads.
	await env.DB.prepare("DELETE FROM listings WHERE lower(seller) = ?").bind(usernameKey).run();
}

async function handleAdminBlockSeller(request, env) {
	const auth = await requireAdminAuth(request, env, "blockedSellers");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const username = String(body.username || "").trim();
	if (!isValidUsername(username)) return json({ error: "Invalid username" }, 400);
	const reason = String(body.reason || "").trim().slice(0, 300);

	try {
		await blockSellerAndWipe(env, username, reason, auth.admin.username);
		return json({ ok: true });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleAdminUnblockSeller(request, env) {
	const auth = await requireAdminAuth(request, env, "blockedSellers");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const username = String(body.username || "").trim();
	if (!username) return json({ error: "username is required" }, 400);

	const res = await env.DB.prepare("DELETE FROM blockedSellers WHERE usernameKey = ?").bind(username.toLowerCase()).run();
	if (res.meta.changes === 0) return json({ error: "Not found" }, 404);
	return json({ ok: true });
}

// ---------------- confirmed sales ----------------
// Real sales, instead of "stock went down": a shop's stock dropping only counts
// as a sale when the uncollected payment in that same chest went UP between the
// same two scans. The mod (2.4+) sends the payment with every scanned position
// (scannedPositions[].payment / paymentCurrency / scannedAt); containerScans keeps
// the last scan of every chest as the baseline, whoever scanned it.
//  - stock down + payment up   -> sale: the units that went missing, capped at
//    what the new payment pays for (the rest was the seller taking stock out);
//  - stock down, payment same or lower -> the seller restocked, moved items or
//    collected — not counted;
//  - a scan without payment info (older mods) only refreshes the stock baseline.
// Known gap: a sale AND the seller collecting between two scans looks like "no
// payment". Since mod 2.6 two more sources fill that in (shopSales.basis):
//  - "buy": the mod rescans a shop right after its player buys from it and
//    sends the purchase itself (body.sales, with a clientId so a retry can't
//    double it). Those units are taken off the next comparison of that chest.
//  - "drop": stock went down without a payment going up, but only a small part
//    of a chest that still has stock (at most half of it): a sale the seller
//    already collected. A chest that's emptied or mostly cleared isn't a sale.
// "paid" is the original payment-proven kind.
const SALES_TRACKING_SINCE = "2026-10-07";
const DROP_SALE_MAX_SHARE = 0.5;

function salesItemKey(baseItem, itemName) {
	// same shape computeSellerItemStats uses, so the daily rows line up
	return "v:" + String(baseItem || "").toLowerCase() + "|" + String(itemName || "").toLowerCase();
}

/** Records one sale (shopSales + the seller's daily totals). Returns false when clientId was seen before. */
async function recordSale(env, sale) {
	const res = await env.DB.prepare(
		"INSERT OR IGNORE INTO shopSales (world, position, seller, sellerKey, itemKey, itemName, baseItem, units, revenueDiamonds, date, detectedAt, basis, clientId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
	).bind(sale.world, sale.position, sale.seller, String(sale.seller).toLowerCase(), sale.itemKey, sale.itemName || "", sale.baseItem || null, sale.units, sale.revenue,
		sale.date, sale.detectedAt, sale.basis, sale.clientId || null).run();
	if (!res.meta.changes) return false;
	await env.DB.prepare(
		`INSERT INTO sellerItemDailyStats (seller, sellerKey, itemKey, itemName, world, date, totalStock, listingCount, avgPriceDiamonds, confirmedSold, confirmedRevenueDiamonds)
		 VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)
		 ON CONFLICT(sellerKey, itemKey, world, date) DO UPDATE SET
		   confirmedSold = confirmedSold + excluded.confirmedSold,
		   confirmedRevenueDiamonds = confirmedRevenueDiamonds + excluded.confirmedRevenueDiamonds`
	).bind(sale.seller, String(sale.seller).toLowerCase(), sale.itemKey, sale.itemName || "", sale.world, sale.date, sale.units, sale.revenue).run();
	return true;
}

/**
 * Purchases the mod saw happen (mod 2.6+: its player bought from a shop and the
 * rescan right after showed the stock going down and the payment going up).
 * Returns per position the units per listing (rowKey) and the value, so the
 * chest comparison doesn't count them a second time.
 */
async function recordObservedSales(env, sales) {
	const taken = new Map(); // positionKey -> { units: {rk: n}, value }
	const now = new Date().toISOString();
	for (const r of sales) {
		const units = Math.round(Number(r.units));
		if (!(units > 0 && units <= 100000) || !r.seller || !r.itemName || !r.world || !r.position) continue;
		if (isStatsExcludedSeller(r.seller)) continue;
		const perItem = priceInDiamonds(r) / (Number(r.stackSize) || 1);
		if (!(perItem >= 0) || !isFinite(perItem)) continue;
		const at = Date.parse(r.at) ? new Date(Math.min(Date.parse(r.at), Date.now())).toISOString() : now;
		const clientId = String(r.clientId || "").slice(0, 64) || null;
		const fresh = await recordSale(env, {
			world: r.world, position: r.position, seller: r.seller, itemKey: salesItemKey(r.baseItem, r.itemName), itemName: r.itemName,
			baseItem: r.baseItem, units, revenue: units * perItem, date: at.slice(0, 10), detectedAt: now, basis: "buy", clientId,
		});
		// even a repeat (already recorded) must still be kept out of this upload's chest comparison
		const k = positionKey(r.world, r.position);
		if (!taken.has(k)) taken.set(k, { units: {}, value: 0 });
		const t = taken.get(k);
		const rk = rowKey(r);
		t.units[rk] = (t.units[rk] || 0) + units;
		t.value += units * perItem;
		void fresh;
	}
	return taken;
}

async function detectConfirmedSales(env, validRows, scannedPositions, observedSales = []) {
	const taken = observedSales.length ? await recordObservedSales(env, observedSales) : new Map();
	const withPayment = scannedPositions.filter((sp) => Number.isFinite(Number(sp.payment)));
	if (!withPayment.length) return 0;

	const rowsByPos = new Map();
	for (const r of validRows) {
		if (String(r.currency || "").toLowerCase() === "display") continue;
		const k = positionKey(r.world, r.position);
		if (!rowsByPos.has(k)) rowsByPos.set(k, []);
		rowsByPos.get(k).push(r);
	}

	const prevByPos = new Map();
	for (const chunk of chunkArray(withPayment, MAX_QUERY_PARAMS_PER_CHUNK / 2)) {
		const where = chunk.map(() => "(world = ? AND position = ?)").join(" OR ");
		const args = [];
		for (const sp of chunk) args.push(sp.world, sp.position);
		const { results } = await env.DB.prepare(`SELECT * FROM containerScans WHERE ${where}`).bind(...args).all();
		for (const r of results) prevByPos.set(positionKey(r.world, r.position), r);
	}

	const now = new Date().toISOString(), today = now.slice(0, 10);
	const stmts = [];
	let sales = 0;
	for (const sp of withPayment) {
		const key = positionKey(sp.world, sp.position);
		const rows = rowsByPos.get(key) || [];
		const scannedAt = Date.parse(sp.scannedAt) ? new Date(Date.parse(sp.scannedAt)).toISOString() : now;
		const payment = Math.max(0, Math.round(Number(sp.payment)));
		const currency = String(sp.paymentCurrency || (rows[0] && rows[0].currency) || "").toLowerCase();
		const stock = {};
		for (const r of rows) {
			stock[r._key] = { a: Number(r.amount) || 0, p: priceInDiamonds(r) / (r.stackSize || 1), n: r.itemName, b: r.baseItem, s: r.seller };
		}
		const sellerKey = rows.length ? String(rows[0].seller).toLowerCase() : null;
		if (sellerKey && isStatsExcludedSeller(sellerKey)) continue;
		const prev = prevByPos.get(key);
		// an older scan arriving late must never become the new baseline
		if (prev && Date.parse(prev.scannedAt) >= Date.parse(scannedAt)) continue;

		if (prev && (!sellerKey || !prev.sellerKey || prev.sellerKey === sellerKey)) {
			const unit = CURRENCY_VALUE[currency] != null ? CURRENCY_VALUE[currency] : (CURRENCY_VALUE[String(prev.currency || "").toLowerCase()] || 1);
			const seen = taken.get(key) || { units: {}, value: 0 }; // bought while the mod watched: already recorded
			const paidUp = prev.paymentCount != null && payment > prev.paymentCount;
			const paidDia = paidUp ? Math.max(0, (payment - prev.paymentCount) * unit - seen.value) : 0;
			let before = {};
			try { before = JSON.parse(prev.stockJson || "{}"); } catch (e) { before = {}; }
			const drops = [];
			let dropValue = 0, beforeTotal = 0, nowTotal = 0;
			for (const rk in before) beforeTotal += Number(before[rk].a) || 0;
			for (const rk in stock) nowTotal += Number(stock[rk].a) || 0;
			for (const rk in before) {
				const b = before[rk];
				const left = stock[rk] ? stock[rk].a : 0;
				const gone = (Number(b.a) || 0) - left - (seen.units[rk] || 0);
				if (gone <= 0) continue;
				drops.push({ rk, b, gone });
				dropValue += gone * (Number(b.p) || 0);
			}
			const goneTotal = drops.reduce((a, d) => a + d.gone, 0);
			let basis = null, share = 0;
			if (paidDia > 0) {
				// what was paid covers this share of what went missing (rounding slack: 2%)
				basis = "paid";
				share = dropValue > 0 ? Math.min(1, (paidDia * 1.02) / dropValue) : (drops.length ? 1 : 0);
			} else if (!paidUp && goneTotal > 0 && nowTotal > 0 && goneTotal <= beforeTotal * DROP_SALE_MAX_SHARE) {
				// no payment to prove it (collected already?), but only a little went and the chest is still stocked
				basis = "drop";
				share = 1;
			}
			for (const d of basis ? drops : []) {
				const units = Math.round(d.gone * share);
				if (units <= 0) continue;
				const seller = d.b.s || (rows[0] && rows[0].seller) || "";
				const revenue = units * (Number(d.b.p) || 0);
				const itemKey = salesItemKey(d.b.b, d.b.n);
				stmts.push(env.DB.prepare(
					"INSERT INTO shopSales (world, position, seller, sellerKey, itemKey, itemName, baseItem, units, revenueDiamonds, date, detectedAt, basis) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
				).bind(sp.world, sp.position, seller, String(seller).toLowerCase(), itemKey, d.b.n || "", d.b.b || null, units, revenue, today, now, basis));
				stmts.push(env.DB.prepare(
					`INSERT INTO sellerItemDailyStats (seller, sellerKey, itemKey, itemName, world, date, totalStock, listingCount, avgPriceDiamonds, confirmedSold, confirmedRevenueDiamonds)
					 VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)
					 ON CONFLICT(sellerKey, itemKey, world, date) DO UPDATE SET
					   confirmedSold = confirmedSold + excluded.confirmedSold,
					   confirmedRevenueDiamonds = confirmedRevenueDiamonds + excluded.confirmedRevenueDiamonds`
				).bind(seller, String(seller).toLowerCase(), itemKey, d.b.n || "", sp.world, today, units, revenue));
				sales += units;
			}
		}

		stmts.push(env.DB.prepare(
			`INSERT INTO containerScans (world, position, sellerKey, currency, paymentCount, stockJson, scannedAt) VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(world, position) DO UPDATE SET sellerKey = excluded.sellerKey, currency = excluded.currency,
			   paymentCount = excluded.paymentCount, stockJson = excluded.stockJson, scannedAt = excluded.scannedAt`
		).bind(sp.world, sp.position, sellerKey, currency || null, payment, JSON.stringify(stock), scannedAt));
	}
	for (const c of chunkArray(stmts, 90)) await env.DB.batch(c);
	return sales;
}

// The world on a shop upload comes from the mod: detected automatically, but
// /setworld can overwrite it, so it can be wrong (by accident or on purpose).
// Firefly's and Honeybee's shop worlds almost never share a chest spot, so:
// for each world W an upload claims, its chests (spot + seller + item) that
// are already listed in the OTHER world at that spot, while W has nothing
// there, are "wrong"; chests W already has at that spot (same seller) are
// "right". More wrong than right means that part of the upload was scanned in
// the other world: returns those claimed worlds. New spots count for neither.
async function uploadWrongWorlds(env, rows) {
	const wrong = new Set();
	const COORD = /^-?\d+, -?\d+, -?\d+$/;
	for (const world of ["Firefly", "Honeybee"]) {
		const other = world === "Firefly" ? "Honeybee" : "Firefly";
		const mine = rows.filter((r) => r.world === world && COORD.test(String(r.position || "")));
		if (!mine.length) continue;
		const positions = [...new Set(mine.map((r) => r.position))].slice(0, 400);
		const lookup = async (w) => {
			const res = await Promise.all(chunkArray(positions, MAX_QUERY_PARAMS_PER_CHUNK).map((chunk) =>
				env.DB.prepare(`SELECT position, lower(seller) AS s, lower(itemName) AS i FROM listings WHERE world = ? AND position IN (${chunk.map(() => "?").join(",")})`)
					.bind(w, ...chunk).all()));
			return res.flatMap((x) => x.results);
		};
		const [here, there] = await Promise.all([lookup(world), lookup(other)]);
		if (!there.length) continue;
		const herePos = new Set(here.map((x) => x.position));
		const hereSeller = new Set(here.map((x) => x.position + "|" + x.s));
		const thereItem = new Set(there.map((x) => x.position + "|" + x.s + "|" + x.i));
		const wrongPos = new Set(), rightPos = new Set();
		for (const r of mine) {
			const s = String(r.seller).toLowerCase();
			if (hereSeller.has(r.position + "|" + s)) rightPos.add(r.position);
			else if (!herePos.has(r.position) && thereItem.has(r.position + "|" + s + "|" + String(r.itemName).toLowerCase())) wrongPos.add(r.position);
		}
		if (wrongPos.size > rightPos.size) wrong.add(world);
	}
	return wrong;
}

async function handleUploadListings(request, env) {
	if (!isAuthorized(request, env.API_KEY)) return json({ error: "Unauthorized" }, 401);

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const incoming = Array.isArray(body.rows) ? body.rows : [];

	const modVersion = typeof body.modVersion === "string" ? body.modVersion : null;
	if (!isVersionAtLeast(modVersion, MIN_UPLOAD_VERSION)) {
		return json({ error: `SCTP mod ${modVersion || "(unknown version)"} is no longer supported — please update to ${MIN_UPLOAD_VERSION} or later.` }, 426);
	}

	// modVersion is now guaranteed >= MIN_UPLOAD_VERSION (2.2.1), which is
	// itself above MIN_TRUSTED_PRUNE_VERSION (1.2.4) — so every upload that
	// reaches this point is always trusted for scannedPositions pruning.
	const scannedPositionsIn = Array.isArray(body.scannedPositions) ? body.scannedPositions : [];
	const validScannedPositions = scannedPositionsIn.filter((sp) => sp && sp.world && sp.position);
	const scannedSet = new Set(validScannedPositions.map((sp) => positionKey(sp.world, sp.position)));

	let added = 0, updated = 0, skipped = 0, removed = 0;
	try {
		const blockedSet = await getBlockedSellerSet(env, incoming.map((r) => r && r.seller));

		const acceptedRows = [];
		for (const r of incoming) {
			if (!r.itemName || !r.seller || !r.world) { skipped++; continue; }
			if (isBannedItem(r.baseItem, r.itemName)) { skipped++; continue; }
			if (isPaymentItem(r.baseItem, r.currency)) { skipped++; continue; }
			// Maps are catalogued in the mapart gallery instead (see handleGetListings).
			if (String(r.baseItem || "").toLowerCase() === "minecraft:filled_map") { skipped++; continue; }
			if (blockedSet.has(String(r.seller).toLowerCase())) { skipped++; continue; }
			acceptedRows.push(r);
		}
		const translated = await englishItemNames(env, acceptedRows);
		const bannedSet = await getBannedListingSet(env, translated.map((r) => r.seller));
		let validRows = translated
			.filter((row) => { if (bannedSet.has(bannedListingKey(row.seller, row.itemName))) { skipped++; return false; } return true; })
			.map((row) => ({ ...row, _key: rowKey(row) }));

		// Wrong-world guard (see uploadWrongWorlds): the part of an upload that's
		// labelled with the wrong world is dropped, rows and pruning alike. Still
		// answered with 200, so the mod clears its log instead of re-sending it.
		const wrongWorlds = await uploadWrongWorlds(env, validRows);
		if (wrongWorlds.size) {
			const before = validRows.length;
			validRows = validRows.filter((r) => !wrongWorlds.has(r.world));
			skipped += before - validRows.length;
			for (let i = validScannedPositions.length - 1; i >= 0; i--) {
				if (wrongWorlds.has(validScannedPositions[i].world)) { scannedSet.delete(positionKey(validScannedPositions[i].world, validScannedPositions[i].position)); validScannedPositions.splice(i, 1); }
			}
			console.log(`Wrong-world upload dropped (${[...wrongWorlds].join(", ")}): ${before - validRows.length} rows, mod ${modVersion}`);
		}

		const stmts = [];

		if (validRows.length > 0) {
			// Look up existing lastSeen for these keys so an older/duplicate
			// report of a listing never clobbers a fresher one already stored.
			// Chunked (see MAX_QUERY_PARAMS_PER_CHUNK) — a big scan-session
			// upload can easily have more distinct keys than one statement's
			// bound-parameter limit allows.
			const keys = [...new Set(validRows.map((r) => r._key))];
			const keyChunks = await Promise.all(chunkArray(keys, MAX_QUERY_PARAMS_PER_CHUNK).map((chunk) => {
				const placeholders = chunk.map(() => "?").join(",");
				return env.DB.prepare(`SELECT rowKey, lastSeen FROM listings WHERE rowKey IN (${placeholders})`).bind(...chunk).all();
			}));
			const existingMap = new Map();
			for (const existingRes of keyChunks) for (const r of existingRes.results) existingMap.set(r.rowKey, r.lastSeen);

			for (const r of validRows) {
				const prevLastSeen = existingMap.get(r._key);
				if (prevLastSeen === undefined) {
					added++;
				} else {
					if (rowTimestamp(r) < (Date.parse(prevLastSeen) || 0)) { skipped++; continue; }
					updated++;
				}
				stmts.push(buildListingUpsertStmt(env, r._key, r));
			}
		}

		// scannedPositions pruning: any listing already stored at a position
		// that was just actively re-scanned, but NOT re-reported in this exact
		// upload, is gone (sold out / chest emptied / shop removed) and is
		// deleted straight away. (It used to take 2 misses in a row, tracked in
		// missingStreak; the threshold is now 1, so one scan is enough. The
		// column and the counting stay so the old rule is one number away.)
		// Deliberately NOT nested inside the validRows check above — a chest
		// scanned down to fully empty sends scannedPositions with an empty
		// `rows`, and that's exactly the case pruning exists for.
		const MISSING_STREAK_THRESHOLD = 1;
		if (validScannedPositions.length > 0) {
			const freshKeysAtScannedPos = new Set(
				validRows.filter((r) => scannedSet.has(positionKey(r.world, r.position))).map((r) => r._key)
			);
			// Chunked two positions' worth of params per slot (world+position),
			// same reasoning as the keys lookup above — and, same as those,
			// fired concurrently rather than one chunk at a time.
			const scannedChunks = await Promise.all(chunkArray(validScannedPositions, MAX_QUERY_PARAMS_PER_CHUNK).map((chunk) => {
				const orClauses = chunk.map(() => "(world = ? AND position = ?)").join(" OR ");
				const bindArgs = [];
				for (const sp of chunk) bindArgs.push(sp.world, sp.position);
				return env.DB.prepare(`SELECT rowKey, missingStreak FROM listings WHERE ${orClauses}`).bind(...bindArgs).all();
			}));
			for (const atScanned of scannedChunks) {
				for (const row of atScanned.results) {
					if (freshKeysAtScannedPos.has(row.rowKey)) continue;
					const streak = (row.missingStreak || 0) + 1;
					if (streak >= MISSING_STREAK_THRESHOLD) {
						stmts.push(env.DB.prepare("DELETE FROM listings WHERE rowKey = ?").bind(row.rowKey));
						removed++;
					} else {
						stmts.push(env.DB.prepare("UPDATE listings SET missingStreak = ? WHERE rowKey = ?").bind(streak, row.rowKey));
					}
				}
			}
		}

		if (stmts.length > 0) await env.DB.batch(stmts);

		// which world(s) this connection scans, for the Firefly/Honeybee split of mod users
		const uploadWorlds = new Set();
		for (const r of validRows) if (r.world === "Firefly" || r.world === "Honeybee") uploadWorlds.add(r.world);
		for (const sp of validScannedPositions) if (sp.world === "Firefly" || sp.world === "Honeybee") uploadWorlds.add(sp.world);
		await recordUploadWorlds(env, request, uploadWorlds);

		// Real sales: never allowed to fail the upload itself.
		try {
			// purchases the mod saw happen (2.6+), named and filtered like listings
			const salesIn = (Array.isArray(body.sales) ? body.sales : []).slice(0, 200)
				.filter((r) => r && r.itemName && r.seller && r.world && r.position && !isBannedItem(r.baseItem, r.itemName) && !blockedSet.has(String(r.seller).toLowerCase()));
			const observed = salesIn.length ? await englishItemNames(env, salesIn) : [];
			await detectConfirmedSales(env, validRows, validScannedPositions, observed);
		} catch (e) { console.log("detectConfirmedSales failed: " + e); }

		if (added === 0 && updated === 0 && removed === 0) {
			return json({ added: 0, updated: 0, skipped, removed: 0, committed: false });
		}
		const totalRow = await env.DB.prepare("SELECT COUNT(*) as c FROM listings").first();
		return json({ added, updated, skipped, removed, total: totalRow.c, committed: true });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

// GET /seller/primary-world?name=<username> (public, cached) -> {world, counts}
// world is whichever world the player has the most shop listings in (Firefly on
// a tie or when they have none) — the site's generic "go to this player's
// profile" links redirect through /s/<name> (see 404.html) and use this to
// pick the world. Bedrock's leading '.' is ignored, same as everywhere else.
async function handleGetSellerPrimaryWorld(request, env, ctx) {
	const name = (new URL(request.url).searchParams.get("name") || "").trim();
	if (!name) return json({ error: "name is required" }, 400);
	return cachedGet(request, ctx, 300, async () => {
		const { results } = await env.DB.prepare(
			"SELECT world, COUNT(*) AS c FROM listings WHERE lower(ltrim(seller, '.')) = lower(ltrim(?, '.')) GROUP BY world"
		).bind(name).all();
		const counts = {};
		for (const r of results) counts[r.world] = r.c;
		const hb = counts.Honeybee || 0, ff = counts.Firefly || 0;
		return { world: hb > ff ? "Honeybee" : "Firefly", counts };
	});
}

// ---- GET /listings ----
// Every listing, for the site, the mod and anything else. Building it reads the
// whole listings table, so it's built once for everyone and kept in R2
// (cache/listings-<variant>.json), not once per Cloudflare data centre:
//   - an R2 copy younger than LISTINGS_FRESH_MS is used as is;
//   - one up to LISTINGS_STALE_MS old is used while a new one is built behind it;
//   - anything older (or none) is built right away.
// Variants: "full" is plain /listings, exactly as it's always been (old mods and
// every other consumer). ?lite=1 (the site and mod 3.1+) leaves out what they
// never read (rowKey, missingStreak, mapId, false flags) and adds itemNameEn
// when a name is a known translation (so the site needn't download the 4 MB
// language table). ?mapart=1 adds the mapart gallery rows to either.
// Each variant has an ETag (a hash of it), so an unchanged copy is a 304.
const LISTINGS_FRESH_MS = 60 * 1000;
const LISTINGS_STALE_MS = 3 * 60 * 1000;
const LISTINGS_EDGE_TTL_SECONDS = 60;
let listingsBuilding = null; // this isolate's build in progress, so it never runs twice at once

function listingsVariant(url) {
	return (url.searchParams.get("lite") === "1" ? "lite" : "full") + (url.searchParams.get("mapart") === "1" ? "-mapart" : "");
}

/** Answers a conditional request with 304 when its ETag still matches. */
function notModified(request, res) {
	const want = request.headers.get("If-None-Match");
	const etag = res.headers.get("ETag");
	if (!want || !etag || !want.split(",").map((s) => s.trim().replace(/^W\//, "")).includes(etag)) return null;
	const headers = new Headers(res.headers);
	headers.delete("Content-Length");
	return new Response(null, { status: 304, headers });
}

async function handleGetListings(request, env, ctx) {
	const url = new URL(request.url);
	const variant = listingsVariant(url);
	const cache = caches.default;
	const cacheUrl = new URL(url);
	cacheUrl.searchParams.set("__ce", CACHE_EPOCH);
	const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

	let res = await cache.match(cacheKey);
	if (!res) {
		let stored = null;
		try { stored = await listingsFromStore(env, ctx, variant); } catch (e) { console.error("listings store", e); }
		if (!stored) return listingsDirect(env, variant); // R2 trouble: build this one straight from D1, like before
		res = new Response(stored.body, {
			headers: { "Content-Type": "application/json", ...corsHeaders(), "Cache-Control": `public, max-age=${LISTINGS_EDGE_TTL_SECONDS}`, ETag: stored.etag },
		});
		ctx.waitUntil(cache.put(cacheKey, res.clone()));
	}
	return notModified(request, res) || res;
}

/** One variant built straight from D1 without R2 (only when R2 fails). */
async function listingsDirect(env, variant) {
	let rows = await getAllListingRows(env);
	if (variant.endsWith("-mapart")) rows = rows.concat(await getMapartGalleryRows(env));
	if (variant.startsWith("lite")) {
		const english = await englishNameLookup();
		rows = rows.map((r) => liteListingRow(r, english));
	}
	const res = json(rows);
	res.headers.set("Cache-Control", `public, max-age=${LISTINGS_EDGE_TTL_SECONDS}`);
	return res;
}

/** { body, etag } of one variant: from R2 when it's recent enough, otherwise freshly built. */
async function listingsFromStore(env, ctx, variant) {
	const obj = await env.SNAPSHOTS.get(`cache/listings-${variant}.json`).catch(() => null);
	const meta = (obj && obj.customMetadata) || {};
	const age = Date.now() - (Number(meta.builtAt) || 0);
	if (obj && meta.etag && age < LISTINGS_STALE_MS) {
		if (age >= LISTINGS_FRESH_MS) ctx.waitUntil(buildListingsOnce(env).catch((e) => console.error("listings build", e)));
		return { body: obj.body, etag: meta.etag };
	}
	if (obj) await obj.body.cancel().catch(() => {});
	const etags = await buildListingsOnce(env);
	const fresh = await env.SNAPSHOTS.get(`cache/listings-${variant}.json`);
	return { body: fresh.body, etag: etags[variant] };
}

function buildListingsOnce(env) {
	if (!listingsBuilding) listingsBuilding = buildListings(env).finally(() => { listingsBuilding = null; });
	return listingsBuilding;
}

/**
 * Builds every variant and stores them in R2, one at a time (a variant is up
 * to ~13 MB, so they're not all kept in memory). Returns { variant: etag }.
 */
async function buildListings(env) {
	let rows = await getAllListingRows(env);
	const gallery = await getMapartGalleryRows(env);
	const english = await englishNameLookup();
	const builtAt = String(Date.now());
	const enc = new TextEncoder();
	const etags = {};
	const store = async (variant, bytes) => {
		const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
		const etag = '"' + [...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("") + '"';
		await env.SNAPSHOTS.put(`cache/listings-${variant}.json`, bytes, {
			httpMetadata: { contentType: "application/json" }, customMetadata: { builtAt, etag },
		});
		etags[variant] = etag;
	};
	// "[a,b]" + [g] -> "[a,b,g]", the same bytes as JSON.stringify(rows.concat(extra))
	const withExtra = (bytes, rowCount, extra) => {
		if (!extra.length) return bytes;
		const more = enc.encode(JSON.stringify(extra));
		if (!rowCount) return more;
		const out = new Uint8Array(bytes.length + more.length - 1);
		out.set(bytes.subarray(0, bytes.length - 1));
		out[bytes.length - 1] = 44; // ","
		out.set(more.subarray(1), bytes.length);
		return out;
	};

	const count = rows.length;
	let bytes = enc.encode(JSON.stringify(rows));
	await store("full", bytes);
	await store("full-mapart", withExtra(bytes, count, gallery));
	rows = rows.map((r) => liteListingRow(r, english));
	bytes = enc.encode(JSON.stringify(rows));
	rows = null;
	await store("lite", bytes);
	await store("lite-mapart", withExtra(bytes, count, gallery.map((r) => liteListingRow(r, english))));
	return etags;
}

/** A listing row for ?lite=1: without what the site and mod never read, plus itemNameEn. */
function liteListingRow(r, english) {
	const o = {};
	for (const k in r) {
		if (k === "rowKey" || k === "missingStreak" || k === "mapId") continue;
		if (r[k] === false) continue; // flags are only sent when true
		o[k] = r[k];
	}
	const en = english(r.baseItem, r.itemName);
	if (en && en !== r.itemName) o.itemNameEn = en;
	return o;
}

// The English name for a known translation of an item's name (from
// /data/item-lang-table.json, the same table the site used to download), else null.
let englishLangCache = null; // { at, sets: Map(baseItem -> Set), en: { baseItem: name } }
async function englishNameLookup() {
	if (!englishLangCache || Date.now() - englishLangCache.at > 6 * 3600 * 1000) {
		try {
			const res = await fetch(ITEM_LANG_TABLE_URL);
			if (res.ok) {
				const table = await res.json();
				const sets = new Map(), en = {};
				for (const baseItem in table) { sets.set(baseItem, new Set(table[baseItem].alt)); en[baseItem] = table[baseItem].en; }
				englishLangCache = { at: Date.now(), sets, en };
			}
		} catch (e) { /* keep the old table, or none */ }
	}
	const c = englishLangCache;
	return (baseItem, itemName) => {
		const set = c && c.sets.get(baseItem);
		return set && set.has(alphaOnly(itemName)) ? c.en[baseItem] : null;
	};
}

/** Shop listings (minus blocked sellers), marketplace posts and auction lots: plain /listings without the gallery. */
async function getAllListingRows(env) {
	{
		// Defense-in-depth: handleUploadListings already refuses new rows from
		// a blocked seller, but this excludes anything already stored from
		// before a block was added too, so a block takes effect immediately.
		const { results } = await env.DB.prepare(
			"SELECT * FROM listings WHERE lower(seller) NOT IN (SELECT usernameKey FROM blockedSellers)"
		).all();
		const shopRows = results.map((r) => ({ ...r, bulk: !!r.bulk, bundled: !!r.bundled, mixedContents: !!r.mixedContents }));
		// Active marketplace posts (selling AND lookingFor) are merged straight
		// into the same array everything already reads — the site's listings
		// table/search, item pages, and the mod's /search + watchlist check all
		// just consume GET /listings already, so this is the only change needed
		// for marketplace posts to show up everywhere shop listings do. Each row
		// is tagged marketplace/marketplaceType/marketplaceListingId so a
		// consumer that specifically shouldn't treat these as real purchasable
		// shop stock (e.g. the /list build-planner) can filter them back out.
		const marketplaceRows = await getActiveMarketplaceRows(env);
		// ?mapart=1 (the website's listings table) also adds one row per
		// catalogued mapart (buildListings' "-mapart" variants). The mod and
		// every other consumer call plain /listings and never see them, so
		// nothing mistakes a gallery piece for real shop stock.
		// Rares entered in an upcoming or running auction, tagged like marketplace
		// posts (marketplaceType "auction"), so they show up wherever those do.
		const auctionRows = await getAuctionLotRows(env).catch(() => []);
		return shopRows.concat(marketplaceRows, auctionRows);
	}
}

// ---------------- marketplace ----------------

const MARKETPLACE_LISTING_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

function newId() {
	return crypto.randomUUID();
}

async function notifyAccount(env, accountId, type, message, listingId) {
	await env.DB.prepare(
		"INSERT INTO marketplaceNotifications (id, accountId, type, message, listingId, createdAt) VALUES (?, ?, ?, ?, ?, ?)"
	).bind(newId(), accountId, type, message, listingId || null, new Date().toISOString()).run();
}

// Everything an admins row knows about how to reach that person in-game —
// used only once a trade is actually confirmed (a bid accepted), never
// exposed anywhere else. mcUsername is always shown when set, verified or
// not, since it's still the most useful single piece of info for finding
// someone in-game; contactDiscord/contactTimezone are self-reported free
// text (see /account/contact-info) and only shown if the account set them.
function contactInfoText(admin) {
	const parts = [`account username: ${admin.username}`];
	if (admin.mcUsername) parts.push(`Minecraft: ${admin.mcUsername}`);
	if (admin.contactDiscord) parts.push(`Discord: ${admin.contactDiscord}`);
	if (admin.contactTimezone) parts.push(`Timezone: ${admin.contactTimezone}`);
	return parts.join("\n");
}

// "diamondstack" is marketplace-only currency (real shop signs never use
// it) — shown as "STX" everywhere else (the marketplace page's own
// CURRENCY_LABELS, in-game WatchlistJoinCheck, etc.), so this baked-in
// priceLabel (rendered as-is by index.html/list/404.html's listings tables)
// needs the same abbreviation instead of the raw currency string.
function marketplacePriceLabel(amount, currency, suffix) {
	if (amount == null) return null;
	const currencyText = currency === "diamondstack" ? "STX" : currency || "?";
	return `${amount} ${currencyText} (${suffix})`;
}

// Maps one marketplaceListings row into the same shape GET /listings
// returns — see handleGetListings for why.
function marketplaceRowAsListing(m, posterName) {
	const base = {
		// Shared with real shop rows (see 0016_listing_ids.sql) so the share
		// button/link can treat every row the same regardless of origin.
		id: m.id,
		itemName: m.itemName, baseItem: m.baseItem || "", bulk: false, bundled: false, mixedContents: false,
		stackSize: m.quantity, amount: m.quantity, stacksInStock: 1,
		seller: posterName, world: m.world, position: "Marketplace listing",
		lastSeen: m.createdAt, availableSince: m.createdAt,
		marketplace: true, marketplaceType: m.type, marketplaceListingId: m.id,
	};
	if (m.type === "selling") {
		const price = m.askingPrice != null ? m.askingPrice : m.startingBid;
		const currency = m.askingPrice != null ? m.askingCurrency : m.startingBidCurrency;
		return { ...base, price, currency, priceLabel: marketplacePriceLabel(price, currency, m.askingPrice != null ? "asking" : "starting bid") };
	}
	return { ...base, price: m.budget, currency: m.budgetCurrency, priceLabel: marketplacePriceLabel(m.budget, m.budgetCurrency, "budget") };
}

/**
 * Lots still waiting in auctions that aren't finished, as listing rows: the
 * seller is whoever entered it, the price is the starting bid (or "host picks"),
 * and position names the auction. Tagged marketplace + marketplaceType
 * "auction" so consumers keep them apart from real shop stock.
 */
async function getAuctionLotRows(env) {
	const { results } = await env.DB.prepare(
		`SELECT i.*, a.title AS auctionTitle, a.auctionAt, a.world AS auctionWorld, a.type AS auctionType
		 FROM auctionItems i JOIN auctions a ON a.id = i.auctionId
		 WHERE i.status = 'entered' AND a.deletedAt IS NULL AND a.status != 'finished' AND a.auctionAt > ?`
	).bind(new Date(Date.now() - 12 * 3600 * 1000).toISOString()).all(); // upcoming, or started in the last 12 hours
	return results.map((i) => {
		const day = new Date(i.auctionAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/Amsterdam" });
		const qty = i.quantity || 1;
		return {
			id: "auction-" + i.id,
			itemName: i.itemName, baseItem: "", bulk: false, bundled: false, mixedContents: false,
			stackSize: qty, amount: qty, stacksInStock: 1,
			seller: i.mcUsername, world: i.auctionWorld, position: `Auction: ${i.auctionTitle} (${day})`,
			lastSeen: i.createdAt, availableSince: i.createdAt,
			price: i.hostPicks ? null : i.startDia, currency: "diamond",
			priceLabel: i.hostPicks ? "host picks (auction)" : `${fmtDia(i.startDia)} ${i.auctionType === "regular" ? "starting price" : "starting bid"}`,
			marketplace: true, marketplaceType: "auction", marketplaceListingId: null,
			auctionId: i.auctionId, auctionTitle: i.auctionTitle, auctionAt: i.auctionAt,
		};
	});
}

async function getActiveMarketplaceRows(env) {
	const { results } = await env.DB.prepare(
		`SELECT ml.*, a.username AS accountUsername, a.mcUsername AS accountMcUsername
		 FROM marketplaceListings ml JOIN admins a ON a.id = ml.accountId
		 WHERE ml.status = 'active' AND ml.expiresAt > ?`
	).bind(new Date().toISOString()).all();
	return results.map((m) => marketplaceRowAsListing(m, m.accountMcUsername || m.accountUsername));
}

// GET /marketplace/listings — public. Same active-listing set as the rows
// merged into GET /listings, but in the marketplace's own richer shape
// (bid count/highest bid) — used by the /marketplace page and by the mod's
// local watchlist check (see WatchlistJoinCheck), which needs nothing more
// than this to work — no server-side "what is this player watching" ever exists.
async function handleGetMarketplaceListings(request, env, ctx) {
	return cachedGet(request, ctx, CACHE_TTL_SECONDS, async () => {
		const { results } = await env.DB.prepare(
			`SELECT ml.*, a.username AS accountUsername, a.mcUsername AS accountMcUsername
			 FROM marketplaceListings ml JOIN admins a ON a.id = ml.accountId
			 WHERE ml.status = 'active' AND ml.expiresAt > ?`
		).bind(new Date().toISOString()).all();

		const listingIds = results.map((r) => r.id);
		const bidsByListing = new Map();
		if (listingIds.length > 0) {
			for (const chunk of chunkArray(listingIds, MAX_QUERY_PARAMS_PER_CHUNK)) {
				const placeholders = chunk.map(() => "?").join(",");
				// Every bid regardless of status — "previous bids" in the listing
				// popup shows the full history (amount/currency/message/status),
				// never who placed it (see bidHistory below); bidCount/highestBid
				// still only consider currently-open (pending) offers.
				const { results: bids } = await env.DB.prepare(
					`SELECT * FROM marketplaceBids WHERE listingId IN (${placeholders}) ORDER BY createdAt DESC`
				).bind(...chunk).all();
				for (const b of bids) {
					if (!bidsByListing.has(b.listingId)) bidsByListing.set(b.listingId, []);
					bidsByListing.get(b.listingId).push(b);
				}
			}
		}

		return results.map((m) => {
			const allBids = bidsByListing.get(m.id) || [];
			const pendingBids = allBids.filter((b) => b.status === "pending");
			let highestBid = null;
			for (const b of pendingBids) {
				if (!highestBid || marketplaceValueInDiamonds(b.amount, b.currency) > marketplaceValueInDiamonds(highestBid.amount, highestBid.currency)) highestBid = b;
			}
			return {
				id: m.id, type: m.type, itemName: m.itemName, baseItem: m.baseItem, world: m.world,
				quantity: m.quantity, notes: m.notes,
				askingPrice: m.askingPrice, askingCurrency: m.askingCurrency,
				startingBid: m.startingBid, startingBidCurrency: m.startingBidCurrency,
				budget: m.budget, budgetCurrency: m.budgetCurrency,
				createdAt: m.createdAt, expiresAt: m.expiresAt,
				seller: m.accountMcUsername || m.accountUsername,
				bidCount: pendingBids.length,
				highestBid: highestBid ? { amount: highestBid.amount, currency: highestBid.currency } : null,
				// Anonymized bid history for the public popup — amount/currency/
				// message/status/time only, never bidderAccountId, so a public
				// visitor can see how bidding has gone without learning who's bidding.
				bidHistory: allBids.map((b) => ({ amount: b.amount, currency: b.currency, message: b.message, status: b.status, createdAt: b.createdAt })),
			};
		});
	});
}

async function handleCreateMarketplaceListing(request, env) {
	const auth = await requireAnyAdmin(request, env); // any logged-in account, admin or not
	if (!auth.ok) return auth.response;

	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }

	const type = body.type === "lookingFor" ? "lookingFor" : body.type === "selling" ? "selling" : null;
	if (!type) return json({ error: "type must be 'selling' or 'lookingFor'" }, 400);
	const itemName = String(body.itemName || "").trim();
	if (!itemName) return json({ error: "itemName is required" }, 400);
	const world = MARKETPLACE_WORLDS.has(body.world) ? body.world : null;
	if (!world) return json({ error: "world must be 'Firefly', 'Honeybee', or 'Cross-world'" }, 400);
	const quantity = Math.max(1, parseInt(body.quantity, 10) || 1);
	const baseItem = body.baseItem ? String(body.baseItem).trim() : null;
	const notes = body.notes ? String(body.notes).trim().slice(0, 500) : null;

	const id = newId();
	const now = new Date();
	const createdAt = now.toISOString();
	const expiresAt = new Date(now.getTime() + MARKETPLACE_LISTING_LIFETIME_MS).toISOString();

	if (type === "selling") {
		const askingPrice = body.askingPrice != null && body.askingPrice !== "" ? Number(body.askingPrice) : null;
		const askingCurrency = askingPrice != null ? String(body.askingCurrency || "").trim() : null;
		const startingBid = body.startingBid != null && body.startingBid !== "" ? Number(body.startingBid) : null;
		const startingBidCurrency = startingBid != null ? String(body.startingBidCurrency || "").trim() : null;
		if (askingPrice == null && startingBid == null) return json({ error: "Provide an asking price, a starting bid, or both" }, 400);
		if (askingPrice != null && !MARKETPLACE_CURRENCIES.has(askingCurrency)) return json({ error: "askingCurrency must be diamond, diamondblock, or diamondstack" }, 400);
		if (startingBid != null && !MARKETPLACE_CURRENCIES.has(startingBidCurrency)) return json({ error: "startingBidCurrency must be diamond, diamondblock, or diamondstack" }, 400);
		await env.DB.prepare(
			`INSERT INTO marketplaceListings (id, accountId, type, itemName, baseItem, world, quantity, notes, askingPrice, askingCurrency, startingBid, startingBidCurrency, status, createdAt, expiresAt)
			 VALUES (?, ?, 'selling', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
		).bind(id, auth.admin.id, itemName, baseItem, world, quantity, notes, askingPrice, askingCurrency, startingBid, startingBidCurrency, createdAt, expiresAt).run();
	} else {
		const budget = body.budget != null && body.budget !== "" ? Number(body.budget) : null;
		const budgetCurrency = budget != null ? String(body.budgetCurrency || "").trim() : null;
		if (budget != null && !MARKETPLACE_CURRENCIES.has(budgetCurrency)) return json({ error: "budgetCurrency must be diamond, diamondblock, or diamondstack" }, 400);
		await env.DB.prepare(
			`INSERT INTO marketplaceListings (id, accountId, type, itemName, baseItem, world, quantity, notes, budget, budgetCurrency, status, createdAt, expiresAt)
			 VALUES (?, ?, 'lookingFor', ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
		).bind(id, auth.admin.id, itemName, baseItem, world, quantity, notes, budget, budgetCurrency, createdAt, expiresAt).run();
	}

	return json({ ok: true, id });
}

// ---------------- marketplace: jobs/tasks ----------------
// Deliberately simpler than item listings — see 0015_marketplace_jobs.sql's
// header comment. No bidding: "I'm interested" is a single action that
// reveals contact info to both sides right away, and the job stays active
// (so more than one person can express interest) until the poster closes it.

const MARKETPLACE_JOB_TYPES = new Set(["hiring", "forHire"]);

async function handleCreateMarketplaceJob(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }

	const type = MARKETPLACE_JOB_TYPES.has(body.type) ? body.type : null;
	if (!type) return json({ error: "type must be 'hiring' or 'forHire'" }, 400);
	const title = String(body.title || "").trim().slice(0, 100);
	if (!title) return json({ error: "title is required" }, 400);
	const description = body.description ? String(body.description).trim().slice(0, 1000) : null;
	const world = MARKETPLACE_WORLDS.has(body.world) ? body.world : null;
	if (!world) return json({ error: "world must be 'Firefly', 'Honeybee', or 'Cross-world'" }, 400);
	const rewardAmount = body.rewardAmount != null && body.rewardAmount !== "" ? Number(body.rewardAmount) : null;
	const rewardCurrency = rewardAmount != null ? String(body.rewardCurrency || "").trim() : null;
	if (rewardAmount != null && (!(rewardAmount > 0) || !MARKETPLACE_CURRENCIES.has(rewardCurrency))) {
		return json({ error: "rewardCurrency must be diamond, diamondblock, or diamondstack, with a positive rewardAmount" }, 400);
	}
	let deadline = null;
	if (body.deadline) {
		const d = new Date(body.deadline);
		if (!isNaN(d.getTime())) deadline = d.toISOString();
	}

	const id = newId();
	const now = new Date();
	const createdAt = now.toISOString();
	const expiresAt = new Date(now.getTime() + MARKETPLACE_LISTING_LIFETIME_MS).toISOString();

	await env.DB.prepare(
		`INSERT INTO marketplaceJobs (id, accountId, type, title, description, rewardAmount, rewardCurrency, world, deadline, status, createdAt, expiresAt)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
	).bind(id, auth.admin.id, type, title, description, rewardAmount, rewardCurrency, world, deadline, createdAt, expiresAt).run();

	return json({ ok: true, id });
}

// GET /marketplace/jobs — public, cached. Same shape philosophy as GET
// /marketplace/listings: everything needed to render the list without a
// second round trip, but never bidder/interest identity (see
// handleGetMyMarketplace for the private "who's interested" view).
async function handleGetMarketplaceJobs(request, env, ctx) {
	return cachedGet(request, ctx, CACHE_TTL_SECONDS, async () => {
		const { results } = await env.DB.prepare(
			`SELECT mj.*, a.username AS accountUsername, a.mcUsername AS accountMcUsername
			 FROM marketplaceJobs mj JOIN admins a ON a.id = mj.accountId
			 WHERE mj.status = 'active' AND mj.expiresAt > ?`
		).bind(new Date().toISOString()).all();

		const jobIds = results.map((r) => r.id);
		const interestCountByJob = new Map();
		const reviewsByJob = new Map();
		if (jobIds.length > 0) {
			for (const chunk of chunkArray(jobIds, MAX_QUERY_PARAMS_PER_CHUNK)) {
				const placeholders = chunk.map(() => "?").join(",");
				const { results: counts } = await env.DB.prepare(
					`SELECT jobId, COUNT(*) as c FROM marketplaceJobInterests WHERE jobId IN (${placeholders}) GROUP BY jobId`
				).bind(...chunk).all();
				for (const row of counts) interestCountByJob.set(row.jobId, row.c);
				const { results: reviews } = await env.DB.prepare(
					`SELECT jobId, SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END) AS up, SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END) AS down
					 FROM marketplaceJobReviews WHERE jobId IN (${placeholders}) GROUP BY jobId`
				).bind(...chunk).all();
				for (const row of reviews) reviewsByJob.set(row.jobId, { up: row.up, down: row.down });
			}
		}

		return results.map((j) => ({
			id: j.id, type: j.type, title: j.title, description: j.description,
			rewardAmount: j.rewardAmount, rewardCurrency: j.rewardCurrency,
			world: j.world, deadline: j.deadline,
			createdAt: j.createdAt, expiresAt: j.expiresAt,
			poster: j.accountMcUsername || j.accountUsername,
			interestCount: interestCountByJob.get(j.id) || 0,
			thumbsUp: (reviewsByJob.get(j.id) || { up: 0 }).up,
			thumbsDown: (reviewsByJob.get(j.id) || { down: 0 }).down,
		}));
	});
}

// A single action, not a bid — records interest, then immediately hands the
// poster's contact info back in the response (for the responder) and
// notifies the poster with the responder's contact info (so neither side
// has to check back). The job stays active either way.
async function handleExpressJobInterest(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const jobId = String(body.jobId || "");
	const message = body.message ? String(body.message).trim().slice(0, 300) : null;
	if (!jobId) return json({ error: "jobId is required" }, 400);

	const job = await env.DB.prepare("SELECT * FROM marketplaceJobs WHERE id = ?").bind(jobId).first();
	if (!job || job.status !== "active") return json({ error: "That job isn't open" }, 400);
	if (job.accountId === auth.admin.id) return json({ error: "You can't express interest in your own job" }, 400);

	const existing = await env.DB.prepare(
		"SELECT id FROM marketplaceJobInterests WHERE jobId = ? AND interestedAccountId = ?"
	).bind(jobId, auth.admin.id).first();
	if (existing) return json({ error: "You've already expressed interest in this job" }, 400);

	await env.DB.prepare(
		"INSERT INTO marketplaceJobInterests (id, jobId, interestedAccountId, message, createdAt) VALUES (?, ?, ?, ?, ?)"
	).bind(newId(), jobId, auth.admin.id, message, new Date().toISOString()).run();

	const poster = await env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(job.accountId).first();
	const verb = job.type === "hiring" ? "wants the job" : "wants to hire you";
	await notifyAccount(env, job.accountId, "jobInterest",
		`${auth.admin.username} ${verb} for your "${job.title}" post! Contact them via:\n${contactInfoText(auth.admin)}`, jobId);

	// the treasure hunt's job (chapter 8): the Shellkeeper answers hunters straight away
	const huntReply = await hunt.jobInterestReply(env, jobId, auth.admin.id);
	return json({ ok: true, contactInfo: poster ? contactInfoText(poster) : null, reply: huntReply || undefined });
}

// POST /marketplace/jobs/review — thumbs up/down on a job post, with an
// optional written comment. One review per (job, reviewer); posting again
// just changes it, vote: 0 removes it (comment included).
// Anyone with an account can review any job except their own.
async function handleReviewMarketplaceJob(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const jobId = String(body.jobId || "");
	const vote = Number(body.vote);
	const comment = body.comment ? String(body.comment).trim().slice(0, 500) || null : null;
	if (!jobId) return json({ error: "jobId is required" }, 400);
	if (![1, -1, 0].includes(vote)) return json({ error: "vote must be 1, -1, or 0" }, 400);

	const job = await env.DB.prepare("SELECT id, accountId FROM marketplaceJobs WHERE id = ?").bind(jobId).first();
	if (!job) return json({ error: "Job not found" }, 404);
	if (job.accountId === auth.admin.id) return json({ error: "You can't review your own job post" }, 400);

	if (vote === 0) {
		await env.DB.prepare("DELETE FROM marketplaceJobReviews WHERE jobId = ? AND reviewerAccountId = ?").bind(jobId, auth.admin.id).run();
	} else {
		await env.DB.prepare(
			`INSERT INTO marketplaceJobReviews (id, jobId, reviewerAccountId, vote, comment, createdAt) VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(jobId, reviewerAccountId) DO UPDATE SET vote = excluded.vote, comment = excluded.comment, createdAt = excluded.createdAt`
		).bind(newId(), jobId, auth.admin.id, vote, comment, new Date().toISOString()).run();
	}
	return json({ ok: true });
}

// GET /marketplace/jobs/reviews?jobId= — public. Every review on one job,
// newest first, with the reviewer's name. Not cached, so your own review
// shows up right after posting it.
async function handleGetMarketplaceJobReviews(request, env) {
	const jobId = new URL(request.url).searchParams.get("jobId") || "";
	if (!jobId) return json({ error: "jobId is required" }, 400);
	const { results } = await env.DB.prepare(
		`SELECT r.vote, r.comment, r.createdAt, a.username AS accountUsername, a.mcUsername AS accountMcUsername
		 FROM marketplaceJobReviews r JOIN admins a ON a.id = r.reviewerAccountId
		 WHERE r.jobId = ? ORDER BY r.createdAt DESC LIMIT 200`
	).bind(jobId).all();
	return json({
		reviews: results.map((r) => ({
			reviewer: r.accountMcUsername || r.accountUsername,
			vote: r.vote, comment: r.comment || null, createdAt: r.createdAt,
		})),
	});
}

// POST /marketplace/listings/renew and /marketplace/jobs/renew — body {id}.
// Owner only. Pushes expiresAt a full lifetime (14 days) out from now, so a
// post that's still relevant doesn't have to be deleted and posted again.
// Also revives a post the daily sweep already flipped to 'expired' — but
// never one that was sold, fulfilled or cancelled. createdAt is untouched,
// so renewing doesn't bump a post to the top of "newest".
async function renewMarketplacePost(request, env, table, notYours) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const id = String(body.id || "");
	if (!id) return json({ error: "id is required" }, 400);

	const post = await env.DB.prepare(`SELECT id, accountId, status FROM ${table} WHERE id = ?`).bind(id).first();
	if (!post) return json({ error: "Not found" }, 404);
	if (post.accountId !== auth.admin.id) return json({ error: notYours }, 403);
	if (post.status !== "active" && post.status !== "expired") return json({ error: "Only active or expired posts can be renewed" }, 400);

	const expiresAt = new Date(Date.now() + MARKETPLACE_LISTING_LIFETIME_MS).toISOString();
	await env.DB.prepare(`UPDATE ${table} SET status = 'active', expiresAt = ?, closedAt = NULL, closedReason = NULL WHERE id = ?`)
		.bind(expiresAt, id).run();
	return json({ ok: true, expiresAt });
}

async function handleRenewMarketplaceListing(request, env) {
	return renewMarketplacePost(request, env, "marketplaceListings", "Not your listing");
}

async function handleRenewMarketplaceJob(request, env) {
	return renewMarketplacePost(request, env, "marketplaceJobs", "Not your job listing");
}

async function handleCloseMarketplaceJob(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const id = String(body.id || "");
	const status = body.status === "fulfilled" || body.status === "cancelled" ? body.status : null;
	if (!id || !status) return json({ error: "id and a valid status ('fulfilled' or 'cancelled') are required" }, 400);

	const job = await env.DB.prepare("SELECT * FROM marketplaceJobs WHERE id = ?").bind(id).first();
	if (!job) return json({ error: "Job not found" }, 404);
	if (job.accountId !== auth.admin.id) return json({ error: "Not your job listing" }, 403);
	if (job.status !== "active") return json({ error: "Job isn't active" }, 400);

	await env.DB.prepare("UPDATE marketplaceJobs SET status = ?, closedAt = ?, closedReason = ? WHERE id = ?")
		.bind(status, new Date().toISOString(), status === "fulfilled" ? "marked fulfilled by poster" : "cancelled by poster", id).run();
	return json({ ok: true });
}

async function handleCancelMarketplaceListing(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const id = String(body.id || "");
	if (!id) return json({ error: "id is required" }, 400);

	const listing = await env.DB.prepare("SELECT * FROM marketplaceListings WHERE id = ?").bind(id).first();
	if (!listing) return json({ error: "Listing not found" }, 404);
	if (listing.accountId !== auth.admin.id) return json({ error: "Not your listing" }, 403);
	if (listing.status !== "active") return json({ error: "Listing isn't active" }, 400);

	await env.DB.prepare("UPDATE marketplaceListings SET status = 'cancelled', closedAt = ?, closedReason = 'cancelled by owner' WHERE id = ?")
		.bind(new Date().toISOString(), id).run();
	return json({ ok: true });
}

async function handlePlaceBid(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const listingId = String(body.listingId || "");
	const amount = Number(body.amount);
	const currency = String(body.currency || "").trim();
	const message = body.message ? String(body.message).trim().slice(0, 300) : null;
	if (!listingId || !amount || amount <= 0 || !currency) return json({ error: "listingId, a positive amount, and currency are required" }, 400);
	if (!MARKETPLACE_CURRENCIES.has(currency)) return json({ error: "currency must be diamond, diamondblock, or diamondstack" }, 400);

	const listing = await env.DB.prepare("SELECT * FROM marketplaceListings WHERE id = ?").bind(listingId).first();
	if (!listing || listing.status !== "active") return json({ error: "That listing isn't open for offers" }, 400);
	if (listing.accountId === auth.admin.id) return json({ error: "You can't respond to your own listing" }, 400);

	const id = newId();
	const createdAt = new Date().toISOString();
	await env.DB.prepare(
		"INSERT INTO marketplaceBids (id, listingId, bidderAccountId, amount, currency, message, createdAt, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')"
	).bind(id, listingId, auth.admin.id, amount, currency, message, createdAt).run();

	// Same "bid" row/mechanism works in both directions: on a "selling" post
	// it's a buyer's bid; on a "lookingFor" post it's someone offering to
	// sell at that price — only the notification wording differs.
	const notifyMsg = listing.type === "lookingFor"
		? `${auth.admin.username} offered to sell you ${listing.itemName} for ${amount} ${currency}.`
		: `${auth.admin.username} bid ${amount} ${currency} on your ${listing.itemName} listing.`;
	await notifyAccount(env, listing.accountId, "newBid", notifyMsg, listingId);
	return json({ ok: true, id });
}

async function handleWithdrawBid(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const bidId = String(body.bidId || "");
	if (!bidId) return json({ error: "bidId is required" }, 400);

	const bid = await env.DB.prepare("SELECT * FROM marketplaceBids WHERE id = ?").bind(bidId).first();
	if (!bid) return json({ error: "Bid not found" }, 404);
	if (bid.bidderAccountId !== auth.admin.id) return json({ error: "Not your bid" }, 403);
	if (bid.status !== "pending") return json({ error: "Bid isn't pending" }, 400);

	await env.DB.prepare("UPDATE marketplaceBids SET status = 'withdrawn' WHERE id = ?").bind(bidId).run();
	return json({ ok: true });
}

async function handleAcceptBid(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const bidId = String(body.bidId || "");
	if (!bidId) return json({ error: "bidId is required" }, 400);

	const bid = await env.DB.prepare("SELECT * FROM marketplaceBids WHERE id = ?").bind(bidId).first();
	if (!bid || bid.status !== "pending") return json({ error: "Bid not found or no longer pending" }, 404);
	const listing = await env.DB.prepare("SELECT * FROM marketplaceListings WHERE id = ?").bind(bid.listingId).first();
	if (!listing || listing.accountId !== auth.admin.id) return json({ error: "Not your listing" }, 403);
	if (listing.status !== "active") return json({ error: "Listing isn't active" }, 400);

	const now = new Date().toISOString();
	const stmts = [
		env.DB.prepare("UPDATE marketplaceBids SET status = 'accepted' WHERE id = ?").bind(bidId),
		env.DB.prepare("UPDATE marketplaceListings SET status = 'fulfilled', closedAt = ?, closedReason = 'bid accepted' WHERE id = ?").bind(now, listing.id),
	];
	// Every other still-pending bid on this listing loses automatically — the item's spoken for now.
	const { results: otherBids } = await env.DB.prepare(
		"SELECT * FROM marketplaceBids WHERE listingId = ? AND id != ? AND status = 'pending'"
	).bind(listing.id, bidId).all();
	for (const ob of otherBids) stmts.push(env.DB.prepare("UPDATE marketplaceBids SET status = 'rejected' WHERE id = ?").bind(ob.id));
	await env.DB.batch(stmts);

	const bidder = await env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(bid.bidderAccountId).first();
	// On a "selling" post the poster is the seller and the responder is the
	// buyer; on a "lookingFor" post those roles are swapped (the poster is
	// the one looking to buy, the responder offered to sell) — same accept
	// flow either way, just the "who's who" in the notification text.
	const posterIsBuyer = listing.type === "lookingFor";
	const posterRole = posterIsBuyer ? "buyer" : "seller";
	const responderRole = posterIsBuyer ? "seller" : "buyer";
	const offerWord = posterIsBuyer ? "offer" : "bid";
	const offerArticle = posterIsBuyer ? "an" : "a";
	await notifyAccount(env, bid.bidderAccountId, "bidAccepted",
		`Your ${offerWord} of ${bid.amount} ${bid.currency} on ${listing.itemName} was accepted! Contact the ${posterRole} via:\n${contactInfoText(auth.admin)}`, listing.id);
	if (bidder) {
		await notifyAccount(env, auth.admin.id, "bidAcceptedConfirmation",
			`You accepted ${offerArticle} ${offerWord} on ${listing.itemName}! Contact the ${responderRole} via:\n${contactInfoText(bidder)}`, listing.id);
	}
	for (const ob of otherBids) {
		await notifyAccount(env, ob.bidderAccountId, "bidRejected", `Your ${offerWord} on ${listing.itemName} wasn't selected — the ${posterRole} accepted another offer.`, listing.id);
	}
	return json({ ok: true });
}

async function handleRejectBid(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const bidId = String(body.bidId || "");
	if (!bidId) return json({ error: "bidId is required" }, 400);

	const bid = await env.DB.prepare("SELECT * FROM marketplaceBids WHERE id = ?").bind(bidId).first();
	if (!bid || bid.status !== "pending") return json({ error: "Bid not found or no longer pending" }, 404);
	const listing = await env.DB.prepare("SELECT * FROM marketplaceListings WHERE id = ?").bind(bid.listingId).first();
	if (!listing || listing.accountId !== auth.admin.id) return json({ error: "Not your listing" }, 403);

	const offerWord = listing.type === "lookingFor" ? "offer" : "bid";
	await env.DB.prepare("UPDATE marketplaceBids SET status = 'rejected' WHERE id = ?").bind(bidId).run();
	await notifyAccount(env, bid.bidderAccountId, "bidRejected", `Your ${offerWord} of ${bid.amount} ${bid.currency} on ${listing.itemName} was declined.`, listing.id);
	return json({ ok: true });
}

async function handleGetMyMarketplace(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;

	const { results: listings } = await env.DB.prepare("SELECT * FROM marketplaceListings WHERE accountId = ? ORDER BY createdAt DESC").bind(auth.admin.id).all();
	const { results: myBids } = await env.DB.prepare(
		`SELECT b.*, l.itemName, l.world FROM marketplaceBids b JOIN marketplaceListings l ON l.id = b.listingId WHERE b.bidderAccountId = ? ORDER BY b.createdAt DESC`
	).bind(auth.admin.id).all();

	// Bids received on the caller's own listings, so the UI can show "3 offers" per listing without a separate round trip per listing.
	const listingIds = listings.map((l) => l.id);
	const bidsReceived = [];
	if (listingIds.length > 0) {
		for (const chunk of chunkArray(listingIds, MAX_QUERY_PARAMS_PER_CHUNK)) {
			const placeholders = chunk.map(() => "?").join(",");
			const { results } = await env.DB.prepare(`SELECT * FROM marketplaceBids WHERE listingId IN (${placeholders})`).bind(...chunk).all();
			bidsReceived.push(...results);
		}
	}

	const { results: jobs } = await env.DB.prepare("SELECT * FROM marketplaceJobs WHERE accountId = ? ORDER BY createdAt DESC").bind(auth.admin.id).all();
	const { results: myJobInterests } = await env.DB.prepare(
		`SELECT ji.*, j.title, j.world FROM marketplaceJobInterests ji JOIN marketplaceJobs j ON j.id = ji.jobId WHERE ji.interestedAccountId = ? ORDER BY ji.createdAt DESC`
	).bind(auth.admin.id).all();

	// Interest received on the caller's own jobs — unlike bidsReceived above,
	// this includes the interested person's contact info directly: expressing
	// interest IS the reveal moment for jobs (no accept step), so by the time
	// the poster is looking at this list they're already meant to have it.
	const jobIds = jobs.map((j) => j.id);
	const jobInterestsReceived = [];
	if (jobIds.length > 0) {
		for (const chunk of chunkArray(jobIds, MAX_QUERY_PARAMS_PER_CHUNK)) {
			const placeholders = chunk.map(() => "?").join(",");
			const { results } = await env.DB.prepare(
				`SELECT ji.*, a.username AS accountUsername, a.mcUsername AS accountMcUsername, a.contactDiscord, a.contactTimezone
				 FROM marketplaceJobInterests ji JOIN admins a ON a.id = ji.interestedAccountId
				 WHERE ji.jobId IN (${placeholders})`
			).bind(...chunk).all();
			jobInterestsReceived.push(...results.map((r) => ({
				id: r.id, jobId: r.jobId, message: r.message, createdAt: r.createdAt,
				interestedUsername: r.accountMcUsername || r.accountUsername,
				contactInfo: contactInfoText(r),
			})));
		}
	}

	// The caller's own thumbs up/down votes, keyed by jobId, so the marketplace
	// page can show their existing vote as already-selected on any job (not
	// just their own) without a round trip per card.
	const { results: myReviewRows } = await env.DB.prepare("SELECT jobId, vote, comment FROM marketplaceJobReviews WHERE reviewerAccountId = ?").bind(auth.admin.id).all();
	const myJobReviews = {};
	const myJobReviewComments = {};
	for (const r of myReviewRows) {
		myJobReviews[r.jobId] = r.vote;
		if (r.comment) myJobReviewComments[r.jobId] = r.comment;
	}

	return json({ listings, myBids, bidsReceived, jobs, myJobInterests, jobInterestsReceived, myJobReviews, myJobReviewComments });
}

async function handleGetMarketplaceNotifications(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT * FROM marketplaceNotifications WHERE accountId = ? ORDER BY createdAt DESC LIMIT 100").bind(auth.admin.id).all();
	return json(results);
}

async function handleMarkNotificationsRead(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const now = new Date().toISOString();
	if (Array.isArray(body.ids) && body.ids.length > 0) {
		for (const chunk of chunkArray(body.ids.map(String), MAX_QUERY_PARAMS_PER_CHUNK)) {
			const placeholders = chunk.map(() => "?").join(",");
			await env.DB.prepare(`UPDATE marketplaceNotifications SET readAt = ? WHERE accountId = ? AND id IN (${placeholders})`).bind(now, auth.admin.id, ...chunk).run();
		}
	} else {
		await env.DB.prepare("UPDATE marketplaceNotifications SET readAt = ? WHERE accountId = ? AND readAt IS NULL").bind(now, auth.admin.id).run();
	}
	return json({ ok: true });
}

// ---- unique mod-user tracking ----
// Piggybacks on GET /marketplace/notifications/for-mc: WatchlistJoinCheck (in
// the mod) already calls this, with the player's real MC username, on every
// single join — unconditionally, no watchlist or account needed — so this is
// a live per-player signal that already exists in every currently-deployed
// mod version, no mod update required. The raw username is never stored:
// only an HMAC-SHA256 of it (keyed by the dedicated MOD_USER_HASH_SECRET,
// never reused elsewhere), so this can only ever answer "how many distinct
// players", never "which ones". Best-effort — must never break notification
// delivery itself if it fails for any reason.
async function modUserPingHash(env, mcUsername) {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.MOD_USER_HASH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const normalized = mcUsername.trim().toLowerCase().replace(/^\.+/, ""); // Bedrock names carry a leading '.'
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(normalized));
	return bufToHex(sig);
}
/**
 * HMAC of the connection's address (same secret as the name hash, different
 * prefix), never the address itself. Lets the join ping and shop-scan uploads
 * from the same player be matched up for the Firefly/Honeybee split.
 */
async function connectionHash(env, request) {
	const ip = request.headers.get("CF-Connecting-IP") || "";
	if (!ip || !env.MOD_USER_HASH_SECRET) return null;
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.MOD_USER_HASH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return bufToHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("ip:" + ip)));
}
async function recordModUserPing(env, mcUsername, request) {
	try {
		const hash = await modUserPingHash(env, mcUsername);
		const ipHash = request ? await connectionHash(env, request) : null;
		const now = new Date().toISOString();
		await env.DB.prepare(
			"INSERT INTO modUserPings (usernameHash, firstSeenAt, lastSeenAt, pingCount, lastIpHash) VALUES (?, ?, ?, 1, ?) " +
			"ON CONFLICT(usernameHash) DO UPDATE SET lastSeenAt = excluded.lastSeenAt, pingCount = pingCount + 1, lastIpHash = COALESCE(excluded.lastIpHash, lastIpHash)"
		).bind(hash, now, now, ipHash).run();
	} catch (e) { /* telemetry only — never worth failing the real request over */ }
}

/** Shop-scan uploads: remember which world(s) this connection scans (for the mod-user world split). */
async function recordUploadWorlds(env, request, worlds) {
	try {
		const ipHash = await connectionHash(env, request);
		if (!ipHash || !worlds.size) return;
		const now = new Date().toISOString();
		await env.DB.batch([...worlds].map((w) => env.DB.prepare(
			"INSERT INTO uploadIpWorlds (ipHash, world, lastSeenAt) VALUES (?, ?, ?) ON CONFLICT(ipHash, world) DO UPDATE SET lastSeenAt = excluded.lastSeenAt"
		).bind(ipHash, w, now)));
	} catch (e) { /* telemetry only */ }
}

// Head admin: unique-mod-user counts derived from modUserPings above.
async function handleAdminModUserStats(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	const now = Date.now(), day = 24 * 60 * 60 * 1000;
	const cutoff7 = new Date(now - 7 * day).toISOString();
	const cutoff30 = new Date(now - 30 * day).toISOString();
	const [total, last7, last30, since] = await Promise.all([
		env.DB.prepare("SELECT COUNT(*) AS c FROM modUserPings").first(),
		env.DB.prepare("SELECT COUNT(*) AS c FROM modUserPings WHERE lastSeenAt >= ?").bind(cutoff7).first(),
		env.DB.prepare("SELECT COUNT(*) AS c FROM modUserPings WHERE lastSeenAt >= ?").bind(cutoff30).first(),
		env.DB.prepare("SELECT MIN(firstSeenAt) AS m FROM modUserPings").first(),
	]);
	// Per world: mod users whose connection also uploaded shop scans for that world
	// in the same window (see connectionHash). Players who don't scan stay "unknown".
	const perWorld = async (cutoff) => {
		const { results } = await env.DB.prepare(
			`SELECT p.usernameHash, GROUP_CONCAT(DISTINCT u.world) AS worlds
			 FROM modUserPings p JOIN uploadIpWorlds u ON u.ipHash = p.lastIpHash AND u.lastSeenAt >= ?
			 WHERE p.lastSeenAt >= ? GROUP BY p.usernameHash`
		).bind(cutoff, cutoff).all();
		const out = { Firefly: 0, Honeybee: 0, both: 0, matched: results.length };
		for (const r of results) {
			const w = String(r.worlds || "").split(",");
			if (w.includes("Firefly")) out.Firefly++;
			if (w.includes("Honeybee")) out.Honeybee++;
			if (w.includes("Firefly") && w.includes("Honeybee")) out.both++;
		}
		return out;
	};
	const [w7, w30] = await Promise.all([perWorld(cutoff7), perWorld(cutoff30)]);
	const ipSince = await env.DB.prepare("SELECT MIN(lastSeenAt) AS m FROM uploadIpWorlds").first();
	return json({ total: total.c, activeLast7d: last7.c, activeLast30d: last30.c, trackingSince: since.m || null,
		worlds: {
			Firefly: { activeLast7d: w7.Firefly, activeLast30d: w30.Firefly },
			Honeybee: { activeLast7d: w7.Honeybee, activeLast30d: w30.Honeybee },
		},
		bothLast30d: w30.both, unknownLast30d: Math.max(0, last30.c - w30.matched), worldsTrackingSince: ipSince.m || null });
}

// Used by the MOD on join — no session token (the mod isn't a logged-in
// website session), just the player's own MC username, same trust model the
// rest of the mod's uploads already use. Verification is now mapart-only, so
// this delivers for EVERY account whose linked MC username matches (typed
// usernames are taken on trust — same as registration). Marks whatever it
// returns as delivered so it isn't repeated on the next join.
async function handleGetNotificationsForMc(request, env, ctx) {
	const url = new URL(request.url);
	const mcUsername = (url.searchParams.get("mcUsername") || "").trim();
	if (!mcUsername) return json({ error: "mcUsername is required" }, 400);
	ctx.waitUntil(recordModUserPing(env, mcUsername, request));

	const { results: accounts } = await env.DB.prepare("SELECT id FROM admins WHERE lower(ltrim(mcUsername, '.')) = lower(ltrim(?, '.'))").bind(mcUsername).all();
	if (accounts.length === 0) return json([]);

	const results = [];
	for (const account of accounts) {
		const { results: rows } = await env.DB.prepare(
			"SELECT * FROM marketplaceNotifications WHERE accountId = ? AND deliveredInGameAt IS NULL ORDER BY createdAt"
		).bind(account.id).all();
		results.push(...rows);
	}
	results.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
	if (results.length > 0) {
		const now = new Date().toISOString();
		for (const chunk of chunkArray(results.map((r) => r.id), MAX_QUERY_PARAMS_PER_CHUNK)) {
			const placeholders = chunk.map(() => "?").join(",");
			await env.DB.prepare(`UPDATE marketplaceNotifications SET deliveredInGameAt = ? WHERE id IN (${placeholders})`).bind(now, ...chunk).run();
		}
	}
	return json(results.map((r) => ({ type: r.type, message: r.message })));
}

// Permission bucket "marketplaceListings" — moderation.
// Search-based, not a full dump — an active-and-growing marketplace makes
// "list everything" both slow and useless to scroll through. Same idea as
// GET /admin/admins?username=.
async function handleAdminListMarketplaceListings(request, env) {
	const auth = await requireAdminAuth(request, env, "marketplaceListings");
	if (!auth.ok) return auth.response;
	const url = new URL(request.url);
	const username = (url.searchParams.get("username") || "").trim();
	if (!username) return json([]);
	const { results } = await env.DB.prepare(
		"SELECT ml.*, a.username AS accountUsername FROM marketplaceListings ml JOIN admins a ON a.id = ml.accountId WHERE lower(a.username) = lower(?) ORDER BY ml.createdAt DESC"
	).bind(username).all();
	return json(results);
}

async function handleAdminRemoveMarketplaceListing(request, env) {
	const auth = await requireAdminAuth(request, env, "marketplaceListings");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const id = String(body.id || "");
	if (!id) return json({ error: "id is required" }, 400);
	const reason = body.reason ? String(body.reason).trim().slice(0, 300) : "no reason given";

	const listing = await env.DB.prepare("SELECT * FROM marketplaceListings WHERE id = ?").bind(id).first();
	if (!listing) return json({ error: "Listing not found" }, 404);
	if (listing.status !== "active") return json({ error: "Listing isn't active" }, 400);

	await env.DB.prepare("UPDATE marketplaceListings SET status = 'cancelled', closedAt = ?, closedReason = ? WHERE id = ?")
		.bind(new Date().toISOString(), `removed by admin: ${reason}`, id).run();
	await notifyAccount(env, listing.accountId, "listingRemovedByAdmin", `Your ${listing.itemName} listing was removed by an admin: ${reason}`, id);
	return json({ ok: true });
}

// Daily sweep (piggybacks the existing cron — see scheduled()): a shop
// listing not re-scanned in NOT_SEEN_REMOVAL_DAYS is deleted outright. This
// is separate from (and catches more than) the missingStreak mechanism in
// handleUploadListings, which only fires when the SAME position gets
// actively re-scanned and comes up empty — a shop nobody scans anymore at
// all (seller stopped playing, uninstalled the mod, that whole area just
// isn't visited) would otherwise sit in `listings` forever. No notification
// here — unlike marketplace listings, a real shop listing isn't tied to any
// logged-in account to notify.
const NOT_SEEN_REMOVAL_DAYS = 14;
async function removeStaleListings(env) {
	const cutoff = new Date(Date.now() - NOT_SEEN_REMOVAL_DAYS * 24 * 60 * 60 * 1000).toISOString();
	const res = await env.DB.prepare("DELETE FROM listings WHERE lastSeen < ?").bind(cutoff).run();
	return { removedStale: (res.meta && res.meta.changes) || 0 };
}

// Daily sweep (piggybacks the existing cron — see scheduled()): flips any
// listing past its expiresAt to status='expired' and notifies the owner.
// The active-listing queries above already filter on expiresAt too, so this
// is about correctness of the STATUS field and the notification, not about
// hiding expired listings sooner — those are already excluded immediately.
async function expireOldMarketplaceListings(env) {
	const now = new Date().toISOString();
	const { results } = await env.DB.prepare("SELECT id, accountId, itemName FROM marketplaceListings WHERE status = 'active' AND expiresAt <= ?").bind(now).all();
	if (results.length === 0) return { expired: 0 };
	const stmts = results.map((r) => env.DB.prepare("UPDATE marketplaceListings SET status = 'expired', closedAt = ? WHERE id = ?").bind(now, r.id));
	await env.DB.batch(stmts);
	for (const r of results) await notifyAccount(env, r.accountId, "listingExpired", `Your ${r.itemName} listing expired after 14 days with no accepted offer.`, r.id);
	return { expired: results.length };
}

// Same 14-day lifetime/piggybacked-cron idea as expireOldMarketplaceListings above.
async function expireOldMarketplaceJobs(env) {
	const now = new Date().toISOString();
	const { results } = await env.DB.prepare("SELECT id, accountId, title FROM marketplaceJobs WHERE status = 'active' AND expiresAt <= ?").bind(now).all();
	if (results.length === 0) return { expired: 0 };
	const stmts = results.map((r) => env.DB.prepare("UPDATE marketplaceJobs SET status = 'expired', closedAt = ? WHERE id = ?").bind(now, r.id));
	await env.DB.batch(stmts);
	for (const r of results) await notifyAccount(env, r.accountId, "jobExpired", `Your "${r.title}" job post expired after 14 days.`, r.id);
	return { expired: results.length };
}

async function handleSubmitReport(request, env) {
	if (!isAuthorized(request, env.API_KEY)) return json({ error: "Unauthorized" }, 401);

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const listingKey = String(body.listingKey || "").trim();
	const reason = String(body.reason || "").trim();
	if (!listingKey) return json({ error: "listingKey is required" }, 400);
	if (!REPORT_REASONS.has(reason)) return json({ error: "Invalid reason" }, 400);

	const report = {
		id: crypto.randomUUID(),
		listingKey,
		listing: body.listing && typeof body.listing === "object" ? body.listing : null,
		reason,
		details: String(body.details || "").slice(0, 500),
		createdAt: new Date().toISOString(),
	};

	try {
		// An in-game report from someone who can deal with reports anyway is accepted
		// straight away: the listing goes, and the report is filed as approved.
		const reporter = await inGameReporterWithReportsPerm(env, body, report.details);
		if (reporter && !isMapartReportKey(listingKey)) {
			const details = (report.details + " · auto-accepted (" + reporter + " can deal with reports)").slice(0, 600);
			await env.DB.prepare(
				"INSERT INTO reports (id, listingKey, listingJson, reason, details, status, createdAt, resolvedAt) VALUES (?, ?, ?, ?, ?, 'approved', ?, ?)"
			).bind(report.id, report.listingKey, report.listing ? JSON.stringify(report.listing) : null, report.reason, details, report.createdAt, report.createdAt).run();
			const res = await env.DB.prepare("DELETE FROM listings WHERE rowKey = ?").bind(listingKey).run();
			return json({ ok: true, id: report.id, autoAccepted: true, listingChanged: res.meta.changes > 0 });
		}
		await env.DB.prepare(
			"INSERT INTO reports (id, listingKey, listingJson, reason, details, status, createdAt, resolvedAt) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)"
		).bind(report.id, report.listingKey, report.listing ? JSON.stringify(report.listing) : null, report.reason, report.details, report.createdAt).run();
		return json({ ok: true, id: report.id });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

const AUTO_ACCEPT_PER_HOUR = 30;

/**
 * The Minecraft name behind an in-game report, if that player's sctp.nl account
 * (verified name) has the "reports" permission, or is a head admin. The mod sends
 * it as `reporter` (and older mods only as "... by <name>" in the details).
 * The name can't be proven (the mod's key is public), so this is capped at
 * AUTO_ACCEPT_PER_HOUR per name, and a wrongly deleted listing comes back with
 * the next scan of that shop.
 */
async function inGameReporterWithReportsPerm(env, body, details) {
	if (!String(details || "").startsWith("[In-game report]")) return null;
	let name = String(body.reporter || "").trim();
	if (!name) { const m = /\bby ([.A-Za-z0-9_]{2,17})$/.exec(String(details)); if (m) name = m[1]; }
	if (!MC_USERNAME.test(name)) return null;
	const admin = await env.DB.prepare("SELECT isHeadAdmin, permissions FROM admins WHERE lower(ltrim(mcUsername, '.')) = lower(ltrim(?, '.')) AND mcVerified = 1 LIMIT 1").bind(name).first();
	if (!admin) return null;
	let perms = [];
	try { perms = JSON.parse(admin.permissions || "[]"); } catch (e) { /* none */ }
	if (!admin.isHeadAdmin && !perms.includes("reports")) return null;
	const since = new Date(Date.now() - 3600 * 1000).toISOString();
	const recent = await env.DB.prepare("SELECT COUNT(*) AS c FROM reports WHERE status = 'approved' AND resolvedAt >= ? AND details LIKE ?").bind(since, "%auto-accepted (" + name + " %").first();
	return recent.c < AUTO_ACCEPT_PER_HOUR ? name : null;
}

// POST /admin/reports/approve-all ("reports") — accepts every pending listing
// report at once: each listing is deleted and its report marked approved.
// Mapart reports stay in the queue (they need a look).
async function handleAdminApproveAllReports(request, env) {
	const auth = await requireAdminAuth(request, env, "reports");
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT id, listingKey FROM reports WHERE status = 'pending'").all();
	const listing = results.filter((r) => !isMapartReportKey(r.listingKey));
	const now = new Date().toISOString();
	let deleted = 0;
	for (const chunk of chunkArray(listing, 40)) {
		const res = await env.DB.batch(chunk.flatMap((r) => [
			env.DB.prepare("UPDATE reports SET status = 'approved', resolvedAt = ? WHERE id = ? AND status = 'pending'").bind(now, r.id),
			env.DB.prepare("DELETE FROM listings WHERE rowKey = ?").bind(r.listingKey),
		]));
		for (let i = 1; i < res.length; i += 2) deleted += res[i].meta.changes;
	}
	return json({ ok: true, approved: listing.length, deleted, skippedMapart: results.length - listing.length });
}

async function handleSubmitSharedShopRequest(request, env) {
	if (!isAuthorized(request, env.API_KEY)) return json({ error: "Unauthorized" }, 401);

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const username = String(body.username || "").trim();
	const shops = Array.isArray(body.shops)
		? body.shops.map((s) => String(s).trim()).filter(Boolean).slice(0, 50)
		: [];
	const bio = String(body.bio || "").trim().slice(0, 500);
	if (!username) return json({ error: "username is required" }, 400);
	if (shops.length === 0 && !bio) return json({ error: "Add at least one shop or some profile text" }, 400);

	const id = crypto.randomUUID();
	const createdAt = new Date().toISOString();

	try {
		await env.DB.prepare(
			"INSERT INTO sharedShopRequests (id, username, shopsJson, bio, status, createdAt, resolvedAt) VALUES (?, ?, ?, ?, 'pending', ?, NULL)"
		).bind(id, username, JSON.stringify(shops), bio, createdAt).run();
		return json({ ok: true, id });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleGetSharedShops(request, env, ctx) {
	return cachedGet(request, ctx, CACHE_TTL_SECONDS, async () => {
		const { results } = await env.DB.prepare(
			"SELECT username, shopsJson, bio FROM sharedShops WHERE usernameKey NOT IN (SELECT usernameKey FROM blockedSellers)"
		).all();
		return results.map((r) => ({ username: r.username, shops: JSON.parse(r.shopsJson), bio: r.bio }));
	});
}

async function handleGetRareItems(request, env, ctx) {
	return cachedGet(request, ctx, CACHE_TTL_SECONDS, async () => {
		const { results } = await env.DB.prepare("SELECT world, itemName FROM rareItems").all();
		// A world whose library barrels are registered (RAR/TL staff add-on) lists exactly
		// the rares on those barrels' signs; the hand-made list only covers the others.
		let lib = [];
		try { lib = (await env.DB.prepare("SELECT DISTINCT world, rareName FROM libraryBarrels").all()).results || []; } catch (e) { /* tables not made yet */ }
		const fromBarrels = new Set(lib.map((r) => r.world));
		const out = { firefly: [], honeybee: [] };
		for (const r of results) if (out[r.world] && !fromBarrels.has(r.world)) out[r.world].push(r.itemName);
		for (const r of lib) if (out[r.world]) out[r.world].push(r.rareName);
		return out;
	});
}

async function handleGetFaqPublic(request, env, ctx) {
	return cachedGet(request, ctx, CACHE_TTL_SECONDS, async () => {
		const { results } = await env.DB.prepare("SELECT id, question, answer, createdAt FROM faq ORDER BY createdAt").all();
		return results;
	});
}

async function handleListReports(request, env) {
	const auth = await requireAnyPermission(request, env, ["reports", "manageMapart"]);
	if (!auth.ok) return auth.response;
	// Mapart reports share this queue but only "manageMapart" holders can act on
	// them, listing reports only "reports" holders — each sees just their own.
	const seeListing = auth.perms.includes("reports"), seeMapart = auth.perms.includes("manageMapart");
	try {
		const { results: all } = await env.DB.prepare("SELECT * FROM reports ORDER BY createdAt").all();
		const results = all.filter((r) => (isMapartReportKey(r.listingKey) ? seeMapart : seeListing));
		const data = results.map((r) => ({
			id: r.id, listingKey: r.listingKey,
			listing: r.listingJson ? JSON.parse(r.listingJson) : null,
			reason: r.reason, details: r.details, status: r.status,
			createdAt: r.createdAt, resolvedAt: r.resolvedAt,
		}));
		return json(data);
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleListSharedShopRequests(request, env) {
	const auth = await requireAdminAuth(request, env, "sharedShopRequests");
	if (!auth.ok) return auth.response;
	try {
		const { results } = await env.DB.prepare("SELECT * FROM sharedShopRequests ORDER BY createdAt").all();
		const data = results.map((r) => ({
			id: r.id, username: r.username, shops: JSON.parse(r.shopsJson), bio: r.bio,
			status: r.status, createdAt: r.createdAt, resolvedAt: r.resolvedAt,
		}));
		return json(data);
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleResolveReport(request, env) {
	const auth = await requireAnyPermission(request, env, ["reports", "manageMapart"]);
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const id = String(body.id || "");
	const action = String(body.action || "");
	if (!id) return json({ error: "id is required" }, 400);
	if (!["approve", "deny", "edit", "ban"].includes(action)) return json({ error: "Invalid action" }, 400);

	let reportRow;
	try {
		reportRow = await env.DB.prepare("SELECT * FROM reports WHERE id = ?").bind(id).first();
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
	if (!reportRow) return json({ error: "Report not found" }, 404);

	const isMapart = isMapartReportKey(reportRow.listingKey);
	if (!auth.perms.includes(isMapart ? "manageMapart" : "reports")) return json({ error: "Forbidden" }, 403);
	if (action === "edit") {
		const okField = isMapart ? MAPART_REPORT_EDIT_FIELDS.has(String(body.field || "")) : EDITABLE_LISTING_FIELDS.has(String(body.field || ""));
		if (!okField) return json({ error: "Invalid or missing field for edit" }, 400);
	}
	if (reportRow.status !== "pending") return json({ error: "That report was already resolved." }, 409);
	if (isMapart && action === "ban") return json({ error: "Mapart reports can't be banned this way" }, 400);
	if (isMapart) return resolveMapartReport(env, reportRow, action, body, auth.admin);

	// "ban": approve + never show this item from this seller again (both worlds)
	if (action === "ban") {
		let listing = null;
		try { listing = reportRow.listingJson ? JSON.parse(reportRow.listingJson) : null; } catch (e) { /* fall back to the key */ }
		// rowKey is world|seller|baseItem|itemName|bulk|bundled (lowercased)
		const parts = String(reportRow.listingKey).split("|");
		const seller = (listing && listing.seller) || parts[1];
		const itemName = (listing && listing.itemName) || parts[3];
		const world = (listing && listing.world) || parts[0];
		const result = await banListing(env, { seller, itemName, world, reason: `report: ${reportRow.reason}`, by: auth.admin.username });
		if (result.error) return json({ error: result.error }, 400);
		await env.DB.prepare("UPDATE reports SET status = 'banned', resolvedAt = ? WHERE id = ?").bind(new Date().toISOString(), id).run();
		return json({ ok: true, listingChanged: result.deleted > 0, deleted: result.deleted });
	}

	const newStatus = action === "edit" ? "edited" : action === "approve" ? "approved" : "denied";
	const resolvedAt = new Date().toISOString();

	let listingChanged = false;
	try {
		await env.DB.prepare("UPDATE reports SET status = ?, resolvedAt = ? WHERE id = ?").bind(newStatus, resolvedAt, id).run();

		if (action === "approve") {
			const res = await env.DB.prepare("DELETE FROM listings WHERE rowKey = ?").bind(reportRow.listingKey).run();
			listingChanged = res.meta.changes > 0;
		} else if (action === "edit") {
			// body.field is checked against the EDITABLE_LISTING_FIELDS whitelist
			// above, so interpolating it into the column list here is safe.
			const res = await env.DB.prepare(`UPDATE listings SET ${body.field} = ? WHERE rowKey = ?`).bind(body.value, reportRow.listingKey).run();
			listingChanged = res.meta.changes > 0;
		}
	} catch (e) {
		return json({ error: String(e) }, 502);
	}

	return json({ ok: true, listingChanged });
}

// Instant delete, no report record created — the website swaps the per-row
// "Report" button for a "Remove" button when the logged-in account already
// has the "reports" permission (see index.html's renderTable), skipping the
// modal/reason/confirmation entirely for someone already trusted to resolve
// reports the normal way.
// Bans one item from one seller for good (see getBannedListingSet) and
// deletes every current listing of it, on both worlds. Used by the "Ban"
// button next to "Rem." on the listings table, and by reports ("ban" action).
async function banListing(env, { seller, itemName, world, reason, by }) {
	const sellerKey = String(seller || "").toLowerCase();
	const itemNameKey = String(itemName || "").trim().toLowerCase();
	if (!sellerKey || !itemNameKey) return { error: "Seller and item name are required" };
	await env.DB.prepare(
		`INSERT INTO bannedListings (id, sellerKey, itemNameKey, seller, itemName, world, reason, createdAt, createdBy)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(sellerKey, itemNameKey) DO NOTHING`
	).bind(newId(), sellerKey, itemNameKey, String(seller), String(itemName).trim(), world || null, reason || null, new Date().toISOString(), by).run();
	const res = await env.DB.prepare("DELETE FROM listings WHERE lower(seller) = ? AND lower(trim(itemName)) = ?").bind(sellerKey, itemNameKey).run();
	return { ok: true, deleted: res.meta.changes };
}

// POST /admin/listings/ban {rowKey, reason?} ("reports")
async function handleAdminBanListing(request, env) {
	const auth = await requireAdminAuth(request, env, "reports");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const rowKey = String(body.rowKey || "");
	if (!rowKey) return json({ error: "rowKey is required" }, 400);
	const row = await env.DB.prepare("SELECT seller, itemName, world FROM listings WHERE rowKey = ?").bind(rowKey).first();
	if (!row) return json({ error: "Listing not found (it may already be gone)" }, 404);
	const result = await banListing(env, { ...row, reason: body.reason ? String(body.reason).trim().slice(0, 200) : null, by: auth.admin.username });
	if (result.error) return json({ error: result.error }, 400);
	return json({ ...result, seller: row.seller, itemName: row.itemName });
}

// GET /admin/listings/bans ("reports")
async function handleAdminListBannedListings(request, env) {
	const auth = await requireAdminAuth(request, env, "reports");
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT * FROM bannedListings ORDER BY createdAt DESC").all();
	return json(results);
}

// POST /admin/listings/unban {id} ("reports") — future scans can show it again
async function handleAdminUnbanListing(request, env) {
	const auth = await requireAdminAuth(request, env, "reports");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const res = await env.DB.prepare("DELETE FROM bannedListings WHERE id = ?").bind(String(body.id || "")).run();
	if (res.meta.changes === 0) return json({ error: "Ban not found" }, 404);
	return json({ ok: true });
}

async function handleAdminRemoveListingDirect(request, env) {
	const auth = await requireAdminAuth(request, env, "reports");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const rowKey = String(body.rowKey || "");
	if (!rowKey) return json({ error: "rowKey is required" }, 400);

	const res = await env.DB.prepare("DELETE FROM listings WHERE rowKey = ?").bind(rowKey).run();
	return json({ ok: true, deleted: res.meta.changes > 0 });
}

// ---------------- suggestions / bug reports / player reports ----------------
//
// Public submission (same trust model as POST /reports above — no login,
// gated only by the shared API_KEY that already ships in the page source;
// everything lands in a pending admin queue and nothing is auto-actioned).
// Suggestions/bug reports are dismissed with a plain delete (see
// handleAdminDeleteSuggestion/handleAdminDeleteBugReport) — the admin adds
// anything worth keeping to the Trello roadmap by hand. Player reports get a
// real resolution flow instead, since "ban"/"remove" have side effects.

async function handleSubmitSuggestion(request, env) {
	if (!isAuthorized(request, env.API_KEY)) return json({ error: "Unauthorized" }, 401);

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const title = String(body.title || "").trim().slice(0, 150);
	const details = String(body.details || "").trim().slice(0, 1000);
	if (!title) return json({ error: "title is required" }, 400);
	if (!details) return json({ error: "details is required" }, 400);
	const submitterName = String(body.submitterName || "").trim().slice(0, 50);

	const id = crypto.randomUUID();
	try {
		await env.DB.prepare(
			"INSERT INTO suggestions (id, title, details, submitterName, status, createdAt, resolvedAt) VALUES (?, ?, ?, ?, 'pending', ?, NULL)"
		).bind(id, title, details, submitterName, new Date().toISOString()).run();
		return json({ ok: true, id });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleListSuggestions(request, env) {
	const auth = await requireAdminAuth(request, env, "suggestions");
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT * FROM suggestions ORDER BY createdAt DESC").all();
	return json(results);
}

async function handleAdminDeleteSuggestion(request, env) {
	const auth = await requireAdminAuth(request, env, "suggestions");
	if (!auth.ok) return auth.response;
	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const id = String(body.id || "");
	if (!id) return json({ error: "id is required" }, 400);
	await env.DB.prepare("DELETE FROM suggestions WHERE id = ?").bind(id).run();
	return json({ ok: true });
}

async function handleSubmitBugReport(request, env) {
	if (!isAuthorized(request, env.API_KEY)) return json({ error: "Unauthorized" }, 401);

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const title = String(body.title || "").trim().slice(0, 150);
	const details = String(body.details || "").trim().slice(0, 1000);
	if (!title) return json({ error: "title is required" }, 400);
	if (!details) return json({ error: "details is required" }, 400);
	const area = BUG_REPORT_AREAS.has(body.area) ? body.area : "website";
	const world = (area === "mod" && (body.world === "Firefly" || body.world === "Honeybee")) ? body.world : null;
	const pageUrl = String(body.pageUrl || "").trim().slice(0, 300) || null;
	const submitterName = String(body.submitterName || "").trim().slice(0, 50);

	const id = crypto.randomUUID();
	try {
		await env.DB.prepare(
			"INSERT INTO bugReports (id, title, details, area, world, pageUrl, submitterName, status, createdAt, resolvedAt) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)"
		).bind(id, title, details, area, world, pageUrl, submitterName, new Date().toISOString()).run();
		return json({ ok: true, id });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleListBugReports(request, env) {
	const auth = await requireAdminAuth(request, env, "bugReports");
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT * FROM bugReports ORDER BY createdAt DESC").all();
	return json(results);
}

async function handleAdminDeleteBugReport(request, env) {
	const auth = await requireAdminAuth(request, env, "bugReports");
	if (!auth.ok) return auth.response;
	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const id = String(body.id || "");
	if (!id) return json({ error: "id is required" }, 400);
	await env.DB.prepare("DELETE FROM bugReports WHERE id = ?").bind(id).run();
	return json({ ok: true });
}

async function handleSubmitPlayerReport(request, env) {
	if (!isAuthorized(request, env.API_KEY)) return json({ error: "Unauthorized" }, 401);

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const reportedUsername = String(body.reportedUsername || "").trim();
	if (!isValidUsername(reportedUsername)) return json({ error: "Invalid reportedUsername" }, 400);
	const world = body.world === "Firefly" || body.world === "Honeybee" ? body.world : null;
	if (!world) return json({ error: "world must be 'Firefly' or 'Honeybee'" }, 400);
	const reason = String(body.reason || "").trim();
	if (!PLAYER_REPORT_REASONS.has(reason)) return json({ error: "Invalid reason" }, 400);
	const details = String(body.details || "").trim().slice(0, 500);
	if (!details) return json({ error: "details is required" }, 400);
	const reporterName = String(body.reporterName || "").trim().slice(0, 50);

	const id = crypto.randomUUID();
	try {
		await env.DB.prepare(
			"INSERT INTO playerReports (id, reportedUsername, world, reason, details, reporterName, status, actionTaken, createdAt, resolvedAt) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)"
		).bind(id, reportedUsername, world, reason, details, reporterName, new Date().toISOString()).run();
		return json({ ok: true, id });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleListPlayerReports(request, env) {
	const auth = await requireAdminAuth(request, env, "playerReports");
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT * FROM playerReports ORDER BY createdAt DESC").all();
	return json(results);
}

// action "ban": blocks the seller (see blockSellerAndWipe) — permanent until
// manually unblocked in the Blocked Sellers section, both worlds at once,
// same as a normal block. action "remove": clears just this report's world
// (the shop they were actually reported for) without blocking — they can
// still sell again. action "none": dismiss with no side effect.
async function handleAdminResolvePlayerReport(request, env) {
	const auth = await requireAdminAuth(request, env, "playerReports");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const id = String(body.id || "");
	const action = String(body.action || "");
	if (!id) return json({ error: "id is required" }, 400);
	if (!["ban", "remove", "none"].includes(action)) return json({ error: "Invalid action" }, 400);

	const reportRow = await env.DB.prepare("SELECT * FROM playerReports WHERE id = ?").bind(id).first();
	if (!reportRow) return json({ error: "Report not found" }, 404);

	try {
		if (action === "ban") {
			await blockSellerAndWipe(env, reportRow.reportedUsername, `Player report: ${reportRow.reason}`, auth.admin.username);
		} else if (action === "remove") {
			await deleteShopListingsBySeller(env, reportRow.reportedUsername, reportRow.world);
		}
		await env.DB.prepare(
			"UPDATE playerReports SET status = 'resolved', actionTaken = ?, resolvedAt = ? WHERE id = ?"
		).bind(action, new Date().toISOString(), id).run();
		return json({ ok: true });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleResolveSharedShopRequest(request, env) {
	const auth = await requireAdminAuth(request, env, "sharedShopRequests");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const id = String(body.id || "");
	const action = String(body.action || "");
	if (!id) return json({ error: "id is required" }, 400);
	if (!["approve", "deny"].includes(action)) return json({ error: "Invalid action" }, 400);

	let reqRow;
	try {
		reqRow = await env.DB.prepare("SELECT * FROM sharedShopRequests WHERE id = ?").bind(id).first();
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
	if (!reqRow) return json({ error: "Request not found" }, 404);

	const newStatus = action === "approve" ? "approved" : "denied";
	const resolvedAt = new Date().toISOString();

	try {
		await env.DB.prepare("UPDATE sharedShopRequests SET status = ?, resolvedAt = ? WHERE id = ?").bind(newStatus, resolvedAt, id).run();

		if (action === "approve") {
			const usernameKey = reqRow.username.toLowerCase();
			await env.DB.prepare(
				`INSERT INTO sharedShops (usernameKey, username, shopsJson, bio) VALUES (?, ?, ?, ?)
				 ON CONFLICT(usernameKey) DO UPDATE SET username=excluded.username, shopsJson=excluded.shopsJson, bio=excluded.bio`
			).bind(usernameKey, reqRow.username, reqRow.shopsJson, reqRow.bio || "").run();
		}
	} catch (e) {
		return json({ error: String(e) }, 502);
	}

	return json({ ok: true });
}

async function handleListFaq(request, env) {
	const auth = await requireAdminAuth(request, env, "faq");
	if (!auth.ok) return auth.response;
	try {
		const { results } = await env.DB.prepare("SELECT * FROM faq ORDER BY createdAt").all();
		return json(results);
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleAddFaq(request, env) {
	const auth = await requireAdminAuth(request, env, "faq");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const question = String(body.question || "").trim();
	const answer = String(body.answer || "").trim();
	if (!question) return json({ error: "question is required" }, 400);
	if (!answer) return json({ error: "answer is required" }, 400);

	const id = crypto.randomUUID();
	const createdAt = new Date().toISOString();

	try {
		await env.DB.prepare("INSERT INTO faq (id, question, answer, createdAt) VALUES (?, ?, ?, ?)").bind(id, question, answer, createdAt).run();
		return json({ ok: true, id });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleUpdateFaq(request, env) {
	const auth = await requireAdminAuth(request, env, "faq");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const id = String(body.id || "");
	const question = String(body.question || "").trim();
	const answer = String(body.answer || "").trim();
	if (!id) return json({ error: "id is required" }, 400);
	if (!question) return json({ error: "question is required" }, 400);
	if (!answer) return json({ error: "answer is required" }, 400);

	try {
		const res = await env.DB.prepare("UPDATE faq SET question = ?, answer = ? WHERE id = ?").bind(question, answer, id).run();
		if (res.meta.changes === 0) return json({ error: "FAQ entry not found" }, 404);
		return json({ ok: true });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleDeleteFaq(request, env) {
	const auth = await requireAdminAuth(request, env, "faq");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const id = String(body.id || "");
	if (!id) return json({ error: "id is required" }, 400);

	try {
		const res = await env.DB.prepare("DELETE FROM faq WHERE id = ?").bind(id).run();
		if (res.meta.changes === 0) return json({ error: "FAQ entry not found" }, 404);
		return json({ ok: true });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

// Admin override — unlike the public claim/unclaim/complete endpoints, this
// doesn't check that the submitted username matches the existing claim; it
// just sets whatever status/owner the admin typed in.
// GET /roadmap — public, cached. Proxies the project's public Trello board
// (SCTP roadmap) enriched with its "Amazing Fields" Power-Up data (Where/
// What/When tags, Progress, Details) — see roadmap/index.html. The Amazing
// Fields API needs a paid-plan token (env.AMAZING_FIELDS_TOKEN, a Worker
// secret), which must never reach the browser, so this fetches server-side
// and returns only the public-safe shape the page actually renders.
const ROADMAP_BOARD_ID = "6aa066d1ae691933af775a19";
const ROADMAP_CACHE_TTL_SECONDS = 300; // 5 min — a personal roadmap board doesn't need to be live-live, and this keeps well under Amazing Fields' API quota

async function handleGetRoadmap(request, env, ctx) {
	return cachedGet(request, ctx, ROADMAP_CACHE_TTL_SECONDS, async () => {
		const url = `https://api.amazingpowerups.com/api/data/v1/boards/${ROADMAP_BOARD_ID}/cards?token=${env.AMAZING_FIELDS_TOKEN}`;
		const res = await fetch(url);
		if (!res.ok) throw new Error(`Amazing Fields API ${res.status}`);
		const data = await res.json();

		const fields = ((data.amazingFieldsConfig && data.amazingFieldsConfig.fields) || []).map((f) => ({
			id: f.id,
			name: f.name,
			type: f.type_str,
			options: (f.options || []).map((o) => ({ id: o.id, text: o.text, color: o.color })),
		}));

		const lists = (data.lists || [])
			.filter((l) => !l.closed)
			.sort((a, b) => a.pos - b.pos)
			.map((l) => ({ id: l.id, name: l.name }));

		// isTemplate excludes the board's own "New Item" card template (used to
		// seed new roadmap entries in Trello, not a real roadmap item itself).
		const cards = (data.cards || [])
			.filter((c) => !c.closed && !c.isTemplate)
			.sort((a, b) => a.pos - b.pos)
			.map((c) => ({
				id: c.id,
				name: c.name,
				idList: c.idList,
				shortUrl: c.shortUrl,
				due: c.due,
				dueComplete: c.dueComplete,
				checkItems: (c.badges && c.badges.checkItems) || 0,
				checkItemsChecked: (c.badges && c.badges.checkItemsChecked) || 0,
				amazingFields: ((c.amazingFields && c.amazingFields.fields) || []).map((f) => ({ id: f.id, value: f.value })),
			}));

		return { fields, lists, cards };
	});
}

// GET /update-notice — public, cached. The mod fetches this once per join
// (see UpdateNoticeCheck) and compares its own version against minVersion
// using the same isVersionAtLeast logic as MIN_TRUSTED_PRUNE_VERSION above;
// below it, `message` gets printed to chat — mod versions newer than 2.0 render any
// [text](url) inside it as a clickable link, older ones show the raw brackets/text.
// Nothing else on the site reads this.
async function handleGetUpdateNotice(request, env, ctx) {
	return cachedGet(request, ctx, CACHE_TTL_SECONDS, async () => {
		const row = await env.DB.prepare("SELECT enabled, minVersion, message FROM updateNotice WHERE id = 1").first();
		return row ? { enabled: !!row.enabled, minVersion: row.minVersion, message: row.message } : { enabled: false, minVersion: "", message: "" };
	});
}

// Permission bucket "updateNotice" — admin-panel-only read, bypasses the
// public endpoint's edge cache so a save is reflected immediately.
async function handleAdminGetUpdateNotice(request, env) {
	const auth = await requireAdminAuth(request, env, "updateNotice");
	if (!auth.ok) return auth.response;
	const row = await env.DB.prepare("SELECT * FROM updateNotice WHERE id = 1").first();
	return json(row ? { ...row, enabled: !!row.enabled } : { enabled: false, minVersion: "", message: "", updatedAt: null, updatedBy: "" });
}

async function handleAdminSetUpdateNotice(request, env) {
	const auth = await requireAdminAuth(request, env, "updateNotice");
	if (!auth.ok) return auth.response;
	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}
	const enabled = !!body.enabled;
	const minVersion = String(body.minVersion || "").trim().slice(0, 20);
	const message = String(body.message || "").trim().slice(0, 500);

	await env.DB.prepare(
		"UPDATE updateNotice SET enabled = ?, minVersion = ?, message = ?, updatedAt = ?, updatedBy = ? WHERE id = 1"
	).bind(enabled ? 1 : 0, minVersion, message, new Date().toISOString(), auth.admin.username).run();

	return json({ ok: true });
}

// ---------------- site notice ----------------
// GET /site-notice (public, cached) -> {enabled, level, message, linkUrl, linkLabel, id}
// — the banner on the website's homepage. id changes with every save, so a
// visitor who dismissed one notice still sees the next.
// Permission bucket "siteNotice":
//   GET  /admin/site-notice       -> the full row (bypasses the cache)
//   POST /admin/site-notice/set   {enabled, level, message, linkUrl?, linkLabel?}
const SITE_NOTICE_LEVELS = new Set(["info", "warn", "success"]);
async function handleGetSiteNotice(request, env, ctx) {
	return cachedGet(request, ctx, CACHE_TTL_SECONDS, async () => {
		const row = await env.DB.prepare("SELECT * FROM siteNotice WHERE id = 1").first();
		if (!row || !row.enabled || !row.message) return { enabled: false };
		return { enabled: true, level: row.level, message: row.message, linkUrl: row.linkUrl || null, linkLabel: row.linkLabel || null, id: row.updatedAt || "" };
	});
}

async function handleAdminGetSiteNotice(request, env) {
	const auth = await requireAdminAuth(request, env, "siteNotice");
	if (!auth.ok) return auth.response;
	const row = await env.DB.prepare("SELECT * FROM siteNotice WHERE id = 1").first();
	return json(row ? { ...row, enabled: !!row.enabled } : { enabled: false, level: "info", message: "" });
}

async function handleAdminSetSiteNotice(request, env) {
	const auth = await requireAdminAuth(request, env, "siteNotice");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const enabled = !!body.enabled;
	const level = SITE_NOTICE_LEVELS.has(body.level) ? body.level : "info";
	const message = String(body.message || "").trim().slice(0, 400);
	const linkUrl = String(body.linkUrl || "").trim().slice(0, 300);
	const linkLabel = String(body.linkLabel || "").trim().slice(0, 40);
	if (enabled && !message) return json({ error: "Write a message first (or switch the notice off)." }, 400);
	if (linkUrl && !/^(https:\/\/|\/)/.test(linkUrl)) return json({ error: "The link must start with https:// or /" }, 400);
	await env.DB.prepare("UPDATE siteNotice SET enabled = ?, level = ?, message = ?, linkUrl = ?, linkLabel = ?, updatedAt = ?, updatedBy = ? WHERE id = 1")
		.bind(enabled ? 1 : 0, level, message, linkUrl || null, linkUrl ? (linkLabel || "Read more") : null, new Date().toISOString(), auth.admin.username).run();
	return json({ ok: true });
}

// ---------------- maintenance mode ----------------
// While it's on, every page of the website (maintenance.js, loaded first on
// each page) shows only an "under maintenance" screen with the reason. Anyone
// whose account has an admin permission (or is a head admin) still gets the
// whole site, with a small bar saying maintenance is on. Only the website is
// gated: the API, and with it every mod version, keeps working as usual.
//   GET  /maintenance (public) -> {enabled, reason, since, admin}
//        Without a session it's edge-cached for a few seconds. With
//        "Authorization: Bearer <session>" it's never cached, and admin says
//        whether that session may see the site anyway.
// Permission bucket "maintenance":
//   GET  /admin/maintenance       -> the full row
//   POST /admin/maintenance/set   {enabled, reason?}
const MAINTENANCE_CACHE_SECONDS = 10;
async function maintenanceEnsureTable(env) {
	await env.DB.prepare(
		"CREATE TABLE IF NOT EXISTS siteMaintenance (id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, reason TEXT, since TEXT, updatedAt TEXT, updatedBy TEXT)"
	).run();
}
async function maintenanceRow(env) {
	try { return await env.DB.prepare("SELECT * FROM siteMaintenance WHERE id = 1").first(); } catch (e) { return null; } // table not made yet = off
}
function maintenancePublic(row) {
	if (!row || !row.enabled) return { enabled: false };
	return { enabled: true, reason: row.reason || "", since: row.since || row.updatedAt || null };
}
/** Whether this request's session belongs to an account with any admin permission. */
async function maintenanceIsAdmin(request, env) {
	const base = await requireAnyAdmin(request, env);
	if (!base.ok) return false;
	if (base.admin.isHeadAdmin) return true;
	let perms = [];
	try { perms = JSON.parse(base.admin.permissions || "[]"); } catch (e) { /* none */ }
	return Array.isArray(perms) && perms.length > 0;
}
async function handleGetMaintenance(request, env, ctx) {
	const hasSession = (request.headers.get("Authorization") || "").startsWith("Bearer ");
	if (!hasSession) {
		return cachedGet(request, ctx, MAINTENANCE_CACHE_SECONDS, async () => ({ ...maintenancePublic(await maintenanceRow(env)), admin: false }));
	}
	const out = maintenancePublic(await maintenanceRow(env));
	out.admin = await maintenanceIsAdmin(request, env);
	const res = json(out);
	res.headers.set("Cache-Control", "no-store");
	return res;
}
async function handleAdminGetMaintenance(request, env) {
	const auth = await requireAdminAuth(request, env, "maintenance");
	if (!auth.ok) return auth.response;
	const row = await maintenanceRow(env);
	return json(row ? { ...row, enabled: !!row.enabled } : { enabled: false, reason: "" });
}
async function handleAdminSetMaintenance(request, env) {
	const auth = await requireAdminAuth(request, env, "maintenance");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const enabled = !!body.enabled;
	const reason = String(body.reason || "").trim().slice(0, 500);
	await maintenanceEnsureTable(env);
	const now = new Date().toISOString();
	const prev = await maintenanceRow(env);
	// "since" is when it was switched on; editing the reason while it's on keeps it
	const since = enabled ? (prev && prev.enabled && prev.since ? prev.since : now) : null;
	await env.DB.prepare(
		"INSERT INTO siteMaintenance (id, enabled, reason, since, updatedAt, updatedBy) VALUES (1, ?, ?, ?, ?, ?) " +
		"ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, reason = excluded.reason, since = excluded.since, updatedAt = excluded.updatedAt, updatedBy = excluded.updatedBy"
	).bind(enabled ? 1 : 0, reason || null, since, now, auth.admin.username).run();
	return json({ ok: true });
}

// ---------------- rare library: Rent-a-Rare (Firefly) / Tool Library (Honeybee) ----------------
// Staff with the "rareLibrary" permission register the library's barrels with
// the RAR/TL staff add-on (an add-on for the SCTP mod). Each barrel holds
// copies of the one rare named on the sign above it. The add-on scans them
// when its player walks past (same switch as shop scanning): copies inside
// are available, and every renamed paper in the barrel is one copy rented
// out by the name on it. A copy that's neither inside nor on a paper (nor
// checked out by hand) is missing. GET /library is the public view (the
// /library/ page and the mod's RentARare / Tool Library tab), /library/staff/*
// is for staff (the add-on, and /library/admin/ on the site).
const LIBRARY_WORLDS = { firefly: "RentARare", honeybee: "Tool Library" };
const LIBRARY_OVERDUE_MS = 3 * 24 * 60 * 60 * 1000;
const LIBRARY_CACHE_SECONDS = 20;

function libraryWorld(v) { const w = String(v || "").toLowerCase().trim(); return LIBRARY_WORLDS[w] ? w : null; }
function libraryPersonKey(s) { return String(s || "").trim().replace(/^[.*]/, "").toLowerCase(); }
function libraryClean(s, max = 64) { return String(s == null ? "" : s).replace(/§./g, "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max); }
function libraryPapers(s) { try { const a = JSON.parse(s || "[]"); return Array.isArray(a) ? a.map(String) : []; } catch (e) { return []; } }
function libraryEvent(env, world, barrel, type, person, by, detail, at) {
	return env.DB.prepare("INSERT INTO libraryEvents (world, barrelId, rareName, type, person, by, at, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
		.bind(world, barrel ? barrel.id : null, barrel ? barrel.rareName : null, type, person || null, by || null, at || new Date().toISOString(), detail || null);
}

async function requireLibraryStaff(request, env) {
	return requireAdminAuth(request, env, "rareLibrary");
}

/** The staff add-on signs in with its player's Minecraft name: only an sctp.nl account linked to that name with the rareLibrary permission (or a head admin) gets a session. */
async function handleLibraryModLogin(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const username = String(body.username || "").trim();
	if (!MC_USERNAME.test(username)) return json({ error: "Bad login request." }, 400);
	const { results } = await env.DB.prepare(
		"SELECT * FROM admins WHERE lower(ltrim(mcUsername, '.*')) = lower(ltrim(?, '.*')) ORDER BY mcVerified DESC, createdAt ASC"
	).bind(username).all();
	const admin = results.find((a) => {
		if (a.isHeadAdmin) return true;
		try { return JSON.parse(a.permissions || "[]").includes("rareLibrary"); } catch (e) { return false; }
	});
	if (!admin) return json({ error: "No sctp.nl account with library access is linked to " + username + ".", code: "noPermission" }, 403);
	const token = newToken();
	const now = new Date();
	const expiresAt = new Date(now.getTime() + ADMIN_SESSION_TTL_MS).toISOString();
	await env.DB.prepare("INSERT INTO adminSessions (token, adminId, createdAt, expiresAt, scope) VALUES (?, ?, ?, ?, 'library')")
		.bind(token, admin.id, now.toISOString(), expiresAt).run();
	return json({ token, username: admin.username, mcUsername: admin.mcUsername, isHeadAdmin: !!admin.isHeadAdmin, expiresAt });
}

async function libraryLoad(env, world) {
	const [b, r] = await Promise.all([
		env.DB.prepare("SELECT * FROM libraryBarrels WHERE world = ? ORDER BY rareName COLLATE NOCASE, x, z, y DESC").bind(world).all(),
		env.DB.prepare("SELECT * FROM libraryRentals WHERE world = ? AND inAt IS NULL ORDER BY outAt").bind(world).all(),
	]);
	return { barrels: b.results || [], open: r.results || [] };
}

function libraryStatus(b) {
	if (!b.lastScanAt) return "unscanned";
	if (b.present > 0) return "available";
	if (b.rented.length) return "rented";
	if (b.missing > 0) return "missing";
	// not inside and not on a paper: b.covered of them are made up for by the other
	// barrel of its stack (a copy put back there, or a paper left there), b.unaccounted
	// aren't, but nobody's marked them missing yet (mod users' reports never do)
	if (b.copies > 0) return "unavailable";
	return "empty"; // no copies belong here right now (all written off)
}

/**
 * The barrels stacked in one column for the same rare pool their copies. For
 * `group` (scanned ones only count) and its open rentals: each barrel's short
 * (copies not inside and not out on a rental) and spare (more inside + out than
 * its copies), and how much of its short the group's spare covers (in order,
 * top barrel first). `spare` is what's left over.
 */
function libraryAlloc(group, open) {
	const rows = group.filter((g) => g.lastScanAt).map((g) => {
		const acc = g.present + open.filter((r) => r.barrelId === g.id).length;
		return { g, short: Math.max(0, g.copies - acc), spare: Math.max(0, acc - g.copies), cover: 0 };
	});
	let spare = rows.reduce((n, r) => n + r.spare, 0);
	for (const r of rows) { r.cover = Math.min(r.short, spare); spare -= r.cover; }
	return { rows, spare };
}
function libraryStacked(a, b) {
	return a.world === b.world && a.dim === b.dim && a.x === b.x && a.z === b.z && Math.abs(a.y - b.y) <= 3
		&& String(a.rareName).toLowerCase() === String(b.rareName).toLowerCase();
}

/** The barrels plus a per-rare summary. staff adds ids, papers, notes and who did what. */
function libraryView(world, barrels, open, staff) {
	const now = Date.now();
	const byBarrel = new Map();
	for (const r of open) {
		if (!byBarrel.has(r.barrelId)) byBarrel.set(r.barrelId, []);
		byBarrel.get(r.barrelId).push(r);
	}
	const outBarrels = barrels.map((b) => {
		const rented = (byBarrel.get(b.id) || []).map((r) => ({
			person: r.person, since: r.outAt, overdue: now - Date.parse(r.outAt) > LIBRARY_OVERDUE_MS,
			...(staff ? { id: r.id, source: r.source, openedBy: r.openedBy, note: r.note } : {}),
		}));
		let covered = 0, unaccounted = 0;
		if (b.lastScanAt) {
			const group = barrels.filter((g) => libraryStacked(g, b)).sort((p, q) => q.y - p.y);
			const row = libraryAlloc(group, open).rows.find((r) => r.g.id === b.id);
			if (row) { covered = row.cover; unaccounted = Math.max(0, row.short - row.cover - (b.missing || 0)); }
		}
		const v = {
			id: b.id, x: b.x, y: b.y, z: b.z, dim: b.dim, rareName: b.rareName, copies: b.copies, present: b.present,
			missing: b.missing, missingSince: b.missingSince, availableSince: b.availableSince, unavailableSince: b.unavailableSince,
			lastScanAt: b.lastScanAt, rented, covered, unaccounted,
		};
		if (staff) Object.assign(v, { signText: b.signText, note: b.note, papers: libraryPapers(b.papers), lastScanBy: b.lastScanBy, lastStaffScanAt: b.lastStaffScanAt || null, addedAt: b.addedAt, addedBy: b.addedBy });
		v.status = libraryStatus(v);
		return v;
	});
	const rares = new Map();
	for (const b of outBarrels) {
		const k = b.rareName.toLowerCase();
		let r = rares.get(k);
		if (!r) { r = { name: b.rareName, copies: 0, available: 0, missing: 0, unaccounted: 0, rented: [], barrels: [], scanned: false, unavailableSince: null, missingSince: null }; rares.set(k, r); }
		r.copies += b.copies; r.available += b.present; r.missing += b.missing; r.unaccounted += b.unaccounted;
		r.rented.push(...b.rented); r.barrels.push(b.id);
		if (b.lastScanAt) r.scanned = true;
		if (b.unavailableSince && (!r.unavailableSince || b.unavailableSince > r.unavailableSince)) r.unavailableSince = b.unavailableSince;
		if (b.missingSince && (!r.missingSince || b.missingSince < r.missingSince)) r.missingSince = b.missingSince;
	}
	const rareList = [...rares.values()].map((r) => {
		r.rented.sort((a, b) => String(a.since).localeCompare(String(b.since)));
		r.overdue = r.rented.filter((x) => x.overdue).length;
		r.status = !r.scanned ? "unscanned" : r.available > 0 ? "available" : r.rented.length ? "rented" : r.missing ? "missing" : r.copies > 0 ? "unavailable" : "empty";
		if (r.available > 0) r.unavailableSince = null;
		return r;
	}).sort((a, b) => a.name.localeCompare(b.name));
	return {
		world, label: LIBRARY_WORLDS[world], updatedAt: new Date().toISOString(), overdueDays: LIBRARY_OVERDUE_MS / 86400000,
		barrels: outBarrels, rares: rareList,
		totals: {
			rares: rareList.length, copies: rareList.reduce((s, r) => s + r.copies, 0),
			available: rareList.reduce((s, r) => s + r.available, 0), rented: open.filter((r) => barrels.some((b) => b.id === r.barrelId)).length,
			overdue: rareList.reduce((s, r) => s + r.overdue, 0), missing: rareList.reduce((s, r) => s + r.missing, 0),
		},
	};
}

async function handleGetLibrary(request, env, ctx) {
	const world = libraryWorld(new URL(request.url).searchParams.get("world")) || "firefly";
	return cachedGet(request, ctx, LIBRARY_CACHE_SECONDS, async () => {
		try {
			const { barrels, open } = await libraryLoad(env, world);
			return libraryView(world, barrels, open, false);
		} catch (e) {
			return libraryView(world, [], [], false); // tables not made yet
		}
	});
}

/**
 * One barrel's scan: `present` copies of its rare inside, `papers` the names on
 * the renamed papers inside. `group`/`open`: the barrels stacked with it and
 * their open rentals (libraryGroup). Returns the statements to run; then
 * libraryRebalance works out the stack as a whole (what's missing, the rentals
 * checked out by hand, a copies raise).
 *   opts.player: a normal mod user's report from a barrel they opened. It only
 *     opens rentals here (libraryRebalance closes them), never more than there
 *     are copies for, and it never marks a copy missing or changes the copies.
 */
function libraryApplyScan(env, b, present, papers, group, open, by, opts = {}) {
	const now = new Date().toISOString();
	const stmts = [];
	const player = !!opts.player;
	const mine = open.filter((r) => r.barrelId === b.id);
	// copies this barrel can hold: its own, plus what the barrels stacked with it are short
	const room = b.copies + group.filter((g) => g.id !== b.id && g.lastScanAt).reduce((n, g) => n + libraryShort(g, open), 0);
	if (player) present = Math.min(present, room);
	// a paper left in after its rental was checked in by hand isn't read as a new
	// rental, until it's taken out (a scan without it) and put back
	const ignoredLeft = libraryPapers(b.ignoredPapers).map(libraryPersonKey);
	const ignored = [], counted = [];
	for (const name of papers) {
		const i = ignoredLeft.indexOf(libraryPersonKey(name));
		if (i >= 0) { ignoredLeft.splice(i, 1); ignored.push(name); } else counted.push(name);
	}
	const unmatched = mine.filter((r) => r.source !== "manual");
	const manual = mine.filter((r) => r.source === "manual");
	const kept = [], fresh = [];
	for (const name of counted) {
		const i = unmatched.findIndex((r) => r.personKey === libraryPersonKey(name));
		if (i < 0) { fresh.push(name); continue; }
		unmatched.splice(i, 1);
		kept.push(name);
	}
	// a paper with the name of a copy checked out by hand: the same copy, from
	// here on the paper decides, unless there are copies enough for both
	let over = present + kept.length + fresh.length + manual.length - room;
	for (let k = 0; k < fresh.length && over > 0;) {
		const i = manual.findIndex((r) => r.personKey === libraryPersonKey(fresh[k]));
		if (i < 0) { k++; continue; }
		const r = manual.splice(i, 1)[0];
		stmts.push(env.DB.prepare("UPDATE libraryRentals SET source = 'scan' WHERE id = ?").bind(r.id));
		kept.push(fresh.splice(k, 1)[0]);
		over--;
	}
	const opened = [];
	for (const name of fresh) {
		if (player && present + kept.length + opened.length >= room) break; // no copy left for it; a staff scan sorts it out
		opened.push(name);
		stmts.push(env.DB.prepare(
			"INSERT INTO libraryRentals (id, world, barrelId, rareName, person, personKey, outAt, source, openedBy) VALUES (?, ?, ?, ?, ?, ?, ?, 'scan', ?)"
		).bind(crypto.randomUUID(), b.world, b.id, b.rareName, name, libraryPersonKey(name), now, by));
		stmts.push(libraryEvent(env, b.world, b, "out", name, by, player ? "seen by a mod user" : null, now));
	}
	// a staff scan: a paper that's gone means that copy came back (a mod user's
	// report leaves that to libraryRebalance, which wants a copy to show for it)
	if (!player) {
		for (const r of unmatched) {
			stmts.push(env.DB.prepare("UPDATE libraryRentals SET inAt = ?, closedBy = ?, closeSource = 'scan' WHERE id = ?").bind(now, by, r.id));
			stmts.push(libraryEvent(env, b.world, b, "in", r.person, by, null, now));
		}
	}

	const wasScanned = !!b.lastScanAt;
	const wasAvail = wasScanned && b.present > 0;
	const availableSince = present > 0 ? (wasAvail && b.availableSince ? b.availableSince : now) : null;
	const unavailableSince = present > 0 ? null : (wasScanned && !wasAvail && b.unavailableSince ? b.unavailableSince : now);
	stmts.push(env.DB.prepare(
		"UPDATE libraryBarrels SET present = ?, papers = ?, ignoredPapers = ?, availableSince = ?, unavailableSince = ?, lastScanAt = ?, lastScanBy = ?, "
		+ (player ? "" : "lastStaffScanAt = ?, ") + "updatedAt = ? WHERE id = ?"
	).bind(...[present, JSON.stringify(kept.concat(opened)), JSON.stringify(ignored), availableSince, unavailableSince, now,
		player ? by + " (mod user)" : by, ...(player ? [] : [now]), now, b.id]));
	return stmts;
}

async function libraryOpenFor(env, barrelId) {
	const { results } = await env.DB.prepare("SELECT * FROM libraryRentals WHERE barrelId = ? AND inAt IS NULL ORDER BY outAt").bind(barrelId).all();
	return results || [];
}

/**
 * The barrels stacked in one column for the same rare as `b` (a Tool Library
 * sign's 1-2 barrels, y within 3), with their open rentals. `b` itself is in it
 * while it's registered under that name. Their copies are pooled: a copy put
 * back in the other barrel, or a paper left in the other one, isn't missing.
 */
async function libraryGroup(env, b) {
	const { results } = await env.DB.prepare(
		"SELECT * FROM libraryBarrels WHERE world = ? AND dim = ? AND x = ? AND z = ? AND y BETWEEN ? AND ? AND lower(rareName) = lower(?) ORDER BY y DESC"
	).bind(b.world, b.dim, b.x, b.z, b.y - 3, b.y + 3, b.rareName).all();
	const group = results || [];
	if (!group.length) return { group, open: [] };
	const ids = group.map((g) => g.id);
	const open = (await env.DB.prepare("SELECT * FROM libraryRentals WHERE inAt IS NULL AND barrelId IN (" + ids.map(() => "?").join(", ") + ") ORDER BY outAt")
		.bind(...ids).all()).results || [];
	return { group, open };
}
function libraryShort(g, open) {
	return Math.max(0, g.copies - g.present - open.filter((r) => r.barrelId === g.id).length);
}

/**
 * Works out the stack `b` is in (libraryGroup) from what's stored, and runs
 * its own statements. A copy is missing when it's not inside and not out on a
 * rental, unless another barrel of the stack has one spare. Returns the ids of
 * the stack's barrels.
 *   opts.scan (a staff scan; the ids it scanned): copies checked out by hand stay
 *     out while copies of the stack are unaccounted for, the rest are back; and
 *     more copies of the rare inside than the stack has raises the copies.
 *   opts.player (a mod user's report): rentals whose paper is gone, then ones
 *     checked out by hand, are back as far as there are copies inside to show
 *     for them; nothing new is marked missing.
 */
async function libraryRebalance(env, b, by, opts = {}) {
	const { group, open: all } = await libraryGroup(env, b);
	if (!group.length) return [];
	const now = new Date().toISOString();
	const stmts = [];
	const scanned = group.filter((g) => g.lastScanAt);
	const sids = new Set(scanned.map((g) => g.id));
	let open = all.filter((r) => sids.has(r.barrelId)); // oldest first
	const copies = scanned.reduce((n, g) => n + g.copies, 0);
	const present = scanned.reduce((n, g) => n + g.present, 0);
	const closing = [];
	// a copy checked out by hand only counts as back once every barrel of the
	// stack has been looked at since (the one it was handed out of may not be this one)
	const seenSince = (r) => scanned.every((g) => String(g.lastScanAt) > String(r.outAt));
	if (opts.player) {
		let n = Math.min(present + open.length - copies, present);
		if (n > 0) {
			const gone = [];
			for (const g of scanned) {
				const left = libraryPapers(g.papers).map(libraryPersonKey);
				for (const r of open.filter((r) => r.barrelId === g.id && r.source !== "manual")) {
					const i = left.indexOf(r.personKey);
					if (i >= 0) left.splice(i, 1); else gone.push(r);
				}
			}
			gone.sort((x, y) => String(x.outAt).localeCompare(String(y.outAt)));
			const manual = open.filter((r) => r.source === "manual" && seenSince(r)).reverse(); // newest first
			for (const r of gone.concat(manual)) { if (n-- <= 0) break; closing.push(r); }
		}
	} else if (opts.scan) {
		const manual = open.filter((r) => r.source === "manual");
		let n = manual.length - Math.max(0, copies - present - open.filter((r) => r.source !== "manual").length);
		for (const r of manual.filter(seenSince).reverse()) { if (n-- <= 0) break; closing.push(r); } // newest first
	}
	for (const r of closing) {
		const g = group.find((x) => x.id === r.barrelId);
		stmts.push(env.DB.prepare("UPDATE libraryRentals SET inAt = ?, closedBy = ?, closeSource = ? WHERE id = ?").bind(now, by, opts.player ? "player" : "scan", r.id));
		stmts.push(libraryEvent(env, g.world, g, "in", r.person, by, opts.player ? "seen by a mod user" : null, now));
	}
	open = open.filter((r) => !closing.includes(r));

	const { rows, spare } = libraryAlloc(group, open);
	// only copies of the rare itself raise the copies (a paper left in after its
	// copy came back is still a rental until staff check it in)
	let left = spare, items = Math.max(0, present - copies);
	for (const r of rows) {
		r.missing = r.short - r.cover;
		if (opts.player) r.missing = Math.min(r.missing, r.g.missing || 0);
		r.copies = r.g.copies;
		if (opts.scan && opts.scan.has(r.g.id)) {
			const add = Math.min(left, items, Math.max(0, r.g.present - r.g.copies), 64 - r.g.copies);
			if (add > 0) { r.copies += add; left -= add; items -= add; }
		}
	}
	for (const r of rows) {
		const g = r.g;
		let missingSince = g.missingSince;
		if (r.missing > 0 && !(g.missing > 0)) {
			missingSince = now;
			stmts.push(libraryEvent(env, g.world, g, "missing", null, by, r.missing + (r.missing === 1 ? " copy" : " copies") + " not in the barrel and not on a paper", now));
		} else if (r.missing === 0 && g.missing > 0) {
			missingSince = null;
			stmts.push(libraryEvent(env, g.world, g, "found", null, by, null, now));
		}
		if (r.copies !== g.copies) stmts.push(libraryEvent(env, g.world, g, "edited", null, by, "copies: " + g.copies + " → " + r.copies + " (more turned up in a scan)", now));
		if (r.missing !== g.missing || missingSince !== g.missingSince || r.copies !== g.copies)
			stmts.push(env.DB.prepare("UPDATE libraryBarrels SET copies = ?, missing = ?, missingSince = ?, updatedAt = ? WHERE id = ?").bind(r.copies, r.missing, missingSince, now, g.id));
	}
	if (stmts.length) await env.DB.batch(stmts);
	return group.map((g) => g.id);
}

/** GET /library answers from the cache for a few seconds: a change shows right away when that copy goes. */
async function libraryPurge(request, ctx, world) {
	try {
		const u = new URL(request.url);
		const key = new URL("/library", u.origin);
		key.searchParams.set("world", world);
		key.searchParams.set("__ce", CACHE_EPOCH);
		const p = caches.default.delete(new Request(key.toString(), { method: "GET" }));
		if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
	} catch (e) { /* the cache runs out on its own */ }
}

/** The JSON body, or null if it isn't JSON or is over `max` bytes. */
async function libraryBody(request, max = 64 * 1024) {
	if ((parseInt(request.headers.get("Content-Length") || "0", 10) || 0) > max) return null;
	try {
		const text = await request.text();
		return text.length > max ? null : JSON.parse(text);
	} catch (e) { return null; }
}
function libraryPaperList(v) {
	return (Array.isArray(v) ? v.slice(0, 54) : []).map((p) => libraryClean(p, 40)).filter(Boolean);
}
async function libraryBarrel(env, id) {
	return id ? env.DB.prepare("SELECT * FROM libraryBarrels WHERE id = ?").bind(String(id)).first() : null;
}

async function handleLibraryStaffOverview(request, env) {
	const auth = await requireLibraryStaff(request, env);
	if (!auth.ok) return auth.response;
	const url = new URL(request.url);
	const world = libraryWorld(url.searchParams.get("world"));
	if (!world) return json({ error: "world must be firefly or honeybee" }, 400);
	const { barrels, open } = await libraryLoad(env, world);
	const view = libraryView(world, barrels, open, true);
	view.me = { username: auth.admin.username, mcUsername: auth.admin.mcUsername || null, isHeadAdmin: !!auth.admin.isHeadAdmin };
	if (url.searchParams.get("lite") === "1") return json(view);

	const [events, all] = await Promise.all([
		env.DB.prepare("SELECT * FROM libraryEvents WHERE world = ? ORDER BY id DESC LIMIT 400").bind(world).all(),
		env.DB.prepare("SELECT * FROM libraryRentals WHERE world = ? ORDER BY outAt DESC LIMIT 5000").bind(world).all(),
	]);
	view.events = events.results || [];
	const now = Date.now();
	const people = new Map();
	const perRare = new Map();
	for (const r of all.results || []) {
		let p = people.get(r.personKey);
		if (!p) { p = { person: r.person, key: r.personKey, rentals: 0, out: 0, overdue: 0, lateReturns: 0, totalMs: 0, lastOutAt: null, rares: {} }; people.set(r.personKey, p); }
		const end = r.inAt ? Date.parse(r.inAt) : now;
		const ms = Math.max(0, end - Date.parse(r.outAt));
		p.rentals++; p.totalMs += ms;
		if (!r.inAt) { p.out++; if (ms > LIBRARY_OVERDUE_MS) p.overdue++; }
		else if (ms > LIBRARY_OVERDUE_MS) p.lateReturns++;
		if (!p.lastOutAt || r.outAt > p.lastOutAt) p.lastOutAt = r.outAt;
		p.rares[r.rareName] = (p.rares[r.rareName] || 0) + 1;
		let q = perRare.get(r.rareName);
		if (!q) { q = { name: r.rareName, rentals: 0, totalMs: 0 }; perRare.set(r.rareName, q); }
		q.rentals++; q.totalMs += ms;
	}
	view.people = [...people.values()].sort((a, b) => b.out - a.out || String(b.lastOutAt).localeCompare(String(a.lastOutAt)));
	view.popular = [...perRare.values()].sort((a, b) => b.rentals - a.rentals);
	return json(view);
}

async function handleLibraryStaffHistory(request, env) {
	const auth = await requireLibraryStaff(request, env);
	if (!auth.ok) return auth.response;
	const url = new URL(request.url);
	const world = libraryWorld(url.searchParams.get("world"));
	if (!world) return json({ error: "world must be firefly or honeybee" }, 400);
	const where = ["world = ?"], args = [world];
	const person = url.searchParams.get("person");
	if (person) { where.push("personKey = ?"); args.push(libraryPersonKey(person)); }
	const rare = url.searchParams.get("rare");
	if (rare) { where.push("lower(rareName) = lower(?)"); args.push(rare); }
	const barrel = url.searchParams.get("barrelId");
	if (barrel) { where.push("barrelId = ?"); args.push(barrel); }
	const limit = Math.min(1000, Math.max(1, parseInt(url.searchParams.get("limit") || "300", 10) || 300));
	const { results } = await env.DB.prepare("SELECT * FROM libraryRentals WHERE " + where.join(" AND ") + " ORDER BY outAt DESC LIMIT " + limit).bind(...args).all();
	const now = Date.now();
	return json({ rentals: (results || []).map((r) => ({ ...r, overdue: !r.inAt && now - Date.parse(r.outAt) > LIBRARY_OVERDUE_MS })) });
}

/** Add one barrel, or several ({barrels:[...]}); a barrel already registered at that spot is left as it is ({existed: true}). */
async function handleLibraryStaffAdd(request, env, ctx) {
	const auth = await requireLibraryStaff(request, env);
	if (!auth.ok) return auth.response;
	const body = await libraryBody(request);
	if (!body) return json({ error: "Invalid JSON body" }, 400);
	const world = libraryWorld(body.world);
	if (!world) return json({ error: "world must be firefly or honeybee" }, 400);
	const list = Array.isArray(body.barrels) ? body.barrels.slice(0, 200) : [body];
	const by = auth.admin.username;
	const now = new Date().toISOString();
	const out = [];
	for (const it of list) {
		const x = parseInt(it.x, 10), y = parseInt(it.y, 10), z = parseInt(it.z, 10);
		if (![x, y, z].every(Number.isFinite)) continue;
		const dim = libraryClean(it.dim || "minecraft:overworld", 80);
		const rareName = libraryClean(it.rareName, 80);
		if (!rareName) continue;
		const signText = libraryClean(it.signText, 200) || null;
		const copies = Math.max(1, Math.min(64, parseInt(it.copies, 10) || 1));
		const existing = await env.DB.prepare("SELECT * FROM libraryBarrels WHERE world = ? AND dim = ? AND x = ? AND y = ? AND z = ?").bind(world, dim, x, y, z).first();
		if (existing) {
			out.push({ id: existing.id, existed: true });
			continue;
		}
		const id = crypto.randomUUID();
		await env.DB.batch([
			env.DB.prepare("INSERT INTO libraryBarrels (id, world, dim, x, y, z, rareName, signText, copies, addedAt, addedBy, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(id, world, dim, x, y, z, rareName, signText, copies, now, by, now),
			libraryEvent(env, world, { id, rareName }, "added", null, by, x + " " + y + " " + z, now),
		]);
		out.push({ id, existed: false });
	}
	await libraryPurge(request, ctx, world);
	return json({ ok: true, added: out.filter((o) => !o.existed).length, results: out });
}

async function handleLibraryStaffRemove(request, env, ctx) {
	const auth = await requireLibraryStaff(request, env);
	if (!auth.ok) return auth.response;
	const body = await libraryBody(request);
	if (!body) return json({ error: "Invalid JSON body" }, 400);
	const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).filter(Boolean).slice(0, 200).map(String);
	const by = auth.admin.username;
	const now = new Date().toISOString();
	let removed = 0;
	for (const id of ids) {
		const b = await libraryBarrel(env, id);
		if (!b) continue;
		await env.DB.batch([
			env.DB.prepare("UPDATE libraryRentals SET inAt = ?, closedBy = ?, closeSource = 'removed' WHERE barrelId = ? AND inAt IS NULL").bind(now, by, id),
			env.DB.prepare("DELETE FROM libraryBarrels WHERE id = ?").bind(id),
			libraryEvent(env, b.world, b, "removed", null, by, b.x + " " + b.y + " " + b.z, now),
		]);
		removed++;
		await libraryRebalance(env, b, by);
		await libraryPurge(request, ctx, b.world);
	}
	return json({ ok: true, removed });
}

/** {id, rareName?, copies?, note?} */
async function handleLibraryStaffUpdate(request, env, ctx) {
	const auth = await requireLibraryStaff(request, env);
	if (!auth.ok) return auth.response;
	const body = await libraryBody(request);
	if (!body) return json({ error: "Invalid JSON body" }, 400);
	const b = await libraryBarrel(env, body.id);
	if (!b) return json({ error: "That barrel isn't registered (anymore)." }, 404);
	const by = auth.admin.username;
	const now = new Date().toISOString();
	const changes = [];
	const stmts = [];
	const oldName = b.rareName;
	if (body.rareName != null) {
		const name = libraryClean(body.rareName, 80);
		if (!name) return json({ error: "The rare's name can't be empty." }, 400);
		if (name !== b.rareName) {
			changes.push("rare: " + b.rareName + " → " + name);
			stmts.push(env.DB.prepare("UPDATE libraryBarrels SET rareName = ?, updatedAt = ? WHERE id = ?").bind(name, now, b.id));
			stmts.push(env.DB.prepare("UPDATE libraryRentals SET rareName = ? WHERE barrelId = ? AND inAt IS NULL").bind(name, b.id));
			b.rareName = name;
		}
	}
	if (body.note != null) {
		const note = libraryClean(body.note, 300) || null;
		if (note !== b.note) { changes.push("note"); stmts.push(env.DB.prepare("UPDATE libraryBarrels SET note = ?, updatedAt = ? WHERE id = ?").bind(note, now, b.id)); }
	}
	let recount = false;
	if (body.copies != null && String(body.copies).trim() !== "") {
		const n = parseInt(body.copies, 10);
		if (!Number.isFinite(n) || n < 0) return json({ error: "Copies must be a number, 0 or more." }, 400);
		const copies = Math.min(64, n);
		if (copies !== b.copies) {
			changes.push("copies: " + b.copies + " → " + copies);
			stmts.push(env.DB.prepare("UPDATE libraryBarrels SET copies = ?, updatedAt = ? WHERE id = ?").bind(copies, now, b.id));
			b.copies = copies;
			recount = true;
		}
	}
	if (!changes.length) return json({ ok: true, changed: false });
	stmts.push(libraryEvent(env, b.world, b, "edited", null, by, changes.join(", "), now));
	await env.DB.batch(stmts);
	if (recount || b.rareName !== oldName) await libraryRebalance(env, b, by);
	if (b.rareName !== oldName) await libraryRebalance(env, { ...b, rareName: oldName }, by); // the stack it left
	await libraryPurge(request, ctx, b.world);
	return json({ ok: true, changed: true });
}

/** Staff check a copy out by hand: {barrelId, person, note?}. */
async function handleLibraryStaffCheckout(request, env, ctx) {
	const auth = await requireLibraryStaff(request, env);
	if (!auth.ok) return auth.response;
	const body = await libraryBody(request);
	if (!body) return json({ error: "Invalid JSON body" }, 400);
	const b = await libraryBarrel(env, body.barrelId);
	if (!b) return json({ error: "That barrel isn't registered (anymore)." }, 404);
	const person = libraryClean(body.person, 40);
	if (!person) return json({ error: "Who has it? Fill in their name." }, 400);
	const by = auth.admin.username;
	const now = new Date().toISOString();
	const open = await libraryOpenFor(env, b.id);
	if (open.length >= b.copies) return json({ error: "Every copy in this barrel is already checked out. Raise its copies first if there's another one." }, 409);
	await env.DB.batch([
		env.DB.prepare("INSERT INTO libraryRentals (id, world, barrelId, rareName, person, personKey, outAt, source, openedBy, note) VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)")
			.bind(crypto.randomUUID(), b.world, b.id, b.rareName, person, libraryPersonKey(person), now, by, libraryClean(body.note, 200) || null),
		libraryEvent(env, b.world, b, "manualOut", person, by, null, now),
	]);
	await libraryRebalance(env, b, by);
	await libraryPurge(request, ctx, b.world);
	return json({ ok: true });
}

/** Staff check a rental back in by hand: {rentalId}. */
async function handleLibraryStaffCheckin(request, env, ctx) {
	const auth = await requireLibraryStaff(request, env);
	if (!auth.ok) return auth.response;
	const body = await libraryBody(request);
	if (!body) return json({ error: "Invalid JSON body" }, 400);
	const r = body.rentalId ? await env.DB.prepare("SELECT * FROM libraryRentals WHERE id = ?").bind(String(body.rentalId)).first() : null;
	if (!r || r.inAt) return json({ error: "That rental is already checked in." }, 404);
	const b = await libraryBarrel(env, r.barrelId);
	const by = auth.admin.username;
	const now = new Date().toISOString();
	const stmts = [
		env.DB.prepare("UPDATE libraryRentals SET inAt = ?, closedBy = ?, closeSource = 'manual' WHERE id = ?").bind(now, by, r.id),
		libraryEvent(env, r.world, b || { id: r.barrelId, rareName: r.rareName }, "manualIn", r.person, by, null, now),
	];
	if (b) {
		const { group, open } = await libraryGroup(env, b);
		const rest = open.filter((o) => o.id !== r.id);
		// its paper, if it's still in, won't be read as a rental again until it's
		// taken out and put back (if they have more papers in than rentals left)
		const papers = libraryPapers(b.papers);
		const ignored = libraryPapers(b.ignoredPapers);
		const theirs = papers.filter((p) => libraryPersonKey(p) === r.personKey).length;
		const still = rest.filter((o) => o.barrelId === b.id && o.source !== "manual" && o.personKey === r.personKey).length;
		if (theirs > still) ignored.push(papers.splice(papers.findIndex((p) => libraryPersonKey(p) === r.personKey), 1)[0]);
		stmts.push(env.DB.prepare("UPDATE libraryBarrels SET papers = ?, ignoredPapers = ?, updatedAt = ? WHERE id = ?").bind(JSON.stringify(papers), JSON.stringify(ignored), now, b.id));
		// and the copy counts as back until the next scan says otherwise: in this
		// barrel, or the one of its stack that's short, if the stack is short at all
		const scanned = group.filter((g) => g.lastScanAt);
		const acc = scanned.reduce((n, g) => n + g.present, 0) + rest.filter((o) => scanned.some((g) => g.id === o.barrelId)).length;
		if (acc < scanned.reduce((n, g) => n + g.copies, 0)) {
			const to = scanned.find((g) => g.id === b.id && libraryShort(g, rest) > 0) || scanned.find((g) => libraryShort(g, rest) > 0);
			if (to) stmts.push(env.DB.prepare(
				"UPDATE libraryBarrels SET present = present + 1, availableSince = CASE WHEN present > 0 THEN availableSince ELSE ? END, unavailableSince = NULL, updatedAt = ? WHERE id = ?"
			).bind(now, now, to.id));
		}
	}
	await env.DB.batch(stmts);
	if (b) await libraryRebalance(env, b, by);
	await libraryPurge(request, ctx, r.world);
	return json({ ok: true });
}

/** A missing copy is written off: the barrel's copies drop to what's accounted for. {barrelId} */
async function handleLibraryStaffWriteOff(request, env, ctx) {
	const auth = await requireLibraryStaff(request, env);
	if (!auth.ok) return auth.response;
	const body = await libraryBody(request);
	if (!body) return json({ error: "Invalid JSON body" }, 400);
	const b = await libraryBarrel(env, body.barrelId);
	if (!b) return json({ error: "That barrel isn't registered (anymore)." }, 404);
	if (!(b.missing > 0)) return json({ ok: true, changed: false });
	const by = auth.admin.username;
	const now = new Date().toISOString();
	const copies = Math.max(0, b.copies - b.missing);
	await env.DB.batch([
		env.DB.prepare("UPDATE libraryBarrels SET copies = ?, missing = 0, missingSince = NULL, updatedAt = ? WHERE id = ?").bind(copies, now, b.id),
		libraryEvent(env, b.world, b, "edited", null, by, "wrote off " + b.missing + " missing (copies: " + b.copies + " → " + copies + ")", now),
	]);
	await libraryPurge(request, ctx, b.world);
	return json({ ok: true, changed: true });
}

/** The add-on's scans: {world, scans:[{id, present, papers:[names]}]}. */
async function handleLibraryStaffScan(request, env, ctx) {
	const auth = await requireLibraryStaff(request, env);
	if (!auth.ok) return auth.response;
	const body = await libraryBody(request, 512 * 1024);
	if (!body || !Array.isArray(body.scans)) return json({ error: "scans is required" }, 400);
	const by = auth.admin.mcUsername || auth.admin.username;
	const results = [];
	const worlds = new Set();
	const scanned = [];
	// every scan first, then each stack once: the add-on sends a stack's barrels
	// in any order, and one alone against the other's old contents looks wrong
	for (const s of body.scans.slice(0, 50)) {
		const b = await libraryBarrel(env, s.id);
		if (!b) { results.push({ id: s.id, gone: true }); continue; }
		const present = Math.max(0, Math.min(1000, parseInt(s.present, 10) || 0));
		const { group, open } = await libraryGroup(env, b);
		await env.DB.batch(libraryApplyScan(env, b, present, libraryPaperList(s.papers), group, open, by));
		scanned.push(b);
		worlds.add(b.world);
		results.push({ id: b.id, ok: true });
	}
	const ids = new Set(scanned.map((b) => b.id)), done = new Set();
	for (const b of scanned) {
		if (done.has(b.id)) continue;
		for (const id of await libraryRebalance(env, b, by, { scan: ids })) done.add(id);
	}
	for (const w of worlds) await libraryPurge(request, ctx, w);
	return json({ ok: true, results });
}

// A normal mod user's report (SCTP 3.2+): when they close a registered barrel
// they opened, the mod sends what's in it so a rare taken out or brought back
// shows right away. Anyone can send one (no login, like shop uploads), so it
// only opens and closes rentals: it never marks a copy missing or changes the
// copies (staff scans do that). Rate-limited per connection; the mod sends one
// report per barrel a moment after it closes, so the latest contents win.
const LIBRARY_REPORTS = new Map(); // connection -> recent report times (this isolate only)
function libraryReportAllowed(request) {
	const now = Date.now();
	const ip = request.headers.get("CF-Connecting-IP") || "?";
	const recent = (LIBRARY_REPORTS.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
	if (recent.length >= 60) return false;
	recent.push(now);
	LIBRARY_REPORTS.set(ip, recent);
	if (LIBRARY_REPORTS.size > 5000) LIBRARY_REPORTS.clear();
	return true;
}

/** POST /library/report {world, dim, x, y, z, present, papers:[names], mcUsername} */
async function handleLibraryReport(request, env, ctx) {
	const body = await libraryBody(request, 16 * 1024);
	if (!body) return json({ error: "Invalid JSON body" }, 400);
	const world = libraryWorld(body.world);
	const x = parseInt(body.x, 10), y = parseInt(body.y, 10), z = parseInt(body.z, 10);
	if (!world || ![x, y, z].every(Number.isFinite)) return json({ error: "world, x, y and z are required" }, 400);
	const dim = libraryClean(body.dim || "minecraft:overworld", 80);
	const b = await env.DB.prepare("SELECT * FROM libraryBarrels WHERE world = ? AND dim = ? AND x = ? AND y = ? AND z = ?").bind(world, dim, x, y, z).first();
	if (!b) return json({ ok: true, registered: false });
	if (!libraryReportAllowed(request)) return json({ error: "Too many reports, try again in a bit.", code: "rateLimited" }, 429);
	const name = String(body.mcUsername || "").trim();
	const by = MC_USERNAME.test(name) ? name : "a mod user";
	const present = Math.max(0, Math.min(1000, parseInt(body.present, 10) || 0));
	const { group, open } = await libraryGroup(env, b);
	await env.DB.batch(libraryApplyScan(env, b, present, libraryPaperList(body.papers), group, open, by, { player: true }));
	await libraryRebalance(env, b, by, { player: true });
	await libraryPurge(request, ctx, world);
	return json({ ok: true, registered: true });
}

// ---------------- mod popup ----------------
// A popup for SCTP mod users (3.1 and newer), shown once per saved popup: the
// mod remembers the id it last showed. Only GET /mod/join reads it, and only
// 3.1+ calls that (older versions never see it), so this is purely additive.
//   GET  /mod/join?mcUsername=  (public) -> {enabled, id, heading, message, buttonLabel, url}
//        Also the 3.1+ join ping for the mod-user counts (recordModUserPing),
//        which older versions send through /marketplace/notifications/for-mc.
// Permission bucket "siteNotice":
//   GET  /admin/mod-popup       -> the full row
//   POST /admin/mod-popup/set   {enabled, heading, message, buttonLabel?, url?}
async function modPopupEnsureTable(env) {
	await env.DB.prepare(
		"CREATE TABLE IF NOT EXISTS modPopup (id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, heading TEXT, message TEXT, buttonLabel TEXT, url TEXT, updatedAt TEXT, updatedBy TEXT)"
	).run();
}
async function handleModJoin(request, env, ctx) {
	const mcUsername = (new URL(request.url).searchParams.get("mcUsername") || "").trim();
	if (mcUsername && MC_USERNAME.test(mcUsername)) ctx.waitUntil(recordModUserPing(env, mcUsername, request));
	let row = null;
	try { row = await env.DB.prepare("SELECT * FROM modPopup WHERE id = 1").first(); } catch (e) { /* table not made yet */ }
	if (!row || !row.enabled || !row.message) return json({ enabled: false });
	return json({ enabled: true, id: row.updatedAt || "1", heading: row.heading || "", message: row.message, buttonLabel: row.buttonLabel || "", url: row.url || "" });
}
async function handleAdminGetModPopup(request, env) {
	const auth = await requireAdminAuth(request, env, "siteNotice");
	if (!auth.ok) return auth.response;
	await modPopupEnsureTable(env);
	const row = await env.DB.prepare("SELECT * FROM modPopup WHERE id = 1").first();
	return json(row ? { ...row, enabled: !!row.enabled } : { enabled: false, empty: true });
}
async function handleAdminSetModPopup(request, env) {
	const auth = await requireAdminAuth(request, env, "siteNotice");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const enabled = !!body.enabled;
	const heading = String(body.heading || "").trim().slice(0, 60);
	const message = String(body.message || "").trim().slice(0, 600);
	const buttonLabel = String(body.buttonLabel || "").trim().slice(0, 40);
	const url = String(body.url || "").trim().slice(0, 300);
	if (enabled && !message) return json({ error: "Write a message first (or switch the popup off)." }, 400);
	if (url && !/^https:\/\//.test(url)) return json({ error: "The link must start with https://" }, 400);
	await modPopupEnsureTable(env);
	await env.DB.prepare(
		"INSERT INTO modPopup (id, enabled, heading, message, buttonLabel, url, updatedAt, updatedBy) VALUES (1, ?, ?, ?, ?, ?, ?, ?) " +
		"ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, heading = excluded.heading, message = excluded.message, buttonLabel = excluded.buttonLabel, url = excluded.url, updatedAt = excluded.updatedAt, updatedBy = excluded.updatedBy"
	).bind(enabled ? 1 : 0, heading, message, url ? (buttonLabel || "Read more") : null, url || null, new Date().toISOString(), auth.admin.username).run();
	return json({ ok: true });
}

const MANUAL_ID_PATTERN = /^M(\d+)$/;
const MAX_MANUAL_ENTRIES_PER_BATCH = 100;

// Manually-added listings (admin.html) reuse the same `listings` table as
// mod-scanned ones so they show up in search/filters/the seller page for
// free, but are otherwise distinguishable: baseItem is always the literal
// "manual", position holds free-form display text instead of coordinates,
// and lastSeen holds a sequential "M001"-style id instead of a timestamp —
// that id is what handleAdminDeleteManualListing looks entries up by, since
// there's no real chest position to key off of.
async function nextManualIds(env, count) {
	const { results } = await env.DB.prepare("SELECT lastSeen FROM listings WHERE lastSeen LIKE 'M%'").all();
	let max = 0;
	for (const r of results) {
		const m = MANUAL_ID_PATTERN.exec(r.lastSeen);
		if (m) max = Math.max(max, parseInt(m[1], 10));
	}
	const ids = [];
	for (let i = 1; i <= count; i++) ids.push("M" + String(max + i).padStart(3, "0"));
	return ids;
}

// Validates one manual-listing entry — shared by the admin endpoint and the
// seller's own "Manage my store". Returns { entry } or { error }.
function parseManualListingEntry(e) {
	const itemName = String((e && e.itemName) || "").trim().slice(0, 100);
	const price = Number(e && e.price);
	const currency = String((e && e.currency) || "").trim().toLowerCase().slice(0, 40);
	const position = String((e && e.position) || "").trim().slice(0, 200);
	if (!itemName || !currency || !position || !Number.isFinite(price) || price < 0) {
		return { error: `Invalid entry: ${JSON.stringify(e)}` };
	}
	if (isBannedItem("manual", itemName)) return { error: `"${itemName}" isn't allowed` };
	const priceLabel = String((e && e.priceLabel) || "").trim().slice(0, 60) || `${price} ${currency}`;
	return { entry: { itemName, price, currency, position, priceLabel } };
}

function manualListingRowKey(world, seller, itemName) {
	return `${world}|${seller}|manual|${itemName}`.toLowerCase();
}

async function handleAdminAddManualListings(request, env) {
	const auth = await requireAdminAuth(request, env, "manualListings");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const seller = String(body.seller || "").trim();
	const worldRaw = String(body.world || "").trim().toLowerCase();
	const world = worldRaw === "firefly" ? "Firefly" : worldRaw === "honeybee" ? "Honeybee" : null;
	const entries = Array.isArray(body.entries) ? body.entries : [];

	if (!isValidUsername(seller)) return json({ error: "Invalid seller username" }, 400);
	if (!world) return json({ error: "World must be Firefly or Honeybee" }, 400);
	if (entries.length === 0) return json({ error: "No entries given" }, 400);
	if (entries.length > MAX_MANUAL_ENTRIES_PER_BATCH) return json({ error: `Too many entries at once (max ${MAX_MANUAL_ENTRIES_PER_BATCH})` }, 400);

	const parsed = [];
	for (const e of entries) {
		const r = parseManualListingEntry(e);
		if (r.error) return json({ error: r.error }, 400);
		parsed.push(r.entry);
	}

	const bannedName = await firstBannedItem(env, seller, parsed.map((e) => e.itemName));
	if (bannedName) return json({ error: `"${bannedName}" from ${seller} is banned from the site.` }, 400);

	try {
		const ids = await nextManualIds(env, parsed.length);
		const stmts = parsed.map((e, i) => {
			const rowKeyVal = manualListingRowKey(world, seller, e.itemName);
			return env.DB.prepare(
				`INSERT INTO listings (rowKey, id, itemName, baseItem, bulk, bundled, mixedContents, price, priceLabel, stackSize, amount, stacksInStock, currency, seller, world, position, lastSeen)
				 VALUES (?, ?, ?, 'manual', 0, 0, 0, ?, ?, 1, 1, 1, ?, ?, ?, ?, ?)
				 ON CONFLICT(rowKey) DO UPDATE SET
				   price=excluded.price, priceLabel=excluded.priceLabel, currency=excluded.currency,
				   position=excluded.position, lastSeen=excluded.lastSeen`
			).bind(rowKeyVal, newId(), e.itemName, e.price, e.priceLabel, e.currency, seller, world, e.position, ids[i]);
		});
		await env.DB.batch(stmts);
		return json({ ok: true, added: parsed.map((e, i) => ({ itemName: e.itemName, id: ids[i] })) });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleAdminListManualListings(request, env) {
	const auth = await requireAdminAuth(request, env, "manualListings");
	if (!auth.ok) return auth.response;
	try {
		const { results } = await env.DB.prepare("SELECT * FROM listings WHERE lastSeen LIKE 'M%' ORDER BY lastSeen").all();
		return json(results.map((r) => ({ ...r, bulk: !!r.bulk, mixedContents: !!r.mixedContents })));
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

async function handleAdminDeleteManualListing(request, env) {
	const auth = await requireAdminAuth(request, env, "manualListings");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const id = String(body.id || "").trim();
	if (!MANUAL_ID_PATTERN.test(id)) return json({ error: "Invalid id" }, 400);

	try {
		const res = await env.DB.prepare("DELETE FROM listings WHERE lastSeen = ?").bind(id).run();
		if (res.meta.changes === 0) return json({ error: "Not found" }, 404);
		return json({ ok: true });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

// Shared by handleAdminDeleteShopListings and handleAdminResolvePlayerReport's
// "remove" action. world is optional — omitted, this clears the seller on
// both worlds at once (the same seller can run independent shops on each).
async function deleteShopListingsBySeller(env, seller, world) {
	const res = world
		? await env.DB.prepare("DELETE FROM listings WHERE lower(seller) = lower(?) AND world = ?").bind(seller, world).run()
		: await env.DB.prepare("DELETE FROM listings WHERE lower(seller) = lower(?)").bind(seller).run();
	return res.meta.changes;
}

// Deletes every listing for a seller in one shot — for a shop that's gone
// entirely (player quit, moved, shop torn down) rather than one stale item,
// which is what /admin/reports/resolve and /admin/listings/manual-delete are
// each scoped to.
async function handleAdminDeleteShopListings(request, env) {
	const auth = await requireAdminAuth(request, env, "manualListings");
	if (!auth.ok) return auth.response;

	let body;
	try {
		body = await request.json();
	} catch (e) {
		return json({ error: "Invalid JSON body" }, 400);
	}

	const seller = String(body.seller || "").trim();
	if (!isValidUsername(seller)) return json({ error: "Invalid or missing seller" }, 400);
	const world = String(body.world || "").trim();
	if (world && world !== "Firefly" && world !== "Honeybee") return json({ error: "Invalid world" }, 400);

	try {
		const deleted = await deleteShopListingsBySeller(env, seller, world || null);
		return json({ ok: true, deleted });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

// ---------------- item price history (daily snapshots) ----------------

// Same file the website already reads for non-English name normalization —
// fetched fresh each run rather than duplicated into D1, since it changes
// rarely and this only runs once a day.
const ITEM_LANG_TABLE_URL = "https://sctp.nl/data/item-lang-table.json";

// Reads the current listings table and writes one row per (item, world) into
// itemDailyStats for today. "Item" here means baseItem + exact normalized
// display name together — a custom-renamed sword sharing a vanilla sword's
// baseItem is a *different* item for this purpose, same rule the item pages
// use to decide which listings count toward their own stats. itemKey is
// "v:<baseItem>|<name>" for everything today (no rare-item source data
// exists yet — see README for the "r:<slug>" scheme once it does).
//
// Deliberately grouping (and storing min/max/count/stock, not just avg) for
// *every* distinct item+name combo seen, not just the ~750 catalog items —
// cheap to store, and means nothing has to be re-derived later if a future
// feature wants it (e.g. browsing custom-named items, not just vanilla ones).
async function computeDailySnapshots(env) {
	let langTable = {};
	try {
		const res = await fetch(ITEM_LANG_TABLE_URL);
		if (res.ok) langTable = await res.json();
	} catch (e) {
		// Fall through with an empty table — every name is then treated as
		// already-English (matches localizedNameToEnglish()'s own fallback).
	}
	const langSets = new Map();
	for (const baseItem in langTable) langSets.set(baseItem, new Set(langTable[baseItem].alt));
	function displayName(baseItem, itemName) {
		const set = langSets.get(baseItem);
		if (!set || !set.has(alphaOnly(itemName))) return itemName;
		return langTable[baseItem].en;
	}

	const { results: rows } = await env.DB.prepare(
		"SELECT rowKey, baseItem, itemName, price, currency, stackSize, amount, seller, world FROM listings WHERE " + STATS_SELLER_SQL
	).all();

	// groupKey -> { itemKey, world, prices: number[], sellers: Set, totalStock, listingCount }
	const groups = new Map();
	for (const r of rows) {
		if (String(r.currency || "").toLowerCase() === "display") continue; // no real price/stock — same exclusion as the site's own price summary
		const name = displayName(r.baseItem, r.itemName);
		const itemKey = "v:" + String(r.baseItem).toLowerCase() + "|" + name.toLowerCase();
		const groupKey = itemKey + " " + r.world;
		let g = groups.get(groupKey);
		if (!g) {
			g = { itemKey, world: r.world, prices: [], sellers: new Set(), totalStock: 0, listingCount: 0 };
			groups.set(groupKey, g);
		}
		g.prices.push(priceInDiamonds(r) / (r.stackSize || 1));
		g.sellers.add(String(r.seller).toLowerCase());
		g.totalStock += Number(r.amount) || 0;
		g.listingCount++;
	}

	const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
	const stmts = [];
	for (const g of groups.values()) {
		const avg = g.prices.reduce((a, b) => a + b, 0) / g.prices.length;
		stmts.push(env.DB.prepare(
			`INSERT INTO itemDailyStats (itemKey, world, date, avgPrice, lowestPrice, highestPrice, listingCount, sellerCount, totalStock)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(itemKey, world, date) DO UPDATE SET
			   avgPrice=excluded.avgPrice, lowestPrice=excluded.lowestPrice, highestPrice=excluded.highestPrice,
			   listingCount=excluded.listingCount, sellerCount=excluded.sellerCount, totalStock=excluded.totalStock`
		).bind(g.itemKey, g.world, today, avg, Math.min(...g.prices), Math.max(...g.prices), g.listingCount, g.sellers.size, g.totalStock));
	}

	for (const chunk of chunkArray(stmts, 100)) {
		if (chunk.length > 0) await env.DB.batch(chunk);
	}

	const sellerStatsResult = await computeSellerItemStats(env, rows, today);

	return { date: today, itemsSnapshotted: groups.size, listingsScanned: rows.length, ...sellerStatsResult };
}

// Per-seller-per-item daily stats, INCLUDING an estimated sales figure — the
// only sales signal anywhere in this project, since no real transaction log
// exists. Diffs today's live D1 state (rows, already fetched by the caller)
// against YESTERDAY's full per-listing snapshot in R2 (see snapshotListingsToR2)
// at the exact rowKey level — this is real per-listing precision (bulk vs
// normal stacks of the same item from the same seller are distinct rowKeys),
// not just a same-day aggregate. A rowKey whose amount dropped, or that's
// gone entirely today, reads as an inferred sale of the difference (or the
// full remaining amount) — this can't distinguish an actual sale from the
// seller just pulling/changing the listing, so every consumer of this data
// must present it as an estimate, never a verified count.
async function computeSellerItemStats(env, todayRows, today) {
	let langTable = {};
	try {
		const res = await fetch(ITEM_LANG_TABLE_URL);
		if (res.ok) langTable = await res.json();
	} catch (e) {
		// same fallback as computeDailySnapshots — every name treated as English
	}
	const langSets = new Map();
	for (const baseItem in langTable) langSets.set(baseItem, new Set(langTable[baseItem].alt));
	function displayName(baseItem, itemName) {
		const set = langSets.get(baseItem);
		if (!set || !set.has(alphaOnly(itemName))) return itemName;
		return langTable[baseItem].en;
	}

	const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
	let yesterdayRows = [];
	try {
		const obj = await env.SNAPSHOTS.get(`${yesterday}.json`);
		if (obj) yesterdayRows = JSON.parse(await obj.text());
	} catch (e) {
		// no snapshot yet for yesterday (e.g. the very first day this ran) — an
		// empty baseline just means nothing reads as sold today, which is correct.
	}
	const yesterdayByRowKey = new Map();
	for (const r of yesterdayRows) yesterdayByRowKey.set(r.rowKey, r);

	// sellerKey|itemKey|world -> aggregate across every rowKey (bulk/bundled/etc) for that item
	const buckets = new Map();
	function bucketFor(seller, baseItem, itemName, world) {
		const sellerKey = String(seller).toLowerCase();
		const name = displayName(baseItem, itemName);
		const itemKey = "v:" + String(baseItem).toLowerCase() + "|" + name.toLowerCase();
		const key = sellerKey + "|" + itemKey + "|" + world;
		let b = buckets.get(key);
		if (!b) {
			b = { seller, sellerKey, itemKey, itemName: name, world, totalStock: 0, listingCount: 0, prices: [], inferredSold: 0, inferredRevenue: 0 };
			buckets.set(key, b);
		}
		return b;
	}

	const todayByRowKey = new Map();
	for (const r of todayRows) {
		if (String(r.currency || "").toLowerCase() === "display") continue;
		todayByRowKey.set(r.rowKey, r);
		const b = bucketFor(r.seller, r.baseItem, r.itemName, r.world);
		b.totalStock += Number(r.amount) || 0;
		b.listingCount++;
		b.prices.push(priceInDiamonds(r) / (r.stackSize || 1));
	}

	for (const [rowKey, prior] of yesterdayByRowKey) {
		if (String(prior.currency || "").toLowerCase() === "display") continue;
		const now = todayByRowKey.get(rowKey);
		const priorAmount = Number(prior.amount) || 0;
		const priceDia = priceInDiamonds(prior) / (prior.stackSize || 1);
		let sold = 0;
		if (!now) {
			sold = priorAmount; // gone entirely — sold out, or delisted; can't tell which (see doc comment above)
		} else if (Number(now.amount) < priorAmount) {
			sold = priorAmount - Number(now.amount);
		}
		if (sold <= 0) continue;
		const b = bucketFor(prior.seller, prior.baseItem, prior.itemName, prior.world);
		b.inferredSold += sold;
		b.inferredRevenue += sold * priceDia;
	}

	const stmts = [];
	for (const b of buckets.values()) {
		const avg = b.prices.length ? b.prices.reduce((a, c) => a + c, 0) / b.prices.length : 0;
		stmts.push(env.DB.prepare(
			`INSERT INTO sellerItemDailyStats (seller, sellerKey, itemKey, itemName, world, date, totalStock, listingCount, avgPriceDiamonds, inferredSold, inferredRevenueDiamonds)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(sellerKey, itemKey, world, date) DO UPDATE SET
			   seller=excluded.seller, itemName=excluded.itemName, totalStock=excluded.totalStock, listingCount=excluded.listingCount,
			   avgPriceDiamonds=excluded.avgPriceDiamonds, inferredSold=excluded.inferredSold, inferredRevenueDiamonds=excluded.inferredRevenueDiamonds`
		).bind(b.seller, b.sellerKey, b.itemKey, b.itemName, b.world, today, b.totalStock, b.listingCount, avg, b.inferredSold, b.inferredRevenue));
	}
	for (const chunk of chunkArray(stmts, 100)) {
		if (chunk.length > 0) await env.DB.batch(chunk);
	}

	return { sellerItemBucketsSnapshotted: buckets.size };
}

// Full daily dump of the live listings table — same query/shape as GET
// /listings itself, just archived to R2 instead of served live. Unlike
// itemDailyStats (aggregated across all sellers of an item), this preserves
// every individual row, so per-seller/per-item history can be reconstructed
// later by diffing consecutive days. Admin-only to read (see
// handleAdminSnapshots) — this is a much more detailed, permanently-retained
// record than the live public endpoint, so it isn't exposed publicly.
async function snapshotListingsToR2(env) {
	const { results } = await env.DB.prepare(
		"SELECT * FROM listings WHERE lower(seller) NOT IN (SELECT usernameKey FROM blockedSellers)"
	).all();
	const rows = results.map((r) => ({ ...r, bulk: !!r.bulk, bundled: !!r.bundled, mixedContents: !!r.mixedContents }));

	const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
	await env.SNAPSHOTS.put(`${today}.json`, JSON.stringify(rows), {
		httpMetadata: { contentType: "application/json" },
	});

	return { date: today, rows: rows.length };
}

async function handleGetItemHistory(request, env, ctx) {
	const url = new URL(request.url);
	const itemKey = url.searchParams.get("itemKey");
	if (!itemKey) return json({ error: "itemKey is required" }, 400);
	return cachedGet(request, ctx, HISTORY_CACHE_TTL_SECONDS, async () => {
		const { results } = await env.DB.prepare(
			"SELECT world, date, avgPrice, lowestPrice, highestPrice, listingCount, sellerCount, totalStock FROM itemDailyStats WHERE itemKey = ? ORDER BY date"
		).bind(itemKey).all();
		return results;
	});
}

// Public — extends the per-day series above with all-time aggregates: total
// CONFIRMED units sold (see detectConfirmedSales) and distinct sellers who've ever carried it, per
// world (from sellerItemDailyStats.confirmedSold), plus the most
// recent day's snapshot for a quick "right now" summary.
async function handleGetItemStats(request, env, ctx) {
	const url = new URL(request.url);
	const itemKey = url.searchParams.get("itemKey");
	if (!itemKey) return json({ error: "itemKey is required" }, 400);

	return cachedGet(request, ctx, HISTORY_CACHE_TTL_SECONDS, async () => {
		const { results: totalsByWorld } = await env.DB.prepare(
			`SELECT world, SUM(confirmedSold) as totalSold, SUM(confirmedRevenueDiamonds) as totalRevenue,
			 COUNT(DISTINCT sellerKey) as distinctSellersEver
			 FROM sellerItemDailyStats WHERE itemKey = ? GROUP BY world`
		).bind(itemKey).all();

		const latestDateRow = await env.DB.prepare("SELECT MAX(date) as d FROM itemDailyStats WHERE itemKey = ?").bind(itemKey).first();
		const latestDate = latestDateRow ? latestDateRow.d : null;
		const current = latestDate
			? (await env.DB.prepare(
				"SELECT world, sellerCount, totalStock, avgPrice, lowestPrice, highestPrice FROM itemDailyStats WHERE itemKey = ? AND date = ?"
			).bind(itemKey, latestDate).all()).results
			: [];

		// Daily "units sold" trend (estimated, per world) for the item page's
		// sold-per-day chart, plus a combined (both worlds) daily average.
		const { results: soldTrendRows } = await env.DB.prepare(
			`SELECT date, world, SUM(confirmedSold) as sold FROM sellerItemDailyStats WHERE itemKey = ? AND date >= ? GROUP BY date, world ORDER BY date`
		).bind(itemKey, SALES_TRACKING_SINCE).all();
		const soldByDate = new Map();
		for (const r of soldTrendRows) soldByDate.set(r.date, (soldByDate.get(r.date) || 0) + r.sold);
		const trackingDays = soldByDate.size;
		const totalSoldAllWorlds = [...soldByDate.values()].reduce((a, v) => a + v, 0);
		const avgSoldPerDay = trackingDays > 0 ? totalSoldAllWorlds / trackingDays : 0;

		return { itemKey, asOfDate: latestDate, current, totalsByWorld, soldTrend: soldTrendRows, trackingDays, avgSoldPerDay, salesSince: SALES_TRACKING_SINCE };
	});
}

// Public — world-wide economy trend (from itemDailyStats/sellerItemDailyStats,
// both already seller-anonymous at this aggregation level) plus a top-selling
// items list. "Top selling" counts confirmed sales — see detectConfirmedSales.
// Days this many days back (and older) count as final: the daily cron adds them
// up once (freezeWorldStats) and /stats/world only adds up the days after that
// live. Sales reported a day late still land in an unfrozen day.
const STATS_FROZEN_LAG_DAYS = 2;

function statsFreezeCutoff(now = Date.now()) {
	return new Date(now - STATS_FROZEN_LAG_DAYS * 86400000).toISOString().slice(0, 10);
}

// The same totals handleGetWorldStats' full queries make, for every day up to
// the cutoff, kept in worldStatsDays / worldSellerDays / worldItemSold. Runs
// with the daily cron; replaces what was there in one go.
async function freezeWorldStats(env) {
	const through = statsFreezeCutoff();
	await env.DB.batch([
		env.DB.prepare("DELETE FROM worldStatsDays"),
		env.DB.prepare(
			`INSERT INTO worldStatsDays (world, date, listings, stock, distinctItems)
			 SELECT world, date, SUM(listingCount), SUM(totalStock), COUNT(DISTINCT itemKey)
			 FROM itemDailyStats WHERE date <= ? GROUP BY world, date`
		).bind(through),
		env.DB.prepare("DELETE FROM worldSellerDays"),
		env.DB.prepare(
			`INSERT INTO worldSellerDays (world, date, sellers)
			 SELECT world, date, COUNT(DISTINCT sellerKey) FROM sellerItemDailyStats WHERE date <= ? GROUP BY world, date`
		).bind(through),
		env.DB.prepare("DELETE FROM worldItemSold"),
		env.DB.prepare(
			`INSERT INTO worldItemSold (world, itemKey, itemName, totalSold)
			 SELECT world, itemKey, itemName, SUM(confirmedSold) FROM sellerItemDailyStats
			 WHERE date <= ? GROUP BY world, itemKey HAVING SUM(confirmedSold) > 0`
		).bind(through),
		env.DB.prepare("INSERT OR REPLACE INTO statsFrozen (id, through, frozenAt) VALUES (1, ?, ?)").bind(through, new Date().toISOString()),
	]);
}

// /stats/world from the frozen totals plus the days after them, added up live
// (the (world, date) indexes keep those to a few days of rows). Same response
// as the full queries.
async function worldStatsFromFrozen(env, world, through) {
	const [days, sellerDays, sold, liveDays, liveSellers, liveSold] = (await env.DB.batch([
		env.DB.prepare("SELECT date, listings, stock, distinctItems FROM worldStatsDays WHERE world = ? ORDER BY date").bind(world),
		env.DB.prepare("SELECT date, sellers FROM worldSellerDays WHERE world = ?").bind(world),
		env.DB.prepare("SELECT itemKey, itemName, totalSold FROM worldItemSold WHERE world = ?").bind(world),
		env.DB.prepare(
			`SELECT date, SUM(listingCount) as listings, SUM(totalStock) as stock, COUNT(DISTINCT itemKey) as distinctItems
			 FROM itemDailyStats WHERE world = ? AND date > ? GROUP BY date ORDER BY date`
		).bind(world, through),
		env.DB.prepare(
			"SELECT date, COUNT(DISTINCT sellerKey) as sellers FROM sellerItemDailyStats WHERE world = ? AND date > ? GROUP BY date"
		).bind(world, through),
		env.DB.prepare(
			`SELECT itemKey, itemName, SUM(confirmedSold) as totalSold
			 FROM sellerItemDailyStats WHERE world = ? AND date > ? GROUP BY itemKey`
		).bind(world, through),
	])).map((r) => r.results);

	const sellersByDate = new Map(sellerDays.concat(liveSellers).map((r) => [r.date, r.sellers]));
	const trend = days.concat(liveDays).map((r) => ({
		date: r.date, listings: r.listings, stock: r.stock,
		distinctItems: r.distinctItems, sellers: sellersByDate.get(r.date) || 0,
	}));

	const byItem = new Map();
	for (const r of sold.concat(liveSold)) {
		const had = byItem.get(r.itemKey);
		if (had) had.totalSold += r.totalSold || 0;
		else byItem.set(r.itemKey, { itemKey: r.itemKey, itemName: r.itemName, totalSold: r.totalSold || 0 });
	}
	const topSellingItems = [...byItem.values()].filter((r) => r.totalSold > 0).sort((a, b) => b.totalSold - a.totalSold);

	return { world, latest: trend.length ? trend[trend.length - 1] : null, trend, topSellingItems, salesSince: SALES_TRACKING_SINCE };
}

async function handleGetWorldStats(request, env, ctx) {
	const url = new URL(request.url);
	const world = url.searchParams.get("world");
	if (world !== "Firefly" && world !== "Honeybee") return json({ error: "world must be 'Firefly' or 'Honeybee'" }, 400);

	return cachedGet(request, ctx, HISTORY_CACHE_TTL_SECONDS, async () => {
		const frozen = await env.DB.prepare("SELECT through FROM statsFrozen WHERE id = 1").first().catch(() => null);
		if (frozen) return worldStatsFromFrozen(env, world, frozen.through);

		// Nothing frozen yet (freezeWorldStats runs with the daily cron): add up every day.
		const { results: dailyRows } = await env.DB.prepare(
			`SELECT date, SUM(listingCount) as listings, SUM(totalStock) as stock, COUNT(DISTINCT itemKey) as distinctItems
			 FROM itemDailyStats WHERE world = ? GROUP BY date ORDER BY date`
		).bind(world).all();

		const { results: sellerCountRows } = await env.DB.prepare(
			"SELECT date, COUNT(DISTINCT sellerKey) as sellers FROM sellerItemDailyStats WHERE world = ? GROUP BY date"
		).bind(world).all();
		const sellersByDate = new Map(sellerCountRows.map((r) => [r.date, r.sellers]));

		const trend = dailyRows.map((r) => ({
			date: r.date, listings: r.listings, stock: r.stock,
			distinctItems: r.distinctItems, sellers: sellersByDate.get(r.date) || 0,
		}));

		// Unlimited (not just a top-N) so the /stats page's item search can find
		// and show the % share of ANY item that's ever sold here, not only
		// whichever ones happen to be in the top of the list.
		const { results: topSellingItems } = await env.DB.prepare(
			`SELECT itemKey, itemName, SUM(confirmedSold) as totalSold
			 FROM sellerItemDailyStats WHERE world = ? GROUP BY itemKey HAVING totalSold > 0
			 ORDER BY totalSold DESC`
		).bind(world).all();

		return { world, latest: trend.length ? trend[trend.length - 1] : null, trend, topSellingItems, salesSince: SALES_TRACKING_SINCE };
	});
}

// Any logged-in account (see requireAnyAdmin) with a linked Minecraft
// username can see their own shop's stats — nobody else's. Verification is
// currently disabled account-wide (see handleDirectRegistration), so this
// only requires mcUsername to be set, not mcVerified — the same trust level
// as everything else self-service right now. Sales figures are CONFIRMED
// sales (stock down + payment up, see detectConfirmedSales), counted since
// SALES_TRACKING_SINCE; the old estimate (inferredSold) is no longer shown.
async function handleGetMyStats(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	if (!auth.admin.mcUsername) {
		return json({ error: "Link your Minecraft username first." }, 403);
	}
	const sellerKey = auth.admin.mcUsername.toLowerCase();

	const { results: rows } = await env.DB.prepare(
		`SELECT itemKey, itemName, world, date, totalStock, listingCount, avgPriceDiamonds, confirmedSold AS sold, confirmedRevenueDiamonds AS revenue
		 FROM sellerItemDailyStats WHERE sellerKey = ? ORDER BY date`
	).bind(sellerKey).all();

	if (rows.length === 0) return json({ hasData: false });

	const dates = [...new Set(rows.map((r) => r.date))].sort();
	const latestDate = dates[dates.length - 1];

	const current = rows.filter((r) => r.date === latestDate);
	const activeListings = current.reduce((a, r) => a + r.listingCount, 0);
	const distinctItemsActive = current.length;
	const currentStockValueDiamonds = current.reduce((a, r) => a + r.totalStock * r.avgPriceDiamonds, 0);

	const totalSold = rows.reduce((a, r) => a + r.sold, 0);
	const totalRevenue = rows.reduce((a, r) => a + r.revenue, 0);

	const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
	const recent = rows.filter((r) => r.date >= cutoff);
	const recentSold = recent.reduce((a, r) => a + r.sold, 0);
	const recentRevenue = recent.reduce((a, r) => a + r.revenue, 0);

	const byItem = new Map();
	const byDate = new Map();
	for (const r of rows) {
		const itemKey2 = r.itemKey + "|" + r.world;
		let ie = byItem.get(itemKey2);
		if (!ie) { ie = { itemName: r.itemName, world: r.world, sold: 0, revenue: 0 }; byItem.set(itemKey2, ie); }
		ie.sold += r.sold;
		ie.revenue += r.revenue;

		if (r.date < SALES_TRACKING_SINCE) continue; // the sales chart starts when real sales tracking did
		let de = byDate.get(r.date);
		if (!de) { de = { date: r.date, sold: 0, revenue: 0 }; byDate.set(r.date, de); }
		de.sold += r.sold;
		de.revenue += r.revenue;
	}
	const bestSellers = [...byItem.values()].filter((e) => e.sold > 0).sort((a, b) => b.sold - a.sold).slice(0, 10);
	const hints = await computeShopHints(env, sellerKey, rows, latestDate, dates.length).catch(() => ({ restock: [], reprice: [], undercut: [] }));
	const trend = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-60);
	const busiestDay = [...byDate.values()].filter((d) => d.sold > 0).sort((a, b) => b.sold - a.sold)[0] || null;

	return json({
		hasData: true,
		seller: auth.admin.mcUsername,
		activeListings, distinctItemsActive, currentStockValueDiamonds,
		totalSold, totalRevenue,
		recentSold, recentRevenue, salesSince: SALES_TRACKING_SINCE,
		bestSellers, trend, busiestDay, hints,
		trackingStartDate: dates[0], trackingDays: dates.length,
	});
}

// Admin-only manual trigger — same logic the daily cron runs, exposed so a
// snapshot can be forced without waiting for the schedule (testing, or
// backfilling today's data after a deploy).
async function handleAdminRunSnapshot(request, env) {
	const auth = await requireAdminAuth(request, env, null); // ops trigger, not a delegable content-moderation bucket
	if (!auth.ok) return auth.response;
	try {
		const statsResult = await computeDailySnapshots(env);
		const r2Result = await snapshotListingsToR2(env);
		return json({ ok: true, ...statsResult, r2Snapshot: r2Result });
	} catch (e) {
		return json({ error: String(e) }, 502);
	}
}

// GET /admin/snapshots            -> { dates: [...] }, every date with a stored dump
// GET /admin/snapshots?date=YYYY-MM-DD -> that day's full listings.json, streamed straight
// from R2 (not re-parsed) since a single day can be several MB.
async function handleAdminSnapshots(request, env) {
	const auth = await requireAdminAuth(request, env, null); // ops/internal tooling, not a delegable content-moderation bucket
	if (!auth.ok) return auth.response;

	const url = new URL(request.url);
	const date = url.searchParams.get("date");

	if (date) {
		const obj = await env.SNAPSHOTS.get(`${date}.json`);
		if (!obj) return json({ error: "No snapshot for that date" }, 404);
		return new Response(obj.body, { headers: { "Content-Type": "application/json", ...corsHeaders() } });
	}

	const listed = await env.SNAPSHOTS.list();
	const dates = listed.objects.filter((o) => !o.key.startsWith("cache/")).map((o) => o.key.replace(/\.json$/, "")).sort(); // cache/: GET /listings' own copies
	return json({ dates });
}

// ---------------- mapart ----------------

const MAPART_CATEGORIES = ["Pets", "Anime", "TV/Animation", "Games", "Art", "Memes", "Nature", "Photography", "Letters", "Seasonal", "Advertisement", "Misc", "Flags"];
// Type of a mapart: built flat, or staircased (stepped up/down in height).
// NULL = the artist hasn't said.
const MAPART_TYPES = ["flat", "staircased"];
// Artists can tag a piece with up to 5 search keywords.
const MAPART_MAX_KEYWORDS = 5;
const MAPART_MAX_KEYWORD_LEN = 24;
const MAPART_WORLDS = ["Firefly", "Honeybee"];
const MAPART_MAX_PNG_BYTES = 4 * 1024 * 1024;
const MAPART_MAX_GROUPS_PER_UPLOAD = 40;
const MAPART_MAX_GRID = 20;
// /mapart/<slug> is served by 404.html's router unless a real folder exists
// there — these slugs would collide with real static paths.
const MAPART_RESERVED_SLUGS = new Set(["manage", "index", "image"]);
const VERIFICATION_LINK_BASE_URL = "https://sctp.nl/verify-link/?t=";
const PASSWORD_RESET_LINK_BASE_URL = "https://sctp.nl/reset-password/?t=";

function mapartSlugify(title) {
	let s = String(title || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
		.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
	if (!s) s = "mapart";
	if (MAPART_RESERVED_SLUGS.has(s)) s += "-art";
	return s;
}

// Picks a slug nobody else owns (own old slugs count as free) and records it
// in mapartSlugs — old slugs are never removed so old links keep resolving.
async function assignMapartSlug(env, mapartId, title) {
	const base = mapartSlugify(title);
	let slug = null;
	for (let i = 1; i < 200 && !slug; i++) {
		const cand = i === 1 ? base : `${base}-${i}`;
		const row = await env.DB.prepare("SELECT mapartId FROM mapartSlugs WHERE slug = ?").bind(cand).first();
		if (!row || row.mapartId === mapartId) slug = cand;
	}
	if (!slug) slug = `${base}-${mapartId.slice(0, 8)}`;
	await env.DB.prepare("INSERT OR IGNORE INTO mapartSlugs (slug, mapartId) VALUES (?, ?)").bind(slug, mapartId).run();
	return slug;
}

function mapartNormKey(s) {
	return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Nicknames used in map names that stand for one or more real usernames.
// `phrases` are matched as whole words ignoring case/punctuation ("Earth &
// Charm", "earth-charm" and "EARTH CHARM" all match "earth charm") — but ONLY
// in credit position (see aliasCreditIndex), since many are ordinary words.
const MAPART_ALIASES = [
	{ phrases: ["azi"], artists: ["Azipazi"] },
	{ phrases: ["toto"], artists: ["totoric"] },
	{ phrases: ["earth charm", "earthcharm"], artists: ["EarthHQ", "Charmolyqi"] },
	{ phrases: ["mehoy"], artists: ["MehoyMinoy"] },
	{ phrases: ["wis", "wisteria"], artists: ["Magical_Wisteria"] },
	{ phrases: ["moldy"], artists: ["MoldyNug"] },
	{ phrases: ["grace"], artists: ["GraceLuna"] },
	{ phrases: ["peaches", "peachy", "peach"], artists: ["dr_peaches"] },
	{ phrases: ["video"], artists: ["videoghost9"] },
	{ phrases: ["mora"], artists: ["Moratenzis"] },
	{ phrases: ["frigid"], artists: ["FrigidAmbiance"] },
	{ phrases: ["zepp"], artists: ["TheZepptum"] },
	{ phrases: ["kat"], artists: ["NamelessKat"] },
	{ phrases: ["siren"], artists: ["DetectiveSiren"] },
	{ phrases: ["trev"], artists: ["trevorcd"] },
	{ phrases: ["lucky"], artists: ["Lucky_MoonXx"] },
	{ phrases: ["god"], artists: ["God404"] },
	{ phrases: ["cel"], artists: ["CelRxn"] },
	{ phrases: ["deny"], artists: ["DenyIndex"] },
	{ phrases: ["killz"], artists: ["KillzBob"] },
	{ phrases: ["rvban"], artists: ["Rvban97"] },
	{ phrases: ["lap"], artists: ["LapJi852"] },
	{ phrases: ["carrot"], artists: ["Carrot__Cake"] },
	{ phrases: ["ants"], artists: ["antsandpants"] },
	{ phrases: ["ender"], artists: ["EnderThe16th"] },
	{ phrases: ["aslan"], artists: ["AslanDev"] },
	{ phrases: ["lumi"], artists: ["LuminousSheep"] },
	{ phrases: ["moon"], artists: ["MoonNettle"] },
	{ phrases: ["memelord"], artists: ["memelordmars"] },
];
// Real usernames that appear in map names but have no listings/account, so
// nothing else would ever recognise them (and names taken at face value —
// "if we only know the short name, treat it as the username").
const MAPART_EXTRA_KNOWN_NAMES = [
	"Saternine21", "Sm0ochie", "DigiverseDragon", "AKST4R", "Alex_Calibre", "bstar", "mars", "DrawingLivii", "YNMS",
	"sukittyD", "Chlozer", "Edan0618", "Saigesky", "CFA", "Sample", "Jolt242", "LovieeAngel", "CloudNine22", "khaotikrypt",
	"ErzaRose", "Horizon50k", "Keita", "Saige", "Hand_Samwitch", "DemonicStijn", "MermaidKatie", "GameYeti", "AtlasMage",
	"dihsorder", "ariesmike", "To0ncez", "Aceramey", "MakiAi", "Nemesiszilla", "DetectivePeaches", "Mylilyaya1",
	"SnailLaxing", "flapchick", "nottabbyy", "Gh0st", "Cityfanart", "xardx", "Mochi_King", "TheHive", "Omen", "DirkVogel",
	"MartienVogel", "Jolt242",
];
const MAPART_MAX_ARTISTS = 3;

// Lowercased, every run of non-alphanumerics (underscores included) becomes
// one space, padded — so "Ariel_Saternine21", "Carrot__Cake" and
// "Earth & Charm" all compare as plain space-separated words.
function mapartMatchNorm(s) {
	return " " + String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ") + " ";
}

// Usernames worth recognising inside a map's name: every seller that has
// ever had a listing, plus every registered account's login/MC username,
// plus the alias targets and the hard-coded extras above.
let mapartKnownNamesCache = { at: 0, names: [] };
async function getMapartKnownNames(env, force) {
	if (!force && Date.now() - mapartKnownNamesCache.at < 5 * 60 * 1000 && mapartKnownNamesCache.names.length) return mapartKnownNamesCache.names;
	const names = new Map();
	const add = (n) => {
		const bare = String(n || "").replace(/^\./, "");
		if (bare.length >= 3 && isValidUsername(bare)) names.set(bare.toLowerCase(), bare);
	};
	const sellers = await env.DB.prepare("SELECT DISTINCT seller FROM listings").all();
	for (const r of sellers.results) add(r.seller);
	const accounts = await env.DB.prepare("SELECT username, mcUsername FROM admins").all();
	for (const r of accounts.results) { add(r.username); add(r.mcUsername); }
	// Filled-map shop listings are gone, so sellers who only ever sold maps
	// are no longer in `listings` — every artist already recorded on a
	// mapart (however it got there) still counts as a known username.
	const artists = await env.DB.prepare("SELECT DISTINCT artist FROM maparts WHERE artist IS NOT NULL").all();
	for (const r of artists.results) for (const n of splitMapartArtists(r.artist)) add(n);
	for (const n of MAPART_EXTRA_KNOWN_NAMES) add(n);
	for (const a of MAPART_ALIASES) for (const n of a.artists) add(n);
	mapartKnownNamesCache = { at: Date.now(), names: [...names.values()] };
	return mapartKnownNamesCache.names;
}

// A nickname only counts as a credit when it sits in credit position of ONE
// name: after a separator (- ~ • | / & , + :) or "by"/"from"/"x", or as the
// whole name — never as a word in the middle of a title ("God of War").
// Returns the match offset in `rawName`, or -1.
function aliasCreditIndex(rawName, phrase) {
	const toks = phrase.split(" ").map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const re = new RegExp("(?<![A-Za-z0-9])" + toks.join("[^A-Za-z0-9]+") + "(?![A-Za-z0-9])", "i");
	const m = re.exec(rawName);
	if (!m) return -1;
	const pre = rawName.slice(0, m.index).replace(/\s+$/, "");
	const post = rawName.slice(m.index + m[0].length).replace(/^\s+/, "");
	const sepBefore = /[-~\u2022|\/&,+:]$/.test(pre) || /\b(by|from|x)$/i.test(pre);
	const endsHere = post === "" || /^[-~\u2022|\/&,+:(\[]/.test(post) || /^\d/.test(post) || /^(and|x)\b/i.test(post);
	if (pre === "") return endsHere ? m.index : -1;
	return sepBefore ? m.index : -1;
}

// Looks for credited artists across ALL of a piece's map names (title and
// artist are often on different maps of one merged piece). Returns
// { artists: [...], phrases: [...] } — phrases are the normalized word
// sequences that matched, so the title cleaner can remove them.
//  - Anything right after "by"/"from", any alias in credit position, and
//    "/shop <name>" is a strong signal: all such matches are credited (max
//    MAPART_MAX_ARTISTS).
//  - Otherwise only the single longest plain username match is used ("Sunset"
//    the word shouldn't credit a user called Sunset when a real "by Steve" exists).
//  - A word that's a slightly shortened known username (map names get cut off)
//    counts too, e.g. "Emmythegamer45" -> Emmythegamer453.
function findMapartArtists(names, knownNames) {
	const list = (Array.isArray(names) ? names : [names]).filter(Boolean);
	const raw = list.join(" \n ");
	const norm = mapartMatchNorm(raw);
	const matches = [];
	const add = (phrase, artists, kind, idxOverride) => {
		if (!phrase) return;
		const idx = idxOverride !== undefined ? idxOverride : norm.indexOf(" " + phrase + " ");
		if (idx === -1) return;
		const afterBy = idxOverride !== undefined ? true : /\b(by|from)\s$/.test(norm.slice(0, idx + 1));
		// A plain username written in credit position ("Title - A & B",
		// "Title | A") is as good a credit as an alias.
		const inCreditPosition = kind === "plain" && idxOverride === undefined && list.some((n) => aliasCreditIndex(n, phrase) !== -1);
		matches.push({ phrase, artists, idx, kind, strong: kind !== "plain" || afterBy || inCreditPosition });
	};

	let offset = 0;
	for (const name of list) {
		for (const a of MAPART_ALIASES) {
			for (const p of a.phrases) {
				const phrase = mapartMatchNorm(p).trim();
				const at = aliasCreditIndex(name, phrase);
				if (at !== -1 && !matches.some((m) => m.kind === "alias" && m.phrase === phrase)) add(phrase, a.artists, "alias", offset + at);
			}
		}
		offset += name.length + 3;
	}
	const shop = /\/shop\s+([A-Za-z0-9_.]{3,16})/i.exec(raw);
	if (shop) add(mapartMatchNorm(shop[1]).trim(), [shop[1].replace(/^\./, "")], "shop");

	const tokens = new Set(norm.trim().split(" "));
	const singleTokenNames = [];
	for (const name of knownNames) {
		const p = mapartMatchNorm(name).trim();
		if (p.length < 3) continue;
		add(p, [name], "plain");
		if (!p.includes(" ")) singleTokenNames.push({ p, name });
	}
	for (const t of tokens) {
		if (t.length < 7) continue;
		const owner = singleTokenNames.find((n) => n.p.startsWith(t) && n.p !== t && n.p.length - t.length <= 3);
		if (owner && !matches.some((m) => m.phrase === t)) add(t, [owner.name], "plain");
	}
	if (!matches.length) return { artists: [], phrases: [] };

	let chosen = matches.filter((m) => m.strong);
	if (chosen.length === 0) {
		chosen = [matches.reduce((best, m) => (m.phrase.length > best.phrase.length ? m : best))];
	}
	chosen.sort((a, b) => a.idx - b.idx);
	// Real usernames have a real casing in shop/account data — prefer it.
	const canonical = new Map(knownNames.map((n) => [n.toLowerCase(), n]));
	const artists = [];
	for (const m of chosen) {
		for (const a of m.artists) {
			const name = canonical.get(a.toLowerCase()) || a;
			if (!artists.some((x) => x.toLowerCase() === name.toLowerCase())) artists.push(name);
		}
	}
	return { artists: artists.slice(0, MAPART_MAX_ARTISTS), phrases: chosen.map((m) => m.phrase) };
}

// "A & B" joined, trimmed to the 40-character artist field.
function joinMapartArtists(artists) {
	const kept = [];
	for (const a of artists) {
		if ([...kept, a].join(" & ").length <= 40) kept.push(a);
	}
	return kept.length ? kept.join(" & ") : null;
}

function splitMapartArtists(artist) {
	return String(artist || "").split(" & ").map((s) => s.trim().replace(/^\./, "")).filter(Boolean);
}

// Collabs: a piece can list several artists, stored as "Head & Second & Third"
// (the first one is the head artist — the one shown on the catalog until the
// list is expanded). Accepts that string or an array of names; returns
// {value} (null when empty) or {error}.
const MAPART_MAX_COLLAB_ARTISTS = 16;
const MAPART_MAX_ARTIST_NAME = 40;
function cleanMapartArtist(input) {
	const raw = Array.isArray(input) ? input : String(input == null ? "" : input).split("&");
	const names = [], seen = new Set();
	for (const r of raw) {
		const n = String(r || "").replace(/&/g, " ").replace(/\s+/g, " ").trim();
		if (!n) continue;
		if (n.length > MAPART_MAX_ARTIST_NAME) return { error: `Each artist name must be at most ${MAPART_MAX_ARTIST_NAME} characters` };
		if (seen.has(n.toLowerCase())) continue;
		seen.add(n.toLowerCase());
		names.push(n);
	}
	if (names.length > MAPART_MAX_COLLAB_ARTISTS) return { error: `A piece can list at most ${MAPART_MAX_COLLAB_ARTISTS} artists` };
	return { value: names.length ? names.join(" & ") : null };
}

// Keywords: accepts an array or a comma-separated string; each one is trimmed,
// lowercased, stripped of anything but letters/digits/space/-/'/+ , de-duplicated
// and length-capped. Returns {value} (JSON array text, null when empty) or {error}.
function cleanMapartKeywords(input) {
	const raw = Array.isArray(input) ? input : String(input == null ? "" : input).split(",");
	const list = [], seen = new Set();
	for (const r of raw) {
		const k = String(r == null ? "" : r).toLowerCase().replace(/^#+/, "").replace(/[^\p{L}\p{N} '+-]/gu, " ").replace(/\s+/g, " ").trim();
		if (!k) continue;
		if (k.length > MAPART_MAX_KEYWORD_LEN) return { error: `Each keyword must be at most ${MAPART_MAX_KEYWORD_LEN} characters` };
		if (seen.has(k)) continue;
		seen.add(k);
		list.push(k);
	}
	if (list.length > MAPART_MAX_KEYWORDS) return { error: `A piece can have at most ${MAPART_MAX_KEYWORDS} keywords` };
	return { value: list.length ? JSON.stringify(list) : null };
}
function parseMapartKeywords(stored) {
	try { const a = JSON.parse(stored || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
function cleanMapartType(input) {
	const v = input == null ? "" : String(input).trim().toLowerCase();
	if (!v) return { value: null };
	if (!MAPART_TYPES.includes(v)) return { error: "type must be flat or staircased" };
	return { value: v };
}

// "Was this a commission?": when on, artist = built by, commissionedBy = who it was built for.
function cleanCommission(on, by) {
	if (!on) return { commissioned: 0, commissionedBy: null };
	const name = String(by == null ? "" : by).replace(/&/g, " ").replace(/\s+/g, " ").trim().replace(/^\./, "");
	if (name.length > MAPART_MAX_ARTIST_NAME) return { error: `The commissioner's name must be at most ${MAPART_MAX_ARTIST_NAME} characters` };
	return { commissioned: 1, commissionedBy: name || null };
}

// Optional free-text price ("5 diamonds"); blank clears it.
function cleanMapartPrice(input) {
	const p = String(input == null ? "" : input).trim();
	if (p.length > 60) return { error: "price must be at most 60 characters" };
	return { value: p || null };
}

// One name's title: symbols dropped, credited names removed, and every
// number gone (part markers like 1x1 / 1/6 / 0_0, ordinals, and stray
// digits inside words).
function cleanMapartTitle(rawName, phrases) {
	let t = String(rawName || "").replace(/§./g, "");
	t = t.replace(/\/(shop|pw)\b/gi, " ");
	t = t.replace(/['‘’´`]/g, "");
	let tokens = t.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

	for (const phrase of phrases) {
		const want = phrase.split(" ");
		for (let i = 0; i + want.length <= tokens.length; ) {
			if (want.every((w, k) => mapartMatchNorm(tokens[i + k]).trim() === w)) tokens.splice(i, want.length);
			else i++;
		}
	}
	tokens = tokens.filter((tok) => !/^\d+$/.test(tok) && !/^\d+[x×]\d+$/i.test(tok) && !/^\d+(st|nd|rd|th)$/i.test(tok));
	tokens = tokens.map((tok) => tok.replace(/\d+/g, "")).filter(Boolean);
	let out = tokens.join(" ");
	out = out.replace(/\s+(made\s+by|created\s+by|art\s+by|by|from)$/i, "").trim();
	return out.slice(0, 100);
}

// Title = the most informative cleaned name among the piece's maps (the
// longest one), so a map that only carries "Earth & Charm" doesn't blank it.
function deriveMapartTitle(names, phrases) {
	let best = "";
	for (const n of Array.isArray(names) ? names : [names]) {
		const c = cleanMapartTitle(n, phrases);
		if (c.length > best.length) best = c;
	}
	return best || "Untitled mapart";
}

// Artist + title for a piece from all of its map names.
function deriveMapartFields(names, knownNames) {
	const { artists, phrases } = findMapartArtists(names, knownNames);
	return { artist: joinMapartArtists(artists), title: deriveMapartTitle(names, phrases) };
}

function resolveMapartWhereToBuy(m) {
	if (m.notForSale) return null;
	if (m.whereToBuy) return m.whereToBuy;
	const names = splitMapartArtists(m.artist);
	return names.length ? names.map((n) => `/shop ${n}`).join(" or ") : null;
}


// Joined into every public mapart query so each piece carries its like count.
const MAPART_LIKES_SQL = "(SELECT COUNT(*) FROM mapartLikes ml WHERE ml.mapartId = m.id) AS likes";

function mapartPublic(m) {
	return {
		id: m.id, slug: m.slug, title: m.title, artist: m.artist || null, originalArtist: m.originalArtist || null,
		whereToBuy: resolveMapartWhereToBuy(m), notForSale: !!m.notForSale, price: m.price || null, commissioned: !!m.commissioned, commissionedBy: m.commissionedBy || null,
		category: m.category || null, keywords: parseMapartKeywords(m.keywords), mapType: m.mapType || null,
		world: m.world, width: m.width, height: m.height,
		imageHash: m.imageHash || null, claimed: !!m.claimedByAccountId,
		// "Verified by artist" shows when the piece's owner is a currently
		// verified account (claimantVerified, joined in by the list queries), or
		// when the owner has really engaged with it: claimed it themselves (or an
		// admin assigned it) or set something on it. A bare name-match auto-claim
		// by an unverified account isn't enough.
		verified: !!m.claimedByAccountId && !!(m.claimantVerified || m.claimedManually || m.ownerEdited || m.category || m.whereToBuy || m.notForSale),
		createdAt: m.createdAt, updatedAt: m.updatedAt, lastSeen: m.lastSeen,
		likes: m.likes || 0,
	};
}

function mapartForOwner(m) {
	return { ...mapartPublic(m), whereToBuyCustom: m.whereToBuy || "", claimedAt: m.claimedAt || null, uploaded: !!m.uploadedByAccountId };
}

async function deleteMapartRow(env, id) {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM mapartParts WHERE mapartId = ?").bind(id),
		env.DB.prepare("DELETE FROM mapartSlugs WHERE mapartId = ?").bind(id),
		env.DB.prepare("DELETE FROM mapartLikes WHERE mapartId = ?").bind(id),
		env.DB.prepare("DELETE FROM maparts WHERE id = ?").bind(id),
	]);
	try { await env.SNAPSHOTS.delete(`mapart/${id}.png`); } catch (e) { /* image already gone */ }
}

// A verified account owns every not-yet-claimed mapart whose decoded
// artist is its MC username (unless the previous owner explicitly abandoned
// it — autoClaimBlocked). Only ever runs for verified accounts.
async function mapartAutoClaimSweep(env, accountId, mcUsername) {
	if (!mcUsername) return 0;
	const res = await env.DB.prepare(
		"UPDATE maparts SET claimedByAccountId = ?, claimedAt = ? WHERE claimedByAccountId IS NULL AND autoClaimBlocked = 0 AND artist IS NOT NULL AND instr(' & ' || lower(artist) || ' & ', ' & ' || lower(ltrim(?, '.')) || ' & ') > 0"
	).bind(accountId, new Date().toISOString(), mcUsername).run();
	return res.meta.changes;
}

// Shown wherever an unverified account hits something verified-only.
const VERIFY_DISCLAIMER = "If you would like to verify your account, please dm maxolotled on discord! (@ectf)";

async function requireVerifiedAccount(request, env) {
	const base = await requireAnyAdmin(request, env);
	if (!base.ok) return base;
	if (!base.admin.mcVerified || !base.admin.mcUsername) {
		return { ok: false, response: json({ error: VERIFY_DISCLAIMER }, 403) };
	}
	return base;
}

async function findMapartOverlaps(env, world, partIds) {
	const ids = new Set();
	for (const chunk of chunkArray(partIds, MAX_QUERY_PARAMS_PER_CHUNK - 1)) {
		const placeholders = chunk.map(() => "?").join(",");
		const { results } = await env.DB.prepare(
			`SELECT DISTINCT mapartId FROM mapartParts WHERE world = ? AND mapId IN (${placeholders})`
		).bind(world, ...chunk).all();
		for (const r of results) ids.add(r.mapartId);
	}
	return [...ids];
}

function readPngSize(bytes) {
	const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	if (bytes.length < 24) return null;
	for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return null;
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

async function sha256Hex16(bytes) {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return bufToHex(digest).slice(0, 16);
}

// POST /mapart/upload — from the (temporary) mapart scanner mod; gated by
// the same shared API_KEY every other mod upload uses. Each entry is one
// complete rectangle of item frames, already stitched into one PNG.
// Kill switch: flip to false to let the mod's mapart scanner upload again.
// Turned off after it started uploading bad/unwanted data — see the mod's own
// mapart scanner code before re-enabling.
const MAPART_UPLOADS_ENABLED = false;

async function handleUploadMapart(request, env) {
	if (!MAPART_UPLOADS_ENABLED) return json({ error: "Mapart uploads from the mod are temporarily disabled." }, 503);
	if (!isAuthorized(request, env.API_KEY)) return json({ error: "Unauthorized" }, 401);
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const world = String(body.world || "");
	if (!MAPART_WORLDS.includes(world)) return json({ error: "world must be Firefly or Honeybee" }, 400);
	const maps = Array.isArray(body.maps) ? body.maps : [];
	if (maps.length === 0 || maps.length > MAPART_MAX_GROUPS_PER_UPLOAD) {
		return json({ error: `maps must contain 1-${MAPART_MAX_GROUPS_PER_UPLOAD} entries` }, 400);
	}

	const knownNames = await getMapartKnownNames(env);
	const results = [];
	for (const g of maps) {
		try {
			results.push(await processMapartGroup(env, world, g, knownNames));
		} catch (e) {
			results.push({ leadMapId: g && g.leadMapId, status: "error", error: String(e) });
		}
	}
	return json({ ok: true, results });
}

async function processMapartGroup(env, world, g, knownNames) {
	const leadMapId = g.leadMapId;
	const width = g.width, height = g.height;
	if (!Number.isInteger(leadMapId) || !Number.isInteger(width) || !Number.isInteger(height)
		|| width < 1 || height < 1 || width > MAPART_MAX_GRID || height > MAPART_MAX_GRID) {
		return { leadMapId, status: "skipped", reason: "bad dimensions" };
	}
	const partIds = [...new Set((Array.isArray(g.partMapIds) ? g.partMapIds : []).filter(Number.isInteger))];
	if (partIds.length !== width * height || !partIds.includes(leadMapId)) {
		return { leadMapId, status: "skipped", reason: "partMapIds must cover the full rectangle and include the lead map" };
	}
	// Legacy section-sign colour/format codes can survive in a custom name.
	const rawName = String(g.rawName || "").replace(/§./g, "").slice(0, 200);
	// Every named map in the piece (title and artist can be on different ones).
	const allNames = [];
	for (const n of [rawName, ...(Array.isArray(g.allNames) ? g.allNames : [])]) {
		const c = String(n || "").replace(/§./g, "").trim().slice(0, 200);
		if (c && !allNames.includes(c)) allNames.push(c);
		if (allNames.length >= 20) break;
	}
	const allNamesJson = JSON.stringify(allNames);

	let pngBytes;
	try { pngBytes = Uint8Array.from(atob(String(g.png || "")), (c) => c.charCodeAt(0)); } catch (e) {
		return { leadMapId, status: "skipped", reason: "png isn't valid base64" };
	}
	if (pngBytes.length > MAPART_MAX_PNG_BYTES) return { leadMapId, status: "skipped", reason: "png too large" };
	const size = readPngSize(pngBytes);
	if (!size || size.width !== width * 128 || size.height !== height * 128) {
		return { leadMapId, status: "skipped", reason: "png missing or wrong size for the grid" };
	}

	const blocked = await env.DB.prepare("SELECT 1 AS x FROM mapartBlocked WHERE world = ? AND leadMapId = ?").bind(world, leadMapId).first();
	if (blocked) return { leadMapId, status: "skipped", reason: "blocked by an admin" };
	if (await mapartAnyPartBlocked(env, world, partIds)) return { leadMapId, status: "skipped", reason: "removed at its owner's request" };
	// An admin split these apart (see handleAdminSplitMapart) — don't stitch them back together.
	if (await mapartSplitConflict(env, world, partIds)) return { leadMapId, status: "skipped", reason: "was split into separate pieces by an admin" };

	const now = new Date().toISOString();
	const partSet = new Set(partIds);
	const existingLead = await env.DB.prepare("SELECT * FROM maparts WHERE world = ? AND leadMapId = ?").bind(world, leadMapId).first();

	// Work out how this rectangle relates to whatever's already stored.
	const merges = [];
	for (const otherId of await findMapartOverlaps(env, world, partIds)) {
		if (existingLead && otherId === existingLead.id) continue;
		const other = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(otherId).first();
		if (!other) continue;
		const { results: otherParts } = await env.DB.prepare("SELECT mapId FROM mapartParts WHERE mapartId = ?").bind(otherId).all();
		if (otherParts.every((p) => partSet.has(p.mapId))) merges.push(other);
		else return { leadMapId, status: "skipped", reason: "overlaps a different, larger mapart" };
	}
	if (existingLead) {
		const { results: oldParts } = await env.DB.prepare("SELECT mapId FROM mapartParts WHERE mapartId = ?").bind(existingLead.id).all();
		if (!oldParts.every((p) => partSet.has(p.mapId))) {
			return { leadMapId, status: "skipped", reason: "already stored as a larger mapart" };
		}
	}

	const imageHash = await sha256Hex16(pngBytes);
	if (await env.DB.prepare("SELECT 1 AS x FROM mapartBlockedImages WHERE imageHash = ?").bind(imageHash).first()) {
		return { leadMapId, status: "skipped", reason: "removed at its owner's request" };
	}

	// Same picture, same names, same shape as what's stored (the scanner
	// re-sends everything nearby each time it's launched): just note it was
	// seen — no image rewrite, no parts rewrite, no re-derivation.
	if (existingLead && merges.length === 0 && existingLead.imageHash === imageHash
		&& existingLead.width === width && existingLead.height === height && existingLead.allNames === allNamesJson) {
		await env.DB.prepare("UPDATE maparts SET lastSeen = ? WHERE id = ?").bind(now, existingLead.id).run();
		return { leadMapId, status: "unchanged", id: existingLead.id, slug: existingLead.slug, mergedParts: 0 };
	}

	let id, status;
	if (existingLead) {
		id = existingLead.id;
		status = "updated";
		const freeToRederive = !existingLead.locked && !existingLead.claimedByAccountId;
		const derived = freeToRederive ? deriveMapartFields(allNames, knownNames) : null;
		const artist = derived ? derived.artist : existingLead.artist;
		const title = derived ? derived.title : existingLead.title;
		const slug = title !== existingLead.title ? await assignMapartSlug(env, id, title) : existingLead.slug;
		await env.DB.prepare(
			"UPDATE maparts SET rawName = ?, allNames = ?, title = ?, artist = ?, slug = ?, width = ?, height = ?, imageHash = ?, updatedAt = ?, lastSeen = ? WHERE id = ?"
		).bind(rawName, allNamesJson, title, artist, slug, width, height, imageHash, now, now, id).run();
	} else {
		id = crypto.randomUUID();
		status = "created";
		const { artist, title } = deriveMapartFields(allNames, knownNames);
		const slug = await assignMapartSlug(env, id, title);
		await env.DB.prepare(
			"INSERT INTO maparts (id, slug, world, leadMapId, rawName, allNames, title, artist, width, height, imageHash, createdAt, updatedAt, lastSeen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
		).bind(id, slug, world, leadMapId, rawName, allNamesJson, title, artist, width, height, imageHash, now, now, now).run();
	}

	// Earlier scans that caught only part of this piece get folded in — their
	// claim/edits carry over to the (still unclaimed / unedited) leading entry.
	for (const other of merges) {
		const cur = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(id).first();
		if (!cur.claimedByAccountId && other.claimedByAccountId) {
			await env.DB.prepare(
				"UPDATE maparts SET claimedByAccountId = ?, claimedAt = ?, category = COALESCE(category, ?), whereToBuy = COALESCE(whereToBuy, ?), notForSale = MAX(notForSale, ?), autoClaimBlocked = ?, keywords = COALESCE(keywords, ?), mapType = COALESCE(mapType, ?) WHERE id = ?"
			).bind(other.claimedByAccountId, other.claimedAt, other.category, other.whereToBuy, other.notForSale, other.autoClaimBlocked, other.keywords, other.mapType, id).run();
			if (other.locked) {
				const slug = other.title !== cur.title ? await assignMapartSlug(env, id, other.title) : cur.slug;
				await env.DB.prepare("UPDATE maparts SET title = ?, artist = ?, slug = ?, locked = 1 WHERE id = ?").bind(other.title, other.artist, slug, id).run();
			}
		}
		await env.DB.prepare("UPDATE mapartSlugs SET mapartId = ? WHERE mapartId = ?").bind(id, other.id).run();
		await deleteMapartRow(env, other.id);
	}

	await env.DB.batch([
		env.DB.prepare("DELETE FROM mapartParts WHERE mapartId = ?").bind(id),
		...partIds.map((mapId) => env.DB.prepare("INSERT OR REPLACE INTO mapartParts (world, mapId, mapartId) VALUES (?, ?, ?)").bind(world, mapId, id)),
	]);
	await env.SNAPSHOTS.put(`mapart/${id}.png`, pngBytes, { httpMetadata: { contentType: "image/png" } });
	const scanHash = await phashOfPng(pngBytes, PHASH_MAX_INLINE_PIXELS);
	if (scanHash) await env.DB.prepare("UPDATE maparts SET phash = ? WHERE id = ?").bind(scanHash, id).run();

	// Auto-claim for a verified account whose MC username is the artist.
	const fresh = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(id).first();
	if (!fresh.claimedByAccountId && !fresh.autoClaimBlocked && fresh.artist) {
		for (const name of splitMapartArtists(fresh.artist)) {
			const acct = await env.DB.prepare(
				"SELECT id FROM admins WHERE mcVerified = 1 AND lower(ltrim(mcUsername, '.')) = lower(?)"
			).bind(name).first();
			if (acct) {
				await env.DB.prepare("UPDATE maparts SET claimedByAccountId = ?, claimedAt = ? WHERE id = ?").bind(acct.id, now, id).run();
				break;
			}
		}
	}
	return { leadMapId, status: merges.length ? "merged" : status, id, slug: fresh.slug, mergedParts: merges.length };
}

async function handleGetMapart(request, env, ctx) {
	return cachedGet(request, ctx, CACHE_TTL_SECONDS, async () => {
		const { results } = await env.DB.prepare(
			`SELECT m.*, a.mcVerified AS claimantVerified, ${MAPART_LIKES_SQL} FROM maparts m LEFT JOIN admins a ON a.id = m.claimedByAccountId ORDER BY m.title COLLATE NOCASE`
		).all();
		return results.map(mapartPublic);
	});
}

// Resolves either a current or an old slug.
async function handleGetMapartBySlug(request, env, ctx) {
	return cachedGet(request, ctx, 60, async () => {
		const slug = (new URL(request.url).searchParams.get("slug") || "").toLowerCase();
		const link = await env.DB.prepare("SELECT mapartId FROM mapartSlugs WHERE slug = ?").bind(slug).first();
		if (!link) return { error: "Not found" };
		const m = await env.DB.prepare(
			`SELECT m.*, a.mcVerified AS claimantVerified, ${MAPART_LIKES_SQL} FROM maparts m LEFT JOIN admins a ON a.id = m.claimedByAccountId WHERE m.id = ?`
		).bind(link.mapartId).first();
		return m ? mapartPublic(m) : { error: "Not found" };
	});
}

async function handleGetMapartImage(request, env) {
	const id = new URL(request.url).searchParams.get("id") || "";
	if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: "Bad id" }, 400);
	const obj = await env.SNAPSHOTS.get(`mapart/${id}.png`);
	if (!obj) return json({ error: "Not found" }, 404);
	return new Response(obj.body, {
		headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400", ...corsHeaders() },
	});
}

async function handleGetMyMapart(request, env) {
	const auth = await requireVerifiedAccount(request, env);
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT * FROM maparts WHERE claimedByAccountId = ? ORDER BY title COLLATE NOCASE").bind(auth.admin.id).all();
	const pending = await env.DB.prepare("SELECT mapartId FROM mapartTakedowns WHERE accountId = ? AND status = 'pending'").bind(auth.admin.id).all();
	const pendingIds = new Set(pending.results.map((r) => r.mapartId));
	return json(results.map((m) => ({ ...mapartForOwner(m), takedownPending: pendingIds.has(m.id) })));
}

async function handleClaimMapart(request, env) {
	const auth = await requireVerifiedAccount(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const m = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(String(body.id || "")).first();
	if (!m) return json({ error: "Mapart not found" }, 404);
	if (m.claimedByAccountId && m.claimedByAccountId !== auth.admin.id) {
		return json({ error: "This mapart is already claimed by someone else — ask a head admin if that's wrong." }, 403);
	}
	await env.DB.prepare("UPDATE maparts SET claimedByAccountId = ?, claimedAt = ?, autoClaimBlocked = 0, claimedManually = 1 WHERE id = ?")
		.bind(auth.admin.id, new Date().toISOString(), m.id).run();
	return json({ ok: true });
}

async function handleAbandonMapart(request, env) {
	const auth = await requireVerifiedAccount(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const res = await env.DB.prepare(
		"UPDATE maparts SET claimedByAccountId = NULL, claimedAt = NULL, autoClaimBlocked = 1, claimedManually = 0, ownerEdited = 0 WHERE id = ? AND claimedByAccountId = ?"
	).bind(String(body.id || ""), auth.admin.id).run();
	if (res.meta.changes === 0) return json({ error: "You don't own that mapart" }, 404);
	return json({ ok: true });
}

// Owner (verified account that has claimed it) or any head admin.
async function handleUpdateMapart(request, env) {
	const base = await requireAnyAdmin(request, env);
	if (!base.ok) return base.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const m = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(String(body.id || "")).first();
	if (!m) return json({ error: "Mapart not found" }, 404);
	const owns = base.admin.mcVerified && m.claimedByAccountId === base.admin.id;
	const isHead = !!base.admin.isHeadAdmin;
	// "manageMapart" holders fix what mapart reports are about (artist, world,
	// category) directly, without going through the report queue.
	const canManage = isHead || adminHasPermission(base.admin, "manageMapart");
	if (!isHead && !owns && !canManage) return json({ error: "Claim this mapart first to edit it." }, 403);
	if (!isHead && !owns && (body.title !== undefined || body.whereToBuy !== undefined || body.notForSale !== undefined || body.price !== undefined || body.commissioned !== undefined || body.commissionedBy !== undefined || body.keywords !== undefined || body.mapType !== undefined)) {
		return json({ error: "Mapart managers can only change the artist, original artist, world and category." }, 403);
	}
	if (body.world !== undefined && !canManage) return json({ error: "Only mapart managers can move a mapart to another world." }, 403);

	const sets = [], vals = [];
	let newTitle = null;
	if (body.world !== undefined && String(body.world) !== m.world) {
		const moved = await moveMapartToWorld(env, m, String(body.world));
		if (!moved.ok) return json({ error: moved.error }, moved.status);
		if (Object.keys(body).every((k) => k === "id" || k === "world")) {
			const fresh = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(m.id).first();
			return json({ ok: true, mapart: mapartForOwner(fresh) });
		}
	}
	if (body.title !== undefined) {
		const t = String(body.title).trim();
		if (!t || t.length > 100) return json({ error: "title must be 1-100 characters" }, 400);
		sets.push("title = ?"); vals.push(t); newTitle = t;
	}
	if (body.artist !== undefined) {
		const a = cleanMapartArtist(body.artist);
		if (a.error) return json({ error: a.error }, 400);
		sets.push("artist = ?"); vals.push(a.value);
	}
	if (body.originalArtist !== undefined) {
		// who made the original art this piece is based on
		const oa = String(body.originalArtist || "").trim().replace(/\s+/g, " ").slice(0, 60);
		sets.push("originalArtist = ?"); vals.push(oa || null);
	}
	if (body.price !== undefined) {
		const p = cleanMapartPrice(body.price);
		if (p.error) return json({ error: p.error }, 400);
		sets.push("price = ?"); vals.push(p.value);
	}
	if (body.commissioned !== undefined || body.commissionedBy !== undefined) {
		const cm = cleanCommission(body.commissioned === undefined ? !!m.commissioned : body.commissioned, body.commissionedBy === undefined ? m.commissionedBy : body.commissionedBy);
		if (cm.error) return json({ error: cm.error }, 400);
		sets.push("commissioned = ?"); vals.push(cm.commissioned);
		sets.push("commissionedBy = ?"); vals.push(cm.commissionedBy);
	}
	if (body.whereToBuy !== undefined) {
		const w = String(body.whereToBuy || "").trim();
		if (w.length > 200) return json({ error: "whereToBuy must be at most 200 characters" }, 400);
		sets.push("whereToBuy = ?"); vals.push(w || null);
	}
	if (body.notForSale !== undefined) { sets.push("notForSale = ?"); vals.push(body.notForSale ? 1 : 0); }
	if (body.category !== undefined) {
		const c = body.category ? String(body.category) : null;
		if (c !== null && !MAPART_CATEGORIES.includes(c)) return json({ error: "Unknown category" }, 400);
		sets.push("category = ?"); vals.push(c);
	}
	if (body.keywords !== undefined) {
		const k = cleanMapartKeywords(body.keywords);
		if (k.error) return json({ error: k.error }, 400);
		sets.push("keywords = ?"); vals.push(k.value);
	}
	if (body.mapType !== undefined) {
		const l = cleanMapartType(body.mapType);
		if (l.error) return json({ error: l.error }, 400);
		sets.push("mapType = ?"); vals.push(l.value);
	}
	if (sets.length === 0) return json({ error: "Nothing to update" }, 400);
	if (body.title !== undefined || body.artist !== undefined) sets.push("locked = 1");
	if (newTitle !== null && newTitle !== m.title) {
		sets.push("slug = ?"); vals.push(await assignMapartSlug(env, m.id, newTitle));
	}
	if (owns) sets.push("ownerEdited = 1");
	sets.push("updatedAt = ?"); vals.push(new Date().toISOString());
	await env.DB.prepare(`UPDATE maparts SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, m.id).run();
	const fresh = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(m.id).first();
	return json({ ok: true, mapart: mapartForOwner(fresh) });
}

// ---------------- mapart reports + direct edits ----------------
// Public reports about a catalogued mapart land in the same `reports` table
// as listing reports (listingKey "mapart:<id>", listingJson = a snapshot so
// the queue still reads fine after the piece is edited or deleted). Only
// "manageMapart" holders see and resolve them.
const MAPART_REPORT_REASONS = new Set(["wrong_artist", "wrong_world", "wrong_category", "inappropriate_image"]);
const MAPART_REPORT_EDIT_FIELDS = new Set(["artist", "world", "category"]);

function isMapartReportKey(key) {
	return String(key || "").startsWith("mapart:");
}

function adminHasPermission(admin, permission) {
	if (admin.isHeadAdmin) return true;
	try { return JSON.parse(admin.permissions || "[]").includes(permission); } catch (e) { return false; }
}

// Moves a piece to the other world. The (world, leadMapId) uniqueness and the
// per-map (world, mapId) parts table both have to stay clear of collisions.
async function moveMapartToWorld(env, m, world) {
	if (!MAPART_WORLDS.includes(world)) return { ok: false, status: 400, error: "world must be Firefly or Honeybee" };
	if (world === m.world) return { ok: true };
	const clash = await env.DB.prepare("SELECT slug FROM maparts WHERE world = ? AND leadMapId = ? AND id != ?").bind(world, m.leadMapId, m.id).first();
	const partClash = await env.DB.prepare(
		"SELECT p.mapId FROM mapartParts p WHERE p.world = ? AND p.mapId IN (SELECT mapId FROM mapartParts WHERE mapartId = ?) AND p.mapartId != ? LIMIT 1"
	).bind(world, m.id, m.id).first();
	if (clash || partClash) {
		return { ok: false, status: 409, error: `${world} already has a mapart with the same map${clash ? ` (${clash.slug})` : ""} — delete or merge that one first.` };
	}
	await env.DB.batch([
		env.DB.prepare("UPDATE maparts SET world = ?, updatedAt = ? WHERE id = ?").bind(world, new Date().toISOString(), m.id),
		env.DB.prepare("UPDATE mapartParts SET world = ? WHERE mapartId = ?").bind(world, m.id),
	]);
	return { ok: true };
}

// POST /mapart/report — anyone (same shared site key as POST /reports).
// body: {id (mapart id), reason, details?}. One open report per piece + reason.
// POST /mapart/like — body {id, like: true|false}. Any logged-in account,
// one like per piece. Returns the piece's new like count.
async function handleLikeMapart(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const id = String(body.id || "");
	if (!id) return json({ error: "id is required" }, 400);
	if (!(await env.DB.prepare("SELECT 1 AS x FROM maparts WHERE id = ?").bind(id).first())) return json({ error: "Mapart not found" }, 404);
	if (body.like === false) {
		await env.DB.prepare("DELETE FROM mapartLikes WHERE mapartId = ? AND accountId = ?").bind(id, auth.admin.id).run();
	} else {
		await env.DB.prepare("INSERT OR IGNORE INTO mapartLikes (mapartId, accountId, createdAt) VALUES (?, ?, ?)")
			.bind(id, auth.admin.id, new Date().toISOString()).run();
	}
	const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM mapartLikes WHERE mapartId = ?").bind(id).first();
	return json({ ok: true, liked: body.like !== false, likes: row ? row.c : 0 });
}

// GET /mapart/my-likes — ids of every piece the caller has liked.
async function handleGetMyMapartLikes(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT mapartId FROM mapartLikes WHERE accountId = ?").bind(auth.admin.id).all();
	return json({ ids: results.map((r) => r.mapartId) });
}

async function handleSubmitMapartReport(request, env) {
	if (!isAuthorized(request, env.API_KEY)) return json({ error: "Unauthorized" }, 401);
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const reason = String(body.reason || "").trim();
	if (!MAPART_REPORT_REASONS.has(reason)) return json({ error: "Invalid reason" }, 400);
	const m = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(String(body.id || "")).first();
	if (!m) return json({ error: "Mapart not found" }, 404);
	const listingKey = "mapart:" + m.id;
	const dup = await env.DB.prepare("SELECT id FROM reports WHERE listingKey = ? AND reason = ? AND status = 'pending'").bind(listingKey, reason).first();
	if (dup) return json({ ok: true, id: dup.id, alreadyReported: true });
	const snapshot = {
		mapart: true, id: m.id, slug: m.slug, itemName: m.title, seller: m.artist || "Unknown artist",
		world: m.world, category: m.category || null, width: m.width, height: m.height,
	};
	const id = crypto.randomUUID();
	await env.DB.prepare(
		"INSERT INTO reports (id, listingKey, listingJson, reason, details, status, createdAt, resolvedAt) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)"
	).bind(id, listingKey, JSON.stringify(snapshot), reason, String(body.details || "").slice(0, 500), new Date().toISOString()).run();
	return json({ ok: true, id });
}

// Resolves a mapart report for handleResolveReport (permission already checked).
//   deny    -> dismissed
//   approve -> the piece is deleted (and blocked from re-scans, like the admin delete)
//   edit    -> body.field (artist|world|category) is set to body.value, no other change
async function resolveMapartReport(env, report, action, body, admin) {
	const mapartId = report.listingKey.slice("mapart:".length);
	const m = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(mapartId).first();
	const now = new Date().toISOString();
	let changed = false;
	if (action !== "deny") {
		if (!m) return json({ error: "That mapart no longer exists — dismiss the report." }, 404);
		if (action === "approve") {
			await env.DB.prepare("INSERT OR REPLACE INTO mapartBlocked (world, leadMapId, blockedAt) VALUES (?, ?, ?)").bind(m.world, m.leadMapId, now).run();
			await deleteMapartRow(env, m.id);
			changed = true;
		} else {
			const res = await editMapartField(env, m, String(body.field), body.value);
			if (!res.ok) return json({ error: res.error }, res.status);
			changed = true;
		}
	}
	const newStatus = action === "edit" ? "edited" : action === "approve" ? "approved" : "denied";
	await env.DB.prepare("UPDATE reports SET status = ?, resolvedAt = ? WHERE id = ?").bind(newStatus, now, report.id).run();
	return json({ ok: true, listingChanged: changed, resolvedBy: admin ? admin.username : null });
}

// Single-field edit shared by the report queue (same rules as /mapart/update).
async function editMapartField(env, m, field, value) {
	if (field === "world") return moveMapartToWorld(env, m, String(value || ""));
	const now = new Date().toISOString();
	if (field === "artist") {
		const a = cleanMapartArtist(value);
		if (a.error) return { ok: false, status: 400, error: a.error };
		await env.DB.prepare("UPDATE maparts SET artist = ?, locked = 1, updatedAt = ? WHERE id = ?").bind(a.value, now, m.id).run();
		return { ok: true };
	}
	if (field === "category") {
		const c = value ? String(value) : null;
		if (c !== null && !MAPART_CATEGORIES.includes(c)) return { ok: false, status: 400, error: "Unknown category (" + MAPART_CATEGORIES.join(", ") + ")" };
		await env.DB.prepare("UPDATE maparts SET category = ?, updatedAt = ? WHERE id = ?").bind(c, now, m.id).run();
		return { ok: true };
	}
	return { ok: false, status: 400, error: "Invalid field" };
}

async function handleAdminListMapart(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare(
		"SELECT m.*, a.username AS claimedByUsername FROM maparts m LEFT JOIN admins a ON a.id = m.claimedByAccountId ORDER BY m.title COLLATE NOCASE"
	).all();
	return json(results.map((m) => ({ ...mapartForOwner(m), claimedByUsername: m.claimedByUsername || null, rawName: m.rawName || "", leadMapId: m.leadMapId })));
}

// Deleting also blocks the piece from being re-created by later scans.
async function handleAdminDeleteMapart(request, env) {
	const auth = await requireAdminAuth(request, env, "manageMapart");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const m = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(String(body.id || "")).first();
	if (!m) return json({ error: "Mapart not found" }, 404);
	await env.DB.prepare("INSERT OR REPLACE INTO mapartBlocked (world, leadMapId, blockedAt) VALUES (?, ?, ?)")
		.bind(m.world, m.leadMapId, new Date().toISOString()).run();
	await deleteMapartRow(env, m.id);
	return json({ ok: true });
}

// body: {id, username} — username null/"" clears the claim.
async function handleAdminAssignMapart(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const m = await env.DB.prepare("SELECT id FROM maparts WHERE id = ?").bind(String(body.id || "")).first();
	if (!m) return json({ error: "Mapart not found" }, 404);
	const username = String(body.username || "").trim();
	if (!username) {
		await env.DB.prepare("UPDATE maparts SET claimedByAccountId = NULL, claimedAt = NULL, claimedManually = 0, ownerEdited = 0 WHERE id = ?").bind(m.id).run();
		return json({ ok: true });
	}
	const acct = await env.DB.prepare("SELECT id FROM admins WHERE lower(username) = lower(?)").bind(username).first();
	if (!acct) return json({ error: "No account with that username" }, 404);
	await env.DB.prepare("UPDATE maparts SET claimedByAccountId = ?, claimedAt = ?, autoClaimBlocked = 0, claimedManually = 1 WHERE id = ?")
		.bind(acct.id, new Date().toISOString(), m.id).run();
	return json({ ok: true });
}

// Re-runs artist/title detection over every mapart nobody has claimed or
// hand-edited — used after the alias list or known usernames change. Uses
// the stored per-piece names, so no rescan is needed. In-memory slug
// assignment + batched writes keep it well under the subrequest limit.
async function handleAdminRederiveMapart(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	const knownNames = await getMapartKnownNames(env, true);
	const { results: rows } = await env.DB.prepare("SELECT * FROM maparts WHERE locked = 0 AND claimedByAccountId IS NULL").all();
	const { results: slugRows } = await env.DB.prepare("SELECT slug, mapartId FROM mapartSlugs").all();
	const slugOwner = new Map(slugRows.map((r) => [r.slug, r.mapartId]));
	const { results: verified } = await env.DB.prepare("SELECT id, mcUsername FROM admins WHERE mcVerified = 1 AND mcUsername IS NOT NULL").all();
	const accountByName = new Map(verified.map((a) => [String(a.mcUsername).replace(/^\./, "").toLowerCase(), a.id]));

	const now = new Date().toISOString();
	const stmts = [];
	let changed = 0, claimed = 0;
	for (const m of rows) {
		let names = [];
		try { names = JSON.parse(m.allNames || "[]"); } catch (e) { /* fall through */ }
		if (!names.length && m.rawName) names = [m.rawName];
		if (!names.length) continue;
		const { artist, title } = deriveMapartFields(names, knownNames);

		let slug = m.slug;
		if (title !== m.title) {
			const base = mapartSlugify(title);
			slug = null;
			for (let i = 1; i < 500 && !slug; i++) {
				const cand = i === 1 ? base : base + "-" + i;
				const owner = slugOwner.get(cand);
				if (!owner || owner === m.id) slug = cand;
			}
			if (!slug) slug = base + "-" + m.id.slice(0, 8);
			slugOwner.set(slug, m.id);
			stmts.push(env.DB.prepare("INSERT OR IGNORE INTO mapartSlugs (slug, mapartId) VALUES (?, ?)").bind(slug, m.id));
		}
		if (title !== m.title || artist !== m.artist) {
			changed++;
			stmts.push(env.DB.prepare("UPDATE maparts SET title = ?, artist = ?, slug = ?, updatedAt = ? WHERE id = ?").bind(title, artist, slug, now, m.id));
		}
		if (artist && !m.autoClaimBlocked) {
			for (const name of splitMapartArtists(artist)) {
				const accountId = accountByName.get(name.toLowerCase());
				if (accountId) {
					stmts.push(env.DB.prepare("UPDATE maparts SET claimedByAccountId = ?, claimedAt = ? WHERE id = ? AND claimedByAccountId IS NULL").bind(accountId, now, m.id));
					claimed++;
					break;
				}
			}
		}
	}
	for (const chunk of chunkArray(stmts, 40)) await env.DB.batch(chunk);
	return json({ ok: true, examined: rows.length, changed, autoClaimed: claimed });
}

// ---------------- seller store management (verified accounts) ----------------
// A verified account manages the listings of its own MC username: manual
// listings can be added, edited and deleted; scanned ones are read-only here
// (the mod owns them and rewrites them on every scan). storeManagers can also
// delegate ALL manual listings of another seller name to an account (e.g. a
// shared plot warp) — those listings keep showing the original seller.
const MAX_STORE_MANUAL_LISTINGS = 100;
const MAX_STORE_ENTRIES_PER_BATCH = 25;

async function requireStoreOwner(request, env) {
	const auth = await requireVerifiedAccount(request, env);
	if (!auth.ok) return auth;
	const seller = String(auth.admin.mcUsername || "").replace(/^\./, "");
	if (!isValidUsername(seller)) {
		return { ok: false, response: json({ error: "Your linked Minecraft username can't be used for shop listings." }, 400) };
	}
	const blocked = await env.DB.prepare("SELECT 1 AS x FROM blockedSellers WHERE usernameKey = ?").bind(seller.toLowerCase()).first();
	if (blocked) return { ok: false, response: json({ error: "This seller can't manage listings." }, 403) };
	const managed = (await env.DB.prepare("SELECT sellerKey, sellerName FROM storeManagers WHERE accountId = ?").bind(auth.admin.id).all()).results;
	const key = seller.toLowerCase();
	return { ok: true, admin: auth.admin, seller, key, managed, keys: [key, ...managed.map((m) => m.sellerKey)] };
}

const STORE_OWNER_SQL = "lower(ltrim(seller, '.')) = ?";
function storeOwnersSql(keys) { return `lower(ltrim(seller, '.')) IN (${keys.map(() => "?").join(",")})`; }

async function handleStoreListings(request, env) {
	const auth = await requireStoreOwner(request, env);
	if (!auth.ok) return auth.response;
	const key = auth.seller.toLowerCase();
	const manual = await env.DB.prepare(`SELECT * FROM listings WHERE lastSeen LIKE 'M%' AND ${storeOwnersSql(auth.keys)} ORDER BY seller COLLATE NOCASE, world, itemName COLLATE NOCASE`).bind(...auth.keys).all();
	const scanned = await env.DB.prepare(
		`SELECT itemName, baseItem, bulk, bundled, price, priceLabel, stackSize, amount, stacksInStock, currency, world, position, lastSeen FROM listings WHERE lastSeen NOT LIKE 'M%' AND ${STORE_OWNER_SQL} ORDER BY world, itemName COLLATE NOCASE LIMIT 500`
	).bind(key).all();
	const total = await env.DB.prepare(`SELECT COUNT(*) AS c FROM listings WHERE lastSeen NOT LIKE 'M%' AND ${STORE_OWNER_SQL}`).bind(key).first();
	return json({
		seller: auth.seller,
		managedSellers: auth.managed.map((m) => ({ sellerName: m.sellerName })),
		manualCap: MAX_STORE_MANUAL_LISTINGS,
		manual: manual.results.map((r) => ({ id: r.lastSeen, itemName: r.itemName, price: r.price, priceLabel: r.priceLabel, currency: r.currency, world: r.world, position: r.position, seller: r.seller })),
		scanned: scanned.results.map((r) => ({ ...r, bulk: !!r.bulk, bundled: !!r.bundled })),
		scannedTotal: total.c,
	});
}

// body: {world, seller? (own name by default, or one delegated to this account), entries: [{itemName, price, currency, position, priceLabel?}]}
async function handleStoreAddListings(request, env) {
	const auth = await requireStoreOwner(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const worldRaw = String(body.world || "").trim().toLowerCase();
	const world = worldRaw === "firefly" ? "Firefly" : worldRaw === "honeybee" ? "Honeybee" : null;
	const entries = Array.isArray(body.entries) ? body.entries : [];
	if (!world) return json({ error: "World must be Firefly or Honeybee" }, 400);
	if (entries.length === 0) return json({ error: "No entries given" }, 400);
	if (entries.length > MAX_STORE_ENTRIES_PER_BATCH) return json({ error: `Add at most ${MAX_STORE_ENTRIES_PER_BATCH} listings at a time` }, 400);

	let target = auth.seller;
	const wanted = String(body.seller || "").trim();
	if (wanted && wanted.toLowerCase() !== auth.key) {
		const m = auth.managed.find((x) => x.sellerKey === wanted.toLowerCase());
		if (!m) return json({ error: "You can't manage listings for that seller." }, 403);
		target = m.sellerName;
	}

	const parsed = [];
	const seen = new Set();
	for (const e of entries) {
		const r = parseManualListingEntry(e);
		if (r.error) return json({ error: r.error }, 400);
		const k = manualListingRowKey(world, target, r.entry.itemName);
		if (seen.has(k)) return json({ error: `"${r.entry.itemName}" is in the list twice` }, 400);
		seen.add(k);
		parsed.push({ ...r.entry, rowKey: k });
	}

	const bannedName = await firstBannedItem(env, target, parsed.map((e) => e.itemName));
	if (bannedName) return json({ error: `"${bannedName}" can't be listed: it's banned from the site.` }, 400);

	const count = await env.DB.prepare(`SELECT COUNT(*) AS c FROM listings WHERE lastSeen LIKE 'M%' AND ${STORE_OWNER_SQL}`).bind(target.toLowerCase()).first();
	if (count.c + parsed.length > MAX_STORE_MANUAL_LISTINGS) {
		return json({ error: `${target} can have at most ${MAX_STORE_MANUAL_LISTINGS} manual listings (it has ${count.c}).` }, 400);
	}
	for (const e of parsed) {
		const exists = await env.DB.prepare("SELECT 1 AS x FROM listings WHERE rowKey = ?").bind(e.rowKey).first();
		if (exists) return json({ error: `You already have a manual listing for "${e.itemName}" in ${world} — edit that one instead.` }, 409);
	}

	const ids = await nextManualIds(env, parsed.length);
	await env.DB.batch(parsed.map((e, i) => env.DB.prepare(
		`INSERT INTO listings (rowKey, id, itemName, baseItem, bulk, bundled, mixedContents, price, priceLabel, stackSize, amount, stacksInStock, currency, seller, world, position, lastSeen)
		 VALUES (?, ?, ?, 'manual', 0, 0, 0, ?, ?, 1, 1, 1, ?, ?, ?, ?, ?)`
	).bind(e.rowKey, newId(), e.itemName, e.price, e.priceLabel, e.currency, target, world, e.position, ids[i])));
	return json({ ok: true, added: parsed.map((e, i) => ({ itemName: e.itemName, id: ids[i] })) });
}

// body: {id, itemName?, price?, priceLabel?, currency?, position?}
async function handleStoreUpdateListing(request, env) {
	const auth = await requireStoreOwner(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const id = String(body.id || "").trim();
	if (!MANUAL_ID_PATTERN.test(id)) return json({ error: "Invalid id" }, 400);
	const row = await env.DB.prepare(`SELECT * FROM listings WHERE lastSeen = ? AND ${storeOwnersSql(auth.keys)}`).bind(id, ...auth.keys).first();
	if (!row) return json({ error: "Listing not found" }, 404);

	const merged = {
		itemName: body.itemName !== undefined ? body.itemName : row.itemName,
		price: body.price !== undefined ? body.price : row.price,
		currency: body.currency !== undefined ? body.currency : row.currency,
		position: body.position !== undefined ? body.position : row.position,
		// Keep a hand-written label; refresh an auto-generated one when price/currency change.
		priceLabel: body.priceLabel !== undefined ? body.priceLabel
			: (row.priceLabel === `${row.price} ${row.currency}` ? "" : row.priceLabel),
	};
	const r = parseManualListingEntry(merged);
	if (r.error) return json({ error: r.error }, 400);
	const e = r.entry;
	if (await firstBannedItem(env, row.seller, [e.itemName])) return json({ error: `"${e.itemName}" can't be listed: it's banned from the site.` }, 400);
	const newKey = manualListingRowKey(row.world, row.seller, e.itemName);
	if (newKey !== row.rowKey) {
		const clash = await env.DB.prepare("SELECT 1 AS x FROM listings WHERE rowKey = ?").bind(newKey).first();
		if (clash) return json({ error: `You already have a manual listing for "${e.itemName}" in ${row.world}.` }, 409);
	}
	await env.DB.prepare("UPDATE listings SET rowKey = ?, itemName = ?, price = ?, priceLabel = ?, currency = ?, position = ? WHERE lastSeen = ?")
		.bind(newKey, e.itemName, e.price, e.priceLabel, e.currency, e.position, id).run();
	return json({ ok: true, listing: { id, itemName: e.itemName, price: e.price, priceLabel: e.priceLabel, currency: e.currency, world: row.world, position: e.position, seller: row.seller } });
}

async function handleStoreDeleteListing(request, env) {
	const auth = await requireStoreOwner(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const id = String(body.id || "").trim();
	if (!MANUAL_ID_PATTERN.test(id)) return json({ error: "Invalid id" }, 400);
	const res = await env.DB.prepare(`DELETE FROM listings WHERE lastSeen = ? AND ${storeOwnersSql(auth.keys)}`).bind(id, ...auth.keys).run();
	if (res.meta.changes === 0) return json({ error: "Listing not found" }, 404);
	return json({ ok: true });
}

// ---------------- takedown requests ----------------
// A verified owner can ask for a piece they claimed to be removed from SCTP for
// good. A head admin has to approve it; on approval the piece is deleted and
// every way it could come back is blocked: its lead map, all of its map ids,
// and its exact picture (so a re-scan under other ids or a portal upload of
// the same image is refused too).
async function mapartAnyPartBlocked(env, world, partIds) {
	for (const chunk of chunkArray(partIds, MAX_QUERY_PARAMS_PER_CHUNK - 1)) {
		const placeholders = chunk.map(() => "?").join(",");
		const row = await env.DB.prepare(`SELECT 1 AS x FROM mapartBlockedParts WHERE world = ? AND mapId IN (${placeholders}) LIMIT 1`).bind(world, ...chunk).first();
		if (row) return true;
	}
	return false;
}

// body: {id (mapart id), reason?}
async function handleRequestMapartTakedown(request, env) {
	const auth = await requireVerifiedAccount(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const m = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(String(body.id || "")).first();
	if (!m || m.claimedByAccountId !== auth.admin.id) return json({ error: "You can only request a takedown of mapart you've claimed." }, 403);
	const existing = await env.DB.prepare("SELECT 1 AS x FROM mapartTakedowns WHERE mapartId = ? AND status = 'pending'").bind(m.id).first();
	if (existing) return json({ error: "A takedown request for this mapart is already waiting for approval." }, 409);
	const reason = String(body.reason || "").trim().slice(0, 500);
	await env.DB.prepare(
		"INSERT INTO mapartTakedowns (id, mapartId, accountId, title, artist, world, leadMapId, imageHash, reason, status, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)"
	).bind(newId(), m.id, auth.admin.id, m.title, m.artist || null, m.world, m.leadMapId, m.imageHash || null, reason || null, new Date().toISOString()).run();
	return json({ ok: true });
}

// body: {id (mapart id)}
async function handleCancelMapartTakedown(request, env) {
	const auth = await requireVerifiedAccount(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const res = await env.DB.prepare(
		"UPDATE mapartTakedowns SET status = 'cancelled', resolvedAt = ? WHERE mapartId = ? AND accountId = ? AND status = 'pending'"
	).bind(new Date().toISOString(), String(body.id || ""), auth.admin.id).run();
	if (res.meta.changes === 0) return json({ error: "No pending request to cancel." }, 404);
	return json({ ok: true });
}

async function handleAdminListTakedowns(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare(
		`SELECT t.*, a.username AS requestedBy, a.mcUsername AS requestedByMc FROM mapartTakedowns t LEFT JOIN admins a ON a.id = t.accountId
		 ORDER BY (t.status = 'pending') DESC, COALESCE(t.resolvedAt, t.createdAt) DESC LIMIT 150`
	).all();
	return json(results);
}

// body: {id (takedown id), action: "approve" | "deny"}
async function handleAdminResolveTakedown(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const action = String(body.action || "");
	if (action !== "approve" && action !== "deny") return json({ error: "action must be approve or deny" }, 400);
	const t = await env.DB.prepare("SELECT * FROM mapartTakedowns WHERE id = ?").bind(String(body.id || "")).first();
	if (!t) return json({ error: "Request not found" }, 404);
	if (t.status !== "pending") return json({ error: "That request was already resolved." }, 409);
	const now = new Date().toISOString();
	const who = auth.admin ? auth.admin.username : "master";

	if (action === "approve") {
		const stmts = [];
		if (t.leadMapId > 0) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO mapartBlocked (world, leadMapId, blockedAt) VALUES (?, ?, ?)").bind(t.world, t.leadMapId, now));
		const { results: parts } = await env.DB.prepare("SELECT mapId FROM mapartParts WHERE mapartId = ?").bind(t.mapartId).all();
		for (const r of parts) stmts.push(env.DB.prepare("INSERT OR IGNORE INTO mapartBlockedParts (world, mapId) VALUES (?, ?)").bind(t.world, r.mapId));
		if (t.imageHash) stmts.push(env.DB.prepare("INSERT OR IGNORE INTO mapartBlockedImages (imageHash, blockedAt) VALUES (?, ?)").bind(t.imageHash, now));
		for (const chunk of chunkArray(stmts, 90)) await env.DB.batch(chunk);
		const m = await env.DB.prepare("SELECT id FROM maparts WHERE id = ?").bind(t.mapartId).first();
		if (m) await deleteMapartRow(env, m.id);
	}
	await env.DB.prepare("UPDATE mapartTakedowns SET status = ?, resolvedAt = ?, resolvedBy = ? WHERE id = ?")
		.bind(action === "approve" ? "approved" : "denied", now, who, t.id).run();
	await notifyAccount(env, t.accountId, "mapartTakedown", action === "approve"
		? `Your takedown request for "${t.title}" was approved — it has been removed and can't be uploaded to SCTP again.`
		: `Your takedown request for "${t.title}" was denied — the mapart stays up.`, null);
	return json({ ok: true, status: action === "approve" ? "approved" : "denied" });
}

// ---------------- splitting a wrongly merged mapart ----------------
// The scanner stitches any rectangle of adjacent item frames into ONE piece,
// so separate 1x1 maps hung next to each other end up as a single "5x1". An
// admin can split such a piece back into its individual maps:
//   POST /admin/mapart/split  ("manageMapart") body: {id, ownedIndexes?, dryRun?}
// Tiles are numbered 0.. row-major (left-to-right, top-to-bottom) — exactly the
// order partMapIds/mapartParts were stored in, and allNames holds the lead
// map's name first, then every other tile's name in that same grid order (both
// checked against real pieces' images). ownedIndexes are the tiles that belong
// to the piece's claimant (default: all of them) — those inherit the claim and
// the owner's edits (category / where-to-buy / price...); the rest come out
// unclaimed with their own name-derived artist. dryRun just lists the tiles.
// Any pending takedown request for the piece is resolved as "split".

const CRC32_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();
function crc32(bytes) {
	let c = 0xFFFFFFFF;
	for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
	return (c ^ 0xFFFFFFFF) >>> 0;
}
function pngChunk(type, data) {
	const out = new Uint8Array(12 + data.length);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, data.length);
	for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
	out.set(data, 8);
	dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
	return out;
}
// 8-bit RGBA, no filtering — the pieces are small (128x128 per tile).
async function encodePngRgba(w, h, rgba) {
	const stride = w * 4;
	const raw = new Uint8Array(h * (stride + 1));
	for (let y = 0; y < h; y++) raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
	const idat = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
	const ihdr = new Uint8Array(13);
	const dv = new DataView(ihdr.buffer);
	dv.setUint32(0, w); dv.setUint32(4, h);
	ihdr[8] = 8; ihdr[9] = 6;
	const chunks = [Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", new Uint8Array(0))];
	const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
	let off = 0;
	for (const c of chunks) { out.set(c, off); off += c.length; }
	return out;
}

// True if the rectangle contains two or more map ids that an admin split apart.
async function mapartSplitConflict(env, world, partIds) {
	const perSplit = new Map();
	for (const chunk of chunkArray(partIds, MAX_QUERY_PARAMS_PER_CHUNK - 1)) {
		const placeholders = chunk.map(() => "?").join(",");
		const { results } = await env.DB.prepare(`SELECT splitId FROM mapartSplitParts WHERE world = ? AND mapId IN (${placeholders})`).bind(world, ...chunk).all();
		for (const r of results) {
			const n = (perSplit.get(r.splitId) || 0) + 1;
			if (n > 1) return true;
			perSplit.set(r.splitId, n);
		}
	}
	return false;
}

async function handleAdminSplitMapart(request, env) {
	const auth = await requireAdminAuth(request, env, "manageMapart");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const m = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(String(body.id || "")).first();
	if (!m) return json({ error: "Mapart not found" }, 404);
	const tileCount = m.width * m.height;
	if (tileCount < 2) return json({ error: "That piece is already a single map." }, 400);
	const { results: parts } = await env.DB.prepare("SELECT mapId FROM mapartParts WHERE mapartId = ? ORDER BY rowid").bind(m.id).all();
	if (parts.length !== tileCount) return json({ error: "This piece's stored map ids don't cover its grid, so it can't be split safely." }, 409);

	let allNames = [];
	try { allNames = JSON.parse(m.allNames || "[]"); } catch (e) { /* fall back to generic names */ }
	const leadIdx = parts.findIndex((p) => p.mapId === m.leadMapId);
	const names = new Array(tileCount).fill(null);
	if (leadIdx >= 0 && allNames.length === tileCount) {
		let next = 1;
		for (let i = 0; i < tileCount; i++) names[i] = i === leadIdx ? allNames[0] : allNames[next++];
	}
	const tiles = parts.map((p, i) => ({ index: i, mapId: p.mapId, x: i % m.width, y: Math.floor(i / m.width), name: names[i] }));
	if (body.dryRun) return json({ ok: true, title: m.title, width: m.width, height: m.height, claimed: !!m.claimedByAccountId, tiles });

	let owned = tiles.map((t) => t.index);
	if (Array.isArray(body.ownedIndexes) && body.ownedIndexes.length) {
		owned = [...new Set(body.ownedIndexes.map(Number))];
		if (owned.some((i) => !Number.isInteger(i) || i < 0 || i >= tileCount)) return json({ error: "ownedIndexes out of range" }, 400);
	}
	const ownedSet = new Set(owned);

	// Cut + encode every tile BEFORE touching the database, so a bad image can't leave a half-split piece.
	const obj = await env.SNAPSHOTS.get(`mapart/${m.id}.png`);
	if (!obj) return json({ error: "The piece's image is missing from storage." }, 409);
	const img = await decodePngRgba(new Uint8Array(await obj.arrayBuffer()));
	if (!img || img.w !== m.width * 128 || img.h !== m.height * 128) return json({ error: "The piece's image doesn't match its grid size." }, 409);
	const knownNames = await getMapartKnownNames(env);
	const now = new Date().toISOString();
	const kids = [];
	for (const t of tiles) {
		const rgba = new Uint8Array(128 * 128 * 4);
		for (let row = 0; row < 128; row++) {
			const src = ((t.y * 128 + row) * img.w + t.x * 128) * 4;
			rgba.set(img.rgba.subarray(src, src + 128 * 4), row * 128 * 4);
		}
		const png = await encodePngRgba(128, 128, rgba);
		const isOwned = ownedSet.has(t.index);
		let title, artist, rawName;
		if (t.name) {
			const f = deriveMapartFields([t.name], knownNames);
			artist = f.artist || (isOwned ? m.artist : null) || null;
			rawName = t.name;
			// A name that's only a shop credit ("/shop Someone") has no title of its
			// own — call it after the piece it came from instead of "Untitled mapart".
			title = f.title && f.title !== "Untitled mapart" ? f.title : `${m.title} (${artist || t.index + 1})`;
		} else {
			title = `${m.title} (${t.index + 1})`;
			artist = isOwned ? m.artist || null : null;
			rawName = title;
		}
		let phash = null;
		try { phash = await phashOfPng(png, PHASH_MAX_INLINE_PIXELS); } catch (e) { /* optional */ }
		kids.push({ t, id: crypto.randomUUID(), png, isOwned, title, artist, rawName, phash, imageHash: await sha256Hex16(png) });
	}
	for (const k of kids) k.slug = await assignMapartSlug(env, k.id, k.title);
	for (const k of kids) await env.SNAPSHOTS.put(`mapart/${k.id}.png`, k.png, { httpMetadata: { contentType: "image/png" } });

	const { results: oldSlugs } = await env.DB.prepare("SELECT slug FROM mapartSlugs WHERE mapartId = ?").bind(m.id).all();
	const redirectTo = (kids.find((k) => k.isOwned && k.t.index === leadIdx) || kids.find((k) => k.isOwned) || kids[0]).id;
	const splitId = crypto.randomUUID();
	const stmts = [
		env.DB.prepare("DELETE FROM mapartParts WHERE mapartId = ?").bind(m.id),
		env.DB.prepare("DELETE FROM mapartSlugs WHERE mapartId = ?").bind(m.id),
		env.DB.prepare("DELETE FROM maparts WHERE id = ?").bind(m.id),
	];
	for (const k of kids) {
		const claim = k.isOwned && m.claimedByAccountId;
		stmts.push(env.DB.prepare(
			`INSERT INTO maparts (id, slug, world, leadMapId, rawName, allNames, title, artist, whereToBuy, notForSale, price, commissioned, commissionedBy, category, width, height, imageHash, phash,
			   claimedByAccountId, claimedAt, autoClaimBlocked, claimedManually, ownerEdited, createdAt, updatedAt, lastSeen, keywords, mapType)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		).bind(k.id, k.slug, m.world, k.t.mapId, k.rawName, JSON.stringify([k.rawName]), k.title, k.artist,
			k.isOwned ? m.whereToBuy : null, k.isOwned ? m.notForSale : 0, k.isOwned ? m.price : null,
			k.isOwned ? m.commissioned : 0, k.isOwned ? m.commissionedBy : null, k.isOwned ? m.category : null, k.imageHash, k.phash,
			claim ? m.claimedByAccountId : null, claim ? m.claimedAt : null, claim ? m.autoClaimBlocked : 0,
			claim ? m.claimedManually : 0, claim ? m.ownerEdited : 0, now, now, now,
			k.isOwned ? m.keywords : null, k.isOwned ? m.mapType : null));
		stmts.push(env.DB.prepare("INSERT INTO mapartParts (world, mapId, mapartId) VALUES (?, ?, ?)").bind(m.world, k.t.mapId, k.id));
		stmts.push(env.DB.prepare("INSERT OR REPLACE INTO mapartSplitParts (world, mapId, splitId) VALUES (?, ?, ?)").bind(m.world, k.t.mapId, splitId));
	}
	for (const s of oldSlugs) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO mapartSlugs (slug, mapartId) VALUES (?, ?)").bind(s.slug, redirectTo));
	// Collections that held the merged piece keep pointing at something real.
	stmts.push(env.DB.prepare("UPDATE OR IGNORE collectionItems SET itemId = ? WHERE kind = 'mapart' AND itemId = ?").bind(redirectTo, m.id));
	stmts.push(env.DB.prepare("DELETE FROM collectionItems WHERE kind = 'mapart' AND itemId = ?").bind(m.id));
	for (const chunk of chunkArray(stmts, 90)) await env.DB.batch(chunk);
	try { await env.SNAPSHOTS.delete(`mapart/${m.id}.png`); } catch (e) { /* already gone */ }

	// Same auto-claim a normal scan gets: a verified account whose MC name is a tile's artist.
	for (const k of kids) {
		if (k.isOwned && m.claimedByAccountId) continue;
		if (!k.artist) continue;
		for (const name of splitMapartArtists(k.artist)) {
			const acct = await env.DB.prepare("SELECT id FROM admins WHERE mcVerified = 1 AND lower(ltrim(mcUsername, '.')) = lower(?)").bind(name).first();
			if (acct) { await env.DB.prepare("UPDATE maparts SET claimedByAccountId = ?, claimedAt = ? WHERE id = ?").bind(acct.id, now, k.id).run(); break; }
		}
	}

	// Any takedown request still waiting on the merged piece is settled by this.
	const who = auth.admin ? auth.admin.username : "master";
	const { results: waiting } = await env.DB.prepare("SELECT id, accountId, title FROM mapartTakedowns WHERE mapartId = ? AND status = 'pending'").bind(m.id).all();
	for (const t of waiting) {
		await env.DB.prepare("UPDATE mapartTakedowns SET status = 'split', resolvedAt = ?, resolvedBy = ? WHERE id = ?").bind(now, who, t.id).run();
		await notifyAccount(env, t.accountId, "mapartTakedown",
			`Your report about "${t.title}" was resolved — it was split into ${kids.length} separate pieces, so each map now has its own page.`, null);
	}
	return json({ ok: true, split: kids.length, resolvedRequests: waiting.length, pieces: kids.map((k) => ({ id: k.id, slug: k.slug, title: k.title, artist: k.artist, index: k.t.index, claimed: !!(k.isOwned && m.claimedByAccountId) })) });
}

// ---------------- hand-uploaded mapart (verified accounts) ----------------
const MAPART_UPLOAD_MAX_GRID = 10;
const MAPART_MAX_UPLOADS_PER_ACCOUNT = 100;

// POST /mapart/submit — body: {title, world, width, height, png (base64),
// artist?, category?, whereToBuy?, notForSale?}. The page crops/scales the
// picture to exactly width*128 x height*128 before sending. The piece goes
// live at once, claimed by the uploader; it has no in-game map ids, so scans
// never touch it (synthetic negative leadMapId, no mapartParts rows).
// Kill switch: flip to true to let accounts upload mapart by hand again (the
// upload form on /mapart/manage/ is hidden to match — see its upSection).
const MAPART_SUBMIT_ENABLED = false;

async function handleSubmitMapart(request, env) {
	if (!MAPART_SUBMIT_ENABLED) return json({ error: "Uploading mapart by hand is turned off for now." }, 503);
	const auth = await requireVerifiedAccount(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }

	const world = String(body.world || "");
	if (!MAPART_WORLDS.includes(world)) return json({ error: "world must be Firefly or Honeybee" }, 400);
	const width = body.width, height = body.height;
	if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
		|| width > MAPART_UPLOAD_MAX_GRID || height > MAPART_UPLOAD_MAX_GRID) {
		return json({ error: `Size must be 1-${MAPART_UPLOAD_MAX_GRID} maps in each direction` }, 400);
	}
	const title = String(body.title || "").trim();
	if (!title || title.length > 100) return json({ error: "title must be 1-100 characters" }, 400);
	const mc = String(auth.admin.mcUsername || "").replace(/^\./, "");
	const cleanedArtist = cleanMapartArtist(body.artist === undefined ? mc : body.artist);
	if (cleanedArtist.error) return json({ error: cleanedArtist.error }, 400);
	const artist = cleanedArtist.value || mc;
	const cleanedPrice = cleanMapartPrice(body.price);
	if (cleanedPrice.error) return json({ error: cleanedPrice.error }, 400);
	const cleanedCommission = cleanCommission(body.commissioned, body.commissionedBy);
	if (cleanedCommission.error) return json({ error: cleanedCommission.error }, 400);
	const whereToBuy = String(body.whereToBuy || "").trim();
	if (whereToBuy.length > 200) return json({ error: "whereToBuy must be at most 200 characters" }, 400);
	const category = body.category ? String(body.category) : null;
	if (category !== null && !MAPART_CATEGORIES.includes(category)) return json({ error: "Unknown category" }, 400);
	const cleanedKeywords = cleanMapartKeywords(body.keywords);
	if (cleanedKeywords.error) return json({ error: cleanedKeywords.error }, 400);
	const cleanedType = cleanMapartType(body.mapType);
	if (cleanedType.error) return json({ error: cleanedType.error }, 400);

	let pngBytes;
	try { pngBytes = Uint8Array.from(atob(String(body.png || "")), (c) => c.charCodeAt(0)); } catch (e) {
		return json({ error: "png isn't valid base64" }, 400);
	}
	if (pngBytes.length > MAPART_MAX_PNG_BYTES) return json({ error: "That image is too large (over 4 MB) — try a smaller size." }, 400);
	const size = readPngSize(pngBytes);
	if (!size || size.width !== width * 128 || size.height !== height * 128) {
		return json({ error: "The image must be a PNG exactly " + width * 128 + "x" + height * 128 + " pixels." }, 400);
	}

	const mine = await env.DB.prepare("SELECT COUNT(*) AS c FROM maparts WHERE uploadedByAccountId = ?").bind(auth.admin.id).first();
	if (mine.c >= MAPART_MAX_UPLOADS_PER_ACCOUNT) {
		return json({ error: `You've reached the limit of ${MAPART_MAX_UPLOADS_PER_ACCOUNT} uploaded mapart — delete one first.` }, 400);
	}
	const imageHash = await sha256Hex16(pngBytes);
	if (await env.DB.prepare("SELECT 1 AS x FROM mapartBlockedImages WHERE imageHash = ?").bind(imageHash).first()) {
		return json({ error: "That picture was removed from SCTP at its owner's request and can't be uploaded again." }, 403);
	}
	const dup = await env.DB.prepare("SELECT title, slug FROM maparts WHERE imageHash = ? LIMIT 1").bind(imageHash).first();
	if (dup) return json({ error: `That exact picture is already in the gallery as "${dup.title}".`, slug: dup.slug }, 409);
	// Near-duplicates (a re-export, a screenshot of the same art, ...) count too.
	const uploadHash = await phashOfPng(pngBytes, 0);
	if (uploadHash && !body.allowSimilar) {
		const [near] = await findSimilarMapart(env, uploadHash, 10, 1);
		if (near) return json({ error: `That looks almost identical to "${near.title}" that's already in the gallery.`, slug: near.slug, similar: true }, 409);
	}

	const id = crypto.randomUUID();
	let leadMapId = null;
	for (let i = 0; i < 8 && leadMapId === null; i++) {
		const cand = -(1 + Math.floor(Math.random() * 2000000000));
		const taken = await env.DB.prepare("SELECT 1 AS x FROM maparts WHERE world = ? AND leadMapId = ?").bind(world, cand).first();
		if (!taken) leadMapId = cand;
	}
	if (leadMapId === null) return json({ error: "Couldn't allocate an id — please try again." }, 502);

	const slug = await assignMapartSlug(env, id, title);
	const now = new Date().toISOString();
	await env.DB.prepare(
		`INSERT INTO maparts (id, slug, world, leadMapId, rawName, allNames, title, artist, whereToBuy, notForSale, price, commissioned, commissionedBy, phash, category, width, height, imageHash,
			claimedByAccountId, claimedAt, autoClaimBlocked, locked, claimedManually, ownerEdited, uploadedByAccountId, createdAt, updatedAt, lastSeen, keywords, mapType)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 1, 1, ?, ?, ?, ?, ?, ?)`
	).bind(id, slug, world, leadMapId, title, JSON.stringify([title]), title, artist, whereToBuy || null, body.notForSale ? 1 : 0, cleanedPrice.value, cleanedCommission.commissioned, cleanedCommission.commissionedBy, uploadHash || null, category, width, height, imageHash,
		auth.admin.id, now, auth.admin.id, now, now, now, cleanedKeywords.value, cleanedType.value).run();
	const originalArtist = String(body.originalArtist || "").trim().replace(/\s+/g, " ").slice(0, 60);
	if (originalArtist) await env.DB.prepare("UPDATE maparts SET originalArtist = ? WHERE id = ?").bind(originalArtist, id).run();
	try {
		await env.SNAPSHOTS.put(`mapart/${id}.png`, pngBytes, { httpMetadata: { contentType: "image/png" } });
	} catch (e) {
		await deleteMapartRow(env, id);
		return json({ error: "Couldn't store the image — please try again." }, 502);
	}
	const fresh = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(id).first();
	return json({ ok: true, mapart: mapartForOwner(fresh) });
}

// Uploaders can delete what they uploaded (mistakes happen); scanned pieces
// can only be abandoned, and any piece can still be removed by a head admin.
async function handleDeleteOwnMapart(request, env) {
	const auth = await requireVerifiedAccount(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const m = await env.DB.prepare("SELECT id FROM maparts WHERE id = ? AND uploadedByAccountId = ?").bind(String(body.id || ""), auth.admin.id).first();
	if (!m) return json({ error: "You can only delete mapart you uploaded yourself." }, 404);
	await deleteMapartRow(env, m.id);
	return json({ ok: true });
}

// One pseudo-listing per catalogued mapart, for the website's listings
// table. currency "display" = no real price (the site already sorts those
// last and keeps them out of averages); mapartGallery tells the site to show
// the "not a live listing" info icon and hide Report/Remove.
async function getMapartGalleryRows(env) {
	const { results } = await env.DB.prepare("SELECT * FROM maparts").all();
	return results.map((m) => {
		const artists = splitMapartArtists(m.artist);
		const buy = resolveMapartWhereToBuy(m);
		return {
			id: m.id, itemName: m.title, baseItem: "minecraft:filled_map",
			bulk: false, bundled: false, mixedContents: false,
			price: 0, priceLabel: m.price || "Gallery", stackSize: 1, amount: 1, stacksInStock: 1, currency: "display",
			seller: artists[0] || "Unknown artist", world: m.world,
			position: m.notForSale ? "Not for sale" : (buy || "Mapart gallery"),
			lastSeen: m.lastSeen, availableSince: m.createdAt,
			mapartGallery: true, mapartArtist: m.artist || null,
			mapart: { id: m.id, slug: m.slug, title: m.title, width: m.width, height: m.height, imageHash: m.imageHash },
		};
	});
}

// ---------------- collections ----------------
// An account ticks off the rare items and mapart it owns, per world. Public by
// default (anyone can open /collection/<username>); admins.collectionPrivate hides it.
//   GET  /collection/mine              (any account) -> {private, items:[{kind, itemId, world}], wishes:[same]}
//   POST /collection/set               (any account) body: {kind: "rare"|"mapart", world, ids: [...], owned: bool, list?: "wish"}
//                                      list "wish" = the wishlist (starred items); marking items owned also unstars them
//   POST /collection/privacy           (any account) body: {private: bool}
//   GET  /collection/public?username=  (public) -> {username, private, items?, wishes?} (both left out when private)
const COLLECTION_KINDS = new Set(["rare", "mapart"]);
const COLLECTION_MAX_ITEMS = 10000;
const COLLECTION_MAX_IDS_PER_CALL = 2000;

async function handleGetMyCollection(request, env) {
	const base = await requireAnyAdmin(request, env);
	if (!base.ok) return base.response;
	const { results } = await env.DB.prepare("SELECT kind, itemId, world, addedAt FROM collectionItems WHERE accountId = ?").bind(base.admin.id).all();
	const { results: wishes } = await env.DB.prepare("SELECT kind, itemId, world, addedAt FROM wishlistItems WHERE accountId = ?").bind(base.admin.id).all();
	return json({ username: base.admin.username, private: !!base.admin.collectionPrivate, items: results, wishes });
}

async function handleSetCollectionItems(request, env) {
	const base = await requireAnyAdmin(request, env);
	if (!base.ok) return base.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const kind = String(body.kind || "");
	if (!COLLECTION_KINDS.has(kind)) return json({ error: "kind must be rare or mapart" }, 400);
	const world = String(body.world || "");
	if (!MAPART_WORLDS.includes(world)) return json({ error: "world must be Firefly or Honeybee" }, 400);
	if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > COLLECTION_MAX_IDS_PER_CALL) {
		return json({ error: `ids must be a list of 1-${COLLECTION_MAX_IDS_PER_CALL} items` }, 400);
	}
	let ids = [...new Set(body.ids.map((x) => String(x || "")))];
	const idOk = kind === "rare" ? (x) => /^rare-[A-Za-z0-9_.-]{1,120}$/.test(x) : (x) => /^[0-9a-f-]{36}$/.test(x);
	if (!ids.every(idOk)) return json({ error: "Invalid item id" }, 400);
	const accountId = base.admin.id;
	// list: "owned" (the collection, default) or "wish" (the wishlist — same ids, same rules)
	const wish = body.list === "wish";
	const table = wish ? "wishlistItems" : "collectionItems";

	if (!body.owned) {
		const stmts = [];
		for (const chunk of chunkArray(ids, 80)) {
			stmts.push(env.DB.prepare(
				`DELETE FROM ${table} WHERE accountId = ? AND kind = ? AND world = ? AND itemId IN (${chunk.map(() => "?").join(",")})`
			).bind(accountId, kind, world, ...chunk));
		}
		for (const c of chunkArray(stmts, 90)) await env.DB.batch(c);
		return json({ ok: true });
	}

	if (kind === "mapart") {
		// Only real pieces in the requested world count.
		const known = new Set();
		for (const chunk of chunkArray(ids, 80)) {
			const { results } = await env.DB.prepare(
				`SELECT id FROM maparts WHERE world = ? AND id IN (${chunk.map(() => "?").join(",")})`
			).bind(world, ...chunk).all();
			for (const r of results) known.add(r.id);
		}
		ids = ids.filter((x) => known.has(x));
		if (!ids.length) return json({ error: "None of those mapart exist in " + world }, 404);
	}
	const have = await env.DB.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE accountId = ?`).bind(accountId).first();
	if (have.c + ids.length > COLLECTION_MAX_ITEMS) return json({ error: wish ? "Your wishlist is full." : "Your collection is full." }, 400);
	const now = new Date().toISOString();
	const stmts = ids.map((id) => env.DB.prepare(
		`INSERT OR IGNORE INTO ${table} (accountId, kind, itemId, world, addedAt) VALUES (?, ?, ?, ?, ?)`
	).bind(accountId, kind, id, world, now));
	// owning something takes it off your wishlist
	if (!wish) {
		for (const chunk of chunkArray(ids, 80)) {
			stmts.push(env.DB.prepare(
				`DELETE FROM wishlistItems WHERE accountId = ? AND kind = ? AND world = ? AND itemId IN (${chunk.map(() => "?").join(",")})`
			).bind(accountId, kind, world, ...chunk));
		}
	}
	for (const c of chunkArray(stmts, 90)) await env.DB.batch(c);
	return json({ ok: true });
}

async function handleSetCollectionPrivacy(request, env) {
	const base = await requireAnyAdmin(request, env);
	if (!base.ok) return base.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	await env.DB.prepare("UPDATE admins SET collectionPrivate = ? WHERE id = ?").bind(body.private ? 1 : 0, base.admin.id).run();
	return json({ ok: true, private: !!body.private });
}

async function handleGetPublicCollection(request, env) {
	const username = String(new URL(request.url).searchParams.get("username") || "").trim().toLowerCase();
	if (!username) return json({ error: "username is required" }, 400);
	const acct = await env.DB.prepare("SELECT id, username, mcUsername, collectionPrivate FROM admins WHERE lower(username) = ?").bind(username).first();
	if (!acct) return json({ error: "No account with that name" }, 404);
	if (acct.collectionPrivate) return json({ username: acct.username, private: true });
	const { results } = await env.DB.prepare("SELECT kind, itemId, world, addedAt FROM collectionItems WHERE accountId = ?").bind(acct.id).all();
	const { results: wishes } = await env.DB.prepare("SELECT kind, itemId, world, addedAt FROM wishlistItems WHERE accountId = ?").bind(acct.id).all();
	return json({ username: acct.username, mcUsername: acct.mcUsername || null, private: false, items: results, wishes });
}

// ---------------- shop hints (restock / reprice / undercut) ----------------
// Extra section of GET /stats/mine. Uses only the caller's own listings, the
// current listings of the *same items* from other sellers, and the daily
// per-item stats already tracked — nothing is written.
function hintKeyFor(r) {
	return String(r.baseItem || "").toLowerCase() + "|" + String(r.itemName || "").toLowerCase() + "|" + r.world;
}

async function computeShopHints(env, sellerKey, statRows, latestDate, trackingDays) {
	const hints = { restock: [], reprice: [], undercut: [] };

	// ---- market comparison: reprice + undercut
	const { results: mine } = await env.DB.prepare(
		"SELECT baseItem, itemName, price, currency, stackSize, world, position FROM listings WHERE lower(seller) = ?"
	).bind(sellerKey).all();
	const ownBest = new Map(); // key -> { r, each }
	for (const r of mine) {
		if (String(r.currency || "").toLowerCase() === "display") continue;
		const each = priceInDiamonds(r) / (r.stackSize || 1);
		const k = hintKeyFor(r);
		const cur = ownBest.get(k);
		if (!cur || each < cur.each) ownBest.set(k, { r, each });
	}
	if (ownBest.size) {
		const bases = [...new Set([...ownBest.values()].map((o) => String(o.r.baseItem).toLowerCase()))];
		const others = new Map(); // key -> [{each, seller}]
		for (const chunk of chunkArray(bases, 80)) {
			const { results } = await env.DB.prepare(
				`SELECT baseItem, itemName, price, currency, stackSize, seller, world FROM listings WHERE lower(baseItem) IN (${chunk.map(() => "?").join(",")}) AND lower(seller) != ? AND ${STATS_SELLER_SQL}`
			).bind(...chunk, sellerKey).all();
			for (const r of results) {
				if (String(r.currency || "").toLowerCase() === "display") continue;
				const k = hintKeyFor(r);
				if (!ownBest.has(k)) continue;
				if (!others.has(k)) others.set(k, []);
				others.get(k).push({ each: priceInDiamonds(r) / (r.stackSize || 1), seller: r.seller });
			}
		}
		for (const [k, own] of ownBest) {
			const list = others.get(k);
			if (!list || !list.length) continue;
			const sorted = list.map((o) => o.each).sort((a, b) => a - b);
			const median = sorted[Math.floor(sorted.length / 2)];
			const cheapest = list.reduce((a, b) => (b.each < a.each ? b : a));
			const base = { itemName: own.r.itemName, world: own.r.world, yourPrice: own.each, marketMedian: median, others: list.length };
			if (cheapest.each < own.each * 0.98) {
				hints.undercut.push({ ...base, cheapestPrice: cheapest.each, cheapestSeller: cheapest.seller, pctCheaper: Math.round((1 - cheapest.each / own.each) * 100) });
			}
			if (list.length >= 2 && median > 0) {
				const ratio = own.each / median;
				if (ratio > 1.3) hints.reprice.push({ ...base, direction: "high", pct: Math.round((ratio - 1) * 100) });
				else if (ratio < 0.7) hints.reprice.push({ ...base, direction: "low", pct: Math.round((1 - ratio) * 100) });
			}
		}
		hints.undercut.sort((a, b) => b.pctCheaper - a.pctCheaper);
		hints.reprice.sort((a, b) => b.pct - a.pct);
	}

	// ---- restock: things that sell but are (nearly) gone
	// confirmed sales only exist since SALES_TRACKING_SINCE, so the window can be shorter than 14 days for now
	const cutoff14 = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
	const cutoff = cutoff14 > SALES_TRACKING_SINCE ? cutoff14 : SALES_TRACKING_SINCE;
	const windowDays = Math.max(1, Math.min(14, trackingDays, Math.round((Date.now() - Date.parse(cutoff)) / 864e5) + 1));
	const byItem = new Map();
	for (const r of statRows) {
		const k = r.itemKey + "|" + r.world;
		let e = byItem.get(k);
		if (!e) { e = { itemName: r.itemName, world: r.world, sold14: 0, latestStock: null }; byItem.set(k, e); }
		if (r.date >= cutoff) e.sold14 += r.sold;
		if (r.date === latestDate) e.latestStock = r.totalStock;
	}
	for (const e of byItem.values()) {
		if (e.sold14 <= 0) continue;
		const perDay = e.sold14 / windowDays;
		if (e.latestStock === null || e.latestStock === 0) {
			hints.restock.push({ itemName: e.itemName, world: e.world, sold14: e.sold14, stock: 0, daysLeft: 0 });
		} else {
			const daysLeft = e.latestStock / perDay;
			if (daysLeft < 4) hints.restock.push({ itemName: e.itemName, world: e.world, sold14: e.sold14, stock: e.latestStock, daysLeft: Math.round(daysLeft * 10) / 10 });
		}
	}
	hints.restock.sort((a, b) => a.daysLeft - b.daysLeft || b.sold14 - a.sold14);
	for (const k of Object.keys(hints)) hints[k] = hints[k].slice(0, 25);
	return hints;
}

// ---------------- commission info + public profiles ----------------
// Saved from the mapart management page; shown on the artist's profile.
//   POST /account/commission  (verified account) body: {open, info?, discord?}
async function handleSetCommissionInfo(request, env) {
	const auth = await requireVerifiedAccount(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const info = String(body.info || "").trim();
	const discord = String(body.discord || "").trim();
	if (info.length > 1000) return json({ error: "Commission details must be at most 1000 characters" }, 400);
	if (discord.length > 60) return json({ error: "Discord must be at most 60 characters" }, 400);
	await env.DB.prepare("UPDATE admins SET commissionOpen = ?, commissionInfo = ?, commissionDiscord = ? WHERE id = ?")
		.bind(body.open ? 1 : 0, info || null, discord || null, auth.admin.id).run();
	return json({ ok: true });
}

// GET /profile?username=  (public) — one page's worth of everything about a
// player: their mapart (as artist, commissioner or owner), commission info,
// public collection summary and marketplace history. The shop listings
// themselves come from the regular /listings feed on the client.
async function handleGetProfile(request, env, ctx) {
	return cachedGet(request, ctx, 120, async () => {
		const raw = String(new URL(request.url).searchParams.get("username") || "").trim();
		const name = raw.replace(/^\./, "");
		if (!name) return { error: "username is required" };
		const low = name.toLowerCase();
		const acct = await env.DB.prepare(
			"SELECT id, username, mcUsername, mcVerified, collectionPrivate, commissionOpen, commissionInfo, commissionDiscord FROM admins WHERE lower(username) = ? OR lower(replace(mcUsername, '.', '')) = ? ORDER BY (mcVerified = 1 AND lower(replace(mcUsername, '.', '')) = ?) DESC, (lower(username) = ?) DESC LIMIT 1"
		).bind(low, low, low, low).first(); // a player's verified account wins over another account that merely has their name as its username

		const artistName = acct && acct.mcUsername ? String(acct.mcUsername).replace(/^\./, "").toLowerCase() : low;
		const { results: mapartRows } = await env.DB.prepare(
			`SELECT m.*, a.mcVerified AS claimantVerified, ${MAPART_LIKES_SQL} FROM maparts m LEFT JOIN admins a ON a.id = m.claimedByAccountId
			 WHERE instr(' & ' || lower(m.artist) || ' & ', ' & ' || ? || ' & ') > 0 OR lower(m.commissionedBy) = ? OR (? != '' AND m.claimedByAccountId = ?)
			 ORDER BY m.title COLLATE NOCASE`
		).bind(artistName, artistName, acct ? acct.id : "", acct ? acct.id : "").all();
		const mapart = mapartRows.map((m) => ({
			...mapartPublic(m),
			role: m.commissionedBy && m.commissionedBy.toLowerCase() === artistName ? "commissioner" : "artist",
		}));

		const out = { username: acct ? acct.username : name, hasAccount: !!acct, verified: !!(acct && acct.mcVerified), mapart };
		if (acct) {
			out.commission = { open: !!acct.commissionOpen, info: acct.commissionInfo || "", discord: acct.commissionDiscord || "" };
			out.collection = { public: !acct.collectionPrivate };
			if (!acct.collectionPrivate) {
				const { results } = await env.DB.prepare("SELECT kind, world, COUNT(*) AS n FROM collectionItems WHERE accountId = ? GROUP BY kind, world").bind(acct.id).all();
				out.collection.counts = results;
			}
			const { results: mk } = await env.DB.prepare(
				`SELECT type, itemName, world, quantity, askingPrice, askingCurrency, budget, budgetCurrency, status, createdAt
				 FROM marketplaceListings WHERE accountId = ? AND status IN ('active', 'fulfilled') ORDER BY createdAt DESC LIMIT 30`
			).bind(acct.id).all();
			out.marketplace = mk;

			// General seller rating — every thumbs up/down cast across every job
			// this person has ever posted (hiring or forHire alike), summed.
			const jobRatingRow = await env.DB.prepare(
				`SELECT SUM(CASE WHEN r.vote = 1 THEN 1 ELSE 0 END) AS up, SUM(CASE WHEN r.vote = -1 THEN 1 ELSE 0 END) AS down
				 FROM marketplaceJobReviews r JOIN marketplaceJobs j ON j.id = r.jobId WHERE j.accountId = ?`
			).bind(acct.id).first();
			const jobUp = (jobRatingRow && jobRatingRow.up) || 0, jobDown = (jobRatingRow && jobRatingRow.down) || 0;
			if (jobUp + jobDown > 0) out.jobRating = { up: jobUp, down: jobDown };
		}
		return out;
	});
}

// ---------------- mapart of the day ----------------
// One random piece per UTC day, picked lazily by the first visitor. Head
// admins / mapart managers can re-roll it from the admin panel. Only ever
// picked from VERIFIED pieces (see mapartPublic's `verified` — claimed by a
// real, engaged owner, not just an anonymous/unclaimed scan) — reuses that
// exact function rather than re-deriving the same condition in SQL, so this
// can never quietly drift out of sync with what "verified" means everywhere
// else on the site.
//   GET  /mapart/of-the-day                (public)
//   POST /admin/mapart/otd/reroll          ("manageMapart") body: {id?, date?} -> picks a different random verified piece (or the given one, even if unverified — an explicit admin override)
//                                          with date (YYYY-MM-DD, a later day): schedules that piece for that day instead
// Stored as { date, id, manual?, scheduled?: { "YYYY-MM-DD": id } }. A piece set by hand (manual) stays all day.
const MOTD_KEY = "mapartOfTheDay";

async function pickRandomMapart(env, excludeId) {
	const { results } = await env.DB.prepare(
		`SELECT m.*, a.mcVerified AS claimantVerified, ${MAPART_LIKES_SQL} FROM maparts m LEFT JOIN admins a ON a.id = m.claimedByAccountId WHERE m.id != ?`
	).bind(excludeId || "").all();
	const verified = results.filter((m) => mapartPublic(m).verified);
	if (!verified.length) return null;
	return verified[Math.floor(Math.random() * verified.length)].id;
}

async function getOrPickMapartOfTheDay(env) {
	const today = new Date().toISOString().slice(0, 10);
	const row = await env.DB.prepare("SELECT value FROM siteSettings WHERE key = ?").bind(MOTD_KEY).first();
	let cur = null;
	try { cur = row ? JSON.parse(row.value) : null; } catch (e) { cur = null; }
	if (cur && cur.date === today) {
		const existing = await env.DB.prepare(
			`SELECT m.*, a.mcVerified AS claimantVerified, ${MAPART_LIKES_SQL} FROM maparts m LEFT JOIN admins a ON a.id = m.claimedByAccountId WHERE m.id = ?`
		).bind(cur.id).first();
		// Re-checked (not just "does it still exist") so a piece picked before
		// this restriction existed, or one that's lost its verified status since,
		// gets swapped out for a verified one rather than staying up all day.
		// A piece an admin set by hand stays, verified or not.
		if (existing && (cur.manual || mapartPublic(existing).verified)) return cur;
	}
	// scheduled ahead for today by an admin? (days that have passed are dropped)
	const scheduled = Object.fromEntries(Object.entries((cur && cur.scheduled) || {}).filter(([d]) => d >= today));
	const planned = scheduled[today] && (await env.DB.prepare("SELECT 1 AS x FROM maparts WHERE id = ?").bind(scheduled[today]).first()) ? scheduled[today] : null;
	delete scheduled[today];
	const id = planned || (await pickRandomMapart(env, cur ? cur.id : ""));
	if (!id) return null;
	cur = { date: today, id, ...(planned ? { manual: true } : {}), ...(Object.keys(scheduled).length ? { scheduled } : {}) };
	await env.DB.prepare("INSERT OR REPLACE INTO siteSettings (key, value) VALUES (?, ?)").bind(MOTD_KEY, JSON.stringify(cur)).run();
	return cur;
}

async function loadMotdPayload(env, cur) {
	const m = await env.DB.prepare(
		`SELECT m.*, a.mcVerified AS claimantVerified, ${MAPART_LIKES_SQL} FROM maparts m LEFT JOIN admins a ON a.id = m.claimedByAccountId WHERE m.id = ?`
	).bind(cur.id).first();
	return m ? { date: cur.date, mapart: mapartPublic(m) } : { error: "none" };
}

async function handleGetMapartOfTheDay(request, env, ctx) {
	return cachedGet(request, ctx, 300, async () => {
		const cur = await getOrPickMapartOfTheDay(env);
		return cur ? loadMotdPayload(env, cur) : { error: "none" };
	});
}

async function handleAdminRerollMapartOfTheDay(request, env) {
	const auth = await requireAdminAuth(request, env, "manageMapart");
	if (!auth.ok) return auth.response;
	let body = {};
	try { body = await request.json(); } catch (e) { /* no body is fine */ }
	const today = new Date().toISOString().slice(0, 10);
	const row = await env.DB.prepare("SELECT value FROM siteSettings WHERE key = ?").bind(MOTD_KEY).first();
	let prev = null;
	try { prev = row ? JSON.parse(row.value) : null; } catch (e) { /* ignore */ }
	const scheduled = Object.fromEntries(Object.entries((prev && prev.scheduled) || {}).filter(([d]) => d > today));
	// a later day: just schedule it (today's pick stays as it is)
	if (body.date && /^\d{4}-\d{2}-\d{2}$/.test(String(body.date)) && String(body.date) > today) {
		if (!body.id || !(await env.DB.prepare("SELECT 1 AS x FROM maparts WHERE id = ?").bind(String(body.id)).first())) return json({ error: "Mapart not found" }, 404);
		scheduled[String(body.date)] = String(body.id);
		const kept = prev && prev.date === today ? { ...prev, scheduled } : { date: "", id: "", scheduled };
		await env.DB.prepare("INSERT OR REPLACE INTO siteSettings (key, value) VALUES (?, ?)").bind(MOTD_KEY, JSON.stringify(kept)).run();
		return json({ ok: true, scheduled });
	}
	let id = null;
	if (body.id) {
		if (!(await env.DB.prepare("SELECT 1 AS x FROM maparts WHERE id = ?").bind(String(body.id)).first())) return json({ error: "Mapart not found" }, 404);
		id = String(body.id);
	} else {
		id = await pickRandomMapart(env, prev ? prev.id : "");
	}
	if (!id) return json({ error: "No mapart to pick from" }, 404);
	const cur = { date: today, id, ...(body.id ? { manual: true } : {}), ...(Object.keys(scheduled).length ? { scheduled } : {}) };
	await env.DB.prepare("INSERT OR REPLACE INTO siteSettings (key, value) VALUES (?, ?)").bind(MOTD_KEY, JSON.stringify(cur)).run();
	// The public endpoint is edge-cached; the site refetches within minutes.
	return json({ ok: true, ...(await loadMotdPayload(env, cur)) });
}

// ---------------- reverse image search ----------------
// Every piece gets a 256-bit difference hash of its picture (16 rows x 16
// left-vs-right brightness comparisons over a 17x16 grid of averaged cells).
// The browser computes the same hash for an uploaded picture
// (mapart-search.js); the Hamming distance between two hashes says how
// alike the pictures look, independent of size and small colour shifts.
const PHASH_COLS = 17, PHASH_ROWS = 16;
const PHASH_MAX_INLINE_PIXELS = 300000; // bigger pieces are indexed by the admin backfill, not inline

async function inflateZlib(bytes) {
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

// 8-bit, non-interlaced PNG -> {w, h, gray: Uint8Array(w*h)}; null for anything else.
async function decodePngGray(bytes) {
	if (bytes.length < 33 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let off = 8, w = 0, h = 0, depth = 0, ctype = -1, interlace = 0, plte = null;
	const idat = [];
	while (off + 12 <= bytes.length) {
		const len = dv.getUint32(off);
		const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
		const data = bytes.subarray(off + 8, off + 8 + len);
		off += 12 + len;
		if (type === "IHDR") { w = dv.getUint32(off - 12 - len + 8); h = dv.getUint32(off - 12 - len + 12); depth = data[8]; ctype = data[9]; interlace = data[12]; }
		else if (type === "PLTE") plte = data;
		else if (type === "IDAT") idat.push(data);
		else if (type === "IEND") break;
	}
	const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
	if (!w || !h || depth !== 8 || interlace !== 0 || !channels || !idat.length) return null;
	let total = 0;
	for (const c of idat) total += c.length;
	const joined = new Uint8Array(total);
	let p = 0;
	for (const c of idat) { joined.set(c, p); p += c.length; }
	const raw = await inflateZlib(joined);
	const stride = w * channels;
	if (raw.length < h * (stride + 1)) return null;
	const px = new Uint8Array(h * stride);
	for (let y = 0; y < h; y++) {
		const ft = raw[y * (stride + 1)];
		const src = y * (stride + 1) + 1, dst = y * stride, up = dst - stride;
		for (let i = 0; i < stride; i++) {
			const x = raw[src + i];
			const a = i >= channels ? px[dst + i - channels] : 0;
			const b = y > 0 ? px[up + i] : 0;
			const c = i >= channels && y > 0 ? px[up + i - channels] : 0;
			let v;
			if (ft === 0) v = x;
			else if (ft === 1) v = x + a;
			else if (ft === 2) v = x + b;
			else if (ft === 3) v = x + ((a + b) >> 1);
			else {
				const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
				v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
			}
			px[dst + i] = v & 255;
		}
	}
	const gray = new Uint8Array(w * h);
	for (let i = 0, n = w * h; i < n; i++) {
		const o = i * channels;
		let g;
		if (ctype === 0) g = px[o];
		else if (ctype === 2) g = 0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2];
		else if (ctype === 3) { const pi = px[o] * 3; g = plte ? 0.299 * plte[pi] + 0.587 * plte[pi + 1] + 0.114 * plte[pi + 2] : px[o]; }
		else if (ctype === 4) g = px[o] * px[o + 1] / 255;
		else g = (0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2]) * px[o + 3] / 255;
		gray[i] = g;
	}
	return { w, h, gray };
}

// Same maths as mapart-search.js: average brightness into a 17x16 grid, then
// one bit per left/right neighbour pair.
// 8-bit non-interlaced PNG -> {w, h, rgba: Uint8Array(w*h*4)}; null for anything else.
async function decodePngRgba(bytes) {
	if (bytes.length < 33 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let off = 8, w = 0, h = 0, depth = 0, ctype = -1, interlace = 0, plte = null, trns = null;
	const idat = [];
	while (off + 12 <= bytes.length) {
		const len = dv.getUint32(off);
		const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
		const data = bytes.subarray(off + 8, off + 8 + len);
		off += 12 + len;
		if (type === "IHDR") { w = dv.getUint32(off - 12 - len + 8); h = dv.getUint32(off - 12 - len + 12); depth = data[8]; ctype = data[9]; interlace = data[12]; }
		else if (type === "PLTE") plte = data;
		else if (type === "tRNS") trns = data;
		else if (type === "IDAT") idat.push(data);
		else if (type === "IEND") break;
	}
	const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
	if (!w || !h || depth !== 8 || interlace !== 0 || !channels || !idat.length) return null;
	let total = 0;
	for (const c of idat) total += c.length;
	const joined = new Uint8Array(total);
	let p = 0;
	for (const c of idat) { joined.set(c, p); p += c.length; }
	const raw = await inflateZlib(joined);
	const stride = w * channels;
	if (raw.length < h * (stride + 1)) return null;
	const px = new Uint8Array(h * stride);
	for (let y = 0; y < h; y++) {
		const ft = raw[y * (stride + 1)];
		const src = y * (stride + 1) + 1, dst = y * stride, up = dst - stride;
		for (let i = 0; i < stride; i++) {
			const x = raw[src + i];
			const a = i >= channels ? px[dst + i - channels] : 0;
			const b = y > 0 ? px[up + i] : 0;
			const c = i >= channels && y > 0 ? px[up + i - channels] : 0;
			let v;
			if (ft === 0) v = x;
			else if (ft === 1) v = x + a;
			else if (ft === 2) v = x + b;
			else if (ft === 3) v = x + ((a + b) >> 1);
			else {
				const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
				v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
			}
			px[dst + i] = v & 255;
		}
	}
	const rgba = new Uint8Array(w * h * 4);
	for (let i = 0, n = w * h; i < n; i++) {
		const o = i * channels, q = i * 4;
		if (ctype === 0) { rgba[q] = rgba[q + 1] = rgba[q + 2] = px[o]; rgba[q + 3] = 255; }
		else if (ctype === 2) { rgba[q] = px[o]; rgba[q + 1] = px[o + 1]; rgba[q + 2] = px[o + 2]; rgba[q + 3] = 255; }
		else if (ctype === 3) { const pi = px[o] * 3; rgba[q] = plte ? plte[pi] : 0; rgba[q + 1] = plte ? plte[pi + 1] : 0; rgba[q + 2] = plte ? plte[pi + 2] : 0; rgba[q + 3] = trns && px[o] < trns.length ? trns[px[o]] : 255; }
		else if (ctype === 4) { rgba[q] = rgba[q + 1] = rgba[q + 2] = px[o]; rgba[q + 3] = px[o + 1]; }
		else { rgba[q] = px[o]; rgba[q + 1] = px[o + 1]; rgba[q + 2] = px[o + 2]; rgba[q + 3] = px[o + 3]; }
	}
	return { w, h, rgba };
}

// Average an image down to an n x n grid of "#rrggbb" (alpha-weighted; "" where mostly transparent).
function pixelGridFromRgba(img, n) {
	const cells = [];
	for (let cy = 0; cy < n; cy++) {
		for (let cx = 0; cx < n; cx++) {
			const x0 = Math.floor((cx * img.w) / n), x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * img.w) / n));
			const y0 = Math.floor((cy * img.h) / n), y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * img.h) / n));
			let r = 0, g = 0, b = 0, a = 0, count = 0;
			for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
				const i = (y * img.w + x) * 4, al = img.rgba[i + 3];
				r += img.rgba[i] * al; g += img.rgba[i + 1] * al; b += img.rgba[i + 2] * al; a += al; count++;
			}
			if (!a || a / (count * 255) < 0.2) { cells.push(""); continue; }
			const h2 = (v) => Math.round(v / a).toString(16).padStart(2, "0");
			cells.push("#" + h2(r) + h2(g) + h2(b));
		}
	}
	return cells;
}

const raredleTextureCache = new Map();
async function raredleTexture(item) {
	if (raredleTextureCache.has(item.id)) return raredleTextureCache.get(item.id);
	let img = null;
	try {
		const res = await fetch("https://sctp.nl" + item.texture, { cf: { cacheTtl: 86400, cacheEverything: true } });
		if (res.ok) img = await decodePngRgba(new Uint8Array(await res.arrayBuffer()));
	} catch (e) { img = null; }
	if (img) { if (raredleTextureCache.size > 400) raredleTextureCache.clear(); raredleTextureCache.set(item.id, img); }
	return img;
}

// The pixel hint for a game that has used `guessCount` guesses (null while still locked).
async function raredlePixelHint(answer, guessCount) {
	const step = RAREDLE_PIXEL_STEPS.find(([g]) => guessCount >= g);
	if (!step) return null;
	const img = await raredleTexture(answer);
	if (!img) return { size: step[1], cells: null };
	return { size: step[1], cells: pixelGridFromRgba(img, step[1]) };
}

function dHashFromGray(gray, w, h) {
	const sum = new Float64Array(PHASH_COLS * PHASH_ROWS), cnt = new Uint32Array(PHASH_COLS * PHASH_ROWS);
	for (let y = 0; y < h; y++) {
		const cy = Math.min(PHASH_ROWS - 1, Math.floor(y * PHASH_ROWS / h));
		for (let x = 0; x < w; x++) {
			const cx = Math.min(PHASH_COLS - 1, Math.floor(x * PHASH_COLS / w));
			const k = cy * PHASH_COLS + cx;
			sum[k] += gray[y * w + x]; cnt[k]++;
		}
	}
	let hex = "", nib = 0, nbits = 0;
	for (let cy = 0; cy < PHASH_ROWS; cy++) {
		for (let cx = 0; cx < PHASH_COLS - 1; cx++) {
			const a = sum[cy * PHASH_COLS + cx] / (cnt[cy * PHASH_COLS + cx] || 1);
			const b = sum[cy * PHASH_COLS + cx + 1] / (cnt[cy * PHASH_COLS + cx + 1] || 1);
			nib = (nib << 1) | (a > b ? 1 : 0);
			if (++nbits === 4) { hex += nib.toString(16); nib = 0; nbits = 0; }
		}
	}
	return hex;
}

async function phashOfPng(pngBytes, maxPixels) {
	try {
		const img = await decodePngGray(pngBytes);
		if (!img || (maxPixels && img.w * img.h > maxPixels)) return null;
		return dHashFromGray(img.gray, img.w, img.h);
	} catch (e) { return null; }
}

const POP4 = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];
function hexDistance(a, b) {
	if (!a || !b || a.length !== b.length) return 256;
	let d = 0;
	for (let i = 0; i < a.length; i++) d += POP4[parseInt(a[i], 16) ^ parseInt(b[i], 16)];
	return d;
}

let phashIndexCache = { at: 0, rows: [] };
async function getPhashIndex(env) {
	if (Date.now() - phashIndexCache.at < 5 * 60 * 1000) return phashIndexCache.rows;
	const { results } = await env.DB.prepare(
		"SELECT id, slug, title, artist, world, width, height, phash FROM maparts WHERE phash IS NOT NULL AND phash != ''"
	).all();
	phashIndexCache = { at: Date.now(), rows: results };
	return results;
}

// Pieces whose picture is at most `maxDist` (of 256) bits away, closest first.
async function findSimilarMapart(env, hash, maxDist, limit) {
	const rows = await getPhashIndex(env);
	const out = [];
	for (const r of rows) {
		const d = hexDistance(hash, r.phash);
		if (d <= maxDist) out.push({ id: r.id, slug: r.slug, title: r.title, artist: r.artist, world: r.world, width: r.width, height: r.height, distance: d, similarity: Math.round((1 - d / 256) * 100) });
	}
	out.sort((a, b) => a.distance - b.distance);
	return out.slice(0, limit);
}

// POST /mapart/search-image (public) body: {hash (64 hex chars, from mapart-search.js)}
async function handleSearchMapartImage(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const hash = String(body.hash || "").toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(hash)) return json({ error: "hash must be 64 hex characters" }, 400);
	return json({ matches: await findSimilarMapart(env, hash, 70, 12) });
}

// POST /admin/mapart/build-index ("manageMapart") body: {limit?} — indexes a few
// not-yet-hashed pieces per call (the admin page loops until remaining = 0).
async function handleAdminBuildMapartIndex(request, env) {
	const auth = await requireAdminAuth(request, env, "manageMapart");
	if (!auth.ok) return auth.response;
	let body = {};
	try { body = await request.json(); } catch (e) { /* defaults */ }
	const limit = Math.min(15, Math.max(1, Math.floor(Number(body.limit) || 8)));
	const { results } = await env.DB.prepare("SELECT id FROM maparts WHERE phash IS NULL LIMIT ?").bind(limit).all();
	let done = 0, failed = 0;
	for (const r of results) {
		let hash = "";
		try {
			const obj = await env.SNAPSHOTS.get(`mapart/${r.id}.png`);
			if (obj) hash = (await phashOfPng(new Uint8Array(await obj.arrayBuffer()), 0)) || "";
		} catch (e) { hash = ""; }
		await env.DB.prepare("UPDATE maparts SET phash = ? WHERE id = ?").bind(hash, r.id).run();
		if (hash) done++; else failed++;
	}
	phashIndexCache = { at: 0, rows: [] };
	const left = await env.DB.prepare("SELECT COUNT(*) AS c FROM maparts WHERE phash IS NULL").first();
	const total = await env.DB.prepare("SELECT COUNT(*) AS c FROM maparts").first();
	return json({ ok: true, indexed: done, failed, remaining: left.c, total: total.c });
}

// ---------------- Rare-dle ----------------
// Daily guess-the-rare game (see 0026_raredle.sql). Login required to play the
// daily. The answer lives only here: the client sends a guess and gets back
// per-attribute feedback; the answer is revealed only once the player's game is over.
//   GET  /raredle/state                (any account) -> today's game: guesses + feedback, status, hint, stats (answer only when finished)
//   POST /raredle/guess                (any account) body: {itemId}
//   GET  /raredle/leaderboard          (public, cached 1 min) -> {date, weekStart, daily: [...], week: [...], allTime: [...]}
// Resetting today's game (POST /raredle/reset) is a QA-only escape hatch, off now that
// Rare-dle is live — one official daily game per account per day.
// Practice mode (?mode=practice / body.mode:"practice") is playable logged OUT too —
// see the "anonymous practice" block below raredlePracticePool for how that state is
// carried in a signed client-held token instead of a DB row, since there's no accountId.
const RAREDLE_ALLOW_RESET = false;
// Unlimited random practice rounds are a real, permanent feature (not gated by launch state).
const RAREDLE_PRACTICE_ENABLED = true;
const RAREDLE_MAX_GUESSES = 8;
const RAREDLE_BASE_POINTS = [1000, 800, 650, 500, 400, 300, 200, 120]; // by number of guesses used when won
const RAREDLE_STREAK_BONUS = 25;        // per streak day, capped below
const RAREDLE_STREAK_BONUS_CAP = 10;
// Pixel hint: a blurred-down version of the rare's icon that sharpens as guesses are used —
// after guess 4 a 2x2 grid, 3x3 after 5, 4x4 after 6, 8x8 after 7.
const RAREDLE_PIXEL_STEPS = [[7, 8], [6, 4], [5, 3], [4, 2]]; // [guesses used, grid size], highest first
// Categories that can never be the secret rare (guessing them is still allowed). Empty = every category can be picked.
const RAREDLE_EXCLUDED_CATEGORIES = new Set([]);
const RAREDLE_NO_PEEK_BONUS = 125;      // extra points for not opening the Rare Items pages during the game
const RAREDLE_NO_REPEAT_DAYS = 90;
const RAREDLE_CATALOG_URL = "https://sctp.nl/data/rare-items.json";

// Sources whose rares are never picked as the secret rare (hand-picked list; guessing them is still fine).
// Matched against each part of an item's "obtained from" text (split on / and ,), ignoring case and punctuation.
const RAREDLE_EXCLUDED_SOURCES = [
	"Pocket Pals Claw Machine", "Gills' Fishing Rod", "May the 4th Plushie Chance Box", "Easter 2025 Event", "D6",
	"Menagerie Sword", "White Cat & Associates Chance Box", "May the 4th Chance Box", "Archangel Armor Set",
];

let raredleCatalogCache = { at: 0, items: null, byId: null, derived: new Set() };

// Rares whose "obtained from" is another rare (e.g. things dropped by "Demonic Wishing Eye" or "Infested Axe").
// They're never picked as the secret rare — guessing them is still fine. The origin text is matched
// against every rare's name, word for word.
function raredleDerivedIds(items) {
	const norm = (s) => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
	const names = new Map(); // normalised name -> ids
	for (const i of items) {
		const n = norm(i.name);
		if (n.length < 4) continue;
		if (!names.has(n)) names.set(n, []);
		names.get(n).push(i.id);
	}
	const out = new Set();
	for (const i of items) {
		const src = norm(i.obtainedFrom);
		if (!src || src === "null") continue;
		const words = src.split(" ");
		let found = false;
		for (let a = 0; a < words.length && !found; a++) {
			for (let b = a; b < Math.min(words.length, a + 8) && !found; b++) {
				const ids = names.get(words.slice(a, b + 1).join(" "));
				if (ids && ids.some((id) => id !== i.id)) found = true;
			}
		}
		if (found) out.add(i.id);
	}
	// plus everything from the hand-picked excluded sources
	const excluded = new Set(RAREDLE_EXCLUDED_SOURCES.map(norm));
	for (const i of items) {
		const v = String(i.obtainedFrom == null ? "" : i.obtainedFrom);
		if (v.split(/\s*[\/,]\s*/).some((part) => excluded.has(norm(part)))) out.add(i.id);
	}
	return out;
}

async function getRareCatalog() {
	if (raredleCatalogCache.items && Date.now() - raredleCatalogCache.at < 30 * 60 * 1000) return raredleCatalogCache;
	const res = await fetch(RAREDLE_CATALOG_URL, { cf: { cacheTtl: 1800, cacheEverything: true } });
	if (!res.ok) throw new Error("catalog unavailable");
	const items = await res.json();
	const byId = new Map(items.map((i) => [i.id, i]));
	raredleCatalogCache = { at: Date.now(), items, byId, derived: raredleDerivedIds(items) };
	return raredleCatalogCache;
}

function raredleToday() { return new Date().toISOString().slice(0, 10); }

// "Feb 2026" -> [{y, m: 1}]; "2025" -> [{y, m: null}]; "Apr 2025 / Jan 2026" -> both; missing -> []
// "Summer 2026" -> its three months, flagged approx (so "Jul 2026" is close, not an exact match).
const RAREDLE_SEASON_MONTHS = { spring: [2, 3, 4], summer: [5, 6, 7], autumn: [8, 9, 10], fall: [8, 9, 10], winter: [11, 12, 13] };
function raredleReleases(s) {
	const str = String(s == null ? "" : s).trim();
	if (!str || str === "null") return [];
	const out = [];
	const re = /(spring|summer|autumn|fall|winter)\s+(\d{4})|([A-Za-z]{3})[a-z]*\s+(\d{4})|(\d{4})/gi;
	let m;
	while ((m = re.exec(str))) {
		if (m[1]) {
			// winter runs Dec of that year into Jan/Feb of the next (months 12/13 roll over)
			for (const k of RAREDLE_SEASON_MONTHS[m[1].toLowerCase()]) out.push({ y: +m[2] + Math.floor(k / 12), m: k % 12, approx: true });
		} else if (m[3]) {
			const idx = "jan feb mar apr may jun jul aug sep oct nov dec".indexOf(m[3].toLowerCase());
			out.push(idx >= 0 ? { y: +m[4], m: idx / 4 } : { y: +m[4], m: null });
		} else out.push({ y: +m[5], m: null });
	}
	return out;
}

function raredleWords(s) {
	return String(s == null ? "" : s).toLowerCase().replace(/wldcard/g, "wildcard")
		.split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
}
function raredleParts(s) {
	const v = String(s == null ? "" : s).trim();
	if (!v || v.toLowerCase() === "null") return [];
	return v.split(/[\/,&]| and /i).map((p) => p.toLowerCase().replace(/wldcard/g, "wildcard").replace(/\s+/g, " ").trim()).filter(Boolean);
}

// A lot of rares share every compared field with some other rare (decor sets and recolors,
// mostly, that only really differ by name/icon) — so a wrong guess can legitimately show
// green on all six rows. This is the player-facing heads-up for exactly that: every row
// came back "correct" (green), but the guess still isn't the actual secret rare.
const RAREDLE_TWIN_NOTE = "Exact match on the categories, but not the same rare!";
function raredleTwinNote(feedback, guessId, answerId) {
	if (guessId === answerId) return null;
	return feedback.length > 0 && feedback.every((f) => f.s === "correct") ? RAREDLE_TWIN_NOTE : null;
}

// state: correct (green) | close (yellow) | wrong (red) | none (grey, unknown); dir: the answer is "up" (later) / "down" (earlier)
function raredleCompare(g, a) {
	const out = [];
	const eq = (x, y) => String(x || "").trim().toLowerCase() === String(y || "").trim().toLowerCase();

	out.push({ k: "category", v: g.category || "?", s: !g.category || !a.category ? "none" : eq(g.category, a.category) ? "correct" : "wrong" });

	const gr = raredleReleases(g.releaseDate), ar = raredleReleases(a.releaseDate);
	let rel = { k: "released", v: g.releaseDate && g.releaseDate !== "null" ? g.releaseDate : "?", s: "none" };
	if (gr.length && ar.length) {
		if (eq(g.releaseDate, a.releaseDate)) rel.s = "correct";
		else {
			// closest pair of dates wins (a release can span several dates)
			let best = null;
			for (const x of gr) for (const y of ar) {
				let d, exact;
				if (x.m !== null && y.m !== null) { d = (y.y * 12 + y.m) - (x.y * 12 + x.m); exact = d === 0 && !x.approx && !y.approx; }
				else { d = (y.y - x.y) * 12; exact = d === 0 && x.m === null && y.m === null; }
				const near = x.m !== null && y.m !== null ? Math.abs(d) <= 3 : Math.abs(d) <= 12;
				const score = Math.abs(d);
				if (!best || score < best.score) best = { score, d, exact, near };
			}
			rel.s = best.exact ? "correct" : best.near ? "close" : "wrong";
			if (best.d !== 0) rel.d = best.d > 0 ? "up" : "down";
		}
	}
	out.push(rel);

	const gp = raredleParts(g.obtainedFrom), ap = raredleParts(a.obtainedFrom);
	let src = "none";
	if (gp.length && ap.length) {
		if (gp.length === ap.length && gp.every((p) => ap.includes(p))) src = "correct";
		else if (gp.some((p) => ap.includes(p))) src = "close";
		else {
			const gw = new Set(gp.flatMap(raredleWords));
			src = ap.flatMap(raredleWords).some((w) => gw.has(w)) ? "close" : "wrong";
		}
	}
	out.push({ k: "obtained", v: g.obtainedFrom && g.obtainedFrom !== "null" ? g.obtainedFrom : "?", s: src });

	const gs = String(g.typeSlot || "").trim(), as = String(a.typeSlot || "").trim();
	let slot = "none";
	if (gs && as && gs !== "null" && as !== "null") {
		if (eq(gs, as)) slot = "correct";
		else {
			const gw = new Set(raredleWords(gs));
			slot = raredleWords(as).some((w) => gw.has(w)) ? "close" : "wrong";
		}
	}
	out.push({ k: "slot", v: gs && gs !== "null" ? gs : "?", s: slot });

	const gd = String(g.dyeable || "").trim(), ad = String(a.dyeable || "").trim();
	out.push({ k: "dyeable", v: gd && gd !== "null" ? gd : "?", s: !gd || !ad || gd === "null" || ad === "null" ? "none" : eq(gd, ad) ? "correct" : "wrong" });

	const gg = String(g.glowParticles || "").trim(), ag = String(a.glowParticles || "").trim();
	let glow = "none";
	if (gg && ag && gg !== "null" && ag !== "null") {
		const gNone = eq(gg, "none"), aNone = eq(ag, "none");
		glow = eq(gg, ag) ? "correct" : (!gNone && !aNone) ? "close" : "wrong";
	}
	out.push({ k: "particles", v: gg && gg !== "null" ? gg : "?", s: glow });
	return out;
}

// True if every one of the six fields Rare-dle actually compares (category, released,
// obtained from, type/slot, dyeable, particles) is known — catalogued with a real value,
// not missing/"null", and not marked uncertain with a "?" (e.g. "Escargold?"). Anything
// less makes for an unfair puzzle (a category the player can never get feedback on, or
// worse, misleading feedback), so only items that pass this can be the secret rare of the
// day — guessing an item that fails it is still completely fine.
function raredleFullyKnown(i) {
	return [i.category, i.releaseDate, i.obtainedFrom, i.typeSlot, i.dyeable, i.glowParticles]
		.every((v) => v != null && String(v).trim() !== "" && String(v) !== "null" && !String(v).includes("?"));
}

async function raredleAnswerFor(env, date) {
	const row = await env.DB.prepare("SELECT itemId FROM raredleAnswers WHERE date = ?").bind(date).first();
	if (row) return row.itemId;
	const cat = await getRareCatalog();
	const { results: recent } = await env.DB.prepare("SELECT itemId FROM raredleAnswers ORDER BY date DESC LIMIT ?").bind(RAREDLE_NO_REPEAT_DAYS).all();
	const used = new Set(recent.map((r) => r.itemId));
	// Only items with every attribute known (see raredleFullyKnown) make for a fair puzzle.
	let pool = cat.items.filter((i) => i.texture && !cat.derived.has(i.id) && !RAREDLE_EXCLUDED_CATEGORIES.has(i.category) && raredleFullyKnown(i) && !used.has(i.id));
	if (!pool.length) pool = cat.items.filter((i) => !cat.derived.has(i.id) && !RAREDLE_EXCLUDED_CATEGORIES.has(i.category) && raredleFullyKnown(i));
	const pick = pool[crypto.getRandomValues(new Uint32Array(1))[0] % pool.length].id;
	await env.DB.prepare("INSERT OR IGNORE INTO raredleAnswers (date, itemId) VALUES (?, ?)").bind(date, pick).run();
	const stored = await env.DB.prepare("SELECT itemId FROM raredleAnswers WHERE date = ?").bind(date).first();
	return stored.itemId;
}

// Monday 00:00 UTC on/before the given YYYY-MM-DD — the "this week" leaderboard's
// reset point (Sunday night into Monday, same UTC-midnight convention the daily
// puzzle itself already resets on).
function raredleWeekStart(dateStr) {
	const d = new Date(dateStr + "T00:00:00Z");
	const sinceMonday = (d.getUTCDay() + 6) % 7; // Mon=0 ... Sun=6
	d.setUTCDate(d.getUTCDate() - sinceMonday);
	return d.toISOString().slice(0, 10);
}

function computeRaredleStreaks(games, today) {
	// games: [{date, status}] (finished only). A streak is consecutive days with a win.
	const won = new Set(games.filter((g) => g.status === "won").map((g) => g.date));
	const dayMs = 24 * 60 * 60 * 1000;
	const shift = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * dayMs).toISOString().slice(0, 10);
	let best = 0, run = 0, prev = null;
	for (const d of [...won].sort()) {
		run = prev && shift(prev, 1) === d ? run + 1 : 1;
		if (run > best) best = run;
		prev = d;
	}
	// current: ends today, or yesterday if today isn't played/finished yet
	let cur = 0, d = won.has(today) ? today : shift(today, -1);
	while (won.has(d)) { cur++; d = shift(d, -1); }
	return { current: cur, best };
}

async function raredleStats(env, accountId, today) {
	const { results } = await env.DB.prepare("SELECT date, status, guessCount, score FROM raredleGames WHERE accountId = ? AND status IN ('won','lost')").bind(accountId).all();
	const wins = results.filter((r) => r.status === "won");
	const streaks = computeRaredleStreaks(results, today);
	return {
		played: results.length, wins: wins.length,
		winRate: results.length ? Math.round((wins.length / results.length) * 100) : 0,
		avgGuesses: wins.length ? Math.round((wins.reduce((a, r) => a + r.guessCount, 0) / wins.length) * 10) / 10 : null,
		points: results.reduce((a, r) => a + r.score, 0),
		streak: streaks.current, bestStreak: streaks.best,
	};
}

async function raredleStatePayload(env, admin) {
	const today = raredleToday();
	const cat = await getRareCatalog();
	const answerId = await raredleAnswerFor(env, today);
	const answer = cat.byId.get(answerId);
	let game = await env.DB.prepare("SELECT * FROM raredleGames WHERE accountId = ? AND date = ?").bind(admin.id, today).first();
	const ids = game ? JSON.parse(game.guesses) : [];
	const guesses = ids.map((id) => {
		const g = cat.byId.get(id);
		if (!g) return null;
		const feedback = raredleCompare(g, answer);
		return { itemId: id, name: g.name, texture: g.texture, feedback, note: raredleTwinNote(feedback, id, answerId) };
	}).filter(Boolean);
	const status = game ? game.status : "playing";
	const out = {
		date: today, maxGuesses: RAREDLE_MAX_GUESSES, status, guesses,
		pixelHint: status === "playing" ? await raredlePixelHint(answer, guesses.length) : null,
		pixelSteps: RAREDLE_PIXEL_STEPS.slice().reverse(),
		noPeek: { bonus: RAREDLE_NO_PEEK_BONUS, lost: !!(game && game.usedRares) },
		score: game ? game.score : 0,
		stats: await raredleStats(env, admin.id, today),
	};
	if (status !== "playing") out.answer = { id: answer.id, name: answer.name, texture: answer.texture, effect: answer.effect || "", category: answer.category, releaseDate: answer.releaseDate, obtainedFrom: answer.obtainedFrom };
	return out;
}

async function handleRaredleState(request, env) {
	const url = new URL(request.url);
	if (url.searchParams.get("mode") === "hunt") {
		const auth = await requireAnyAdmin(request, env);
		if (!auth.ok) return auth.response;
		try { return await hunt.raredleHuntState(env, auth.admin.id, Number(url.searchParams.get("board")) || 1, await getRareCatalog()); }
		catch (e) { return json({ error: "Rare-dle isn't available right now, try again in a minute." }, 502); }
	}
	const isPractice = url.searchParams.get("mode") === "practice";
	if (!isPractice) {
		// Daily stays login-only.
		const auth = await requireAnyAdmin(request, env);
		if (!auth.ok) return auth.response;
		try { return json(await raredleStatePayload(env, auth.admin)); }
		catch (e) { return json({ error: "Rare-dle isn't available right now, try again in a minute." }, 502); }
	}
	if (!RAREDLE_PRACTICE_ENABLED) return json({ error: "Practice rounds aren't available right now." }, 403);
	try {
		const cat = await getRareCatalog();
		const auth = await requireAnyAdmin(request, env);
		if (auth.ok) return json(await raredlePracticePayload(env, auth.admin, cat, null));
		// Logged out: state rides in the token, not a DB row.
		const token = url.searchParams.get("token");
		let payload = token ? await raredleVerifyPracticeToken(env, token) : null;
		if (!payload) payload = raredleNewAnonPractice(cat);
		return json(await raredlePracticeAnonPayload(env, cat, payload));
	} catch (e) { return json({ error: "Rare-dle isn't available right now, try again in a minute." }, 502); }
}

// ---- practice rounds: unlimited random rares, one open round per account,
// never counted toward points, streaks or leaderboards.
function raredlePracticePool(cat) {
	const pool = cat.items.filter((i) => i.texture && i.category && !cat.derived.has(i.id) && !RAREDLE_EXCLUDED_CATEGORIES.has(i.category) && i.releaseDate && i.releaseDate !== "null" && i.obtainedFrom && i.obtainedFrom !== "null" && i.typeSlot && i.typeSlot !== "null");
	return pool.length ? pool : cat.items.filter((i) => !cat.derived.has(i.id) && !RAREDLE_EXCLUDED_CATEGORIES.has(i.category));
}

// ---- anonymous practice: logged-out players get practice too, but there's no
// accountId to key a DB row on, so the round's state (answer + guesses so far)
// rides along in a signed token the client holds and echoes back on every
// request instead. HMAC-SHA256 over a base64url JSON payload, keyed by the
// dedicated RAREDLE_PRACTICE_SECRET (never reused elsewhere) so a forged token
// can only ever pick its own answerId out of thin air, never anything sensitive.
function raredleB64urlEncode(str) {
	const bytes = new TextEncoder().encode(str);
	let bin = "";
	bytes.forEach((b) => { bin += String.fromCharCode(b); });
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function raredleB64urlDecode(str) {
	str = str.replace(/-/g, "+").replace(/_/g, "/");
	while (str.length % 4) str += "=";
	const bin = atob(str);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return new TextDecoder().decode(bytes);
}
async function raredlePracticeHmac(env, data) {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.RAREDLE_PRACTICE_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
	return bufToHex(sig);
}
async function raredleSignPracticeToken(env, payload) {
	const payloadB64 = raredleB64urlEncode(JSON.stringify(payload));
	return payloadB64 + "." + await raredlePracticeHmac(env, payloadB64);
}
async function raredleVerifyPracticeToken(env, token) {
	if (!token || typeof token !== "string") return null;
	const dot = token.lastIndexOf(".");
	if (dot < 0) return null;
	const payloadB64 = token.slice(0, dot), sig = token.slice(dot + 1);
	try {
		const expected = await raredlePracticeHmac(env, payloadB64);
		if (!timingSafeEqualHex(sig, expected)) return null;
		const parsed = JSON.parse(raredleB64urlDecode(payloadB64));
		if (!parsed || typeof parsed.answerId !== "string" || !Array.isArray(parsed.guesses)) return null;
		return parsed;
	} catch (e) { return null; }
}
function raredleNewAnonPractice(cat) {
	const pool = raredlePracticePool(cat);
	const answerId = pool[crypto.getRandomValues(new Uint32Array(1))[0] % pool.length].id;
	return { answerId, guesses: [], status: "playing" };
}
async function raredlePracticeAnonPayload(env, cat, payload) {
	const answer = cat.byId.get(payload.answerId);
	const guesses = payload.guesses.map((id) => {
		const g = cat.byId.get(id);
		if (!g) return null;
		const feedback = raredleCompare(g, answer);
		return { itemId: id, name: g.name, texture: g.texture, feedback, note: raredleTwinNote(feedback, id, payload.answerId) };
	}).filter(Boolean);
	const out = {
		date: raredleToday(), mode: "practice", maxGuesses: RAREDLE_MAX_GUESSES, status: payload.status, guesses,
		pixelHint: payload.status === "playing" ? await raredlePixelHint(answer, guesses.length) : null,
		pixelSteps: RAREDLE_PIXEL_STEPS.slice().reverse(),
		noPeek: null, score: 0,
		stats: { played: 0, wins: 0, winRate: 0, avgGuesses: null, streak: 0, bestStreak: 0, points: 0 },
		practiceToken: await raredleSignPracticeToken(env, payload),
	};
	if (payload.status !== "playing") out.answer = { id: answer.id, name: answer.name, texture: answer.texture, effect: answer.effect || "", category: answer.category, releaseDate: answer.releaseDate, obtainedFrom: answer.obtainedFrom };
	return out;
}
async function raredlePracticeAnonGuess(env, cat, itemId, token) {
	const guess = cat.byId.get(itemId);
	if (!guess) return json({ error: "Pick a rare from the list." }, 400);
	let payload = token ? await raredleVerifyPracticeToken(env, token) : null;
	if (!payload) payload = raredleNewAnonPractice(cat);
	if (payload.status !== "playing") return json({ error: "This practice round is over — start a new one." }, 409);
	if (payload.guesses.includes(itemId)) return json({ error: "You already guessed that one." }, 409);
	payload.guesses.push(itemId);
	payload.status = itemId === payload.answerId ? "won" : payload.guesses.length >= RAREDLE_MAX_GUESSES ? "lost" : "playing";
	return json(await raredlePracticeAnonPayload(env, cat, payload));
}

async function raredleNewPractice(env, accountId, cat) {
	const pool = raredlePracticePool(cat);
	const answerId = pool[crypto.getRandomValues(new Uint32Array(1))[0] % pool.length].id;
	await env.DB.prepare("INSERT OR REPLACE INTO raredlePractice (accountId, answerId, guesses, status, guessCount, updatedAt) VALUES (?, ?, '[]', 'playing', 0, ?)")
		.bind(accountId, answerId, new Date().toISOString()).run();
	return env.DB.prepare("SELECT * FROM raredlePractice WHERE accountId = ?").bind(accountId).first();
}

async function raredlePracticePayload(env, admin, cat, row) {
	if (!row) row = await env.DB.prepare("SELECT * FROM raredlePractice WHERE accountId = ?").bind(admin.id).first();
	if (!row) row = await raredleNewPractice(env, admin.id, cat);
	const answer = cat.byId.get(row.answerId);
	const ids = JSON.parse(row.guesses);
	const guesses = ids.map((id) => {
		const g = cat.byId.get(id);
		if (!g) return null;
		const feedback = raredleCompare(g, answer);
		return { itemId: id, name: g.name, texture: g.texture, feedback, note: raredleTwinNote(feedback, id, row.answerId) };
	}).filter(Boolean);
	const out = {
		date: raredleToday(), mode: "practice", maxGuesses: RAREDLE_MAX_GUESSES, status: row.status, guesses,
		pixelHint: row.status === "playing" ? await raredlePixelHint(answer, guesses.length) : null,
		pixelSteps: RAREDLE_PIXEL_STEPS.slice().reverse(),
		noPeek: null, score: 0,
		stats: await raredleStats(env, admin.id, raredleToday()),
	};
	if (row.status !== "playing") out.answer = { id: answer.id, name: answer.name, texture: answer.texture, effect: answer.effect || "", category: answer.category, releaseDate: answer.releaseDate, obtainedFrom: answer.obtainedFrom };
	return out;
}

async function handleRaredlePracticeNew(request, env) {
	if (!RAREDLE_PRACTICE_ENABLED) return json({ error: "Practice rounds aren't available right now." }, 403);
	try {
		const cat = await getRareCatalog();
		const auth = await requireAnyAdmin(request, env);
		if (auth.ok) {
			const row = await raredleNewPractice(env, auth.admin.id, cat);
			return json(await raredlePracticePayload(env, auth.admin, cat, row));
		}
		return json(await raredlePracticeAnonPayload(env, cat, raredleNewAnonPractice(cat)));
	} catch (e) { return json({ error: "Rare-dle isn't available right now, try again in a minute." }, 502); }
}

async function raredlePracticeGuess(env, admin, cat, itemId) {
	const guess = cat.byId.get(itemId);
	if (!guess) return json({ error: "Pick a rare from the list." }, 400);
	let row = await env.DB.prepare("SELECT * FROM raredlePractice WHERE accountId = ?").bind(admin.id).first();
	if (!row) row = await raredleNewPractice(env, admin.id, cat);
	if (row.status !== "playing") return json({ error: "This practice round is over — start a new one." }, 409);
	const ids = JSON.parse(row.guesses);
	if (ids.includes(itemId)) return json({ error: "You already guessed that one." }, 409);
	ids.push(itemId);
	const status = itemId === row.answerId ? "won" : ids.length >= RAREDLE_MAX_GUESSES ? "lost" : "playing";
	await env.DB.prepare("UPDATE raredlePractice SET guesses = ?, guessCount = ?, status = ?, updatedAt = ? WHERE accountId = ? AND guessCount = ? AND status = 'playing'")
		.bind(JSON.stringify(ids), ids.length, status, new Date().toISOString(), admin.id, row.guessCount).run();
	return json(await raredlePracticePayload(env, admin, cat, null));
}

// QA only: throw away the caller's game for today so it can be played again.
async function handleRaredleReset(request, env) {
	if (!RAREDLE_ALLOW_RESET) return json({ error: "Resetting isn't available." }, 403);
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	await env.DB.prepare("DELETE FROM raredleGames WHERE accountId = ? AND date = ?").bind(auth.admin.id, raredleToday()).run();
	try { return json(await raredleStatePayload(env, auth.admin)); } catch (e) { return json({ error: "Rare-dle isn't available right now, try again in a minute." }, 502); }
}

async function handleRaredleGuess(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const itemId = String(body.itemId || "");
	let cat;
	try { cat = await getRareCatalog(); } catch (e) { return json({ error: "Rare-dle isn't available right now, try again in a minute." }, 502); }

	if (body.mode === "hunt") {
		const auth = await requireAnyAdmin(request, env);
		if (!auth.ok) return auth.response;
		return hunt.raredleHuntGuess(env, auth.admin.id, Number(body.board) || 1, itemId, cat);
	}

	if (body.mode === "practice") {
		if (!RAREDLE_PRACTICE_ENABLED) return json({ error: "Practice rounds aren't available right now." }, 403);
		const auth = await requireAnyAdmin(request, env);
		if (auth.ok) return raredlePracticeGuess(env, auth.admin, cat, itemId);
		return raredlePracticeAnonGuess(env, cat, itemId, body.practiceToken);
	}

	// Daily stays login-only.
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	const guess = cat.byId.get(itemId);
	if (!guess) return json({ error: "Pick a rare from the list." }, 400);

	const today = raredleToday();
	const answerId = await raredleAnswerFor(env, today);
	const answer = cat.byId.get(answerId);
	let game = await env.DB.prepare("SELECT * FROM raredleGames WHERE accountId = ? AND date = ?").bind(auth.admin.id, today).first();
	const now = new Date().toISOString();
	if (!game) {
		await env.DB.prepare("INSERT OR IGNORE INTO raredleGames (accountId, date, startedAt) VALUES (?, ?, ?)").bind(auth.admin.id, today, now).run();
		game = await env.DB.prepare("SELECT * FROM raredleGames WHERE accountId = ? AND date = ?").bind(auth.admin.id, today).first();
	}
	if (game.status !== "playing") return json({ error: "You've already finished today's Rare-dle." }, 409);
	// The site tells us when the player opened a Rare Items page during this game. Once seen it sticks.
	const usedRares = game.usedRares || body.peeked === true ? 1 : 0;
	const ids = JSON.parse(game.guesses);
	if (ids.includes(itemId)) return json({ error: "You already guessed that one." }, 409);

	ids.push(itemId);
	let status = "playing", score = 0, finishedAt = null;
	if (itemId === answerId) status = "won";
	else if (ids.length >= RAREDLE_MAX_GUESSES) status = "lost";
	if (status !== "playing") finishedAt = now;
	if (status === "won") {
		const { results } = await env.DB.prepare("SELECT date, status FROM raredleGames WHERE accountId = ? AND status IN ('won','lost') AND date != ?").bind(auth.admin.id, today).all();
		const streak = computeRaredleStreaks([...results, { date: today, status: "won" }], today).current;
		score = RAREDLE_BASE_POINTS[Math.min(ids.length, RAREDLE_MAX_GUESSES) - 1] + Math.min(streak, RAREDLE_STREAK_BONUS_CAP) * RAREDLE_STREAK_BONUS + (usedRares ? 0 : RAREDLE_NO_PEEK_BONUS);
	}
	// The status = 'playing' guard makes a double-submit race harmless.
	const res = await env.DB.prepare("UPDATE raredleGames SET guesses = ?, guessCount = ?, status = ?, score = ?, finishedAt = ?, usedRares = ? WHERE accountId = ? AND date = ? AND status = 'playing' AND guessCount = ?")
		.bind(JSON.stringify(ids), ids.length, status, score, finishedAt, usedRares, auth.admin.id, today, game.guessCount).run();
	if (res.meta.changes === 0) return json({ error: "That guess didn't go through — try again." }, 409);
	return json(await raredleStatePayload(env, auth.admin));
}

// ---------------- mod login ----------------
// POST /mod/login {username} (public) — signs the mod in for in-game
// Rare-dle as the sctp.nl account linked to that Minecraft name (a verified link
// first, else an account that registered with that name). There's no proof the
// player really is that name: Mojang blocks every request from Cloudflare (all
// its session/profile APIs answer 403 here), so it can't be checked. That's why
// the session is scoped to /raredle/* only (see requireAnyAdmin): at worst
// someone could play another player's daily puzzle, never touch their account.
async function handleModLogin(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const username = String(body.username || "").trim();
	if (!MC_USERNAME.test(username)) return json({ error: "Bad login request." }, 400);

	const admin = await env.DB.prepare(
		"SELECT * FROM admins WHERE lower(ltrim(mcUsername, '.')) = lower(ltrim(?, '.')) ORDER BY mcVerified DESC, createdAt ASC LIMIT 1"
	).bind(username).first();
	if (!admin) return json({ error: "No sctp.nl account is linked to " + username + " yet. Make one at sctp.nl to play.", code: "noAccount" }, 404);

	const token = newToken();
	const now = new Date();
	const expiresAt = new Date(now.getTime() + ADMIN_SESSION_TTL_MS).toISOString();
	await env.DB.prepare("INSERT INTO adminSessions (token, adminId, createdAt, expiresAt, scope) VALUES (?, ?, ?, ?, 'raredle')")
		.bind(token, admin.id, now.toISOString(), expiresAt).run();
	return json({ token, username: admin.username, mcUsername: admin.mcUsername, expiresAt });
}

async function handleRaredleLeaderboard(request, env, ctx) {
	return cachedGet(request, ctx, 60, async () => {
		const today = raredleToday();
		const weekStart = raredleWeekStart(today);
		const { results } = await env.DB.prepare(
			`SELECT g.accountId, a.username, g.date, g.status, g.guessCount, g.score, g.startedAt, g.finishedAt
			 FROM raredleGames g JOIN admins a ON a.id = g.accountId WHERE g.status IN ('won','lost')`
		).all();

		const daily = results.filter((r) => r.date === today && r.status === "won")
			.sort((x, y) => y.score - x.score || x.guessCount - y.guessCount || String(x.finishedAt).localeCompare(String(y.finishedAt)))
			.slice(0, 25).map((r, i) => ({ rank: i + 1, username: r.username, guesses: r.guessCount, score: r.score }));

		function groupByUser(rowsIn) {
			const byUser = new Map();
			for (const r of rowsIn) {
				let e = byUser.get(r.accountId);
				if (!e) { e = { username: r.username, games: [] }; byUser.set(r.accountId, e); }
				e.games.push(r);
			}
			return [...byUser.values()];
		}
		function pointsRow(e) {
			const wins = e.games.filter((g) => g.status === "won");
			return {
				username: e.username, points: e.games.reduce((a, g) => a + g.score, 0),
				played: e.games.length, wins: wins.length,
				avgGuesses: wins.length ? Math.round((wins.reduce((a, g) => a + g.guessCount, 0) / wins.length) * 10) / 10 : null,
			};
		}
		const rankByPoints = (rows) => rows.slice().sort((a, b) => b.points - a.points || b.wins - a.wins).slice(0, 25).map((r, i) => ({ rank: i + 1, ...r }));

		// All-time keeps its win-streak columns (an ongoing, not calendar-scoped
		// stat); "this week" is a fresh points race that resets Monday, so no streak there.
		const allTime = rankByPoints(groupByUser(results).map((e) => {
			const st = computeRaredleStreaks(e.games, today);
			return { ...pointsRow(e), streak: st.current, bestStreak: st.best };
		}));
		const week = rankByPoints(groupByUser(results.filter((r) => r.date >= weekStart)).map(pointsRow));

		return { date: today, weekStart, daily, week, allTime, playersToday: results.filter((r) => r.date === today).length };
	});
}

// ---------------- verification links ----------------

// Head admin: body {mcUsername, days?} -> {token, url, expiresAt}
async function handleAdminCreateVerificationLink(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const mcUsername = String(body.mcUsername || "").trim();
	if (!isValidClaimedMcUsername(mcUsername)) return json({ error: "That doesn't look like a valid Minecraft username" }, 400);
	const days = Math.min(365, Math.max(1, Math.floor(Number(body.days) || 7)));
	const token = newToken();
	const now = new Date();
	const expiresAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
	await env.DB.prepare("INSERT INTO verificationLinks (token, mcUsername, createdBy, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?)")
		.bind(token, mcUsername, auth.admin ? auth.admin.username : "master", now.toISOString(), expiresAt).run();
	return json({ token, url: VERIFICATION_LINK_BASE_URL + token, mcUsername, expiresAt });
}

async function handleAdminListVerificationLinks(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT * FROM verificationLinks ORDER BY createdAt DESC LIMIT 100").all();
	const now = Date.now();
	return json(results.map((l) => {
		const status = l.usedAt ? "used" : Date.parse(l.expiresAt) < now ? "expired" : "active";
		return {
			mcUsername: l.mcUsername, createdBy: l.createdBy, createdAt: l.createdAt, expiresAt: l.expiresAt, usedAt: l.usedAt || null,
			status, token: status === "active" ? l.token : null, url: status === "active" ? VERIFICATION_LINK_BASE_URL + l.token : null,
		};
	}));
}

async function handleAdminRevokeVerificationLink(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const res = await env.DB.prepare("DELETE FROM verificationLinks WHERE token = ? AND usedAt IS NULL").bind(String(body.token || "")).run();
	if (res.meta.changes === 0) return json({ error: "No such unused link" }, 404);
	return json({ ok: true });
}

async function loadUsableVerificationLink(env, token) {
	const link = await env.DB.prepare("SELECT * FROM verificationLinks WHERE token = ?").bind(String(token || "")).first();
	if (!link) return { error: json({ error: "This link doesn't exist." }, 404) };
	if (link.usedAt) return { error: json({ error: "This link has already been used." }, 410) };
	if (Date.parse(link.expiresAt) < Date.now()) return { error: json({ error: "This link has expired." }, 410) };
	return { link };
}

// Public — lets the landing page show which username it's about.
async function handleVerificationLinkInfo(request, env) {
	const token = new URL(request.url).searchParams.get("token");
	const res = await loadUsableVerificationLink(env, token);
	if (res.error) return res.error;
	return json({ mcUsername: res.link.mcUsername, expiresAt: res.link.expiresAt });
}

// body: {token, mode: "register"|"link", username?, password}
//  register: creates a brand-new, already-verified account (login username
//    defaults to the MC username; pick another if it's taken).
//  link: logs into an existing account with username+password and marks its
//    MC username verified. Either way the link is single-use.
async function handleRedeemVerificationLink(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const password = String(body.password || "");
	const mode = body.mode === "link" ? "link" : "register";
	const usable = await loadUsableVerificationLink(env, body.token);
	if (usable.error) return usable.error;
	const link = usable.link;

	const holder = await env.DB.prepare(
		"SELECT id, username FROM admins WHERE mcVerified = 1 AND lower(ltrim(mcUsername, '.')) = lower(ltrim(?, '.'))"
	).bind(link.mcUsername).first();

	let accountId, accountUsername;
	const now = new Date().toISOString();
	if (mode === "link") {
		const username = String(body.username || "").trim();
		const admin = await env.DB.prepare("SELECT * FROM admins WHERE lower(username) = lower(?)").bind(username).first();
		if (!admin || !(await verifyPassword(password, admin.passwordSalt, admin.passwordHash))) {
			return json({ error: "Invalid username or password" }, 401);
		}
		if (holder && holder.id !== admin.id) return json({ error: "That Minecraft username is already verified on another account." }, 409);
		accountId = admin.id; accountUsername = admin.username;
	} else {
		if (holder) return json({ error: "That Minecraft username is already verified on another account." }, 409);
		if (password.length < 8) return json({ error: "password must be at least 8 characters" }, 400);
		const username = String(body.username || "").trim() || link.mcUsername;
		if (!isValidClaimedMcUsername(username)) return json({ error: "Login username may only contain letters, digits and underscores (max 16)." }, 400);
		const taken = await env.DB.prepare("SELECT id FROM admins WHERE lower(username) = lower(?)").bind(username).first();
		if (taken) return json({ error: "That login username is already taken — pick a different one." }, 409);
		accountId = crypto.randomUUID(); accountUsername = username;
	}

	// Claim the single use before doing anything irreversible-ish.
	const claimed = await env.DB.prepare("UPDATE verificationLinks SET usedAt = ?, usedByAccountId = ? WHERE token = ? AND usedAt IS NULL")
		.bind(now, accountId, link.token).run();
	if (claimed.meta.changes === 0) return json({ error: "This link has already been used." }, 410);

	try {
		if (mode === "link") {
			await env.DB.prepare("UPDATE admins SET mcUsername = ?, mcVerified = 1 WHERE id = ?").bind(link.mcUsername, accountId).run();
		} else {
			const salt = newSaltHex();
			const hash = await hashPassword(password, salt);
			await env.DB.prepare(
				"INSERT INTO admins (id, username, passwordHash, passwordSalt, isHeadAdmin, permissions, createdAt, createdBy, mcUsername, mcVerified) VALUES (?, ?, ?, ?, 0, '[]', ?, 'verification-link', ?, 1)"
			).bind(accountId, accountUsername, hash, salt, now, link.mcUsername).run();
		}
	} catch (e) {
		await env.DB.prepare("UPDATE verificationLinks SET usedAt = NULL, usedByAccountId = NULL WHERE token = ?").bind(link.token).run();
		return json({ error: "Couldn't finish — please try again." }, 502);
	}

	await mapartAutoClaimSweep(env, accountId, link.mcUsername);

	const token = newToken();
	const expiresAt = new Date(Date.now() + ADMIN_SESSION_TTL_MS).toISOString();
	await env.DB.prepare("INSERT INTO adminSessions (token, adminId, createdAt, expiresAt) VALUES (?, ?, ?, ?)")
		.bind(token, accountId, now, expiresAt).run();
	const acct = await env.DB.prepare("SELECT isHeadAdmin, permissions FROM admins WHERE id = ?").bind(accountId).first();
	let permissions = [];
	try { permissions = JSON.parse(acct.permissions || "[]"); } catch (e) { /* ignore */ }
	return json({ token, username: accountUsername, isHeadAdmin: !!acct.isHeadAdmin, permissions, expiresAt, mcUsername: link.mcUsername, mcVerified: true });
}

// ---------------- password reset links ----------------
// Same mechanic as verification links just above: a head admin mints a
// single-use, expiring link for an existing account, sends it to the player
// privately (there's no outbound email here), and whoever opens it can set a
// brand-new password — no need to know the old one.

// Head admin: body {username, days?} -> {token, url, username, expiresAt}
async function handleAdminCreatePasswordResetLink(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const username = String(body.username || "").trim();
	if (!username) return json({ error: "username is required" }, 400);
	const account = await env.DB.prepare("SELECT id, username FROM admins WHERE lower(username) = lower(?)").bind(username).first();
	if (!account) return json({ error: "No account with that username" }, 404);
	const days = Math.min(365, Math.max(1, Math.floor(Number(body.days) || 7)));
	const token = newToken();
	const now = new Date();
	const expiresAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
	await env.DB.prepare("INSERT INTO passwordResetLinks (token, accountId, username, createdBy, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?)")
		.bind(token, account.id, account.username, auth.admin ? auth.admin.username : "master", now.toISOString(), expiresAt).run();
	return json({ token, url: PASSWORD_RESET_LINK_BASE_URL + token, username: account.username, expiresAt });
}

async function handleAdminListPasswordResetLinks(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT * FROM passwordResetLinks ORDER BY createdAt DESC LIMIT 100").all();
	const now = Date.now();
	return json(results.map((l) => {
		const status = l.usedAt ? "used" : Date.parse(l.expiresAt) < now ? "expired" : "active";
		return {
			username: l.username, createdBy: l.createdBy, createdAt: l.createdAt, expiresAt: l.expiresAt, usedAt: l.usedAt || null,
			status, token: status === "active" ? l.token : null, url: status === "active" ? PASSWORD_RESET_LINK_BASE_URL + l.token : null,
		};
	}));
}

async function handleAdminRevokePasswordResetLink(request, env) {
	const auth = await requireAdminAuth(request, env, null);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const res = await env.DB.prepare("DELETE FROM passwordResetLinks WHERE token = ? AND usedAt IS NULL").bind(String(body.token || "")).run();
	if (res.meta.changes === 0) return json({ error: "No such unused link" }, 404);
	return json({ ok: true });
}

async function loadUsablePasswordResetLink(env, token) {
	const link = await env.DB.prepare("SELECT * FROM passwordResetLinks WHERE token = ?").bind(String(token || "")).first();
	if (!link) return { error: json({ error: "This link doesn't exist." }, 404) };
	if (link.usedAt) return { error: json({ error: "This link has already been used." }, 410) };
	if (Date.parse(link.expiresAt) < Date.now()) return { error: json({ error: "This link has expired." }, 410) };
	return { link };
}

// Public — lets the landing page show which account it's about.
async function handlePasswordResetLinkInfo(request, env) {
	const token = new URL(request.url).searchParams.get("token");
	const res = await loadUsablePasswordResetLink(env, token);
	if (res.error) return res.error;
	return json({ username: res.link.username, expiresAt: res.link.expiresAt });
}

// body: {token, newPassword} -> logs in with the new password, same shape as
// POST /admin/login. Single-use, and every other existing session on the
// account is torn down (same as a normal password change) — the link itself
// is the proof of identity here, so anything a stolen old session could still
// do gets cut off the moment it's redeemed.
async function handlePasswordResetLinkRedeem(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const newPassword = String(body.newPassword || "");
	if (newPassword.length < 8) return json({ error: "newPassword must be at least 8 characters" }, 400);
	const usable = await loadUsablePasswordResetLink(env, body.token);
	if (usable.error) return usable.error;
	const link = usable.link;

	// Claim the single use before doing anything irreversible-ish.
	const now = new Date().toISOString();
	const claimed = await env.DB.prepare("UPDATE passwordResetLinks SET usedAt = ? WHERE token = ? AND usedAt IS NULL").bind(now, link.token).run();
	if (claimed.meta.changes === 0) return json({ error: "This link has already been used." }, 410);

	const salt = newSaltHex();
	const hash = await hashPassword(newPassword, salt);
	await env.DB.prepare("UPDATE admins SET passwordHash = ?, passwordSalt = ? WHERE id = ?").bind(hash, salt, link.accountId).run();
	await env.DB.prepare("DELETE FROM adminSessions WHERE adminId = ?").bind(link.accountId).run();

	const admin = await env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(link.accountId).first();
	if (!admin) return json({ error: "That account no longer exists." }, 410);
	const token = newToken();
	const expiresAt = new Date(Date.now() + ADMIN_SESSION_TTL_MS).toISOString();
	await env.DB.prepare("INSERT INTO adminSessions (token, adminId, createdAt, expiresAt) VALUES (?, ?, ?, ?)")
		.bind(token, admin.id, now, expiresAt).run();
	let permissions = [];
	try { permissions = JSON.parse(admin.permissions || "[]"); } catch (e) { /* ignore */ }
	return json({
		token, username: admin.username, isHeadAdmin: !!admin.isHeadAdmin, permissions, expiresAt,
		mcUsername: admin.mcUsername || null, mcVerified: !!admin.mcVerified,
	});
}

// ---------------- forms ----------------
// See the "Forms" and "manageForms" doc-comment blocks near the top of this
// file for the full route list and shapes.

function formRowToAdminJson(row) {
	return {
		id: row.id, slug: row.slug, title: row.title, description: row.description || "",
		questions: JSON.parse(row.questionsJson), requireLogin: !!row.requireLogin,
		responsePolicy: row.responsePolicy, status: row.status, closesAt: row.closesAt || null,
		responseLimit: row.responseLimit, confirmationMessage: row.confirmationMessage || "",
		createdBy: row.createdBy, createdAt: row.createdAt, updatedAt: row.updatedAt,
	};
}

// "open" isn't quite the same as "currently accepting responses" — an admin
// can leave status="open" and let closesAt/responseLimit do the actual
// cutoff, so this is re-checked live rather than ever cached on the row.
function formIsAcceptingResponses(form, responseCount) {
	if (form.status !== "open") return false;
	if (form.closesAt && Date.parse(form.closesAt) < Date.now()) return false;
	if (form.responseLimit != null && responseCount >= form.responseLimit) return false;
	return true;
}

// Validates + normalizes a question list at create/update time. Doesn't touch
// D1 — pure validation, shared by create and update.
function validateFormQuestions(questionsIn) {
	if (!Array.isArray(questionsIn) || !questionsIn.length) return { ok: false, error: "At least one question is required." };
	if (questionsIn.length > FORM_MAX_QUESTIONS) return { ok: false, error: `At most ${FORM_MAX_QUESTIONS} questions.` };
	const seen = new Set();
	const cleaned = [];
	for (const qIn of questionsIn) {
		const type = String((qIn && qIn.type) || "");
		if (!FORM_QUESTION_TYPES.has(type)) return { ok: false, error: "Unknown question type: " + type };
		const label = String((qIn && qIn.label) || "").trim();
		if (!label) return { ok: false, error: "Every question needs a label." };
		let id = String((qIn && qIn.id) || "").trim();
		if (!id || seen.has(id)) id = "q_" + crypto.randomUUID().slice(0, 8);
		while (seen.has(id)) id = "q_" + crypto.randomUUID().slice(0, 8);
		seen.add(id);
		const q = { id, type, label: label.slice(0, 300), required: !!(qIn && qIn.required) };
		const help = String((qIn && qIn.help) || "").trim().slice(0, 500);
		if (help) q.help = help;
		if (FORM_CHOICE_TYPES.has(type)) {
			const options = Array.isArray(qIn.options) ? [...new Set(qIn.options.map((o) => String(o).trim()).filter(Boolean))].slice(0, 40) : [];
			if (options.length < 2) return { ok: false, error: `"${label}" needs at least 2 options.` };
			q.options = options;
		}
		if (type === "number") {
			if (qIn.min !== undefined && qIn.min !== null && qIn.min !== "") q.min = Number(qIn.min);
			if (qIn.max !== undefined && qIn.max !== null && qIn.max !== "") q.max = Number(qIn.max);
			if (q.min != null && q.max != null && q.max < q.min) return { ok: false, error: `"${label}"'s max must be at least its min.` };
		}
		if (type === "rating") {
			const min = qIn.min !== undefined && qIn.min !== null && qIn.min !== "" ? Math.floor(Number(qIn.min)) : 1;
			const max = qIn.max !== undefined && qIn.max !== null && qIn.max !== "" ? Math.floor(Number(qIn.max)) : 5;
			if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min || (max - min) > FORM_RATING_MAX_SPAN) {
				return { ok: false, error: `"${label}" needs a valid scale (2-${FORM_RATING_MAX_SPAN + 1} points).` };
			}
			q.min = min; q.max = max;
			const minLabel = String(qIn.minLabel || "").trim().slice(0, 60), maxLabel = String(qIn.maxLabel || "").trim().slice(0, 60);
			if (minLabel) q.minLabel = minLabel;
			if (maxLabel) q.maxLabel = maxLabel;
		}
		cleaned.push(q);
	}
	return { ok: true, cleaned };
}

// Validates a respondent's answers against the form's question list at submit
// time — never trust the client's shape. Returns the same {questionId: value}
// shape back, but coerced/clamped to what each question type actually allows.
function validateFormAnswers(questions, answersIn) {
	const answers = answersIn && typeof answersIn === "object" ? answersIn : {};
	const cleaned = {};
	for (const q of questions) {
		const raw = answers[q.id];
		const empty = raw === undefined || raw === null || raw === "" || (Array.isArray(raw) && raw.length === 0);
		if (empty) {
			if (q.required) return { ok: false, error: `"${q.label}" is required.` };
			continue;
		}
		if (q.type === "short_text" || q.type === "date") {
			cleaned[q.id] = String(raw).slice(0, 500);
		} else if (q.type === "paragraph") {
			cleaned[q.id] = String(raw).slice(0, 5000);
		} else if (q.type === "number") {
			const n = Number(raw);
			if (!Number.isFinite(n)) return { ok: false, error: `"${q.label}" must be a number.` };
			if (q.min != null && n < q.min) return { ok: false, error: `"${q.label}" must be at least ${q.min}.` };
			if (q.max != null && n > q.max) return { ok: false, error: `"${q.label}" must be at most ${q.max}.` };
			cleaned[q.id] = n;
		} else if (q.type === "rating") {
			const n = Number(raw);
			if (!Number.isInteger(n) || n < q.min || n > q.max) return { ok: false, error: `"${q.label}" must be between ${q.min} and ${q.max}.` };
			cleaned[q.id] = n;
		} else if (q.type === "yes_no") {
			const v = String(raw);
			if (v !== "Yes" && v !== "No") return { ok: false, error: `"${q.label}" must be Yes or No.` };
			cleaned[q.id] = v;
		} else if (q.type === "multiple_choice" || q.type === "dropdown") {
			const v = String(raw);
			if (!(q.options || []).includes(v)) return { ok: false, error: `"${q.label}" has an invalid selection.` };
			cleaned[q.id] = v;
		} else if (q.type === "checkboxes") {
			if (!Array.isArray(raw)) return { ok: false, error: `"${q.label}" must be a list.` };
			const opts = new Set(q.options || []);
			const vals = [...new Set(raw.map(String).filter((v) => opts.has(v)))];
			if (!vals.length) return { ok: false, error: `"${q.label}" is required.` };
			cleaned[q.id] = vals;
		}
	}
	return { ok: true, cleaned };
}

function csvEscape(v) {
	const s = v === undefined || v === null ? "" : String(v);
	return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function formResponsesToCsv(questions, responses) {
	const header = ["Respondent", "Submitted at", "Updated at", ...questions.map((q) => q.label)];
	const lines = [header.map(csvEscape).join(",")];
	for (const r of responses) {
		const row = [r.respondent, r.submittedAt, r.updatedAt];
		for (const q of questions) {
			const v = r.answers[q.id];
			row.push(Array.isArray(v) ? v.join("; ") : v);
		}
		lines.push(row.map(csvEscape).join(","));
	}
	return lines.join("\r\n");
}

async function handleAdminCreateForm(request, env) {
	const auth = await requireAdminAuth(request, env, "manageForms");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }

	const slug = String(body.slug || "").trim().toLowerCase();
	if (!FORM_SLUG_RE.test(slug)) return json({ error: "URL must be 2-64 characters, lowercase letters/digits/hyphens only." }, 400);
	const title = String(body.title || "").trim();
	if (!title) return json({ error: "Title is required." }, 400);
	const status = FORM_STATUSES.has(body.status) ? body.status : "draft";
	const responsePolicy = FORM_RESPONSE_POLICIES.has(body.responsePolicy) ? body.responsePolicy : "unlimited";
	const qv = validateFormQuestions(body.questions);
	if (!qv.ok) return json({ error: qv.error }, 400);
	const responseLimit = body.responseLimit !== undefined && body.responseLimit !== null && body.responseLimit !== "" ? Math.max(1, Math.floor(Number(body.responseLimit))) : null;
	let closesAt = null;
	if (body.closesAt) {
		const parsed = Date.parse(body.closesAt);
		if (Number.isNaN(parsed)) return json({ error: "Invalid close date." }, 400);
		closesAt = new Date(parsed).toISOString();
	}

	const existing = await env.DB.prepare("SELECT id FROM forms WHERE slug = ?").bind(slug).first();
	if (existing) return json({ error: "That URL is already taken by another form." }, 409);

	const id = crypto.randomUUID();
	const now = new Date().toISOString();
	await env.DB.prepare(
		`INSERT INTO forms (id, slug, title, description, questionsJson, requireLogin, responsePolicy, status, closesAt, responseLimit, confirmationMessage, createdBy, createdAt, updatedAt)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	).bind(id, slug, title.slice(0, 200), String(body.description || "").slice(0, 2000) || null, JSON.stringify(qv.cleaned),
		body.requireLogin ? 1 : 0, responsePolicy, status, closesAt, responseLimit, String(body.confirmationMessage || "").slice(0, 500) || null,
		auth.admin ? auth.admin.username : "master", now, now).run();

	return json(formRowToAdminJson(await env.DB.prepare("SELECT * FROM forms WHERE id = ?").bind(id).first()));
}

async function handleAdminListForms(request, env) {
	const auth = await requireAdminAuth(request, env, "manageForms");
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare(
		`SELECT f.id, f.slug, f.title, f.status, f.requireLogin, f.responsePolicy, f.closesAt, f.responseLimit, f.createdBy, f.createdAt, f.updatedAt,
		 (SELECT COUNT(*) FROM formResponses r WHERE r.formId = f.id) AS responseCount
		 FROM forms f ORDER BY f.createdAt DESC`
	).all();
	return json(results.map((r) => ({ ...r, requireLogin: !!r.requireLogin })));
}

async function handleAdminGetForm(request, env) {
	const auth = await requireAdminAuth(request, env, "manageForms");
	if (!auth.ok) return auth.response;
	const id = new URL(request.url).searchParams.get("id") || "";
	const form = await env.DB.prepare("SELECT * FROM forms WHERE id = ?").bind(id).first();
	if (!form) return json({ error: "Form not found" }, 404);
	return json(formRowToAdminJson(form));
}

async function handleAdminUpdateForm(request, env) {
	const auth = await requireAdminAuth(request, env, "manageForms");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const id = String(body.id || "");
	const form = await env.DB.prepare("SELECT * FROM forms WHERE id = ?").bind(id).first();
	if (!form) return json({ error: "Form not found" }, 404);

	const slug = String(body.slug || "").trim().toLowerCase();
	if (!FORM_SLUG_RE.test(slug)) return json({ error: "URL must be 2-64 characters, lowercase letters/digits/hyphens only." }, 400);
	if (slug !== form.slug) {
		const clash = await env.DB.prepare("SELECT id FROM forms WHERE slug = ? AND id != ?").bind(slug, id).first();
		if (clash) return json({ error: "That URL is already taken by another form." }, 409);
	}
	const title = String(body.title || "").trim();
	if (!title) return json({ error: "Title is required." }, 400);
	const status = FORM_STATUSES.has(body.status) ? body.status : form.status;
	const responsePolicy = FORM_RESPONSE_POLICIES.has(body.responsePolicy) ? body.responsePolicy : form.responsePolicy;
	const qv = validateFormQuestions(body.questions);
	if (!qv.ok) return json({ error: qv.error }, 400);
	const responseLimit = body.responseLimit !== undefined && body.responseLimit !== null && body.responseLimit !== "" ? Math.max(1, Math.floor(Number(body.responseLimit))) : null;
	let closesAt = null;
	if (body.closesAt) {
		const parsed = Date.parse(body.closesAt);
		if (Number.isNaN(parsed)) return json({ error: "Invalid close date." }, 400);
		closesAt = new Date(parsed).toISOString();
	}
	const now = new Date().toISOString();

	await env.DB.prepare(
		`UPDATE forms SET slug=?, title=?, description=?, questionsJson=?, requireLogin=?, responsePolicy=?, status=?, closesAt=?, responseLimit=?, confirmationMessage=?, updatedAt=? WHERE id=?`
	).bind(slug, title.slice(0, 200), String(body.description || "").slice(0, 2000) || null, JSON.stringify(qv.cleaned),
		body.requireLogin ? 1 : 0, responsePolicy, status, closesAt, responseLimit, String(body.confirmationMessage || "").slice(0, 500) || null, now, id).run();

	return json(formRowToAdminJson(await env.DB.prepare("SELECT * FROM forms WHERE id = ?").bind(id).first()));
}

async function handleAdminSetFormStatus(request, env) {
	const auth = await requireAdminAuth(request, env, "manageForms");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	if (!FORM_STATUSES.has(body.status)) return json({ error: "Invalid status" }, 400);
	const res = await env.DB.prepare("UPDATE forms SET status = ?, updatedAt = ? WHERE id = ?").bind(body.status, new Date().toISOString(), String(body.id || "")).run();
	if (res.meta.changes === 0) return json({ error: "Form not found" }, 404);
	return json({ ok: true });
}

async function handleAdminDeleteForm(request, env) {
	const auth = await requireAdminAuth(request, env, "manageForms");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const id = String(body.id || "");
	await env.DB.prepare("DELETE FROM formResponses WHERE formId = ?").bind(id).run();
	const res = await env.DB.prepare("DELETE FROM forms WHERE id = ?").bind(id).run();
	if (res.meta.changes === 0) return json({ error: "Form not found" }, 404);
	return json({ ok: true });
}

async function handleAdminGetFormResponses(request, env) {
	const auth = await requireAdminAuth(request, env, "manageForms");
	if (!auth.ok) return auth.response;
	const url = new URL(request.url);
	const id = url.searchParams.get("id") || "";
	const format = url.searchParams.get("format") === "csv" ? "csv" : "json";
	const form = await env.DB.prepare("SELECT * FROM forms WHERE id = ?").bind(id).first();
	if (!form) return json({ error: "Form not found" }, 404);
	const { results } = await env.DB.prepare(
		"SELECT id, respondentUsername, answersJson, submittedAt, updatedAt FROM formResponses WHERE formId = ? ORDER BY submittedAt DESC"
	).bind(id).all();
	const responses = results.map((r) => ({
		id: r.id, respondent: r.respondentUsername || "Anonymous", answers: JSON.parse(r.answersJson),
		submittedAt: r.submittedAt, updatedAt: r.updatedAt,
	}));
	if (format === "json") return json(responses);

	const csv = formResponsesToCsv(JSON.parse(form.questionsJson), responses);
	return new Response(csv, { headers: { ...corsHeaders(), "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${form.slug}-responses.csv"` } });
}

async function handleAdminDeleteFormResponse(request, env) {
	const auth = await requireAdminAuth(request, env, "manageForms");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const res = await env.DB.prepare("DELETE FROM formResponses WHERE id = ?").bind(String(body.id || "")).run();
	if (res.meta.changes === 0) return json({ error: "Response not found" }, 404);
	return json({ ok: true });
}

async function handleAdminGetFormSummary(request, env) {
	const auth = await requireAdminAuth(request, env, "manageForms");
	if (!auth.ok) return auth.response;
	const id = new URL(request.url).searchParams.get("id") || "";
	const form = await env.DB.prepare("SELECT * FROM forms WHERE id = ?").bind(id).first();
	if (!form) return json({ error: "Form not found" }, 404);
	const questions = JSON.parse(form.questionsJson);
	const { results } = await env.DB.prepare("SELECT answersJson FROM formResponses WHERE formId = ?").bind(id).all();
	const answersList = results.map((r) => JSON.parse(r.answersJson));

	const summary = questions.map((q) => {
		const values = answersList.map((a) => a[q.id]).filter((v) => v !== undefined && v !== null && v !== "");
		const base = { questionId: q.id, type: q.type, label: q.label, totalResponses: values.length };
		if (q.type === "multiple_choice" || q.type === "dropdown" || q.type === "yes_no") {
			const counts = {};
			for (const o of (q.type === "yes_no" ? ["Yes", "No"] : (q.options || []))) counts[o] = 0;
			for (const v of values) counts[v] = (counts[v] || 0) + 1;
			return { ...base, counts };
		}
		if (q.type === "checkboxes") {
			const counts = {};
			for (const o of (q.options || [])) counts[o] = 0;
			for (const v of values) for (const o of (Array.isArray(v) ? v : [])) counts[o] = (counts[o] || 0) + 1;
			return { ...base, counts };
		}
		if (q.type === "rating") {
			const counts = {};
			for (let n = q.min; n <= q.max; n++) counts[n] = 0;
			let sum = 0;
			for (const v of values) { counts[v] = (counts[v] || 0) + 1; sum += Number(v); }
			return { ...base, counts, avg: values.length ? Math.round((sum / values.length) * 100) / 100 : null, min: q.min, max: q.max };
		}
		if (q.type === "number") {
			const nums = values.map(Number).filter(Number.isFinite);
			const sum = nums.reduce((a, b) => a + b, 0);
			return { ...base, avg: nums.length ? Math.round((sum / nums.length) * 100) / 100 : null, min: nums.length ? Math.min(...nums) : null, max: nums.length ? Math.max(...nums) : null };
		}
		// short_text, paragraph, date — free text, no meaningful aggregate: just the raw values (capped)
		return { ...base, values: values.slice(0, 200).map(String) };
	});
	return json({ form: { id: form.id, title: form.title }, totalResponses: answersList.length, summary });
}

// ---- public ----

async function handleGetPublicForm(request, env) {
	const slug = (new URL(request.url).searchParams.get("slug") || "").trim().toLowerCase();
	if (!slug) return json({ error: "slug is required" }, 400);
	const form = await env.DB.prepare("SELECT * FROM forms WHERE slug = ?").bind(slug).first();
	if (!form) return json({ error: "Form not found" }, 404);
	if (form.status === "draft") {
		const auth = await requireAdminAuth(request, env, "manageForms");
		if (!auth.ok) return json({ error: "Form not found" }, 404); // don't leak that a draft exists
	}
	const countRow = await env.DB.prepare("SELECT COUNT(*) AS c FROM formResponses WHERE formId = ?").bind(form.id).first();
	const responsesSoFar = countRow.c;
	return json({
		id: form.id, slug: form.slug, title: form.title, description: form.description || "",
		questions: JSON.parse(form.questionsJson), requireLogin: !!form.requireLogin,
		responsePolicy: form.responsePolicy, status: form.status, closesAt: form.closesAt || null,
		responseLimit: form.responseLimit, responsesSoFar,
		acceptingResponses: formIsAcceptingResponses(form, responsesSoFar),
		confirmationMessage: form.confirmationMessage || "Thanks — your response has been recorded.",
	});
}

async function handleGetMyFormResponse(request, env) {
	const url = new URL(request.url);
	const slug = (url.searchParams.get("slug") || "").trim().toLowerCase();
	if (!slug) return json({ error: "slug is required" }, 400);
	const form = await env.DB.prepare("SELECT id FROM forms WHERE slug = ?").bind(slug).first();
	if (!form) return json({ error: "Form not found" }, 404);

	const auth = await requireAnyAdmin(request, env);
	let dedupKey;
	if (auth.ok) {
		dedupKey = auth.admin.id;
	} else {
		const token = (url.searchParams.get("token") || "").trim();
		if (!token) return json({ exists: false });
		dedupKey = "anon:" + token;
	}
	const row = await env.DB.prepare("SELECT answersJson, submittedAt, updatedAt FROM formResponses WHERE formId = ? AND dedupKey = ?").bind(form.id, dedupKey).first();
	if (!row) return json({ exists: false });
	return json({ exists: true, answers: JSON.parse(row.answersJson), submittedAt: row.submittedAt, updatedAt: row.updatedAt });
}

async function handleSubmitForm(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const slug = String(body.slug || "").trim().toLowerCase();
	if (!slug) return json({ error: "slug is required" }, 400);
	const form = await env.DB.prepare("SELECT * FROM forms WHERE slug = ?").bind(slug).first();
	if (!form) return json({ error: "Form not found" }, 404);

	const countRow = await env.DB.prepare("SELECT COUNT(*) AS c FROM formResponses WHERE formId = ?").bind(form.id).first();
	if (!formIsAcceptingResponses(form, countRow.c)) return json({ error: "This form isn't accepting responses right now." }, 403);

	const auth = await requireAnyAdmin(request, env);
	if (form.requireLogin && !auth.ok) return json({ error: "You need to be logged in to submit this form." }, 401);

	const questions = JSON.parse(form.questionsJson);
	const validated = validateFormAnswers(questions, body.answers);
	if (!validated.ok) return json({ error: validated.error }, 400);

	const accountId = auth.ok ? auth.admin.id : null;
	const respondentToken = accountId ? null : (String(body.respondentToken || "").trim() || null);
	const dedupKey = accountId ? accountId : "anon:" + (respondentToken || crypto.randomUUID());
	const respondentUsername = accountId ? auth.admin.username : null;
	const now = new Date().toISOString();
	const answersJson = JSON.stringify(validated.cleaned);

	if (form.responsePolicy !== "unlimited") {
		const existing = await env.DB.prepare("SELECT id FROM formResponses WHERE formId = ? AND dedupKey = ?").bind(form.id, dedupKey).first();
		if (existing) {
			if (form.responsePolicy === "oncePerRespondentLocked") return json({ error: "You've already submitted this form." }, 409);
			await env.DB.prepare("UPDATE formResponses SET answersJson = ?, updatedAt = ?, respondentUsername = ? WHERE id = ?")
				.bind(answersJson, now, respondentUsername, existing.id).run();
			return json({ ok: true, confirmationMessage: form.confirmationMessage || "Thanks — your response has been updated.", updated: true });
		}
	}
	await env.DB.prepare(
		"INSERT INTO formResponses (id, formId, accountId, respondentToken, dedupKey, respondentUsername, answersJson, submittedAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
	).bind(crypto.randomUUID(), form.id, accountId, respondentToken, dedupKey, respondentUsername, answersJson, now, now).run();
	return json({ ok: true, confirmationMessage: form.confirmationMessage || "Thanks — your response has been recorded.", updated: false });
}

// ---------------- auctions ----------------
// Rare-item auctions: /auction (entry form), /auction/me (your entries and
// results), /auction/admin ("auctions" permission). Players enter rares on
// the site, then hand them in as a shulker renamed "Registered <username>"
// at /pw auction. All prices are whole diamonds (1 DB = 9). See migration 0041.
//   GET  /auction/current?mcUsername=       (public) the auction taking entries, else the next upcoming one, + entry counts
//   GET  /auction/estimate?rareId=&world=   (public, cached 10 min) SCTP's value for a rare + suggested starting bid / lowest limit
//   GET  /auction/image?id=                 (public) -> a picture uploaded for an own item (from R2)
//   POST /auction/submit                    (public, login optional; an own item has custom: {name, texture?, image?} instead of rareId, see cleanAuctionCustomItem) {auctionId, mcUsername, items: [{rareId, startDia, minDia, hostPicks?}]} — start must be above min (hostPicks: true leaves the price to the host); SCTP's value is advice only
//   GET  /auction/lineup?auctionId=         (public, cached 1 min) what's entered so far: item + count, no prices or sellers
//   GET  /auction/mine                      (any account) your entries across every auction
//   GET  /admin/auctions                    ("auctions") every auction, with entry counts
//   POST /admin/auctions/save               ("auctions") create/edit {id?, title, type: "dutch"|"regular", hostName?, dropOff?, world, auctionAt, status, perPersonLimit, totalLimit, cutPercent, notes?}
//   GET  /admin/auctions/items?auctionId=   ("auctions") every entry in one auction
//   POST /admin/auctions/add-items          ("auctions") {auctionId, mcUsername, items} — enter items for a player (no open/limit checks)
//   POST /admin/auctions/result             ("auctions") {itemId, status: "sold"|"unsold"|"entered"|"removed", soldDia?}

const AUCTION_DEFAULT_CUT_PERCENT = 2.5;
const AUCTION_WORLDS = new Set(["Firefly", "Honeybee"]);
const AUCTION_STATUSES = new Set(["open", "closed", "finished"]);
// dutch: price starts at the starting bid and drops toward the lowest limit
// regular: bids go up from one starting price, which is also the minimum
const AUCTION_TYPES = new Set(["dutch", "regular"]);
const AUCTION_ITEM_STATUSES = new Set(["entered", "sold", "unsold", "removed"]);
const MC_USERNAME = /^[.*]?[A-Za-z0-9_]{2,16}$/; // Bedrock (Geyser) players carry a "." prefix

/** Our cut: the auction's percentage of the sale, rounded up to a whole diamond. */
function auctionCut(soldDia, cutPercent) {
	return Math.min(soldDia, Math.ceil(soldDia * (cutPercent == null ? AUCTION_DEFAULT_CUT_PERCENT : cutPercent) / 100));
}

/** 351 -> "39 DB", 352 -> "39 DB 1 dia", 4 -> "4 dia"; estimates (not whole) -> "12.4 DB". */
function fmtDia(d) {
	if (!Number.isInteger(d)) return d >= 576 ? `${Math.round((d / 576) * 10) / 10} STX` : d >= 9 ? `${Math.round((d / 9) * 10) / 10} DB` : `${Math.round(d * 10) / 10} dia`;
	// 1 STX = 64 DB = 576 dia
	const stx = Math.floor(d / 576), db = Math.floor((d % 576) / 9), dia = d % 9, parts = [];
	if (stx) parts.push(`${stx} STX`);
	if (db) parts.push(`${db} DB`);
	if (dia || !parts.length) parts.push(`${dia} dia`);
	return parts.join(" ");
}

function auctionPublic(a) {
	return {
		id: a.id, title: a.title, type: a.type === "regular" ? "regular" : "dutch", world: a.world, auctionAt: a.auctionAt, status: a.status,
		perPersonLimit: a.perPersonLimit, totalLimit: a.totalLimit, notes: a.notes || null, hostName: a.hostName || null,
		dropOff: a.dropOff || null,
		cutPercent: a.cutPercent == null ? AUCTION_DEFAULT_CUT_PERCENT : a.cutPercent,
		accepting: a.status === "open" && Date.parse(a.auctionAt) > Date.now(),
	};
}

/** Suggestion rounding: whole DB once it's worth a block or more, whole diamonds below that. */
function auctionRound(dia, up) {
	if (dia >= 9) return Math.max(1, up ? Math.ceil(dia / 9) : Math.floor(dia / 9)) * 9;
	return Math.max(1, up ? Math.ceil(dia) : Math.floor(dia));
}

/**
 * SCTP's value for a rare, per item in diamonds: the median of its current
 * shop listings on the auction's world (or both worlds if it isn't listed
 * there), averaged with the median of its last auction sales when there are
 * any. Same name rule as the site's price check (letters, digits and
 * apostrophes only), so decorated listing names still match. Suggestions are
 * ~1.5x for the starting bid and ~0.3x for the lowest limit, rounded.
 */
// ---------------- values: what things actually sell for ----------------
// A value leans on real sales (shopSales, the last 90 days; "drop" sales count
// half). With at least SOLD_ENOUGH sold items, it's their median blended with
// the listings (the more sales, the more they count, up to 90%). With fewer, it's
// 75% of the average listing price: asking prices run above what things sell for.
const SOLD_ENOUGH = 3;
const SOLD_DAYS = 90;
const LISTING_SHARE = 0.75;

function weightedMedian(pairs) { // [{ v, w }]
	const list = pairs.filter((p) => isFinite(p.v) && p.v > 0 && p.w > 0).sort((a, b) => a.v - b.v);
	const total = list.reduce((a, p) => a + p.w, 0);
	if (!total) return null;
	let acc = 0;
	for (const p of list) { acc += p.w; if (acc >= total / 2) return p.v; }
	return list[list.length - 1].v;
}
/** Average listing price per item, leaving out anything over 10x the median (the seller-page rule). */
function listingAverage(prices) {
	const list = prices.filter((p) => isFinite(p) && p > 0).sort((a, b) => a - b);
	if (!list.length) return null;
	const mid = list.length % 2 ? list[(list.length - 1) / 2] : (list[list.length / 2 - 1] + list[list.length / 2]) / 2;
	const kept = list.filter((p) => p <= mid * 10);
	return kept.reduce((a, p) => a + p, 0) / kept.length;
}
/** sold: [{ v: per item in diamonds, w: weight }], listings: [per item in diamonds] -> { value, soldCount, listingCount, basis } */
function blendValue(sold, listings, where) {
	const soldWeight = sold.reduce((a, p) => a + (p.w || 0), 0);
	const soldMed = weightedMedian(sold);
	const avg = listingAverage(listings);
	const listingRef = avg == null ? null : avg * LISTING_SHARE;
	const n = Math.round(soldWeight);
	const salesText = n ? n.toLocaleString("en-US") + " sold" : "";
	const listText = listings.length ? listings.length.toLocaleString("en-US") + " listing" + (listings.length === 1 ? "" : "s") : "";
	let value = null, basis = null;
	if (soldMed != null && soldWeight >= SOLD_ENOUGH) {
		const w = Math.min(0.9, soldWeight / (soldWeight + SOLD_ENOUGH));
		value = listingRef == null ? soldMed : w * soldMed + (1 - w) * listingRef;
		basis = [salesText, listText].filter(Boolean).join(" and ");
	} else if (listingRef != null) {
		value = listingRef;
		basis = "75% of " + (listings.length === 1 ? "the listing" : "the average of " + listText) + (salesText ? " (only " + salesText + " so far)" : "");
	} else if (soldMed != null) {
		value = soldMed;
		basis = salesText;
	}
	if (value == null) return { value: null, soldCount: n, listingCount: listings.length, basis: null };
	return { value: Math.round(value * 100) / 100, soldCount: n, listingCount: listings.length, basis: basis + (where ? " " + where : "") };
}
const saleWeight = (basis) => (basis === "drop" ? 0.5 : 1);
/** What a rare (by name) sold for in shops: [{ v, w, world }] over the last SOLD_DAYS days. */
async function soldPricesByName(env, name) {
	const norm = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9']/g, "");
	const target = norm(name);
	if (!target) return [];
	const word = String(name).split(/[^A-Za-z0-9']+/).sort((a, b) => b.length - a.length)[0] || name;
	const since = new Date(Date.now() - SOLD_DAYS * 86400000).toISOString().slice(0, 10);
	const { results } = await env.DB.prepare(
		"SELECT itemName, world, units, revenueDiamonds, basis FROM shopSales WHERE itemName LIKE ? AND date >= ? AND units > 0 AND " + STATS_SELLER_SQL.replace("seller", "sellerKey")
	).bind(`%${word}%`, since).all();
	return results.filter((r) => norm(r.itemName) === target).map((r) => ({ v: r.revenueDiamonds / r.units, w: r.units * saleWeight(r.basis), world: r.world }));
}
/** What a plain item (by itemKey) sold for in shops: [{ v, w, world }]. */
async function soldPricesByKey(env, itemKey) {
	const since = new Date(Date.now() - SOLD_DAYS * 86400000).toISOString().slice(0, 10);
	const { results } = await env.DB.prepare(
		"SELECT world, units, revenueDiamonds, basis FROM shopSales WHERE itemKey = ? AND date >= ? AND units > 0 AND " + STATS_SELLER_SQL.replace("seller", "sellerKey")
	).bind(itemKey, since).all();
	return results.map((r) => ({ v: r.revenueDiamonds / r.units, w: r.units * saleWeight(r.basis), world: r.world }));
}

async function auctionEstimate(env, rare, world) {
	const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9']/g, "");
	const target = norm(rare.name);
	if (!target) return { value: null, basis: null };
	const median = (a) => (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2);
	const perItem = (rows) => rows.map((r) => priceInDiamonds(r) / (r.stackSize || 1)).filter((p) => isFinite(p) && p > 0).sort((a, b) => a - b);

	// LIKE on the name's longest word narrows the scan; the normalized match decides
	const word = String(rare.name).split(/[^A-Za-z0-9']+/).sort((a, b) => b.length - a.length)[0] || rare.name;
	const { results } = await env.DB.prepare(
		"SELECT itemName, price, currency, stackSize, world FROM listings WHERE itemName LIKE ? AND lower(currency) != 'display' AND " + STATS_SELLER_SQL
	).bind(`%${word}%`).all();
	const matches = results.filter((r) => norm(r.itemName) === target);
	const here = perItem(matches.filter((r) => r.world === world));
	const both = perItem(matches);

	const { results: soldRows } = await env.DB.prepare(
		"SELECT soldDia FROM auctionItems WHERE rareId = ? AND status = 'sold' ORDER BY updatedAt DESC LIMIT 10"
	).bind(rare.id).all();
	const sold = soldRows.map((r) => r.soldDia).filter((d) => d > 0).sort((a, b) => a - b);

	// what it actually sold for (shops on this world, else both; plus past auctions) leads
	const shopSold = await soldPricesByName(env, rare.name);
	const soldHere = shopSold.filter((p) => p.world === world);
	const soldPrices = (soldHere.length ? soldHere : shopSold).concat(sold.map((v) => ({ v, w: 1 })));
	const listed = here.length ? here : both;
	const est = blendValue(soldPrices, listed, here.length || soldHere.length ? "on " + world : "across both worlds");
	if (est.value == null) return { value: null, basis: null, suggestedStartDia: null, suggestedMinDia: null, suggestedRegularDia: null };
	let value = est.value;
	const parts = [est.basis];
	void median;
	let start = auctionRound(value * 1.5, true);
	let min = auctionRound(value * 0.3, false);
	if (start <= value) start = Math.floor(value) + 1;
	if (min >= value && value > 1) min = Math.max(1, Math.ceil(value) - 1);
	// regular auction: one starting price that's also the minimum; a bit under
	// the value so bidding gets going, while still a price worth selling at
	const regular = auctionRound(value * 0.75, false);
	return { value, basis: parts.join(" and "), suggestedStartDia: start, suggestedMinDia: min, suggestedRegularDia: regular };
}

// Short auction links (sctp.nl/auction/7b7): an auction is named by the start of its id,
// the shortest start no other auction shares (at least 3 characters).
const AUCTION_SHORT_MIN = 3;
async function auctionShortIds(env) {
	const { results } = await env.DB.prepare("SELECT id FROM auctions").all();
	const ids = results.map((r) => String(r.id).toLowerCase());
	const out = new Map();
	for (const id of ids) {
		let n = AUCTION_SHORT_MIN;
		while (n < id.length && ids.some((o) => o !== id && o.startsWith(id.slice(0, n)))) n++;
		out.set(id, id.slice(0, n));
	}
	return out;
}

// GET /auction/current[?id=<auction id, or its start>][&mcUsername=]: the next auction, or (with id)
// that one auction whatever its state (sctp.nl/auction/<id>), with how full it is. If a short id
// ever matches more than one, the soonest upcoming one wins, else the most recent.
async function handleGetCurrentAuction(request, env) {
	const now = new Date().toISOString();
	const wanted = String(new URL(request.url).searchParams.get("id") || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
	let auction = null;
	if (wanted) {
		if (wanted.length < AUCTION_SHORT_MIN) return json({ auction: null, notFound: true });
		const { results } = await env.DB.prepare("SELECT * FROM auctions WHERE lower(id) LIKE ? AND deletedAt IS NULL").bind(wanted + "%").all();
		const upcoming = results.filter((a) => a.status !== "finished" && a.auctionAt > now).sort((a, b) => a.auctionAt.localeCompare(b.auctionAt));
		auction = results.find((a) => String(a.id).toLowerCase() === wanted) || upcoming[0] || results.sort((a, b) => b.auctionAt.localeCompare(a.auctionAt))[0] || null;
		if (!auction) return json({ auction: null, notFound: true });
	} else {
		auction = await env.DB.prepare("SELECT * FROM auctions WHERE status = 'open' AND auctionAt > ? ORDER BY auctionAt LIMIT 1").bind(now).first();
		if (!auction) auction = await env.DB.prepare("SELECT * FROM auctions WHERE status != 'finished' AND auctionAt > ? ORDER BY auctionAt LIMIT 1").bind(now).first();
	}
	if (!auction) return json({ auction: null });
	const user = new URL(request.url).searchParams.get("mcUsername") || "";
	const counts = await env.DB.prepare(
		"SELECT COUNT(*) AS total, SUM(CASE WHEN lower(mcUsername) = lower(?) THEN 1 ELSE 0 END) AS mine FROM auctionItems WHERE auctionId = ? AND status != 'removed'"
	).bind(user, auction.id).first();
	const short = (await auctionShortIds(env)).get(String(auction.id).toLowerCase());
	return json({ auction: { ...auctionPublic(auction), short }, entered: counts.total || 0, enteredByUser: counts.mine || 0 });
}

// GET /items/value?name=<rare name> or ?itemKey=v:minecraft:x|name -> { Firefly: {value, soldCount, listingCount, basis}, Honeybee: {...} }
// The site's price check: sold prices first, see blendValue.
async function handleItemValue(request, env, ctx) {
	return cachedGet(request, ctx, 600, async () => {
		const p = new URL(request.url).searchParams;
		const name = String(p.get("name") || "").trim().slice(0, 120);
		const itemKey = String(p.get("itemKey") || "").trim().toLowerCase().slice(0, 200);
		if (!name && !itemKey) return { error: "name or itemKey is required" };
		const per = (r) => priceInDiamonds(r) / (r.stackSize || 1);
		let listings = [], sold = [];
		if (itemKey) {
			const [b, n] = itemKey.replace(/^v:/, "").split("|");
			const { results } = await env.DB.prepare("SELECT world, price, currency, stackSize FROM listings WHERE lower(baseItem) = ? AND lower(itemName) = ? AND lower(currency) != 'display' AND " + STATS_SELLER_SQL).bind(b || "", n || "").all();
			listings = results;
			sold = await soldPricesByKey(env, itemKey);
		} else {
			const norm = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9']/g, "");
			const word = name.split(/[^A-Za-z0-9']+/).sort((a, b) => b.length - a.length)[0] || name;
			const { results } = await env.DB.prepare("SELECT world, itemName, price, currency, stackSize FROM listings WHERE itemName LIKE ? AND lower(currency) != 'display' AND " + STATS_SELLER_SQL).bind(`%${word}%`).all();
			listings = results.filter((r) => norm(r.itemName) === norm(name));
			sold = await soldPricesByName(env, name);
		}
		const out = {};
		for (const world of ["Firefly", "Honeybee"]) {
			out[world] = blendValue(sold.filter((s) => s.world === world), listings.filter((r) => r.world === world).map(per).filter((x) => isFinite(x) && x > 0), "");
		}
		return out;
	});
}

// GET /auction/upcoming: every auction that hasn't finished, both worlds, soonest first
// (one that started in the last 3 hours stays, it may still be running), with how full each is.
async function handleGetUpcomingAuctions(request, env) {
	const since = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
	const { results } = await env.DB.prepare(
		`SELECT a.*, (SELECT COUNT(*) FROM auctionItems i WHERE i.auctionId = a.id AND i.status != 'removed') AS entered
		 FROM auctions a WHERE a.deletedAt IS NULL AND a.status != 'finished' AND a.auctionAt > ? ORDER BY a.auctionAt LIMIT 40`
	).bind(since).all();
	const shorts = await auctionShortIds(env);
	return json({ auctions: results.map((a) => ({ ...auctionPublic(a), short: shorts.get(String(a.id).toLowerCase()), entered: a.entered || 0 })) });
}

async function handleAuctionEstimate(request, env, ctx) {
	return cachedGet(request, ctx, 600, async () => {
		const params = new URL(request.url).searchParams;
		const world = AUCTION_WORLDS.has(params.get("world")) ? params.get("world") : "Firefly";
		const catalog = await getRareCatalog();
		const rare = catalog.byId.get(params.get("rareId") || "");
		if (!rare) return { error: "Unknown rare" };
		return { rareId: rare.id, name: rare.name, world, ...(await auctionEstimate(env, rare, world)) };
	});
}

async function handleAuctionSubmit(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }

	const auction = await env.DB.prepare("SELECT * FROM auctions WHERE id = ?").bind(String(body.auctionId || "")).first();
	if (!auction || !auctionPublic(auction).accepting) return json({ error: "This auction isn't taking entries right now." }, 400);

	const mcUsername = String(body.mcUsername || "").trim();
	if (!MC_USERNAME.test(mcUsername)) return json({ error: "That doesn't look like a Minecraft username." }, 400);
	const items = Array.isArray(body.items) ? body.items : [];
	if (items.length === 0) return json({ error: "Add at least one item first." }, 400);

	// Logging in is optional: it links the entries to the account for /auction/me and result notifications.
	let accountId = null;
	if ((request.headers.get("Authorization") || "").startsWith("Bearer ")) {
		const auth = await requireAnyAdmin(request, env);
		if (auth.ok) accountId = auth.admin.id;
	}

	const counts = await env.DB.prepare(
		"SELECT COUNT(*) AS total, SUM(CASE WHEN lower(mcUsername) = lower(?) THEN 1 ELSE 0 END) AS mine FROM auctionItems WHERE auctionId = ? AND status != 'removed'"
	).bind(mcUsername, auction.id).first();
	const mine = counts.mine || 0, total = counts.total || 0;
	if (mine + items.length > auction.perPersonLimit) {
		return json({ error: `You can enter at most ${auction.perPersonLimit} item${auction.perPersonLimit === 1 ? "" : "s"} in this auction${mine ? ` (you've already entered ${mine})` : ""}.` }, 400);
	}
	if (total + items.length > auction.totalLimit) {
		const left = Math.max(0, auction.totalLimit - total);
		return json({ error: left ? `This auction only has room for ${left} more item${left === 1 ? "" : "s"}.` : "This auction is full." }, 400);
	}

	const result = await saveAuctionItems(env, auction, mcUsername, accountId, items, new URL(request.url).origin);
	if (result.error) return json({ error: result.error }, 400);
	return json({ ok: true, batchId: result.batchId, shulkerName: `Registered ${mcUsername}`, linkedToAccount: !!accountId, items: result.saved, auction: auctionPublic(auction) });
}

const AUCTION_IMAGE_MAX_BYTES = 100 * 1024;
const AUCTION_IMAGE_MAX_SIDE = 128; // the form shrinks pictures to this before sending them
const AUCTION_CATALOG_TEXTURE = /^\/items\/textures\/[A-Za-z0-9_.-]+\.png$/;

/**
 * An item that isn't a known rare: {name, texture?, image?}. No picture, or
 * texture = another item's picture (a site path), or image = an uploaded PNG in
 * base64. Returns {error} or {name, texture, png}.
 */
function cleanAuctionCustomItem(custom, catalog) {
	const norm = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9']/g, "");
	const name = String(custom.name || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
	if (norm(name).length < 2 || name.length > 60) return { error: "Give your own item a name of 2 to 60 characters." };
	const known = catalog.items.find((r) => norm(r.name) === norm(name));
	if (known) return { error: `${known.name} is already a rare: pick it from the search instead.` };
	const texture = custom.texture ? String(custom.texture) : null;
	if (texture && !AUCTION_CATALOG_TEXTURE.test(texture)) return { error: `Pick another picture for ${name}.` };
	if (!custom.image) return { name, texture, png: null };
	let png;
	try { png = Uint8Array.from(atob(String(custom.image)), (c) => c.charCodeAt(0)); } catch (e) {
		return { error: `The picture for ${name} couldn't be read.` };
	}
	const size = readPngSize(png);
	if (png.length > AUCTION_IMAGE_MAX_BYTES || !size || !size.width || !size.height || size.width > AUCTION_IMAGE_MAX_SIDE || size.height > AUCTION_IMAGE_MAX_SIDE) {
		return { error: `The picture for ${name} couldn't be used. Try another one.` };
	}
	return { name, texture: null, png };
}

// Validates and stores one batch (one shulker) of entries. Shared by the
// public form, the admin "add items for a player" and the mod. Returns {error}
// or {batchId, saved}. origin (this Worker's address) is for uploaded pictures.
async function saveAuctionItems(env, auction, mcUsername, accountId, items, origin) {
	const catalog = await getRareCatalog();
	const estimates = new Map();
	const now = new Date().toISOString();
	const batchId = newId();
	const stmts = [];
	const saved = [];
	const pictures = [];
	for (const it of items) {
		const id = newId();
		// rare stands for the lot's item below: a catalog rare, or the player's own item
		let rare = catalog.byId.get(String(it.rareId || ""));
		const own = !it.rareId && it.custom ? cleanAuctionCustomItem(it.custom, catalog) : null;
		if (own && own.error) return { error: own.error };
		if (own) {
			rare = { id: "custom-" + id, name: own.name, texture: own.png ? `${origin}/auction/image?id=${id}` : own.texture };
			if (own.png) pictures.push({ id, png: own.png });
		}
		if (!rare) return { error: "One of the items isn't a known rare." };
		let startDia = Math.round(Number(it.startDia));
		let minDia = Math.round(Number(it.minDia));
		const hostPicks = it.hostPicks === true;
		// a lot of several of the same rare; prices are for the whole lot
		const quantity = Math.max(1, Math.min(999, Math.round(Number(it.quantity)) || 1));
		if (hostPicks) {
			// "let the host pick": the host decides the price(s) on the day
			startDia = 0;
			minDia = 0;
		} else if (auction.type === "regular") {
			// one price: where bidding starts, and the least it sells for
			if (!(startDia > 0)) return { error: `Set a starting price for ${rare.name}.` };
			minDia = startDia;
		} else {
			if (!(startDia > 0) || !(minDia > 0)) return { error: `Set a starting bid and lowest limit for ${rare.name}.` };
			if (minDia >= startDia) return { error: `The starting bid for ${rare.name} must be higher than its lowest limit.` };
		}
		// SCTP's value is only advice for the player; it's stored so admins can see it next to the entry
		if (!own && !estimates.has(rare.id)) estimates.set(rare.id, await auctionEstimate(env, rare, auction.world));
		const est = own ? { value: null } : estimates.get(rare.id);
		stmts.push(env.DB.prepare(
			`INSERT INTO auctionItems (id, auctionId, batchId, mcUsername, accountId, rareId, itemName, texture, estimateDia, startDia, minDia, hostPicks, quantity, status, createdAt, updatedAt)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'entered', ?, ?)`
		).bind(id, auction.id, batchId, mcUsername, accountId, rare.id, rare.name, rare.texture || null, est.value != null ? est.value * quantity : null, startDia, minDia, hostPicks ? 1 : 0, quantity, now, now));
		saved.push({ id, rareId: rare.id, itemName: rare.name, texture: rare.texture || null, startDia, minDia, hostPicks: hostPicks ? 1 : 0, quantity });
	}
	// only once every entry passed, so a refused entry stores nothing
	try {
		for (const p of pictures) await env.SNAPSHOTS.put(`auction-images/${p.id}.png`, p.png, { httpMetadata: { contentType: "image/png" } });
	} catch (e) {
		return { error: "Couldn't store the picture. Please try again." };
	}
	await env.DB.batch(stmts);
	return { batchId, saved };
}

// POST /admin/auctions/add-items {auctionId, mcUsername, items} ("auctions") —
// enter items on a player's behalf (e.g. they handed in a shulker without
// using the site). Skips the open/limit checks: staff decide. Linked to the
// player's account when one has that Minecraft name verified, so they still
// get /auction/me and result notifications.
async function handleAdminAddAuctionItems(request, env) {
	const auth = await requireAdminAuth(request, env, "auctions");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const auction = await env.DB.prepare("SELECT * FROM auctions WHERE id = ?").bind(String(body.auctionId || "")).first();
	if (!auction) return json({ error: "Auction not found" }, 404);
	const mcUsername = String(body.mcUsername || "").trim();
	if (!MC_USERNAME.test(mcUsername)) return json({ error: "That doesn't look like a Minecraft username." }, 400);
	const items = Array.isArray(body.items) ? body.items : [];
	if (items.length === 0) return json({ error: "Add at least one item first." }, 400);
	const account = await env.DB.prepare("SELECT id FROM admins WHERE mcVerified = 1 AND lower(mcUsername) = lower(?)").bind(mcUsername).first();
	const result = await saveAuctionItems(env, auction, mcUsername, account ? account.id : null, items, new URL(request.url).origin);
	if (result.error) return json({ error: result.error }, 400);
	return json({ ok: true, batchId: result.batchId, linkedToAccount: !!account, items: result.saved });
}

// What's been entered so far, for bidders to look forward to: item and count
// only, no prices and no sellers.
async function handleGetAuctionImage(request, env) {
	const id = new URL(request.url).searchParams.get("id") || "";
	if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: "Bad id" }, 400);
	const obj = await env.SNAPSHOTS.get(`auction-images/${id}.png`);
	if (!obj) return json({ error: "Not found" }, 404);
	return new Response(obj.body, {
		headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff", ...corsHeaders() },
	});
}

async function handleGetAuctionLineup(request, env, ctx) {
	return cachedGet(request, ctx, 60, async () => {
		const auctionId = new URL(request.url).searchParams.get("auctionId") || "";
		const { results } = await env.DB.prepare(
			`SELECT rareId, itemName, texture, SUM(quantity) AS count FROM auctionItems
			 WHERE auctionId = ? AND status != 'removed' GROUP BY rareId ORDER BY lower(itemName)`
		).bind(auctionId).all();
		return { items: results };
	});
}

async function handleGetMyAuctionItems(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	// Your own entries, plus anything entered under your Minecraft name once that name is verified as yours.
	const verifiedName = auth.admin.mcVerified && auth.admin.mcUsername ? auth.admin.mcUsername : "";
	const { results } = await env.DB.prepare(
		`SELECT i.*, a.title AS auctionTitle, a.type AS auctionType, a.auctionAt, a.world, a.status AS auctionStatus
		 FROM auctionItems i JOIN auctions a ON a.id = i.auctionId
		 WHERE i.status != 'removed' AND (i.accountId = ? OR (? != '' AND lower(i.mcUsername) = lower(?)))
		 ORDER BY a.auctionAt DESC, i.createdAt`
	).bind(auth.admin.id, verifiedName, verifiedName).all();
	return json({ items: results });
}

async function handleAdminListAuctions(request, env) {
	const auth = await requireAdminAuth(request, env, "auctions");
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare(
		`SELECT a.*,
		   (SELECT COUNT(*) FROM auctionItems i WHERE i.auctionId = a.id AND i.status != 'removed') AS itemCount,
		   (SELECT COUNT(*) FROM auctionItems i WHERE i.auctionId = a.id AND i.status = 'sold') AS soldCount
		 FROM auctions a WHERE a.deletedAt IS NULL ORDER BY a.auctionAt DESC`
	).all();
	return json({ auctions: results });
}

async function handleAdminSaveAuction(request, env) {
	const auth = await requireAdminAuth(request, env, "auctions");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const title = String(body.title || "").trim().slice(0, 100);
	const type = String(body.type || "dutch");
	const world = String(body.world || "");
	const at = new Date(body.auctionAt || "");
	const status = String(body.status || "open");
	const perPersonLimit = parseInt(body.perPersonLimit, 10);
	const totalLimit = parseInt(body.totalLimit, 10);
	const notes = body.notes ? String(body.notes).trim().slice(0, 500) : null;
	const cutPercent = body.cutPercent == null || body.cutPercent === "" ? AUCTION_DEFAULT_CUT_PERCENT : Number(body.cutPercent);
	if (!(cutPercent >= 0 && cutPercent <= 100)) return json({ error: "The cut must be between 0 and 100%." }, 400);
	const hostName = String(body.hostName || "").trim() || null;
	if (hostName && !MC_USERNAME.test(hostName)) return json({ error: "The host's name doesn't look like a Minecraft username." }, 400);
	// where to drop off the shulker, e.g. "/pw auction" (empty = that default)
	const dropOff = String(body.dropOff || "").trim().slice(0, 100) || null;
	if (!title) return json({ error: "Give the auction a title." }, 400);
	if (!AUCTION_TYPES.has(type)) return json({ error: "Type must be dutch or regular." }, 400);
	if (!AUCTION_WORLDS.has(world)) return json({ error: "World must be Firefly or Honeybee." }, 400);
	if (isNaN(at.getTime())) return json({ error: "Set the auction date and time." }, 400);
	if (!AUCTION_STATUSES.has(status)) return json({ error: "Unknown status." }, 400);
	if (!(perPersonLimit > 0) || !(totalLimit > 0)) return json({ error: "Both item limits must be at least 1." }, 400);

	if (body.id) {
		const existing = await env.DB.prepare("SELECT id FROM auctions WHERE id = ?").bind(String(body.id)).first();
		if (!existing) return json({ error: "Auction not found" }, 404);
		await env.DB.prepare("UPDATE auctions SET title = ?, type = ?, hostName = ?, dropOff = ?, world = ?, auctionAt = ?, status = ?, perPersonLimit = ?, totalLimit = ?, cutPercent = ?, notes = ? WHERE id = ?")
			.bind(title, type, hostName, dropOff, world, at.toISOString(), status, perPersonLimit, totalLimit, cutPercent, notes, existing.id).run();
		return json({ ok: true, id: existing.id });
	}
	const id = newId();
	await env.DB.prepare(
		"INSERT INTO auctions (id, title, type, hostName, dropOff, world, auctionAt, status, perPersonLimit, totalLimit, cutPercent, notes, accessCode, createdAt, createdBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
	).bind(id, title, type, hostName, dropOff, world, at.toISOString(), status, perPersonLimit, totalLimit, cutPercent, notes, newAuctionCode(), new Date().toISOString(), auth.admin.username).run();
	return json({ ok: true, id });
}

async function handleAdminAuctionItems(request, env) {
	const auth = await requireAdminAuth(request, env, "auctions");
	if (!auth.ok) return auth.response;
	const auctionId = new URL(request.url).searchParams.get("auctionId") || "";
	const { results } = await env.DB.prepare("SELECT * FROM auctionItems WHERE auctionId = ? ORDER BY lower(mcUsername), batchId, createdAt").bind(auctionId).all();
	return json({ items: results });
}

// POST /admin/auctions/remove-picture {itemId} ("auctions"): takes the picture
// off a player's own item (pictures aren't checked before they show up).
async function handleAdminAuctionRemovePicture(request, env) {
	const auth = await requireAdminAuth(request, env, "auctions");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const item = await env.DB.prepare("SELECT id, rareId FROM auctionItems WHERE id = ?").bind(String(body.itemId || "")).first();
	if (!item || !item.rareId.startsWith("custom-")) return json({ error: "That isn't a player's own item." }, 404);
	await env.SNAPSHOTS.delete(`auction-images/${item.id}.png`);
	await env.DB.prepare("UPDATE auctionItems SET texture = NULL, updatedAt = ? WHERE id = ?").bind(new Date().toISOString(), item.id).run();
	return json({ ok: true });
}

// POST /admin/auctions/item-price {itemId, startDia, minDia?} ("auctions") — the
// host changes an entry's price (same rules as entering one: a regular auction
// has one price, a Dutch one needs a lowest limit below the starting bid).
// Setting a price on a "let the host pick" entry turns that off.
async function handleAdminAuctionItemPrice(request, env) {
	const auth = await requireAdminAuth(request, env, "auctions");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const item = await env.DB.prepare("SELECT * FROM auctionItems WHERE id = ?").bind(String(body.itemId || "")).first();
	if (!item) return json({ error: "Item not found" }, 404);
	const r = await setAuctionItemPrice(env, item, body.startDia, body.minDia);
	if (r.error) return json({ error: r.error }, 400);
	return json({ ok: true, ...r, hostPicks: 0 });
}

/**
 * Sets an entry's price (shared by the admin page and the mod's /info <price>):
 * a regular auction has one price, a Dutch one needs a lowest limit below the
 * starting bid. Turns "let the host pick" off. Returns {error} or {startDia, minDia}.
 */
async function setAuctionItemPrice(env, item, startIn, minIn) {
	const auction = await env.DB.prepare("SELECT type FROM auctions WHERE id = ?").bind(item.auctionId).first();
	const startDia = Math.round(Number(startIn));
	let minDia = Math.round(Number(minIn));
	if (!(startDia > 0)) return { error: "Enter a starting price." };
	if (auction && auction.type === "regular") minDia = startDia;
	else {
		if (!(minDia > 0)) return { error: "Enter a lowest limit." };
		if (minDia >= startDia) return { error: "The lowest limit must be below the starting bid." };
	}
	await env.DB.prepare("UPDATE auctionItems SET startDia = ?, minDia = ?, hostPicks = 0, updatedAt = ? WHERE id = ?")
		.bind(startDia, minDia, new Date().toISOString(), item.id).run();
	return { startDia, minDia };
}

async function handleAdminAuctionResult(request, env) {
	const auth = await requireAdminAuth(request, env, "auctions");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const item = await env.DB.prepare("SELECT * FROM auctionItems WHERE id = ?").bind(String(body.itemId || "")).first();
	if (!item) return json({ error: "Item not found" }, 404);
	const status = String(body.status || "");
	if (!AUCTION_ITEM_STATUSES.has(status)) return json({ error: "Unknown status." }, 400);

	const r = await setAuctionItemResult(env, item, status, body.soldDia);
	if (r.error) return json({ error: r.error }, 400);
	return json({ ok: true, ...r });
}

// ---------------- short links (sctp.nl/<slug>) ----------------
//
// Admins with "shortLinks" make sctp.nl/<slug> redirect to any page on the
// site or any other website (404.html looks the slug up via GET /short-link before showing anything).
// Slugs can't take the name of a real top-level page.
const SHORT_LINK_SLUG = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SHORT_LINK_RESERVED = new Set([
	"404", "account", "admin", "admin-forms", "auction", "auctionadmin", "bug", "collection", "content-2.0", "data", "docs", "docs-src",
	"f", "index", "items", "list", "mapart", "marketplace", "onboarding", "privacy", "rare-dle", "register", "report", "reset-password",
	"roadmap", "s", "scripts", "search", "secret-santa", "stats", "store", "suggest", "themes", "verify", "verify-link", "world",
	"themes", "favicon.ico", "robots.txt", "cname",
]);

/**
 * A short link's target: a page on sctp.nl as a path ("/auction/?x=1#y"; full
 * sctp.nl URLs are shortened to that), or any other website's http(s) URL.
 * Null when it's neither (e.g. javascript: links).
 */
function cleanShortLinkTarget(input) {
	let t = String(input || "").trim();
	if (!t || /[\s<>"]/.test(t) || t.length > 500) return null;
	const own = /^(?:https?:\/\/)?(?:www\.)?sctp\.nl(\/.*)?$/i.exec(t);
	if (own) t = own[1] || "/";
	if (t.startsWith("/")) return t.startsWith("//") ? null : t;
	// another website: a real http(s) URL with a host
	if (!/^https?:\/\//i.test(t) && /^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(t)) t = "https://" + t;
	try {
		const u = new URL(t);
		return (u.protocol === "https:" || u.protocol === "http:") && u.hostname.includes(".") ? u.href : null;
	} catch (e) {
		return null;
	}
}

async function handleResolveShortLink(request, env, ctx) {
	const slug = String(new URL(request.url).searchParams.get("slug") || "").toLowerCase();
	if (!SHORT_LINK_SLUG.test(slug)) return json({ error: "Not found" }, 404);
	const row = await env.DB.prepare("SELECT target FROM shortLinks WHERE slug = ?").bind(slug).first();
	if (!row) return json({ error: "Not found" }, 404);
	ctx.waitUntil(env.DB.prepare("UPDATE shortLinks SET clicks = clicks + 1 WHERE slug = ?").bind(slug).run());
	return json({ target: row.target });
}

async function handleAdminListShortLinks(request, env) {
	const auth = await requireAdminAuth(request, env, "shortLinks");
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare("SELECT * FROM shortLinks ORDER BY createdAt DESC").all();
	return json({ links: results });
}

async function handleAdminSaveShortLink(request, env) {
	const auth = await requireAdminAuth(request, env, "shortLinks");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const slug = String(body.slug || "").trim().toLowerCase().replace(/^\/+|\/+$/g, "");
	const target = cleanShortLinkTarget(body.target);
	const previous = body.previousSlug ? String(body.previousSlug).toLowerCase() : null;
	if (!SHORT_LINK_SLUG.test(slug)) return json({ error: "The short name can use letters, numbers, - and _ (up to 40), and must start with a letter or number." }, 400);
	if (SHORT_LINK_RESERVED.has(slug)) return json({ error: "sctp.nl/" + slug + " is already a page on the site. Pick another name." }, 400);
	if (!target) return json({ error: "Enter a page on sctp.nl (e.g. /auction/) or a full web address (e.g. https://discord.gg/...)." }, 400);
	if (target.replace(/[?#].*$/, "").replace(/^\/+|\/+$/g, "").toLowerCase() === slug) return json({ error: "A short link can't point at itself." }, 400);
	const now = new Date().toISOString();
	const taken = await env.DB.prepare("SELECT slug FROM shortLinks WHERE slug = ?").bind(slug).first();
	if (taken && slug !== previous) return json({ error: "sctp.nl/" + slug + " already exists." }, 409);
	if (previous && previous !== slug) await env.DB.prepare("DELETE FROM shortLinks WHERE slug = ?").bind(previous).run();
	await env.DB.prepare(
		`INSERT INTO shortLinks (slug, target, createdAt, createdBy, updatedAt, clicks) VALUES (?, ?, ?, ?, ?, 0)
		 ON CONFLICT(slug) DO UPDATE SET target = excluded.target, updatedAt = excluded.updatedAt`
	).bind(slug, target, now, auth.admin.username, now).run();
	return json({ ok: true, slug, target });
}

async function handleAdminDeleteShortLink(request, env) {
	const auth = await requireAdminAuth(request, env, "shortLinks");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	await env.DB.prepare("DELETE FROM shortLinks WHERE slug = ?").bind(String(body.slug || "").toLowerCase()).run();
	return json({ ok: true });
}

// ---------------- Firefly world map (/world) ----------------
//
// View-only map of the whole Firefly world, made from Xaero's World Map files
// (map data by Firebluster). Tiles live in R2 under world/firefly/<version>/
// <level>/<x>_<z>.webp: level 0 is one region (512 blocks) at 1 px per block,
// each level up covers twice as much. /world/tiles.json on the site lists
// which tiles exist. Uploads come from the local tiler with WORLD_TILE_KEY.
const WORLD_TILE_PATH = /^\/world-tiles\/(v\d+)\/([0-7])\/(\d{1,3})_(\d{1,3})\.webp$/;

async function handleWorldTile(request, env, ctx) {
	const url = new URL(request.url);
	if (request.method === "POST" && url.pathname === "/world-tiles/upload") return handleWorldTileUpload(request, env);
	const m = WORLD_TILE_PATH.exec(url.pathname);
	if (request.method !== "GET" || !m) return json({ error: "Not found" }, 404);
	const cache = caches.default;
	const hit = await cache.match(request);
	if (hit) return hit;
	const obj = await env.SNAPSHOTS.get(`world/firefly/${m[1]}/${m[2]}/${m[3]}_${m[4]}.webp`);
	if (!obj) return new Response("Not found", { status: 404, headers: { ...corsHeaders(), "Cache-Control": "public, max-age=3600" } });
	const res = new Response(obj.body, {
		headers: { ...corsHeaders(), "Content-Type": "image/webp", "Cache-Control": "public, max-age=31536000, immutable" },
	});
	ctx.waitUntil(cache.put(request, res.clone()));
	return res;
}

// POST /world-tiles/upload (Bearer WORLD_TILE_KEY): a batch of tiles, each
// [u16 name length][name "v1/3/10_12.webp"][u32 size][webp bytes].
async function handleWorldTileUpload(request, env) {
	if (!env.WORLD_TILE_KEY || !isAuthorized(request, env.WORLD_TILE_KEY)) return json({ error: "Unauthorized" }, 401);
	const buf = new Uint8Array(await request.arrayBuffer());
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	let p = 0, n = 0;
	const puts = [];
	while (p < buf.length) {
		const nameLen = view.getUint16(p); p += 2;
		const name = new TextDecoder().decode(buf.subarray(p, p + nameLen)); p += nameLen;
		const size = view.getUint32(p); p += 4;
		if (!/^v\d+\/[0-7]\/\d{1,3}_\d{1,3}\.webp$/.test(name) || p + size > buf.length) return json({ error: "Bad tile " + name }, 400);
		puts.push(env.SNAPSHOTS.put("world/firefly/" + name, buf.slice(p, p + size), { httpMetadata: { contentType: "image/webp" } }));
		p += size; n++;
		if (n > 100) return json({ error: "At most 100 tiles per batch" }, 400);
	}
	await Promise.all(puts);
	return json({ ok: true, stored: n });
}

// ---------------- in-game auction hosting (SCTP mod) ----------------
//
// The mod signs in with the player's Minecraft name (POST /mod/auction-login,
// trusted like /mod/login, no sctp.nl account needed). A player can run an
// auction in-game when they're its host (auctions.hostName) or added it with
// its code from the auction admin page (auctionModAccess). In game: /sold,
// /unsold and /info on the held item, /auction <username> to enter a held
// shulker, and an Auctions screen with every lot and the payouts.

const MOD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
// /sold and /unsold work from an hour before the auction starts until it's finished.
const AUCTION_LIVE_EARLY_MS = 60 * 60 * 1000;

function newAuctionCode() {
	const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	return [...bytes].map((b) => abc[b % abc.length]).join("");
}
function cleanAuctionCode(s) { return String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); }

async function handleModAuctionLogin(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const username = String(body.username || "").trim();
	if (!MC_USERNAME.test(username)) return json({ error: "Bad login request." }, 400);
	const token = newToken();
	const now = new Date();
	const expiresAt = new Date(now.getTime() + MOD_SESSION_TTL_MS).toISOString();
	await env.DB.prepare("INSERT INTO modSessions (token, mcUsername, createdAt, expiresAt) VALUES (?, ?, ?, ?)").bind(token, username, now.toISOString(), expiresAt).run();
	// tidy up old sessions now and then
	if (Math.random() < 0.05) await env.DB.prepare("DELETE FROM modSessions WHERE expiresAt < ?").bind(now.toISOString()).run();
	return json({ token, mcUsername: username, expiresAt });
}

async function requireModUser(request, env) {
	const auth = request.headers.get("Authorization") || "";
	const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
	if (!token) return { ok: false, response: json({ error: "Not signed in", code: "login" }, 401) };
	const s = await env.DB.prepare("SELECT * FROM modSessions WHERE token = ?").bind(token).first();
	if (!s || Date.parse(s.expiresAt) < Date.now()) return { ok: false, response: json({ error: "Not signed in", code: "login" }, 401) };
	return { ok: true, mcUsername: s.mcUsername, mcKey: s.mcUsername.toLowerCase().replace(/^\./, "") };
}

function auctionIsLive(a, now = Date.now()) {
	return a.status !== "finished" && !a.deletedAt && now >= Date.parse(a.auctionAt) - AUCTION_LIVE_EARLY_MS;
}

function auctionForMod(a, mcKey) {
	return {
		...auctionPublic(a),
		isHost: !!a.hostName && a.hostName.toLowerCase().replace(/^\./, "") === mcKey,
		live: auctionIsLive(a),
		canEnter: a.status !== "finished" && !a.deletedAt,
	};
}

/** The auction, if this Minecraft player may run it in-game; else null. */
async function modAuction(env, mcKey, auctionId) {
	const a = await env.DB.prepare("SELECT * FROM auctions WHERE id = ? AND deletedAt IS NULL").bind(String(auctionId || "")).first();
	if (!a) return null;
	if (a.hostName && a.hostName.toLowerCase().replace(/^\./, "") === mcKey) return a;
	const access = await env.DB.prepare("SELECT 1 AS x FROM auctionModAccess WHERE auctionId = ? AND mcKey = ?").bind(a.id, mcKey).first();
	return access ? a : null;
}

async function handleModAuctions(request, env) {
	const auth = await requireModUser(request, env);
	if (!auth.ok) return auth.response;
	const { results } = await env.DB.prepare(
		`SELECT a.*,
		   (SELECT COUNT(*) FROM auctionItems i WHERE i.auctionId = a.id AND i.status != 'removed') AS itemCount,
		   (SELECT COUNT(*) FROM auctionItems i WHERE i.auctionId = a.id AND i.status = 'sold') AS soldCount
		 FROM auctions a
		 WHERE a.deletedAt IS NULL AND (lower(ltrim(a.hostName, '.')) = ? OR a.id IN (SELECT auctionId FROM auctionModAccess WHERE mcKey = ?))
		 ORDER BY a.auctionAt DESC LIMIT 30`
	).bind(auth.mcKey, auth.mcKey).all();
	return json({
		mcUsername: auth.mcUsername,
		auctions: results.map((a) => ({ ...auctionForMod(a, auth.mcKey), itemCount: a.itemCount, soldCount: a.soldCount })),
	});
}

async function handleModAuctionAddCode(request, env) {
	const auth = await requireModUser(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const code = cleanAuctionCode(body.code);
	if (code.length < 4) return json({ error: "Enter the code from the auction admin page." }, 400);
	const a = await env.DB.prepare("SELECT * FROM auctions WHERE accessCode = ? AND deletedAt IS NULL").bind(code).first();
	if (!a) return json({ error: "No auction has that code." }, 404);
	await env.DB.prepare("INSERT OR IGNORE INTO auctionModAccess (auctionId, mcKey, addedAt) VALUES (?, ?, ?)").bind(a.id, auth.mcKey, new Date().toISOString()).run();
	return json({ ok: true, auction: auctionForMod(a, auth.mcKey) });
}

function auctionItemForMod(i) {
	return {
		id: i.id, batchId: i.batchId, seller: i.mcUsername, rareId: i.rareId, itemName: i.itemName, texture: i.texture || null, quantity: i.quantity || 1,
		startDia: i.startDia, minDia: i.minDia, hostPicks: !!i.hostPicks, estimateDia: i.estimateDia,
		status: i.status, soldDia: i.soldDia, cutDia: i.cutDia, payoutDia: i.payoutDia, createdAt: i.createdAt,
	};
}

async function handleModAuctionItems(request, env) {
	const auth = await requireModUser(request, env);
	if (!auth.ok) return auth.response;
	const a = await modAuction(env, auth.mcKey, new URL(request.url).searchParams.get("auctionId"));
	if (!a) return json({ error: "You don't have access to that auction." }, 403);
	const { results } = await env.DB.prepare("SELECT * FROM auctionItems WHERE auctionId = ? AND status != 'removed' ORDER BY createdAt, lower(mcUsername)").bind(a.id).all();
	return json({ auction: auctionForMod(a, auth.mcKey), items: results.map(auctionItemForMod) });
}

/**
 * Sets an entry's outcome: sold (with a price, cut and payout), unsold, or back
 * to entered. Tells the player when the outcome changed. Shared by the admin
 * page and the mod. Returns {error} or {soldDia, cutDia, payoutDia}.
 */
async function setAuctionItemResult(env, item, status, soldIn) {
	const auction = await env.DB.prepare("SELECT title, cutPercent FROM auctions WHERE id = ?").bind(item.auctionId).first();
	let soldDia = null, cutDia = null, payoutDia = null;
	if (status === "sold") {
		soldDia = Math.round(Number(soldIn));
		if (!(soldDia > 0)) return { error: "Enter what it sold for." };
		cutDia = auctionCut(soldDia, auction ? auction.cutPercent : null);
		payoutDia = soldDia - cutDia;
	}
	await env.DB.prepare("UPDATE auctionItems SET status = ?, soldDia = ?, cutDia = ?, payoutDia = ?, updatedAt = ? WHERE id = ?")
		.bind(status, soldDia, cutDia, payoutDia, new Date().toISOString(), item.id).run();

	// Tell the player (if they linked an account) — only when the outcome actually changed.
	const changed = status !== item.status || soldDia !== item.soldDia;
	if (item.accountId && changed && (status === "sold" || status === "unsold")) {
		const where = auction ? ` at ${auction.title}` : "";
		const message = status === "sold"
			? `Your ${item.quantity > 1 ? item.quantity + "× " : ""}${item.itemName} sold for ${fmtDia(soldDia)}${where}. After our cut (${fmtDia(cutDia)}) you receive ${fmtDia(payoutDia)}.`
			: `Your ${item.quantity > 1 ? item.quantity + "× " : ""}${item.itemName} didn't sell${where}. ${item.quantity > 1 ? "They" : "It"} will be returned to you.`;
		await notifyAccount(env, item.accountId, "auctionResult", message, item.id);
	}
	return { soldDia, cutDia, payoutDia };
}

async function handleModAuctionResult(request, env) {
	const auth = await requireModUser(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const item = await env.DB.prepare("SELECT * FROM auctionItems WHERE id = ?").bind(String(body.itemId || "")).first();
	if (!item || item.status === "removed") return json({ error: "That lot isn't in this auction." }, 404);
	const a = await modAuction(env, auth.mcKey, item.auctionId);
	if (!a) return json({ error: "You don't have access to that auction." }, 403);
	const status = String(body.status || "");
	if (!["sold", "unsold", "entered"].includes(status)) return json({ error: "Unknown status." }, 400);
	if (a.status === "finished") return json({ error: "This auction is finished." }, 400);
	if (status !== "entered" && !auctionIsLive(a)) return json({ error: "This auction hasn't started yet." }, 400);
	const r = await setAuctionItemResult(env, item, status, body.soldDia);
	if (r.error) return json({ error: r.error }, 400);
	const updated = await env.DB.prepare("SELECT * FROM auctionItems WHERE id = ?").bind(item.id).first();
	return json({ ok: true, item: auctionItemForMod(updated), previous: { status: item.status, soldDia: item.soldDia } });
}

// POST /mod/auctions/price {itemId, startDia, minDia?}: the host sets a lot's price in-game (/info <price>).
async function handleModAuctionPrice(request, env) {
	const auth = await requireModUser(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const item = await env.DB.prepare("SELECT * FROM auctionItems WHERE id = ?").bind(String(body.itemId || "")).first();
	if (!item || item.status === "removed") return json({ error: "That lot isn't in this auction." }, 404);
	const a = await modAuction(env, auth.mcKey, item.auctionId);
	if (!a) return json({ error: "You don't have access to that auction." }, 403);
	if (a.status === "finished") return json({ error: "This auction is finished." }, 400);
	if (item.status !== "entered") return json({ error: "That lot is already " + item.status + "." }, 400);
	const r = await setAuctionItemPrice(env, item, body.startDia, body.minDia);
	if (r.error) return json({ error: r.error }, 400);
	const updated = await env.DB.prepare("SELECT * FROM auctionItems WHERE id = ?").bind(item.id).first();
	return json({ ok: true, item: auctionItemForMod(updated) });
}

/**
 * POST /mod/auctions/enter {auctionId, mcUsername, items: [{name, count}], mode?}
 * The host enters a held shulker for a player. Items are matched to rares by
 * name; counts of the same rare are one lot. When that player already has
 * entries, the first call returns them with needsChoice, and the mod asks:
 * add (keep theirs and add these), override (replace theirs) or merge (only
 * add rares they don't have yet). New lots are "let the host pick".
 */
async function handleModAuctionEnter(request, env) {
	const auth = await requireModUser(request, env);
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const a = await modAuction(env, auth.mcKey, body.auctionId);
	if (!a) return json({ error: "You don't have access to that auction." }, 403);
	if (a.status === "finished") return json({ error: "This auction is finished." }, 400);
	const mcUsername = String(body.mcUsername || "").trim();
	if (!MC_USERNAME.test(mcUsername)) return json({ error: "That doesn't look like a Minecraft username." }, 400);

	const catalog = await getRareCatalog();
	const byNorm = new Map();
	for (const r of catalog.items) { const k = santaNorm(r.name); if (k && !byNorm.has(k)) byNorm.set(k, r); }
	const counts = new Map(), unknown = [];
	for (const it of Array.isArray(body.items) ? body.items : []) {
		const name = String(it && it.name || "").trim();
		const count = Math.max(1, Math.min(9999, Math.round(Number(it && it.count)) || 1));
		const rare = byNorm.get(santaNorm(name));
		if (!rare) { if (name && !unknown.includes(name)) unknown.push(name); continue; }
		counts.set(rare.id, { rare, count: (counts.get(rare.id) ? counts.get(rare.id).count : 0) + count });
	}
	const incoming = [...counts.values()].map((c) => ({ rareId: c.rare.id, itemName: c.rare.name, quantity: c.count }));
	if (!incoming.length) return json({ error: unknown.length ? "None of the items in this shulker are rares SCTP knows." : "The shulker is empty.", unknown }, 400);

	const { results: existingRows } = await env.DB.prepare(
		"SELECT * FROM auctionItems WHERE auctionId = ? AND lower(mcUsername) = lower(?) AND status != 'removed'"
	).bind(a.id, mcUsername).all();
	const mode = String(body.mode || "");
	if (existingRows.length && !["add", "override", "merge"].includes(mode)) {
		return json({ needsChoice: true, existing: existingRows.map(auctionItemForMod), incoming, unknown });
	}
	let toAdd = incoming;
	const stmts = [];
	if (mode === "override") {
		const touched = existingRows.filter((r) => r.status !== "entered");
		if (touched.length) return json({ error: `${mcUsername} already has ${touched.length} lot${touched.length === 1 ? "" : "s"} sold or unsold here, so their entries can't be replaced. Use merge or add.` }, 400);
		for (const r of existingRows) stmts.push(env.DB.prepare("UPDATE auctionItems SET status = 'removed', updatedAt = ? WHERE id = ?").bind(new Date().toISOString(), r.id));
	} else if (mode === "merge") {
		const have = new Set(existingRows.map((r) => r.rareId));
		toAdd = incoming.filter((x) => !have.has(x.rareId));
		if (!toAdd.length) return json({ ok: true, added: [], skipped: incoming.length, unknown, message: `Everything in this shulker is already entered for ${mcUsername}.` });
	}
	if (stmts.length) await env.DB.batch(stmts);
	const account = await env.DB.prepare("SELECT id FROM admins WHERE mcVerified = 1 AND lower(ltrim(mcUsername, '.')) = lower(ltrim(?, '.'))").bind(mcUsername).first();
	const result = await saveAuctionItems(env, a, mcUsername, account ? account.id : null, toAdd.map((x) => ({ rareId: x.rareId, quantity: x.quantity, hostPicks: true })));
	if (result.error) return json({ error: result.error }, 400);
	// same shape as GET /mod/auctions/items (the mod reads hostPicks as a boolean)
	const added = result.saved.map((x) => ({ ...x, seller: mcUsername, hostPicks: !!x.hostPicks, status: "entered" }));
	return json({ ok: true, added, skipped: incoming.length - toAdd.length, replaced: mode === "override" ? existingRows.length : 0, unknown, linkedToAccount: !!account });
}

// POST /admin/auctions/delete {id} ("auctions"): takes an auction out of the
// admin menu and the in-game list. It's set to finished; its entries and
// results stay for price estimates and players' My Auctions.
async function handleAdminDeleteAuction(request, env) {
	const auth = await requireAdminAuth(request, env, "auctions");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const now = new Date().toISOString();
	const r = await env.DB.prepare("UPDATE auctions SET deletedAt = ?, status = 'finished' WHERE id = ? AND deletedAt IS NULL").bind(now, String(body.id || "")).run();
	if (!r.meta || !r.meta.changes) return json({ error: "Auction not found" }, 404);
	return json({ ok: true });
}

// GET /rares/base-items (public, cached) -> {rareId: "minecraft:elytra", ...}
// The Minecraft item each rare is most often listed as in scanned shops, so
// rares can be searched by base item. Rares never seen in a shop are missing.
async function handleRareBaseItems(request, env, ctx) {
	return cachedGet(request, ctx, 6 * 3600, async () => {
		const catalog = await getRareCatalog();
		const want = new Map();
		for (const r of catalog.items) { const k = santaNorm(r.name); if (k) want.set(k, r.id); }
		const { results } = await env.DB.prepare(
			"SELECT itemName, baseItem, COUNT(*) AS n FROM listings WHERE baseItem IS NOT NULL AND baseItem != '' AND " + STATS_SELLER_SQL + " GROUP BY itemName, baseItem"
		).all();
		const tally = new Map();
		for (const row of results) {
			const id = want.get(santaNorm(row.itemName));
			if (!id) continue;
			if (!tally.has(id)) tally.set(id, new Map());
			const t = tally.get(id);
			t.set(row.baseItem, (t.get(row.baseItem) || 0) + row.n);
		}
		const current = {};
		for (const [id, t] of tally) current[id] = [...t].sort((x, y) => y[1] - x[1])[0][0];
		// Sticky: a rare keeps its last known base item while nobody has it listed, so the
		// library's Base item filter (and the treasure hunt's "Same Bones") doesn't shift daily
		const now = new Date().toISOString();
		const stmts = Object.entries(current).map(([id, base]) => env.DB.prepare(
			"INSERT INTO rareBaseKnown (rareId, baseItem, firstSeenAt, seenAt) VALUES (?, ?, ?, ?) ON CONFLICT(rareId) DO UPDATE SET baseItem = excluded.baseItem, seenAt = excluded.seenAt"
		).bind(id, base, now, now));
		for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
		const out = {};
		const known = await env.DB.prepare("SELECT rareId, baseItem FROM rareBaseKnown").all();
		for (const row of known.results) if (catalog.byId.has(row.rareId)) out[row.rareId] = row.baseItem;
		return out;
	});
}

/**
 * The rares on one base item, A to Z, as the library lists them: now, and as they were
 * `hoursAgo` hours back (the library's list is cached for up to 6 hours).
 */
async function rareBaseNames(env, base, hoursAgo) {
	const catalog = await getRareCatalog();
	const { results } = await env.DB.prepare("SELECT rareId, firstSeenAt FROM rareBaseKnown WHERE baseItem = ?").bind(base).all();
	const cutoff = new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString();
	const names = (rows) => rows.map((r) => catalog.byId.get(r.rareId)).filter(Boolean).map((r) => r.name).sort((a, b) => a.localeCompare(b));
	return { now: names(results), before: names(results.filter((r) => r.firstSeenAt <= cutoff)) };
}

// ---------------- Secret Santa (Firefly only) ----------------
//
// /secret-santa/ (sign-up form), /secret-santa/reveal/#<token> (who you're
// making a gift for) and /secret-santa/admin/ (permission "secretSanta").
// Migration 0053 has the tables. Signing in is optional: signed-in players
// can edit their entry until sign-ups close and import their wishlist. Pairs
// are one loop per value pool (high 48 DB+, low 16 DB+; "both" is in each),
// so nobody gives to themselves and, with 3+ people, nobody just swaps.
// Gifts stay anonymous: the reveal page never shows who is making yours.

const SANTA_POOLS = ["high", "low"];
const SANTA_CATEGORIES = new Set(["high", "low", "both"]);
// "changes" = Needs changes: handed in, but not accepted yet (statusNote says why).
const SANTA_GIFT_STATUSES = ["unsubmitted", "confirmed", "submitted", "changes", "placed"];
// a gift has been handed in (it may still need changes)
const santaGiftMade = (status) => status === "submitted" || status === "changes" || status === "placed";
const SANTA_MAX_EXCLUDES = 5;
const SANTA_MAX_WISHES = 20;
const SANTA_ABOUT_MAX = 500;
const SANTA_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SANTA_WORLD = "Firefly";

/** Midnight at the start of a Dutch calendar day ("2026-11-01"), as a UTC timestamp. */
function santaDayStart(date) {
	const [y, m, d] = date.split("-").map(Number);
	const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Amsterdam", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
	let t = Date.UTC(y, m - 1, d);
	for (let i = 0; i < 2; i++) {
		const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
		const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
		t -= wall - Date.UTC(y, m - 1, d);
	}
	return t;
}
function santaDayEnd(date) {
	const [y, m, d] = date.split("-").map(Number);
	return santaDayStart(new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10));
}

function santaPhase(ev, now = Date.now()) {
	if (now < santaDayStart(ev.signupOpenDate)) return "before";
	if (!ev.closedEarlyAt && now < santaDayEnd(ev.signupCloseDate)) return "signups";
	if (now < santaDayEnd(ev.giftsDueDate)) return "making";
	if (now < santaDayStart(ev.openDate)) return "waiting";
	return "opened";
}

function santaEventPublic(ev) {
	const phase = santaPhase(ev);
	return {
		id: ev.id, world: ev.world, signupOpenDate: ev.signupOpenDate, signupCloseDate: ev.signupCloseDate,
		giftsDueDate: ev.giftsDueDate, openDate: ev.openDate, dropOff: ev.dropOff || null,
		closedEarly: !!ev.closedEarlyAt, pairsGenerated: !!ev.pairsGeneratedAt, phase, accepting: phase === "signups",
		signupsCloseAt: new Date(ev.closedEarlyAt ? Date.parse(ev.closedEarlyAt) : santaDayEnd(ev.signupCloseDate)).toISOString(),
		giftsDueAt: new Date(santaDayEnd(ev.giftsDueDate)).toISOString(),
		openAt: new Date(santaDayStart(ev.openDate)).toISOString(),
	};
}

async function santaCurrentEvent(env) {
	return env.DB.prepare("SELECT * FROM santaEvents ORDER BY id DESC LIMIT 1").first();
}

function santaParse(json, fallback) {
	try { const v = JSON.parse(json || ""); return v == null ? fallback : v; } catch (e) { return fallback; }
}

function santaPools(category) {
	return category === "both" ? ["high", "low"] : category === "high" ? ["high"] : category === "low" ? ["low"] : [];
}

/**
 * Checks and tidies what the form sent. Returns {error} or {value: {discord,
 * category, excludes, wishlist, about}}. Catalog items are re-read from the
 * catalog so names and pictures can't be made up.
 */
async function santaCleanEntry(env, body, mcUsername) {
	const discord = String(body.discord || "").trim().slice(0, 64);
	if (!discord) return { error: "Enter your Discord username." };
	const category = String(body.category || "");
	if (!SANTA_CATEGORIES.has(category)) return { error: "Choose a gift category." };

	const excludes = [];
	for (const raw of Array.isArray(body.excludes) ? body.excludes : []) {
		const name = String(raw || "").trim();
		if (!name) continue;
		if (!MC_USERNAME.test(name)) return { error: `"${name.slice(0, 20)}" doesn't look like a Minecraft username.` };
		const low = name.toLowerCase();
		if (low === mcUsername.toLowerCase()) continue;
		if (!excludes.includes(low)) excludes.push(low);
	}
	if (excludes.length > SANTA_MAX_EXCLUDES) return { error: `You can list at most ${SANTA_MAX_EXCLUDES} people not to be matched with.` };

	const wishIn = Array.isArray(body.wishlist) ? body.wishlist : [];
	if (wishIn.length > SANTA_MAX_WISHES) return { error: `Your wishlist can have at most ${SANTA_MAX_WISHES} items.` };
	const catalog = wishIn.some((w) => w && w.kind === "rare") ? await getRareCatalog() : null;
	const mapartIds = wishIn.filter((w) => w && w.kind === "mapart").map((w) => String(w.id || ""));
	const maparts = new Map();
	for (const chunk of chunkArray(mapartIds, 80)) {
		const { results } = await env.DB.prepare(
			`SELECT id, title, imageHash FROM maparts WHERE world = ? AND id IN (${chunk.map(() => "?").join(",")})`
		).bind(SANTA_WORLD, ...chunk).all();
		for (const m of results) maparts.set(m.id, m);
	}
	const wishlist = [];
	const seen = new Set();
	for (const w of wishIn) {
		if (!w || typeof w !== "object") continue;
		let item = null;
		if (w.kind === "rare") {
			const r = catalog.byId.get(String(w.id || ""));
			if (r) item = { kind: "rare", id: r.id, name: r.name, texture: r.texture || null };
		} else if (w.kind === "mapart") {
			const m = maparts.get(String(w.id || ""));
			if (m) item = { kind: "mapart", id: m.id, name: m.title, imageHash: m.imageHash || null };
		} else if (w.kind === "item") {
			const baseItem = String(w.baseItem || "").toLowerCase();
			const name = String(w.name || "").trim().slice(0, 80);
			const texture = String(w.texture || "");
			if (/^minecraft:[a-z0-9_]{1,60}$/.test(baseItem) && name) {
				item = { kind: "item", baseItem, name, texture: /^\/items\/textures\/[A-Za-z0-9_.-]{1,100}$/.test(texture) ? texture : null };
			}
		} else if (w.kind === "text") {
			const text = String(w.text || "").trim().replace(/\s+/g, " ").slice(0, 100);
			if (text) item = { kind: "text", text };
		}
		if (!item) continue;
		const key = JSON.stringify([item.kind, item.id || item.baseItem || "", String(item.name || item.text || "").toLowerCase()]);
		if (seen.has(key)) continue;
		seen.add(key);
		wishlist.push(item);
	}
	const about = String(body.about || "").trim().slice(0, SANTA_ABOUT_MAX) || null;
	return { value: { discord, category, excludes, wishlist, about } };
}

function santaEntryPublic(e, full) {
	const out = {
		id: e.id, mcUsername: e.mcUsername, mcVerified: !!e.mcVerified, signedIn: !!e.accountId,
		discord: e.discord, category: e.category, excludes: santaParse(e.excludes, []),
		wishlist: santaParse(e.wishlist, []), about: e.about || "", createdAt: e.createdAt, updatedAt: e.updatedAt,
		confirmedAt: e.confirmedAt || null,
	};
	if (full) {
		out.revealToken = e.revealToken; out.addedBy = e.addedBy || null;
		out.dmCheckAt = e.dmCheckAt || null; out.dmAssignedAt = e.dmAssignedAt || null;
	}
	return out;
}

// ---- pairs ----

function santaShuffle(a) {
	for (let i = a.length - 1; i > 0; i--) {
		const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
		[a[i], a[j]] = [a[j], a[i]];
	}
	return a;
}

/** Neither of them asked not to be matched with the other. */
function santaCanGive(a, b) {
	if (a.id === b.id) return false;
	const ea = santaParse(a.excludes, []), eb = santaParse(b.excludes, []);
	return !ea.includes(b.mcUsername.toLowerCase()) && !eb.includes(a.mcUsername.toLowerCase());
}

/**
 * One random loop through everyone in `people` (giver -> next person). `avoid`
 * is a Set of "giverId>recipientId" pairs to stay away from if possible (the
 * other pool's pairs, so someone in both pools gets two different people).
 * Returns [[giver, recipient], ...] or null when exclusions make it impossible.
 */
function santaLoop(people, avoid) {
	const n = people.length;
	if (n < 2) return null;
	const ok = (a, b, soft) => santaCanGive(a, b) && (!soft || !avoid.has(a.id + ">" + b.id));
	const asPairs = (order) => order.map((p, i) => [p, order[(i + 1) % n]]);
	if (n === 2) return ok(people[0], people[1]) && ok(people[1], people[0]) ? asPairs(people) : null;
	for (const soft of [true, false]) {
		for (let t = 0; t < 3000; t++) {
			const order = santaShuffle(people.slice());
			if (order.every((p, i) => ok(p, order[(i + 1) % n], soft))) return asPairs(order);
		}
	}
	// Lots of exclusions: search properly (random order, bounded).
	let steps = 0;
	const order = [people[0]], used = new Set([people[0].id]);
	const extend = () => {
		if (++steps > 200000) return false;
		const last = order[order.length - 1];
		if (order.length === n) return ok(last, order[0]);
		for (const next of santaShuffle(people.filter((p) => !used.has(p.id)))) {
			if (!ok(last, next)) continue;
			order.push(next); used.add(next.id);
			if (extend()) return true;
			order.pop(); used.delete(next.id);
		}
		return false;
	};
	return extend() ? asPairs(order) : null;
}

async function santaLoad(env, eventId) {
	const { results: entries } = await env.DB.prepare("SELECT * FROM santaEntries WHERE eventId = ? ORDER BY lower(mcUsername)").bind(eventId).all();
	const { results: gifts } = await env.DB.prepare("SELECT * FROM santaGifts WHERE eventId = ?").bind(eventId).all();
	return { entries, gifts };
}

/** Why a pool can't be paired: who's in it and who they excluded. */
function santaLoopError(pool, people) {
	if (people.length < 2) return `The ${pool === "high" ? "high value" : "low value"} pool needs at least 2 people (it has ${people.length}).`;
	const ex = people.filter((p) => santaParse(p.excludes, []).length)
		.map((p) => `${p.mcUsername} (not with ${santaParse(p.excludes, []).join(", ")})`);
	return `Couldn't make a loop for the ${pool === "high" ? "high value" : "low value"} pool that respects everyone's "don't match me with" list.` +
		(ex.length ? " People with exclusions: " + ex.join("; ") + "." : "");
}

async function santaRun(env, stmts) {
	for (const c of chunkArray(stmts.map((s) => env.DB.prepare(s.sql).bind(...s.args)), 90)) await env.DB.batch(c);
}

/**
 * Fixes pairs that break someone's "don't match me with" list (after a
 * removal, a category change or an edited list) by moving one person to
 * another spot in the loop. `next` maps giver -> recipient and is changed in
 * place. Moves that change the recipient of a gift that's already submitted
 * are only used when nothing else works. Returns the pairs it couldn't fix.
 */
function santaRepair(next, byId, status) {
	const made = (id) => santaGiftMade(status.get(id));
	const pred = (id) => { for (const [k, v] of next) if (v === id) return k; return null; };
	const ok = (a, b) => a !== b && santaCanGive(byId.get(a), byId.get(b));
	for (let round = 0; round < 20; round++) {
		const bad = [...next].find(([a, b]) => !ok(a, b));
		if (!bad) return [];
		const [x, y] = bad;
		let best = null;
		// move y (x then gives to y's recipient) or move x (x's giver then gives to y)
		for (const mover of [y, x]) {
			const before = pred(mover), after = next.get(mover);
			if (before === null || after === undefined || before === after) continue;
			for (const [u, v] of next) {
				if (u === mover || v === mover || u === before) continue;
				if (!ok(before, after) || !ok(u, mover) || !ok(mover, v)) continue;
				const cost = [before, u, mover].filter(made).length;
				if (!best || cost < best.cost || (cost === best.cost && Math.random() < 0.5)) best = { mover, before, after, u, v, cost };
			}
		}
		if (!best) return [[x, y]];
		next.set(best.before, best.after);
		next.set(best.u, best.mover);
		next.set(best.mover, best.v);
	}
	return [...next].filter(([a, b]) => !ok(a, b));
}

/**
 * Brings the loops in line after an entry changed or left (newCategory null):
 * takes it out of pools it's no longer in (whoever gave to it now gives to
 * its person), then repairs any pair that breaks a "don't match me with"
 * list. Returns notes for the admin about every gift whose person changed.
 */
async function santaSyncPools(env, eventId, entryId, newCategory) {
	const { entries, gifts } = await santaLoad(env, eventId);
	const byId = new Map(entries.map((e) => [e.id, e]));
	const keep = new Set(santaPools(newCategory));
	const name = (id) => (byId.get(id) || {}).mcUsername || "Someone";
	const stmts = [], notes = [];
	for (const pool of SANTA_POOLS) {
		const old = gifts.filter((g) => g.pool === pool);
		if (!old.length) continue;
		const next = new Map(old.map((g) => [g.giverId, g.recipientId]));
		const status = new Map(old.map((g) => [g.giverId, g.status]));
		if (!keep.has(pool) && (next.has(entryId) || old.some((g) => g.recipientId === entryId))) {
			const out = next.get(entryId);
			const into = old.find((g) => g.recipientId === entryId);
			next.delete(entryId);
			if (into) {
				if (out === undefined || out === into.giverId) { next.delete(into.giverId); notes.push(`${name(into.giverId)} has no pair in the ${pool} value pool now. Fit them in or regenerate.`); }
				else next.set(into.giverId, out);
			}
		}
		const left = santaRepair(next, byId, status);
		for (const [a, b] of left) notes.push(`${name(a)} → ${name(b)} in the ${pool} value pool goes against a "don't match me with" list and couldn't be fixed automatically. Regenerate this pool.`);

		for (const g of old) {
			if (!next.has(g.giverId)) {
				if (g.giverId !== entryId || keep.has(pool)) continue;
				stmts.push({ sql: "DELETE FROM santaGifts WHERE eventId = ? AND pool = ? AND giverId = ?", args: [eventId, pool, g.giverId] });
			} else if (next.get(g.giverId) !== g.recipientId) {
				stmts.push({ sql: "UPDATE santaGifts SET recipientId = ? WHERE eventId = ? AND pool = ? AND giverId = ?", args: [next.get(g.giverId), eventId, pool, g.giverId] });
				notes.push(`${name(g.giverId)} now makes the ${pool} value gift for ${name(next.get(g.giverId))}` +
					(santaGiftMade(g.status) ? ` (careful: their gift is already ${g.status === "changes" ? "handed in" : g.status})` : "") + ".");
			}
		}
		// givers left without a pair (a loop of two that lost one person)
		for (const g of old) {
			if (g.giverId !== entryId && !next.has(g.giverId)) stmts.push({ sql: "DELETE FROM santaGifts WHERE eventId = ? AND pool = ? AND giverId = ?", args: [eventId, pool, g.giverId] });
		}
	}
	await santaRun(env, stmts);
	return notes;
}

// ---- value + where to buy (wishlist items) ----

const santaNorm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9']/g, "");

async function santaItemValue(env, item) {
	if (item.kind === "rare") {
		const catalog = await getRareCatalog();
		const rare = catalog.byId.get(item.id);
		if (!rare) return { value: null, basis: null };
		const est = await auctionEstimate(env, rare, SANTA_WORLD);
		return { value: est.value, basis: est.basis };
	}
	if (item.kind === "item") {
		const { results } = await env.DB.prepare(
			"SELECT price, currency, stackSize FROM listings WHERE world = ? AND baseItem = ? AND lower(itemName) = lower(?) AND lower(currency) != 'display' AND " + STATS_SELLER_SQL
		).bind(SANTA_WORLD, item.baseItem, item.name).all();
		const per = results.map((r) => priceInDiamonds(r) / (r.stackSize || 1)).filter((p) => isFinite(p) && p > 0);
		const sold = (await soldPricesByKey(env, salesItemKey(item.baseItem, item.name))).filter((p) => p.world === SANTA_WORLD);
		const est = blendValue(sold, per, "on " + SANTA_WORLD);
		return { value: est.value, basis: est.basis };
	}
	return { value: null, basis: null };
}

/** Firefly shops and marketplace posts selling a wishlist item, cheapest first. */
async function santaWhereToBuy(env, item, marketplace) {
	let rows = [];
	if (item.kind === "rare") {
		const word = String(item.name).split(/[^A-Za-z0-9']+/).sort((a, b) => b.length - a.length)[0] || item.name;
		const { results } = await env.DB.prepare(
			"SELECT * FROM listings WHERE world = ? AND itemName LIKE ? AND lower(currency) != 'display' AND " + STATS_SELLER_SQL
		).bind(SANTA_WORLD, `%${word}%`).all();
		rows = results.filter((r) => santaNorm(r.itemName) === santaNorm(item.name));
	} else if (item.kind === "item") {
		const { results } = await env.DB.prepare(
			"SELECT * FROM listings WHERE world = ? AND baseItem = ? AND lower(itemName) = lower(?) AND lower(currency) != 'display' AND " + STATS_SELLER_SQL
		).bind(SANTA_WORLD, item.baseItem, item.name).all();
		rows = results;
	}
	const perItem = (r) => priceInDiamonds(r) / (r.stackSize || 1);
	const shops = rows.sort((a, b) => perItem(a) - perItem(b)).slice(0, 8).map((r) => ({
		id: r.id || null, seller: r.seller, priceLabel: r.priceLabel, stackSize: r.stackSize, amount: r.amount,
		position: r.position, lastSeen: r.lastSeen, perItemDia: Math.round(perItem(r) * 100) / 100,
	}));
	const target = item.kind === "text" ? "" : santaNorm(item.name);
	const posts = !target ? [] : marketplace.filter((m) => m.type === "selling" && m.world === SANTA_WORLD && santaNorm(m.itemName) === target).slice(0, 5).map((m) => ({
		id: m.id, seller: m.seller, quantity: m.quantity,
		askingPrice: m.askingPrice, askingCurrency: m.askingCurrency, startingBid: m.startingBid, startingBidCurrency: m.startingBidCurrency,
	}));
	return { shops, shopCount: rows.length, posts };
}

// ---- public endpoints ----

async function handleSantaEvent(request, env) {
	const ev = await santaCurrentEvent(env);
	if (!ev) return json({ event: null });
	const { results } = await env.DB.prepare("SELECT category, COUNT(*) AS n FROM santaEntries WHERE eventId = ? GROUP BY category").bind(ev.id).all();
	const counts = { total: 0, high: 0, low: 0, both: 0 };
	for (const r of results) { counts[r.category] = r.n; counts.total += r.n; }
	return json({ event: santaEventPublic(ev), counts });
}

async function handleSantaValue(request, env, ctx) {
	return cachedGet(request, ctx, 600, async () => {
		const p = new URL(request.url).searchParams;
		const kind = p.get("kind");
		if (kind === "rare") return santaItemValue(env, { kind, id: p.get("id") || "" });
		if (kind === "item") return santaItemValue(env, { kind, baseItem: String(p.get("baseItem") || "").toLowerCase(), name: p.get("name") || "" });
		return { value: null, basis: null };
	});
}

/** The signed-in player's entry for this year (by account, or their verified Minecraft name). */
async function santaFindMine(env, ev, admin) {
	let e = await env.DB.prepare("SELECT * FROM santaEntries WHERE eventId = ? AND accountId = ?").bind(ev.id, admin.id).first();
	if (!e && admin.mcVerified && admin.mcUsername) {
		e = await env.DB.prepare("SELECT * FROM santaEntries WHERE eventId = ? AND lower(mcUsername) = lower(?) AND accountId IS NULL").bind(ev.id, admin.mcUsername).first();
	}
	return e;
}

async function handleSantaMine(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	const ev = await santaCurrentEvent(env);
	if (!ev) return json({ entry: null });
	const e = await santaFindMine(env, ev, auth.admin);
	return json({
		entry: e ? santaEntryPublic(e, false) : null,
		revealToken: e ? e.revealToken : null,
		account: { mcUsername: auth.admin.mcUsername || null, mcVerified: !!auth.admin.mcVerified, discord: auth.admin.contactDiscord || null },
	});
}

async function handleSantaSignup(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const ev = await santaCurrentEvent(env);
	if (!ev || santaPhase(ev) !== "signups") return json({ error: "Sign-ups aren't open right now." }, 400);
	if (body.agreed !== true) return json({ error: "Please confirm the rules first." }, 400);

	// Signing in is optional; it lets them edit later.
	let admin = null;
	if ((request.headers.get("Authorization") || "").startsWith("Bearer ")) {
		const auth = await requireAnyAdmin(request, env);
		if (!auth.ok) return json({ error: "Your sign-in has expired. Sign in again, or reload the page to continue without signing in." }, 401);
		admin = auth.admin;
	}
	const verifiedName = admin && admin.mcVerified && admin.mcUsername ? admin.mcUsername : null;
	const mcUsername = verifiedName || String(body.mcUsername || "").trim();
	if (!MC_USERNAME.test(mcUsername)) return json({ error: "That doesn't look like a Minecraft username." }, 400);

	const clean = await santaCleanEntry(env, body, mcUsername);
	if (clean.error) return json({ error: clean.error }, 400);
	const v = clean.value;
	const now = new Date().toISOString();

	let existing = admin ? await santaFindMine(env, ev, admin) : null;
	const sameName = await env.DB.prepare("SELECT * FROM santaEntries WHERE eventId = ? AND lower(mcUsername) = lower(?)").bind(ev.id, mcUsername).first();
	if (!existing && sameName) {
		return json({ error: admin
			? `${sameName.mcUsername} is already signed up. If that's you, sign in with the account linked to that Minecraft name to change it.`
			: `${sameName.mcUsername} is already signed up. Sign in to change your entry.` }, 409);
	}
	if (existing && sameName && sameName.id !== existing.id) {
		return json({ error: `${sameName.mcUsername} is already signed up by someone else.` }, 409);
	}

	if (existing) {
		// once you've been given your person, your entry is locked
		const assigned = await env.DB.prepare("SELECT 1 AS x FROM santaGifts WHERE eventId = ? AND giverId = ? LIMIT 1").bind(ev.id, existing.id).first();
		if (assigned) return json({ error: "You've been given your person, so your entry can't be changed anymore." }, 409);
		await env.DB.prepare(
			`UPDATE santaEntries SET mcUsername = ?, accountId = ?, mcVerified = ?, discord = ?, category = ?, excludes = ?, wishlist = ?, about = ?, updatedAt = ? WHERE id = ?`
		).bind(mcUsername, admin.id, verifiedName ? 1 : 0, v.discord, v.category, JSON.stringify(v.excludes), JSON.stringify(v.wishlist), v.about, now, existing.id).run();
		if (ev.pairsGeneratedAt) await santaSyncPools(env, ev.id, existing.id, v.category);
		const e = await env.DB.prepare("SELECT * FROM santaEntries WHERE id = ?").bind(existing.id).first();
		return json({ ok: true, updated: true, entry: santaEntryPublic(e, false), event: santaEventPublic(ev) });
	}

	const id = newId();
	await env.DB.prepare(
		`INSERT INTO santaEntries (id, eventId, mcUsername, accountId, mcVerified, discord, category, excludes, wishlist, about, revealToken, createdAt, updatedAt, confirmedAt)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	).bind(id, ev.id, mcUsername, admin ? admin.id : null, verifiedName ? 1 : 0, v.discord, v.category, JSON.stringify(v.excludes),
		JSON.stringify(v.wishlist), v.about, newToken(), now, now, now).run();
	const e = await env.DB.prepare("SELECT * FROM santaEntries WHERE id = ?").bind(id).first();
	return json({ ok: true, updated: false, entry: santaEntryPublic(e, false), revealToken: e.revealToken, linkedToAccount: !!admin, event: santaEventPublic(ev) });
}

async function handleSantaWithdraw(request, env) {
	const auth = await requireAnyAdmin(request, env);
	if (!auth.ok) return auth.response;
	const ev = await santaCurrentEvent(env);
	if (!ev || santaPhase(ev) !== "signups") return json({ error: "Sign-ups are closed. Ask a Secret Santa admin to take you out." }, 400);
	const e = await santaFindMine(env, ev, auth.admin);
	if (!e) return json({ error: "You're not signed up." }, 404);
	await santaSyncPools(env, ev.id, e.id, null);
	await env.DB.prepare("DELETE FROM santaEntries WHERE id = ?").bind(e.id).run();
	return json({ ok: true });
}

async function handleSantaReveal(request, env) {
	const token = new URL(request.url).searchParams.get("token") || "";
	if (!/^[0-9a-f]{64}$/.test(token)) return json({ error: "This link isn't valid." }, 404);
	const me = await env.DB.prepare("SELECT * FROM santaEntries WHERE revealToken = ?").bind(token).first();
	if (!me) return json({ error: "This link isn't valid (anymore). Ask a Secret Santa admin for yours." }, 404);
	const ev = await env.DB.prepare("SELECT * FROM santaEvents WHERE id = ?").bind(me.eventId).first();
	const out = { event: santaEventPublic(ev), you: { mcUsername: me.mcUsername, category: me.category }, assignments: [] };
	const { results: gifts } = await env.DB.prepare("SELECT * FROM santaGifts WHERE eventId = ? AND giverId = ?").bind(ev.id, me.id).all();
	// Nobody assigned to you yet: the link is where you change your entry
	// (POST /secret-santa/update). Once you have someone, it shows them and
	// the entry is locked.
	if (!gifts.length) {
		out.editable = true;
		out.entry = santaEntryPublic(me, false);
		out.canWithdraw = santaPhase(ev) === "signups";
		return json(out);
	}
	let marketplace = null;
	const claimsFor = new Map(); // recipientId -> Map(wishKey -> giverId)
	for (const pool of SANTA_POOLS) {
		const g = gifts.find((x) => x.pool === pool);
		if (!g) {
			if (santaPools(me.category).includes(pool)) out.assignments.push({ pool, recipient: null, status: null });
			continue;
		}
		const r = await env.DB.prepare("SELECT * FROM santaEntries WHERE id = ?").bind(g.recipientId).first();
		if (!r) continue;
		if (marketplace === null) {
			const { results } = await env.DB.prepare(
				`SELECT ml.*, a.username AS accountUsername, a.mcUsername AS accountMcUsername FROM marketplaceListings ml JOIN admins a ON a.id = ml.accountId
				 WHERE ml.status = 'active' AND ml.expiresAt > ? AND ml.world = ?`
			).bind(new Date().toISOString(), SANTA_WORLD).all();
			marketplace = results.map((m) => ({ ...m, seller: m.accountMcUsername || m.accountUsername }));
		}
		if (!claimsFor.has(r.id)) claimsFor.set(r.id, await santaWishClaims(env, ev.id, r.id));
		const claims = claimsFor.get(r.id);
		const otherSanta = await env.DB.prepare("SELECT 1 FROM santaGifts WHERE eventId = ? AND recipientId = ? AND giverId != ? LIMIT 1").bind(ev.id, r.id, me.id).first();
		const wishlist = [];
		for (const w of santaParse(r.wishlist, [])) {
			const key = santaWishKey(w);
			const by = claims.get(key);
			const item = { ...w, key, claim: by ? (by === me.id ? "you" : "other") : null };
			if (w.kind === "rare" || w.kind === "item") {
				Object.assign(item, await santaItemValue(env, w), await santaWhereToBuy(env, w, marketplace));
			} else if (w.kind === "mapart") {
				const m = await env.DB.prepare("SELECT * FROM maparts WHERE id = ?").bind(w.id).first();
				if (m) Object.assign(item, { slug: m.slug, artist: m.artist || null, whereToBuy: m.whereToBuy || null, notForSale: !!m.notForSale, price: m.price == null ? null : m.price, imageHash: m.imageHash || w.imageHash || null });
				item.posts = marketplace.filter((p) => p.type === "selling" && santaNorm(p.itemName) === santaNorm(w.name)).slice(0, 5)
					.map((p) => ({ id: p.id, seller: p.seller, quantity: p.quantity, askingPrice: p.askingPrice, askingCurrency: p.askingCurrency, startingBid: p.startingBid, startingBidCurrency: p.startingBidCurrency }));
			}
			wishlist.push(item);
		}
		out.assignments.push({
			pool, status: g.status, statusUpdatedAt: g.statusUpdatedAt || null,
			statusNote: g.status === "changes" ? g.statusNote || null : null,
			recipient: { mcUsername: r.mcUsername, about: r.about || "", wishlist, otherSanta: !!otherSanta },
		});
	}
	return json(out);
}

// Same key as santa.js's wishKey(): kind|id-or-baseItem|lowercase name.
function santaWishKey(w) {
	return `${w.kind}|${w.id || w.baseItem || ""}|${String((w.kind === "text" ? w.text : w.name) || "").toLowerCase()}`;
}

// Map(wishKey -> giverId) of this person's checked-off wishes, counting only
// givers who still make a gift for them (pairs can be regenerated).
async function santaWishClaims(env, eventId, recipientId) {
	const { results } = await env.DB.prepare(
		`SELECT c.wishKey, c.giverId FROM santaWishClaims c WHERE c.eventId = ? AND c.recipientId = ?
		 AND EXISTS (SELECT 1 FROM santaGifts g WHERE g.eventId = c.eventId AND g.giverId = c.giverId AND g.recipientId = c.recipientId)`
	).bind(eventId, recipientId).all();
	return new Map(results.map((c) => [c.wishKey, c.giverId]));
}

// POST /secret-santa/wish-claim {token, pool, key, claimed}: through their
// reveal link, a giver checks off (or un-checks) a wish of the person they
// make a gift for, so that person's other Secret Santa sees it's taken.
async function handleSantaWishClaim(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const token = String(body.token || "");
	if (!/^[0-9a-f]{64}$/.test(token)) return json({ error: "This link isn't valid." }, 404);
	const me = await env.DB.prepare("SELECT * FROM santaEntries WHERE revealToken = ?").bind(token).first();
	if (!me) return json({ error: "This link isn't valid (anymore). Ask a Secret Santa admin for yours." }, 404);
	const g = await env.DB.prepare("SELECT * FROM santaGifts WHERE eventId = ? AND pool = ? AND giverId = ?").bind(me.eventId, String(body.pool || ""), me.id).first();
	if (!g) return json({ error: "You don't have a person in that pool." }, 404);
	const r = await env.DB.prepare("SELECT id, wishlist FROM santaEntries WHERE id = ?").bind(g.recipientId).first();
	const key = String(body.key || "");
	if (!r || !santaParse(r.wishlist, []).some((w) => santaWishKey(w) === key)) return json({ error: "That isn't on their wishlist (anymore). Reload the page." }, 404);

	const claims = await santaWishClaims(env, me.eventId, r.id);
	const by = claims.get(key);
	if (body.claimed) {
		if (by && by !== me.id) return json({ error: "Their other Secret Santa is already getting this one.", claim: "other" }, 409);
		// a claim left by someone who no longer gives to them doesn't count
		await env.DB.prepare("INSERT OR REPLACE INTO santaWishClaims (eventId, recipientId, wishKey, giverId, claimedAt) VALUES (?, ?, ?, ?, ?)")
			.bind(me.eventId, r.id, key, me.id, new Date().toISOString()).run();
		return json({ ok: true, claim: "you" });
	}
	if (by === me.id) {
		await env.DB.prepare("DELETE FROM santaWishClaims WHERE eventId = ? AND recipientId = ? AND wishKey = ? AND giverId = ?").bind(me.eventId, r.id, key, me.id).run();
	}
	return json({ ok: true, claim: by && by !== me.id ? "other" : null });
}

// POST /secret-santa/update {token, discord, category, excludes, wishlist, about}
//   or {token, confirm: true} ("I'm still playing") or {token, withdraw: true}. Changes an entry through its personal link, until
// someone has been assigned to it (then it's locked). The Minecraft name never
// changes here. Withdrawing works while sign-ups are open.
async function handleSantaUpdate(request, env) {
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const token = String(body.token || "");
	if (!/^[0-9a-f]{64}$/.test(token)) return json({ error: "This link isn't valid." }, 404);
	const me = await env.DB.prepare("SELECT * FROM santaEntries WHERE revealToken = ?").bind(token).first();
	if (!me) return json({ error: "This link isn't valid (anymore). Ask a Secret Santa admin for yours." }, 404);
	const ev = await env.DB.prepare("SELECT * FROM santaEvents WHERE id = ?").bind(me.eventId).first();
	const assigned = await env.DB.prepare("SELECT 1 AS x FROM santaGifts WHERE eventId = ? AND giverId = ? LIMIT 1").bind(ev.id, me.id).first();
	if (assigned) return json({ error: "You've been given your person, so your entry can't be changed anymore. Reload the page to see who it is." }, 409);

	if (body.confirm === true) {
		await env.DB.prepare("UPDATE santaEntries SET confirmedAt = ? WHERE id = ?").bind(new Date().toISOString(), me.id).run();
		const e = await env.DB.prepare("SELECT * FROM santaEntries WHERE id = ?").bind(me.id).first();
		return json({ ok: true, entry: santaEntryPublic(e, false) });
	}

	if (body.withdraw === true) {
		if (santaPhase(ev) !== "signups") return json({ error: "Sign-ups are closed. Ask a Secret Santa admin to take you out." }, 400);
		await santaSyncPools(env, ev.id, me.id, null);
		await env.DB.prepare("DELETE FROM santaEntries WHERE id = ?").bind(me.id).run();
		return json({ ok: true, withdrawn: true });
	}

	const clean = await santaCleanEntry(env, body, me.mcUsername);
	if (clean.error) return json({ error: clean.error }, 400);
	const v = clean.value;
	await env.DB.prepare(
		"UPDATE santaEntries SET discord = ?, category = ?, excludes = ?, wishlist = ?, about = ?, updatedAt = ?, confirmedAt = ? WHERE id = ?"
	).bind(v.discord, v.category, JSON.stringify(v.excludes), JSON.stringify(v.wishlist), v.about, new Date().toISOString(), new Date().toISOString(), me.id).run();
	if (ev.pairsGeneratedAt) await santaSyncPools(env, ev.id, me.id, v.category);
	const e = await env.DB.prepare("SELECT * FROM santaEntries WHERE id = ?").bind(me.id).first();
	return json({ ok: true, entry: santaEntryPublic(e, false), event: santaEventPublic(ev) });
}

// ---- admin (permission "secretSanta") ----

async function santaAdminEvent(env, body) {
	const id = String(body.eventId || "");
	const ev = id ? await env.DB.prepare("SELECT * FROM santaEvents WHERE id = ?").bind(id).first() : await santaCurrentEvent(env);
	return ev;
}

// ---- the Secret Santa Discord bot ----
// A bot run on an admin's own computer (santa-bot/, not in the repo) that DMs
// players their check-in or "your recipient has been assigned" message. It
// signs in with the SANTA_BOT_SECRET Worker secret, nothing else.
const SANTA_DM_TYPES = { check: "dmCheckAt", assigned: "dmAssignedAt" };

// GET /secret-santa/bot/entries: the current event's players, with whether
// they've been given someone and which messages they've been sent.
async function handleSantaBotEntries(request, env) {
	if (!isAuthorized(request, env.SANTA_BOT_SECRET)) return json({ error: "Unauthorized" }, 401);
	const ev = await santaCurrentEvent(env);
	if (!ev) return json({ event: null, entries: [] });
	const { entries, gifts } = await santaLoad(env, ev.id);
	const givers = new Set(gifts.map((g) => g.giverId));
	// gifts they still have to hand in (for the bot's gift reminders)
	const pending = {};
	for (const g of gifts) if (g.status !== "submitted" && g.status !== "placed") pending[g.giverId] = (pending[g.giverId] || 0) + 1;
	// which of their gifts (pools) have been handed in (for the bot's gift-received DM)
	const received = {};
	for (const g of gifts) if (g.status === "submitted" || g.status === "placed") (received[g.giverId] ||= []).push(g.pool);
	// when a gift of theirs was last marked "Needs changes" (for the bot's changes DM)
	const changes = {};
	for (const g of gifts) {
		if (g.status !== "changes") continue;
		const at = g.statusUpdatedAt || ev.createdAt || "1970-01-01T00:00:00.000Z";
		if (!changes[g.giverId] || at > changes[g.giverId]) changes[g.giverId] = at;
	}
	return json({
		event: { id: ev.id, phase: santaPhase(ev) },
		entries: entries.map((e) => ({
			id: e.id, mcUsername: e.mcUsername, discord: e.discord || "", revealToken: e.revealToken,
			confirmedAt: e.confirmedAt || null, assigned: givers.has(e.id), giftsPending: pending[e.id] || 0,
			changesAt: changes[e.id] || null, giftsReceived: (received[e.id] || []).sort(),
			dmCheckAt: e.dmCheckAt || null, dmAssignedAt: e.dmAssignedAt || null,
			discordId: e.discordId || null, discordIdFor: e.discordIdFor || null,
		})),
	});
}

// GET /secret-santa/bot/pairs: who gives to whom, per pool, for the current
// event (same key as the bot). Used by the Secret Santa Helper client addon to
// /trust the recipient of each gift box, which carries the giver's name.
async function handleSantaBotPairs(request, env) {
	if (!isAuthorized(request, env.SANTA_BOT_SECRET)) return json({ error: "Unauthorized" }, 401);
	const ev = await santaCurrentEvent(env);
	if (!ev) return json({ event: null, pairs: [] });
	const { entries, gifts } = await santaLoad(env, ev.id);
	const byId = new Map(entries.map((e) => [e.id, e]));
	const pairs = [];
	for (const g of gifts) {
		const giver = byId.get(g.giverId), recipient = byId.get(g.recipientId);
		if (!giver || !recipient) continue;
		pairs.push({ pool: g.pool, giver: giver.mcUsername, recipient: recipient.mcUsername, status: g.status });
	}
	return json({ event: { id: ev.id, phase: santaPhase(ev) }, pairs });
}

// POST /secret-santa/bot/mark {id, type: "check"|"assigned", discordId?}
// Records that this message reached them (sent by the bot, or done by hand
// when discordId is left out). A discordId is remembered for next time.
async function handleSantaBotMark(request, env) {
	if (!isAuthorized(request, env.SANTA_BOT_SECRET)) return json({ error: "Unauthorized" }, 401);
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const col = SANTA_DM_TYPES[body.type];
	if (!col) return json({ error: "type must be check or assigned" }, 400);
	const ev = await santaCurrentEvent(env);
	const e = ev && await env.DB.prepare("SELECT id, discord FROM santaEntries WHERE id = ? AND eventId = ?").bind(String(body.id || ""), ev.id).first();
	if (!e) return json({ error: "Entry not found" }, 404);
	const now = new Date().toISOString();
	if (body.discordId != null) {
		if (!/^\d{15,21}$/.test(String(body.discordId))) return json({ error: "Invalid Discord user ID" }, 400);
		await env.DB.prepare(`UPDATE santaEntries SET ${col} = ?, discordId = ?, discordIdFor = ? WHERE id = ?`).bind(now, String(body.discordId), e.discord || "", e.id).run();
	} else {
		await env.DB.prepare(`UPDATE santaEntries SET ${col} = ? WHERE id = ?`).bind(now, e.id).run();
	}
	return json({ ok: true, at: now });
}

async function handleSantaAdminState(request, env) {
	const auth = await requireAdminAuth(request, env, "secretSanta");
	if (!auth.ok) return auth.response;
	const id = new URL(request.url).searchParams.get("eventId") || "";
	const { results: events } = await env.DB.prepare("SELECT id FROM santaEvents ORDER BY id DESC").all();
	const ev = id ? await env.DB.prepare("SELECT * FROM santaEvents WHERE id = ?").bind(id).first() : await santaCurrentEvent(env);
	if (!ev) return json({ events: events.map((e) => e.id), event: null, entries: [], gifts: [] });
	const { entries, gifts } = await santaLoad(env, ev.id);
	return json({
		events: events.map((e) => e.id), event: { ...santaEventPublic(ev), pairsGeneratedAt: ev.pairsGeneratedAt, closedEarlyAt: ev.closedEarlyAt },
		entries: entries.map((e) => santaEntryPublic(e, true)),
		gifts: gifts.map((g) => ({ pool: g.pool, giverId: g.giverId, recipientId: g.recipientId, status: g.status, statusUpdatedAt: g.statusUpdatedAt, statusNote: g.statusNote || null })),
	});
}

async function handleSantaAdminEvent(request, env) {
	const auth = await requireAdminAuth(request, env, "secretSanta");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const now = new Date().toISOString();

	if (body.action === "create") {
		const year = String(body.year || "");
		if (!/^20\d{2}$/.test(year)) return json({ error: "Enter a year like 2027." }, 400);
		if (await env.DB.prepare("SELECT id FROM santaEvents WHERE id = ?").bind(year).first()) return json({ error: `${year} already exists.` }, 409);
		await env.DB.prepare(
			"INSERT INTO santaEvents (id, world, signupOpenDate, signupCloseDate, giftsDueDate, openDate, dropOff, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
		).bind(year, SANTA_WORLD, `${year}-11-01`, `${year}-11-30`, `${year}-12-20`, `${year}-12-25`, "/pw xmas", now, now).run();
		return json({ ok: true, eventId: year });
	}

	const ev = await santaAdminEvent(env, body);
	if (!ev) return json({ error: "Event not found" }, 404);
	if (body.action === "close") {
		await env.DB.prepare("UPDATE santaEvents SET closedEarlyAt = ?, updatedAt = ? WHERE id = ?").bind(now, now, ev.id).run();
	} else if (body.action === "reopen") {
		if (Date.now() >= santaDayEnd(ev.signupCloseDate)) return json({ error: "The sign-up close date has passed. Move it later first, then reopen." }, 400);
		await env.DB.prepare("UPDATE santaEvents SET closedEarlyAt = NULL, updatedAt = ? WHERE id = ?").bind(now, ev.id).run();
	} else if (body.action === "save") {
		const d = {};
		for (const k of ["signupOpenDate", "signupCloseDate", "giftsDueDate", "openDate"]) {
			d[k] = String(body[k] || "");
			if (!SANTA_DATE.test(d[k]) || isNaN(Date.parse(d[k]))) return json({ error: "Every date needs to be filled in." }, 400);
		}
		if (!(d.signupOpenDate <= d.signupCloseDate && d.signupCloseDate <= d.giftsDueDate && d.giftsDueDate <= d.openDate)) {
			return json({ error: "The dates need to be in order: sign-ups open, sign-ups close, gifts due, gifts opened." }, 400);
		}
		const dropOff = String(body.dropOff || "").trim().slice(0, 80) || null;
		await env.DB.prepare(
			"UPDATE santaEvents SET signupOpenDate = ?, signupCloseDate = ?, giftsDueDate = ?, openDate = ?, dropOff = ?, updatedAt = ? WHERE id = ?"
		).bind(d.signupOpenDate, d.signupCloseDate, d.giftsDueDate, d.openDate, dropOff, now, ev.id).run();
	} else {
		return json({ error: "Unknown action" }, 400);
	}
	return json({ ok: true });
}

async function handleSantaAdminEntry(request, env) {
	const auth = await requireAdminAuth(request, env, "secretSanta");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const ev = await santaAdminEvent(env, body);
	if (!ev) return json({ error: "Event not found" }, 404);
	const now = new Date().toISOString();

	if (body.action === "confirm") {
		const e = await env.DB.prepare("SELECT id FROM santaEntries WHERE id = ? AND eventId = ?").bind(String(body.id || ""), ev.id).first();
		if (!e) return json({ error: "Entry not found" }, 404);
		await env.DB.prepare("UPDATE santaEntries SET confirmedAt = ? WHERE id = ?").bind(body.confirmed ? now : null, e.id).run();
		return json({ ok: true, confirmedAt: body.confirmed ? now : null });
	}

	if (body.action === "remove") {
		const e = await env.DB.prepare("SELECT * FROM santaEntries WHERE id = ? AND eventId = ?").bind(String(body.id || ""), ev.id).first();
		if (!e) return json({ error: "Entry not found" }, 404);
		const notes = await santaSyncPools(env, ev.id, e.id, null);
		await env.DB.prepare("DELETE FROM santaEntries WHERE id = ?").bind(e.id).run();
		return json({ ok: true, notes });
	}

	const mcUsername = String(body.mcUsername || "").trim();
	if (!MC_USERNAME.test(mcUsername)) return json({ error: "That doesn't look like a Minecraft username." }, 400);
	const clean = await santaCleanEntry(env, body, mcUsername);
	if (clean.error) return json({ error: clean.error }, 400);
	const v = clean.value;
	const sameName = await env.DB.prepare("SELECT id FROM santaEntries WHERE eventId = ? AND lower(mcUsername) = lower(?)").bind(ev.id, mcUsername).first();

	if (body.id) {
		const e = await env.DB.prepare("SELECT * FROM santaEntries WHERE id = ? AND eventId = ?").bind(String(body.id), ev.id).first();
		if (!e) return json({ error: "Entry not found" }, 404);
		if (sameName && sameName.id !== e.id) return json({ error: `${mcUsername} is already signed up.` }, 409);
		// a changed name is no longer the verified one
		const verified = e.mcVerified && e.mcUsername.toLowerCase() === mcUsername.toLowerCase() ? 1 : 0;
		await env.DB.prepare(
			"UPDATE santaEntries SET mcUsername = ?, mcVerified = ?, discord = ?, category = ?, excludes = ?, wishlist = ?, about = ?, updatedAt = ? WHERE id = ?"
		).bind(mcUsername, verified, v.discord, v.category, JSON.stringify(v.excludes), JSON.stringify(v.wishlist), v.about, now, e.id).run();
		const notes = ev.pairsGeneratedAt ? await santaSyncPools(env, ev.id, e.id, v.category) : [];
		return json({ ok: true, notes });
	}
	if (sameName) return json({ error: `${mcUsername} is already signed up.` }, 409);
	await env.DB.prepare(
		`INSERT INTO santaEntries (id, eventId, mcUsername, accountId, mcVerified, discord, category, excludes, wishlist, about, revealToken, addedBy, createdAt, updatedAt, confirmedAt)
		 VALUES (?, ?, ?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	).bind(newId(), ev.id, mcUsername, v.discord, v.category, JSON.stringify(v.excludes), JSON.stringify(v.wishlist), v.about, newToken(), auth.admin.username, now, now, now).run(); // a fresh entry counts as confirmed
	return json({ ok: true });
}

async function handleSantaAdminGenerate(request, env) {
	const auth = await requireAdminAuth(request, env, "secretSanta");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const ev = await santaAdminEvent(env, body);
	if (!ev) return json({ error: "Event not found" }, 404);
	const pools = SANTA_POOLS.includes(body.pool) ? [body.pool] : SANTA_POOLS;
	const { entries, gifts } = await santaLoad(env, ev.id);

	// Keep each giver's status (e.g. "confirmed": they still want to play) through a regenerate.
	const oldStatus = new Map(gifts.map((g) => [g.pool + "|" + g.giverId, g]));
	const loops = {};
	for (const pool of pools) {
		const people = entries.filter((e) => santaPools(e.category).includes(pool));
		if (!people.length) { loops[pool] = []; continue; }
		const other = SANTA_POOLS.find((p) => p !== pool);
		const avoid = new Set([
			...gifts.filter((g) => g.pool === other && !pools.includes(other)).map((g) => g.giverId + ">" + g.recipientId),
			...(loops[other] || []).map(([a, b]) => a.id + ">" + b.id),
		]);
		const loop = santaLoop(people, avoid);
		if (!loop) return json({ error: santaLoopError(pool, people) }, 400);
		loops[pool] = loop;
	}

	const now = new Date().toISOString();
	const stmts = [];
	for (const pool of pools) {
		stmts.push({ sql: "DELETE FROM santaGifts WHERE eventId = ? AND pool = ?", args: [ev.id, pool] });
		for (const [a, b] of loops[pool]) {
			const prev = oldStatus.get(pool + "|" + a.id);
			stmts.push({
				sql: "INSERT INTO santaGifts (eventId, pool, giverId, recipientId, status, statusUpdatedAt, statusNote) VALUES (?, ?, ?, ?, ?, ?, ?)",
				args: [ev.id, pool, a.id, b.id, prev ? prev.status : "unsubmitted", prev ? prev.statusUpdatedAt : null, prev ? prev.statusNote || null : null],
			});
			// new pairs: their "your recipient has been assigned" DM is unsent again
			stmts.push({ sql: "UPDATE santaEntries SET dmAssignedAt = NULL WHERE id = ?", args: [a.id] });
		}
	}
	// Making pairs closes sign-ups.
	stmts.push({
		sql: "UPDATE santaEvents SET pairsGeneratedAt = ?, closedEarlyAt = COALESCE(closedEarlyAt, ?), updatedAt = ? WHERE id = ?",
		args: [now, santaPhase(ev) === "signups" || santaPhase(ev) === "before" ? now : null, now, ev.id],
	});
	await santaRun(env, stmts);
	return json({ ok: true, pools: Object.fromEntries(pools.map((p) => [p, loops[p].length])) });
}

/** Adds someone without a pair into a pool's existing loop: A -> new -> B. */
async function handleSantaAdminFitIn(request, env) {
	const auth = await requireAdminAuth(request, env, "secretSanta");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const ev = await santaAdminEvent(env, body);
	if (!ev) return json({ error: "Event not found" }, 404);
	const pool = String(body.pool || "");
	if (!SANTA_POOLS.includes(pool)) return json({ error: "Unknown pool" }, 400);
	const { entries, gifts } = await santaLoad(env, ev.id);
	const byId = new Map(entries.map((e) => [e.id, e]));
	const n = byId.get(String(body.id || ""));
	if (!n || !santaPools(n.category).includes(pool)) return json({ error: "That person isn't in this pool." }, 400);
	const loop = gifts.filter((g) => g.pool === pool);
	if (loop.some((g) => g.giverId === n.id || g.recipientId === n.id)) return json({ error: `${n.mcUsername} already has a pair here.` }, 400);

	const stmts = [];
	let notes = [];
	if (!loop.length) {
		// nobody paired yet: pair with the one other unpaired person, if there's exactly one
		const others = entries.filter((e) => e.id !== n.id && santaPools(e.category).includes(pool));
		if (others.length !== 1) return json({ error: "Generate pairs for this pool instead." }, 400);
		const o = others[0];
		if (!santaCanGive(n, o) || !santaCanGive(o, n)) return json({ error: `${n.mcUsername} and ${o.mcUsername} asked not to be matched.` }, 400);
		stmts.push({ sql: "INSERT INTO santaGifts (eventId, pool, giverId, recipientId, status) VALUES (?, ?, ?, ?, 'unsubmitted')", args: [ev.id, pool, n.id, o.id] });
		stmts.push({ sql: "INSERT INTO santaGifts (eventId, pool, giverId, recipientId, status) VALUES (?, ?, ?, ?, 'unsubmitted')", args: [ev.id, pool, o.id, n.id] });
		notes.push(`${n.mcUsername} and ${o.mcUsername} make gifts for each other.`);
	} else {
		// prefer a giver whose gift isn't made yet, since their recipient changes
		const fits = santaShuffle(loop.filter((g) => santaCanGive(byId.get(g.giverId), n) && santaCanGive(n, byId.get(g.recipientId))));
		const g = fits.find((x) => x.status === "unsubmitted" || x.status === "confirmed") || null;
		if (!g) {
			return json({ error: fits.length
				? `Every place ${n.mcUsername} could go is next to someone whose gift is already submitted. Regenerate the pool instead.`
				: `${n.mcUsername} can't be placed without breaking someone's "don't match me with" list.` }, 400);
		}
		stmts.push({ sql: "UPDATE santaGifts SET recipientId = ? WHERE eventId = ? AND pool = ? AND giverId = ?", args: [n.id, ev.id, pool, g.giverId] });
		stmts.push({ sql: "INSERT INTO santaGifts (eventId, pool, giverId, recipientId, status) VALUES (?, ?, ?, ?, 'unsubmitted')", args: [ev.id, pool, n.id, g.recipientId] });
		notes.push(`${byId.get(g.giverId).mcUsername} now makes their gift for ${n.mcUsername}, and ${n.mcUsername} makes one for ${byId.get(g.recipientId).mcUsername}.`);
	}
	await santaRun(env, stmts);
	return json({ ok: true, notes });
}

async function handleSantaAdminGiftStatus(request, env) {
	const auth = await requireAdminAuth(request, env, "secretSanta");
	if (!auth.ok) return auth.response;
	let body;
	try { body = await request.json(); } catch (e) { return json({ error: "Invalid JSON body" }, 400); }
	const ev = await santaAdminEvent(env, body);
	if (!ev) return json({ error: "Event not found" }, 404);
	const status = String(body.status || "");
	if (!SANTA_GIFT_STATUSES.includes(status)) return json({ error: "Unknown status" }, 400);
	// "Needs changes" needs a reason (the giver sees it); other statuses drop it
	const note = status === "changes" ? String(body.note || "").trim().slice(0, 500) : null;
	if (status === "changes" && !note) return json({ error: "Say what needs to change: the giver sees it on their page." }, 400);
	const now = new Date().toISOString();
	const r = await env.DB.prepare("UPDATE santaGifts SET status = ?, statusUpdatedAt = ?, statusNote = ? WHERE eventId = ? AND pool = ? AND giverId = ?")
		.bind(status, now, note, ev.id, String(body.pool || ""), String(body.giverId || "")).run();
	if (!r.meta || !r.meta.changes) return json({ error: "Gift not found" }, 404);
	return json({ ok: true, status, statusUpdatedAt: now, statusNote: note });
}

// The Golden Shell treasure hunt lives in hunt.js; it gets the helpers it needs from here.
const hunt = makeHunt({
	json, requireAnyAdmin, requireAdminAuth, newToken, bufToHex, modUserPingHash, MC_USERNAME,
	raredleCompare, raredleTwinNote, raredlePixelHint, raredlePracticePool, RAREDLE_MAX_GUESSES, RAREDLE_PIXEL_STEPS, notifyAccount, rareBaseNames,
});

const ROUTES = [
	...hunt.routes,
	["POST", "/listings", handleUploadListings],
	["GET", "/listings", handleGetListings],
	["POST", "/reports", handleSubmitReport],
	["POST", "/suggestions", handleSubmitSuggestion],
	["GET", "/admin/suggestions", handleListSuggestions],
	["POST", "/admin/suggestions/delete", handleAdminDeleteSuggestion],
	["POST", "/bug-reports", handleSubmitBugReport],
	["GET", "/admin/bug-reports", handleListBugReports],
	["POST", "/admin/bug-reports/delete", handleAdminDeleteBugReport],
	["POST", "/player-reports", handleSubmitPlayerReport],
	["GET", "/admin/player-reports", handleListPlayerReports],
	["POST", "/admin/player-reports/resolve", handleAdminResolvePlayerReport],
	["POST", "/shared-shop-requests", handleSubmitSharedShopRequest],
	["GET", "/shared-shops", handleGetSharedShops],
	["GET", "/rare-items", handleGetRareItems],
	["GET", "/library", handleGetLibrary],
	["POST", "/library/mod-login", handleLibraryModLogin],
	["GET", "/library/staff/overview", handleLibraryStaffOverview],
	["GET", "/library/staff/history", handleLibraryStaffHistory],
	["POST", "/library/staff/barrels/add", handleLibraryStaffAdd],
	["POST", "/library/staff/barrels/remove", handleLibraryStaffRemove],
	["POST", "/library/staff/barrels/update", handleLibraryStaffUpdate],
	["POST", "/library/staff/checkout", handleLibraryStaffCheckout],
	["POST", "/library/staff/checkin", handleLibraryStaffCheckin],
	["POST", "/library/staff/write-off", handleLibraryStaffWriteOff],
	["POST", "/library/staff/scan", handleLibraryStaffScan],
	["POST", "/library/report", handleLibraryReport],
	["GET", "/faq", handleGetFaqPublic],
	["GET", "/roadmap", handleGetRoadmap],
	["GET", "/update-notice", handleGetUpdateNotice],
	["GET", "/admin/update-notice", handleAdminGetUpdateNotice],
	["POST", "/admin/update-notice/set", handleAdminSetUpdateNotice],
	["GET", "/site-notice", handleGetSiteNotice],
	["GET", "/maintenance", handleGetMaintenance],
	["GET", "/admin/maintenance", handleAdminGetMaintenance],
	["POST", "/admin/maintenance/set", handleAdminSetMaintenance],
	["GET", "/admin/site-notice", handleAdminGetSiteNotice],
	["POST", "/admin/site-notice/set", handleAdminSetSiteNotice],
	["GET", "/mod/join", handleModJoin],
	["GET", "/admin/mod-popup", handleAdminGetModPopup],
	["POST", "/admin/mod-popup/set", handleAdminSetModPopup],
	["POST", "/admin/listings/manual-add", handleAdminAddManualListings],
	["GET", "/admin/listings/manual", handleAdminListManualListings],
	["POST", "/admin/listings/manual-delete", handleAdminDeleteManualListing],
	["POST", "/admin/listings/delete-shop", handleAdminDeleteShopListings],
	["GET", "/items/history", handleGetItemHistory],
	["GET", "/stats/item", handleGetItemStats],
	["GET", "/stats/world", handleGetWorldStats],
	["GET", "/stats/mine", handleGetMyStats],
	["POST", "/admin/run-snapshot", handleAdminRunSnapshot],
	["GET", "/admin/snapshots", handleAdminSnapshots],
	["GET", "/admin/reports", handleListReports],
	["GET", "/admin/shared-shop-requests", handleListSharedShopRequests],
	["POST", "/admin/reports/resolve", handleResolveReport],
	["POST", "/admin/reports/approve-all", handleAdminApproveAllReports],
	["POST", "/admin/listings/remove", handleAdminRemoveListingDirect],
	["POST", "/admin/listings/ban", handleAdminBanListing],
	["GET", "/admin/listings/bans", handleAdminListBannedListings],
	["POST", "/admin/listings/unban", handleAdminUnbanListing],
	["POST", "/admin/shared-shop-requests/resolve", handleResolveSharedShopRequest],
	["GET", "/admin/faq", handleListFaq],
	["POST", "/admin/faq/add", handleAddFaq],
	["POST", "/admin/faq/update", handleUpdateFaq],
	["POST", "/admin/faq/delete", handleDeleteFaq],
	["POST", "/admin/login", handleAdminLogin],
	["POST", "/admin/admins/create", handleAdminCreateAdmin],
	["GET", "/admin/admins", handleAdminListAdmins],
	["POST", "/admin/admins/update-permissions", handleAdminUpdatePermissions],
	["POST", "/admin/admins/delete", handleAdminDeleteAdmin],
	["POST", "/admin/admins/change-password", handleAdminChangePassword],
	["GET", "/account/me", handleGetAccountMe],
	["POST", "/account/contact-info", handleSetAccountContactInfo],
	["POST", "/account/register/start", handleStartRegistration],
	["POST", "/account/register/direct", handleDirectRegistration],
	["GET", "/mapart", handleGetMapart],
	["GET", "/mapart/by-slug", handleGetMapartBySlug],
	["GET", "/mapart/image", handleGetMapartImage],
	["POST", "/mapart/upload", handleUploadMapart],
	["GET", "/mapart/mine", handleGetMyMapart],
	["POST", "/mapart/claim", handleClaimMapart],
	["POST", "/mapart/abandon", handleAbandonMapart],
	["POST", "/mapart/submit", handleSubmitMapart],
	["POST", "/mapart/delete-own", handleDeleteOwnMapart],
	["POST", "/mapart/takedown", handleRequestMapartTakedown],
	["POST", "/mapart/takedown/cancel", handleCancelMapartTakedown],
	["GET", "/admin/mapart/takedowns", handleAdminListTakedowns],
	["POST", "/admin/mapart/takedowns/resolve", handleAdminResolveTakedown],
	["POST", "/admin/mapart/split", handleAdminSplitMapart],
	["GET", "/store/listings", handleStoreListings],
	["POST", "/store/listings/add", handleStoreAddListings],
	["POST", "/store/listings/update", handleStoreUpdateListing],
	["POST", "/store/listings/delete", handleStoreDeleteListing],
	["POST", "/mapart/update", handleUpdateMapart],
	["POST", "/mapart/report", handleSubmitMapartReport],
	["POST", "/mapart/like", handleLikeMapart],
	["GET", "/mapart/my-likes", handleGetMyMapartLikes],
	["GET", "/auction/current", handleGetCurrentAuction],
	["GET", "/auction/upcoming", handleGetUpcomingAuctions],
	["GET", "/secret-santa/event", handleSantaEvent],
	["GET", "/secret-santa/value", handleSantaValue],
	["GET", "/secret-santa/mine", handleSantaMine],
	["POST", "/secret-santa/signup", handleSantaSignup],
	["POST", "/secret-santa/withdraw", handleSantaWithdraw],
	["GET", "/secret-santa/reveal", handleSantaReveal],
	["POST", "/secret-santa/update", handleSantaUpdate],
	["POST", "/secret-santa/wish-claim", handleSantaWishClaim],
	["GET", "/secret-santa/bot/entries", handleSantaBotEntries],
	["GET", "/secret-santa/bot/pairs", handleSantaBotPairs],
	["POST", "/secret-santa/bot/mark", handleSantaBotMark],
	["GET", "/secret-santa/admin/state", handleSantaAdminState],
	["POST", "/secret-santa/admin/event", handleSantaAdminEvent],
	["POST", "/secret-santa/admin/entry", handleSantaAdminEntry],
	["POST", "/secret-santa/admin/generate", handleSantaAdminGenerate],
	["POST", "/secret-santa/admin/fit-in", handleSantaAdminFitIn],
	["POST", "/secret-santa/admin/gift-status", handleSantaAdminGiftStatus],
	["GET", "/auction/estimate", handleAuctionEstimate],
	["POST", "/auction/submit", handleAuctionSubmit],
	["GET", "/auction/image", handleGetAuctionImage],
	["GET", "/auction/lineup", handleGetAuctionLineup],
	["GET", "/auction/mine", handleGetMyAuctionItems],
	["GET", "/admin/auctions", handleAdminListAuctions],
	["POST", "/admin/auctions/save", handleAdminSaveAuction],
	["GET", "/admin/auctions/items", handleAdminAuctionItems],
	["POST", "/admin/auctions/add-items", handleAdminAddAuctionItems],
	["POST", "/admin/auctions/result", handleAdminAuctionResult],
	["POST", "/admin/auctions/item-price", handleAdminAuctionItemPrice],
	["POST", "/admin/auctions/remove-picture", handleAdminAuctionRemovePicture],
	["POST", "/admin/auctions/delete", handleAdminDeleteAuction],
	["GET", "/short-link", handleResolveShortLink],
	["GET", "/admin/short-links", handleAdminListShortLinks],
	["POST", "/admin/short-links/save", handleAdminSaveShortLink],
	["POST", "/admin/short-links/delete", handleAdminDeleteShortLink],
	["POST", "/mod/auction-login", handleModAuctionLogin],
	["GET", "/mod/auctions", handleModAuctions],
	["POST", "/mod/auctions/add-code", handleModAuctionAddCode],
	["GET", "/mod/auctions/items", handleModAuctionItems],
	["POST", "/mod/auctions/result", handleModAuctionResult],
	["POST", "/mod/auctions/enter", handleModAuctionEnter],
	["POST", "/mod/auctions/price", handleModAuctionPrice],
	["GET", "/items/value", handleItemValue],
	["GET", "/rares/base-items", handleRareBaseItems],
	["GET", "/mapart/of-the-day", handleGetMapartOfTheDay],
	["POST", "/admin/mapart/otd/reroll", handleAdminRerollMapartOfTheDay],
	["POST", "/mapart/search-image", handleSearchMapartImage],
	["POST", "/admin/mapart/build-index", handleAdminBuildMapartIndex],
	["POST", "/account/commission", handleSetCommissionInfo],
	["GET", "/profile", handleGetProfile],
	["GET", "/raredle/state", handleRaredleState],
	["POST", "/raredle/guess", handleRaredleGuess],
	["POST", "/raredle/reset", handleRaredleReset],
	["POST", "/raredle/practice/new", handleRaredlePracticeNew],
	["GET", "/raredle/leaderboard", handleRaredleLeaderboard],
	["POST", "/mod/login", handleModLogin],
	["GET", "/collection/mine", handleGetMyCollection],
	["POST", "/collection/set", handleSetCollectionItems],
	["POST", "/collection/privacy", handleSetCollectionPrivacy],
	["GET", "/collection/public", handleGetPublicCollection],
	["GET", "/admin/mapart", handleAdminListMapart],
	["POST", "/admin/mapart/delete", handleAdminDeleteMapart],
	["POST", "/admin/mapart/assign", handleAdminAssignMapart],
	["POST", "/admin/mapart/rederive", handleAdminRederiveMapart],
	["POST", "/admin/verification-links/create", handleAdminCreateVerificationLink],
	["GET", "/admin/verification-links", handleAdminListVerificationLinks],
	["POST", "/admin/verification-links/revoke", handleAdminRevokeVerificationLink],
	["GET", "/verify-link/info", handleVerificationLinkInfo],
	["POST", "/verify-link/redeem", handleRedeemVerificationLink],
	["POST", "/admin/password-reset-links/create", handleAdminCreatePasswordResetLink],
	["GET", "/admin/password-reset-links", handleAdminListPasswordResetLinks],
	["POST", "/admin/password-reset-links/revoke", handleAdminRevokePasswordResetLink],
	["GET", "/password-reset-link/info", handlePasswordResetLinkInfo],
	["POST", "/password-reset-link/redeem", handlePasswordResetLinkRedeem],
	["POST", "/admin/forms/create", handleAdminCreateForm],
	["GET", "/admin/forms", handleAdminListForms],
	["GET", "/admin/forms/get", handleAdminGetForm],
	["POST", "/admin/forms/update", handleAdminUpdateForm],
	["POST", "/admin/forms/set-status", handleAdminSetFormStatus],
	["POST", "/admin/forms/delete", handleAdminDeleteForm],
	["GET", "/admin/forms/responses", handleAdminGetFormResponses],
	["POST", "/admin/forms/responses/delete", handleAdminDeleteFormResponse],
	["GET", "/admin/forms/summary", handleAdminGetFormSummary],
	["GET", "/forms/get", handleGetPublicForm],
	["GET", "/forms/my-response", handleGetMyFormResponse],
	["POST", "/forms/submit", handleSubmitForm],
	["GET", "/account/register/status", handleGetRegistrationStatus],
	["POST", "/account/register/complete", handleCompleteRegistration],
	["POST", "/account/register/verify-callback", handleRegistrationVerifyCallback],
	["GET", "/account/register/find-pending", handleFindPendingRegistration],
	["GET", "/admin/blocked-sellers", handleAdminListBlockedSellers],
	["POST", "/admin/blocked-sellers/add", handleAdminBlockSeller],
	["POST", "/admin/blocked-sellers/remove", handleAdminUnblockSeller],
	["POST", "/admin/admins/set-mc", handleAdminSetMc],
	["GET", "/marketplace/listings", handleGetMarketplaceListings],
	["POST", "/marketplace/listings/create", handleCreateMarketplaceListing],
	["POST", "/marketplace/listings/cancel", handleCancelMarketplaceListing],
	["POST", "/marketplace/listings/renew", handleRenewMarketplaceListing],
	["POST", "/marketplace/bids/place", handlePlaceBid],
	["POST", "/marketplace/bids/withdraw", handleWithdrawBid],
	["POST", "/marketplace/bids/accept", handleAcceptBid],
	["POST", "/marketplace/bids/reject", handleRejectBid],
	["GET", "/marketplace/jobs", handleGetMarketplaceJobs],
	["POST", "/marketplace/jobs/create", handleCreateMarketplaceJob],
	["POST", "/marketplace/jobs/interest", handleExpressJobInterest],
	["POST", "/marketplace/jobs/review", handleReviewMarketplaceJob],
	["GET", "/marketplace/jobs/reviews", handleGetMarketplaceJobReviews],
	["POST", "/marketplace/jobs/renew", handleRenewMarketplaceJob],
	["POST", "/marketplace/jobs/close", handleCloseMarketplaceJob],
	["GET", "/marketplace/mine", handleGetMyMarketplace],
	["GET", "/marketplace/notifications", handleGetMarketplaceNotifications],
	["POST", "/marketplace/notifications/mark-read", handleMarkNotificationsRead],
	["GET", "/marketplace/notifications/for-mc", handleGetNotificationsForMc],
	["GET", "/admin/mod-user-stats", handleAdminModUserStats],
	["GET", "/seller/primary-world", handleGetSellerPrimaryWorld],
	["GET", "/admin/marketplace/listings", handleAdminListMarketplaceListings],
	["POST", "/admin/marketplace/listings/remove", handleAdminRemoveMarketplaceListing],
];

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);

		if (request.method === "OPTIONS") {
			return new Response(null, { headers: corsHeaders() });
		}

		if (url.pathname.startsWith("/world-tiles/")) return handleWorldTile(request, env, ctx);

		for (const [method, path, handler] of ROUTES) {
			if (request.method === method && url.pathname === path) {
				return handler(request, env, ctx);
			}
		}

		return json({ error: "Not found" }, 404);
	},

	// Daily cron trigger (see wrangler.toml) — takes today's snapshot of every
	// item's price/stock/seller stats (computeDailySnapshots), a full
	// listings.json dump to R2 (snapshotListingsToR2) for later per-seller
	// history/diffing, expires any marketplace listing past its 14-day
	// lifetime (expireOldMarketplaceListings), and removes any shop listing
	// not re-scanned in 14 days (removeStaleListings). These all run
	// concurrently (independent waitUntil calls so one failing doesn't stop
	// the others) — there's no ordering guarantee between them, so a listing
	// removed by removeStaleListings might or might not still be in that same
	// day's R2 dump depending on which finishes first; harmless either way.
	async scheduled(event, env, ctx) {
		ctx.waitUntil(computeDailySnapshots(env));
		ctx.waitUntil(snapshotListingsToR2(env));
		ctx.waitUntil(expireOldMarketplaceListings(env));
		ctx.waitUntil(expireOldMarketplaceJobs(env));
		ctx.waitUntil(removeStaleListings(env));
		ctx.waitUntil(freezeWorldStats(env).catch((e) => console.error("freezeWorldStats", e)));
	},
};
