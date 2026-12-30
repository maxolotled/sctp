# Changelog

## 3.2 (mod 3.2)

### Mod
- **RentARare and the Tool Library:** a new tab in the menu (X). On Firefly it shows RentARare, on Honeybee the Tool Library. It lists every rare you can borrow, whether a copy is in, who has the others and for how long, plus a map of the barrels. Click a rare or a square on the map and its barrel lights up in the world, with its coordinates above your hotbar.
- **Return reminders:** borrowed a rare from RentARare or the Tool Library? On the day it's due back (3 days after your paper went in), and every day after while it's overdue, the mod tells you in chat the first time you join. Turn it off in Settings › Alerts › Library return reminders.
- **The library updates as you use it:** when you close a RentARare or Tool Library barrel, the mod tells sctp.nl what's in it, so a rare you took out or brought back shows on the website and in the tab within a minute. Turn it off in Settings › Scanning › Library barrel updates.
- **My storage › Light up Litematica list:** took a material list from Litematica onto your notepad? A new button in My storage lights up every container holding something still on that list. Green means it has everything that's still needed of what it holds, and yellow means only part. Inside, the slots with list items are outlined. The button only shows while the notepad has Litematica lines left to get.
- **Holograms and item frames:** on a side of a container with an item frame on it, the storage hologram now sits in front of the frame instead of behind it.
- **Mapart scanner removed:** the mod no longer picks up maps in item frames. The mapart catalog on the website stays as it is.

### Website
- **Rare library** at [sctp.nl/library](https://sctp.nl/library/), the **RAR/TL** button in the top bar: RentARare (Firefly) and the Tool Library (Honeybee). It shows every rare, whether it's in, who's borrowing it and for how long, and a map of the barrels. Hover a square for details.

## 3.1 (mod 3.1)

The Snailcraft admins required us to remove live shop prices, the watchlist's join notifications and the marketplace. This wasn't our decision: read [our statement](https://sctp.nl/statement) for what happened. Older mod versions keep working as they are.

### Mod
- **Average prices instead of live ones:** shop listings (search, item pages, seller pages and the chat search) show the item's average price, across every shop listing it in that world, instead of the shop's own price. Hover the **i** next to it to see why; click it to open our statement.
- **No more join notifications from the watchlist:** joining no longer lists the shops and marketplace posts selling your watched items. Your watchlist itself, and its alerts when a scan of yours finds a watched item, work as before.
- **Marketplace removed:** the Marketplace tile stays for now and explains why, with a link to our statement. Marketplace posts no longer appear between shop listings.
- **Messages from SCTP:** the mod can show a popup the first time you join after we post something important.
- **Trick-or-treater cooldowns:** the Trick-or-treater now shows its cooldown like the other items with one.
- **Quest panel colours:** quest lines keep their own colours and obfuscated text, also when a line is split into a label and a value.
- **Faster listings:** the listings download is about 10 times smaller (it's now compressed and leaves out what the mod doesn't use), and opening several screens in a row reuses one download instead of fetching everything again.

### Website
- **Average prices instead of live ones:** listings in search and on item and seller pages show the item's average price per item instead of the shop's own price. The **i** next to it explains why and links to our statement.
- **Marketplace removed:** the marketplace page now explains why it's gone, and marketplace posts no longer show between shop listings.
- **Our statement:** [sctp.nl/statement](https://sctp.nl/statement).
- **Rares updated** from the latest Snailcraft Items sheet: 144 new rares. These are the Advent 2026 Crate (25 tools and held items, 9 wearables, Lumi's Apple Bundle, Omen's Anti X-Ray Kit, the Helper's Choice Rank Token and the Santa 2026 Crate Key) and what's inside the bundle and the kit, the Advent Crate Quest rewards, the Thanksgiving Gift Box and its 6 rares (sunflowers, Harvest Wreath, Snurkey, a turkey pet and the Turkey Costume), the Advent Crate 2026 Key, the Santa 2026 Crate (the Reel of Fortune with 13 Luna rares, the Box of Terraforming, DetectiveSiren's Case Files, the Dodo Pet and more), Sefi's 15 holiday rares (Evergreen Elytra, Gingerbread House, the Nutcracker King and Queen and more), The Grinch, Shelda Claus and the other rares from the spawn NPC, 39 more tarot cards from The Secret Garden, and the Villager and Arctic Fox plushies.
- **Faster loading:** search, seller and item pages download less (a lighter listings list, no more 4 MB name table, the Excel reader only when you import a file) and the search page stops refreshing in tabs you're not looking at.

## 3.0 (mod 3.0)

### Mod
- **My storage:** keep track of what's in your own chests. Look at a chest, barrel or shulker box and press **X+M** to add it (press it again to take it out), or press X+M while looking at anything else to add every container within 16 blocks. Each one is read the first time you're within reach, and after that every time you open it yourself, keeping a log of what you put in and took out. Your ender chest is tracked whenever you open it. Everything stays on your own computer.
- **My storage tab:** everything you have, searchable, with how many and in which containers. Click an item to light up every container holding it (a white glow through walls, or a beacon beam) and see the nearest one's coordinates above your hotbar, until you open one of them or press X. The Containers view shows each container's contents and recent changes. The search box starts empty every time you open My storage.
- **You already have this:** items in your storage get a chest icon in item search and on shop listings, and a banner on their item page. Click it to find where they are. Holding one already? **X+I** opens the item page for what you're holding (or the item under your mouse in an inventory or chest), and its banner says how many more you have and lights up every container holding them.
- **Storage holograms:** the containers in My storage show what's inside (the main item and how many, or "Mixed") on the lower half of every side that's fully open to air. Settings › My storage switches them to the container's name (with the main item or the item count under it), to "In My storage" / "Not in My storage" on every container around you (handy while adding them), or off.
- **Settings › My storage:** turn the whole feature on or off, pick what the holograms show and the highlight style. Your containers themselves are under My storage › Containers.
- **Notepad** (press **N**): a shopping list that ticks itself off. Add items with how many you need; as they arrive in your inventory the line counts down. **TP** first checks My storage: if you have some already, those containers light up instead. Otherwise it takes you to the cheapest way to buy what's left, counting how much each sign sells at once (no 2-stack bulk shop when you need 1 and a single is cheaper, or a stack here and 8 there). Each line shows what it'll cost, and the list sorts by what's left, name or price. A button at the bottom clears the page. Paste a code from sctp.nl/list, or take what's missing from Litematica's material list. A Notes page for everything else ("holding Snaruto for Tina"). Either page can stay on screen as a small card you can move.
- **My storage, sorted and grouped:** sort by most, fewest, A to Z, Z to A or recently changed. Show only rares, only vanilla items or what you've marked, and browse by group: a rare category (Decor, Collectibles...), a rare type (Snail, Sword...) or a creative menu group (Building blocks, Redstone...).
- **Marks:** put a ★ ◆ ♥ ● ▲ or ■ on any item in My storage (the ☆ on its row), then show just that mark to find borrowed items or favourite tools again.
- **Finding things:** opening one of the lit-up containers now turns off only that one (Settings › My storage can make it turn them all off), and inside it the slots holding the item are outlined. Rares whose names differ only in their symbols are found apart.
- **Bundles count:** what's in bundles (in your chests, or in shulker boxes in them) is in My storage too.
- **Find unread containers:** a button in My storage lights up the 5 nearest containers still waiting for their first read; each goes dark as soon as it's read.
- **Name your containers** and give them an icon (My storage › Containers, then the container): "Wool", "Tina's stuff". The name shows in the list, and on its hologram if you want.
- **Select several containers** (the ☐ on each row) to light them all up, give them one icon, or take them out of My storage at once.
- **Broken containers leave My storage:** a container that's broken or swapped for another kind is taken out after 10 seconds (the chat says so), so a new one in its spot isn't mistaken for it. Broke one by accident? Put it back within those 10 seconds and it stays (and is read again).
- **More reliable reads:** opening and closing containers quickly no longer writes one chest's items into another, and a container no longer shows as empty until it's opened a second time.
- **Holograms** sit lower on the side, and long item names wrap onto a second line.
- **Keys in Settings › Keys:** every key of the mod is changed there now, not in Options › Controls. Keys you had changed are carried over. Two of the mod's keys can't share a key (it tells you which one has it), and you're warned when Minecraft uses it too. Every message that names a key ("press X+M to add it", "X to stop") shows the key you picked.
- **Chat with linked items:** a repeated message with a linked item ("[Shulker Box]") still stacks, with a ▸ after the count: click it to see every message again, each with its own item.
- **Watchlist alerts:** an item that several shops sell alerts with the cheapest, and hovering "+N more sellers" lists the others, cheapest first. "Stop watching" is purple now.
- **Rares sort:** the rare library sorts by newest added (the default), oldest, A to Z or Z to A, so new rares are right at the top.
- **The notepad card on screen** can be resized (Notepad › Move, then drag its corner), shows long lines in full over several lines, and hides itself while there's nothing on it. With chat open, click a line on it to TP for that item, and scroll it with the mouse wheel.
- **Notes with icons:** pick an item to show next to a note.
- **Adding to the notepad:** how many goes on its own row at the top (with 1, 16, 64 and a shulker's worth to pick), and it shows how many lines are on your list already.
- **Fixed: slot outlines:** opening the one container that holds what you're looking for outlines its slots again (they used to disappear before the window opened).
- **Settings scroll:** a ▼ at the bottom shows when there's more below.
- **See-through quest panel:** the quest scroll panel has an Opacity slider under its size slider (in the quest menu), from solid down to 10%. Only the background fades; the text stays readable.
- **Quest and Butterfly Garden panels follow your theme:** they now use the colour theme you picked in Settings, like every other SCTP screen, instead of their own fixed green and pink.
- **Fixed: the sold glow:** a new sale on a shop chest whose earlier payment you hadn't collected yet lights the chest up again. Scans never turn it off; only opening the chest yourself does.
- **Fixed: yearly items mixed up on the watchlist.** Watching last year's "Creativity Crate Key" no longer alerts you about the "Creativity 2026 Crate Key" (or the other way round): numbers in a name now count.

### Website
- **63 rubber ducks and 3 plushies:** the rubber duck collection (Mario, Luigi, Thor, Stitch, the Snail Duck, the Firefly and Honeybee Ducks, Reinduck, Snowduck and the rest) plus the Plushie of Adrenblast, the Village Plushie and the Wandering Trader Plushie, from the latest Snailcraft Items sheet.
- **Build list: cheaper to craft:** when buying the ingredients and crafting (crafting table or stonecutter) costs at least half less than buying the block, or nobody sells the block, the list buys the ingredients instead. "Buy the block instead" switches any of them back.
- **Build list to the notepad:** "Copy for the notepad" under your list gives a code the mod's notepad pastes as a shopping list, crafting swaps included.
- **Build list checkmarks:** tick off each line as you buy it; it gets crossed out, a shop dims once you're done there, and your ticks stay when you reload. "Clear checkmarks" starts over.
- **Wishlist stars on cards:** every card in the rare library and the mapart catalog has a ☆ when you're logged in, to add it to (or take it off) your wishlist.
- **Sort every list:** the rare and vanilla libraries, the mapart catalog and your collection sort A to Z, Z to A, newest or oldest (mapart also by likes or size), and remember your choice.
- **Mapart by size:** filter the catalog by dimensions, like 2×2 or 4×3.
- **Base item on rare pages:** rare pages show the item a rare is made from, linking to every rare made from it, and the rare library has an exact Base item filter.
- **Notification badge** next to your name when you have unread notifications.
- **Fairer seller averages:** listings priced over 10 times the usual price are left out.
- **Fixed: yearly items linked to last year's.** A listing of a "2026" key or crate no longer links to (or shows the icon of) last year's rare, and an exact search for it no longer finds last year's too.
- **Rares updated** from the latest Snailcraft Items sheet: 73 new rares: the Fall Fest 2026 decor, coin and prizes (skeletons, chandelabras, the Witch's Cauldron, Felix Felicis...), the Día de Muertos and costume collectibles, 11 bugs in a jar, the S'more set (four marshmallow stages, graham cracker, chocolate bar, S'more), 12 attunements and the Glint Remover enchant, Mushroom Hoe, Paint Thief, Trick-or-Treater, the Jackalhop plushie and pet, two nameplates, two tarot cards, the Creativity 2026 Crate Key and The Mona Lisa Postcard.

## 2.6 (mod 2.6)

### Mod
- **Stack repeated chat** (on by default; turn it off in Settings › Look & tools): when the exact same message shows up again within 2 minutes, the earlier copy disappears and the new one gets ×2, ×3… after it, even if other messages came in between.
- **Your purchases count as sales:** when you buy from a shop, the mod checks the chest again right after and reports what was bought within seconds, so sales are counted even if the owner collects their payment before the next scan.

### Site
- **Prices follow sales:** the price check on rare pages and other values across the site now lean on what items actually sold for in the last 90 days, next to what they're listed for. Without enough sales yet, they use 75% of the average listing price.
- **More sales counted:** when a little stock disappears from a shop that still has plenty left, that now counts as sold too (a chest that's emptied or mostly cleared doesn't).

## 2.5 (mod 2.5)

### Mod
- **Confirm expensive buys** (on by default, Settings › Alerts): clicking an item in someone else's shop buys it straight away, so for shops priced at or above your threshold (32 DB by default) the first click does nothing except outline the slot in amber with "Click again to buy · <price>". Click the same item again within 4 seconds to buy it. Your own shops and cheaper shops work as before.
- **Rares by base item:** searching the rare library for "elytra" or "netherite sword" also finds rares made from that item (worked out from shop scans). The search box says so.
- **Sell bugs at Sefi** (thanks ZyskiDev): in the Creepy Crawly Exchange at spawn, a **Sell** button sells your Butterfly Garden bugs for you, one at a time, and the bugs you can sell are highlighted. Selling is blocked ("Remove wrong-owner bugs to sell") while you carry a bug that belongs to someone else.
- **Watching icon:** items on your watchlist show a small spyglass in the Rares and Items libraries.
- **Stock holograms** are two short lines now ("64 in stock", then the age), so holograms on chests side by side don't overlap, and they turn bright red when a chest is empty.
- **Sold highlight:** the green glow on your shop chest stops once you open that chest yourself, like before 2.4's scan fix, and comes back with the next sale.
- **Sorting and remembered filters:** Listings, Marketplace, item pages and seller profiles remember their filters. Sorting is "Auto" until you pick one: newest first with an empty search, cheapest first (then newest) once you type. Item pages list the cheapest first.
- **Item page for what you're holding:** hold X and press I to open the item page (listings and price history) for the item in your hand, or, in an inventory or chest, for the item under the mouse; rares open their rare page. X on its own still opens the Item Library, now when you let go of it. Both keys can be changed in Controls.

### Website
- **My Shop Statistics:** item names link to their item page.
- **Brushbug Bunny** is now **Brushbug Buddy**, and the rare search box says you can search by rare name or base item.
- **Mapart credit:** mapart can credit the artist of the original art it's based on ("original art by …"), set by its owner, shown on the mapart page and cards.
- **Rares updated** from the latest Snailcraft Items sheet: 31 new rares: the bug update (the Beetle Emperor tools, armour and elytra, Bug Terrarium, Bug in a Jar, the stag beetle plushies and 12 bugs from ants to the Praying Mantis) plus Old Shabby Axe, Cursed Elytra, XV. The Devil, XVIII. The Moon, Haunted Snail House, the Halloween 2026 Crate Key and the Creepy Crawly Coin, and two names fixed (Snearth & Snoon, XVII. The Star (Reversed)). The item library's rare search also finds rares by base item.
- **Sorting and remembered filters:** the search page, item pages, seller pages and the marketplace sort newest first while the search box is empty and cheapest first (then newest) once you type, until you pick a sort yourself. Your filters and picked sort are remembered in your browser until you reset them. The marketplace got a Newest / Price sort, and posts without a budget no longer show "null".

## 2.4 (mod 2.4)

### Mod
- **Rare-dle in-game:** a new Rare-dle tab (and dashboard tile) plays today's daily Rare-dle. It's the same puzzle, account, streak and leaderboard as sctp.nl/rare-dle. There's no password: the mod plays on the sctp.nl account linked to your Minecraft name, with a sign-in that only works for Rare-dle. Guesses show the same coloured hints, the pixel hint sharpens as you go, and the answer shows when you're done.
- **Empty hand for block clicks:** a new Settings › Empty hand page. Press Add, hold an item, press X, and from then on clicking doors, chests, buttons, levers, crafting tables and every other clickable block uses an empty hotbar slot (or a plain vanilla item) instead of that item, so its own right-click doesn't fire. Works everywhere, for as many items as you like. Items match exactly (same item and same name), so your named sword doesn't affect plain swords. Sneak-clicking still uses the item, and the page lists your items with a Remove button.
- **Double chest shops:** double chests are scanned now, as one shop. The sign on the left half (as you face the chest) is the price; if only the right half has a sign, that one counts.
- **Highlights that show through walls:** your own shop chests with a payment waiting get a bright green outline, visible through blocks, instead of green particles. The teleport beam's "Glowing chest outline" style is now this same outline ("Chest highlight (through walls)").
- **Beacon beam teleport style:** "Destination marker only" is now "Beacon beam at the chest": a real beacon beam rising out of the shop you're heading to.
- **Empty chests get grey markers:** a recently scanned shop with nothing for sale gets a grey particle on its sign instead of red.
- **Ender chest ⇄ backpack:** the two arrows are now one icon button on the left that opens whichever one you're not in (a bundle for your backpack, an ender chest for /ec).
- **Stock holograms** (off by default, Settings › Look & tools): a small line on the front of each scanned shop chest, under its sign: "64 in stock · 3m ago" or "Empty". It sits flat on the chest like sign text (it doesn't turn to follow you), only shows within 8 blocks, and only when you're in front of the chest.
- **Real sales:** every scan now also reports how much payment is sitting in the shop, so the website can tell real sales apart from sellers taking stock out (see Website).
- **Popups instead of chat messages:** the welcome message for new players and "SCTP mod updated" now show as a small popup on your screen with a button (walkthrough or what's new) and an X, instead of a chat line that scrolls away. They wait until you're in the world with no menu open. "Update available" notices stay in chat.
- **Hide display listings:** a "Display: Shown / Hidden" chip on the Listings screen and a Settings › Look & tools option leave out [DISPLAY] shops everywhere: listings, item pages, seller profiles and chat `/search`.
- **Fix: opening a shop yourself read it as empty.** The scan ran before the server had sent the chest's contents, so a shop you opened by hand got logged as empty (its listings dropped off the site until the next auto-scan), its stock hologram said "Empty", and your own shops could later report a sale that didn't happen. It now waits for the contents.

### Website
- **Rare auctions (/auction):** enter rares for the next auction in a quick table: search a rare and it's added straight away, with SCTP's value and suggested prices filled in. Supports Dutch clock auctions (the price keeps dropping until someone claims it) and regular auctions. You can tick "Let the host pick" instead of setting a price. You get your shulker name ("Registered <name>") and the drop-off location for that auction. **My Auctions** shows your results and payouts, and the homepage shows the next auction (date, host, drop-off, spots left) with a button to enter.
- **Wishlist:** star (☆) the rares and mapart you want on My Collection, per world. Owning an item takes its star away. A wishlist card with a "Copy wishlist link" button shares it (`/collection/<name>#wishlist` opens straight on it), the Have / Need filter has a Wishlist option, and "Share what I still need" can make a wishlist picture.
- **The mod on Modrinth:** the download buttons point to Modrinth, with the direct download still available.
- **Real sales in every statistic:** "sold" used to be any stock that disappeared, so restocking, moving items or delisting all counted as sales. Now an item only counts as sold when a shop's stock went down **and** its payment showed up in that chest between two scans (by anyone with mod 2.4). Item pages, the Statistics page (best-selling), My Shop Statistics and the restock hints all use this, counted from 7 October 2026. A sale where the seller collects the payment before the next scan can be missed, so the numbers can only be a little low, never inflated.
- **Other languages:** item names uploaded from a game set to another language (German, French…) are turned back into the English names, so they match everyone else's.
- **20 new rares** from the item sheet (The Grimoire, the organ collectibles, the Star (Reversed), new plushies…), with updated details for existing ones.

### Admin
- **Old versions cut off:** uploads from mod versions below 2.2.1 are rejected (those could log ghost items), and the archived Minecraft 1.21.11 / 26.1 downloads are gone from the site.
- **Auction admin (/auction/admin, "auctions" permission):** create auctions (type, host, drop-off location, date, limits, cut %), see every entry per player, record what sold, and add items for a player who handed in a shulker without using the site.
- **Listing bans:** "Ban" next to "Rem." on listings and in reports hides that item from that seller for good; the Banned listings section in the admin page undoes it.

### Backend
- Migration 0050: `containerScans` (last scan per chest: stock per listing + payment), `shopSales` (every confirmed sale) and `confirmedSold` / `confirmedRevenueDiamonds` on `sellerItemDailyStats`. Uploads accept `payment`, `paymentCurrency` and `scannedAt` per scanned position; `/stats/item`, `/stats/world` and `/stats/mine` return confirmed sales (`totalSold`, `recentSold`…) and `salesSince`.
- Migrations 0040 (item name translations), 0041–0044 and 0046–0047 (auctions, cut %, type, host, "host picks", drop-off), 0045 (`bannedListings`), 0048 (`wishlistItems`).
- New endpoints: `/auction/*` and `/admin/auctions/*` (incl. `add-items`), `/admin/listings/ban|bans|unban`, `POST /mod/login` (in-game Rare-dle sign-in by Minecraft name; the session only works on `/raredle/*`, migration 0051 adds `adminSessions.scope`), and `list: "wish"` on `/collection/set`.

## 2.3 (mod 2.3)

### Mod
- **All-new menus.** Every SCTP screen was redesigned to match the website: dark green cards, lime accents, proper switches, rounded buttons and filter chips, framed search boxes, and styled lists with a slim scrollbar. Every feature from before is still there.
- **Easier to get around:** a top bar on every screen with Back, a "Trading Post › page" breadcrumb, and icon tabs to jump straight to Listings, Items, Rares, Watchlist, Marketplace, Mapart or Settings.
- **Home is now a dashboard:** status at a glance (world, scanner, shops nearby, watchlist), a search box that goes straight to the listings (press Enter), and a tile per section with live badges.
- **One Settings screen:** Settings and Advanced settings are merged into categories (Scanning, Alerts, Look & tools, Data, Advanced). Every option has a one-line explanation. The rescan cooldown is now a − / + stepper, and Export / Upload confirm with "Done ✓".
- **Item pages have tabs:** Listings (with a count), Price history (both charts side by side) and Details for rares. The header shows a big icon and the key facts.
- **Listings** show item icons, a coloured world dot, and rounded TP / Report buttons with tooltips.
- **Watchlist:** "Watching" and "+ Add" badges, a clearer options card with the price shown in diamonds too, and your search and scroll position are kept.
- **Marketplace:** "Selling" / "Looking for" badges and a button to post on sctp.nl. **Seller profiles** show the item name on each listing and link to the profile on sctp.nl.
- **Mapart scanner:** proper on/off switch, stats at a glance, cards with coloured upload status. It's now **off by default for everyone** (uploads are paused server-side), including players who had it on, and the screen shows "Enabling this feature will capture all maps in item frames visible to you."
- **Colour themes:** pick one of 10 themes for every SCTP screen in Settings › Look & tools: Snail (the default, matching the website), Ocean, Amethyst, Sakura, Honey, Pumpkin, Crimson, Frost, Firefly and Graphite. The ‹ › arrows preview them live; clicking the name opens the full list. Status colours (warnings, errors) and world colours stay the same in every theme.
- **Filters open a pick list:** clicking any filter chip (Listings, Items, Rares, Item pages, Marketplace) opens a popup with every option, the current one highlighted, and a search box for long lists. Shift+click still steps to the next option.
- **Watchlist from item pages:** every item page has "+ Add to watchlist" (adds it and opens its options) or "Watchlist settings" next to its tabs.
- **Items / Rares keep your place:** going back from an item page returns the list to where you were scrolled.
- **In-game marketplace filters:** World (Firefly, Honeybee or both; starts on your current world, cross-world posts show under either) and Show (all, Selling, Looking for).
- **Glowing chest outline:** a new teleport highlight style that outlines the shop's chest instead of drawing a beam toward it.
- **No more cut-off names on the dashboard:** tile badges ("Scanning off", "12 watched") shrink or move down instead of squeezing the tile's name, and Settings rows show their full text on hover when it doesn't fit.
- **Ender chest ⇄ backpack:** arrows on either side of your ender chest and backpack screens: left opens your backpack (`/bp`), right your ender chest (`/ec`); the one for the screen you're on is greyed out. They can be turned off in Settings › Look & tools.
- **Rare items: filter by release date.** The "Dyeable" filter on the Rares tab is replaced by "Released": All, a year (2025, 2026) or a single month (Jan 2025 … Sep 2026), oldest first. Items released in two periods show up under both.
- **Scans never use the item in your hand.** The auto-scanner opens a chest by right-clicking it, and that right-click used to carry whatever you were holding, so server items that react to any right-click could fire on every shop you walked past. It now clicks with an empty hotbar slot, or failing that a plain vanilla item, and only uses your current item if neither exists. It also pauses while you sneak, since a sneaking right-click uses the item instead of opening the chest.
- **Fixed chests popping up on screen while scanning** with "Shop info on visit" on: the delayed `/shops plot info` command could release the chest being scanned at that moment. The command now waits until no scan is in flight.
- **Rares show their own texture in listings** (Listings, item pages, seller profiles) instead of the vanilla item they're made from.
- **Fixed scans reporting an old price.** The auto-scanner remembered each shop's sign from when it first found the shop, so after a seller changed the price (say 25db → 20db) scans kept using the old one, both in watchlist alerts and in what was uploaded. The sign is now re-read right before every scan and kept up to date in the background.

### Website
- **Written job reviews:** besides 👍 / 👎 you can now write a review (up to 500 characters) on someone's job post. Reviews show in the job's detail view, and you can edit or remove your own.
- **Mapart likes:** a heart on every mapart (catalog, mapart pages and the home page's mapart of the day), one like per account, and a "Most liked" sort in the catalog.
- **Fixed "Mine" on the marketplace** saying you needed to log in while you were logged in (when the page was opened straight on the Mine tab).
- **Rare release dates cleaned up:** every rare now has one plain month, so none go missing from the month filters. Summerfest items count as Aug 2026, crate keys only show their original month (not the birthday-crate re-release), "- Present" was dropped, and the Spawner and Quest Crate Keys are Jan 2025. Rares with no date stay under "All".
- **Fixed Rare-dle's release date hint** for rares released in a season ("Summer 2026"): it now shows older / more recent again.
- **Renew listings and job posts:** a "Renew 14 days" button under your own posts in "Mine" pushes the expiry date 14 days out, so a post that's still relevant doesn't have to be posted again. It also brings back a post that just expired. Your posts now show when they expire.

### Backend
- Migration 0038: `comment` column on job reviews. New endpoints `GET /marketplace/jobs/reviews`, `POST /marketplace/jobs/renew` and `POST /marketplace/listings/renew`.
- Migration 0039: `mapartLikes`. New endpoints `POST /mapart/like` and `GET /mapart/my-likes`; every public mapart response includes `likes`.

## 2.2.1 (mod 2.2.1, September 2026)

### Mod
- **Fixed shop items sometimes being logged at the wrong chest.** The auto-scanner matched each silently opened chest to "whatever container screen arrives next", so if something else opened at the same moment, its contents could be recorded as that shop's stock. That could be your own chest, a crafting table, a villager, an NPC or a command menu (/ah, /menu...), or a late reply to an earlier scan. Now:
  - A screen is only accepted if it looks like a shop chest (a plain 3-row chest menu). Anything else is shown to you normally and never logged.
  - Right-clicking a block with a menu, an entity, or a custom-named item, or running a command, pauses the scanner until your own screen has had time to open.
  - After a scan gets interrupted or times out, the scanner waits before trying again, so a late reply can't land on the next chest.
- **Double chests are never scanned** (automatically or when you open one yourself). Shops can't be double chests, so anything in one was never a real listing. Anything previously logged for a double chest gets cleared.

## 2.2 (mod 2.2, September 2026)

### Mod
- **Fixed a scan-suppression bug:** the auto-scanner silently reads a shop chest's contents by briefly opening its screen off-screen — a safeguard meant to protect your own ender chest from getting caught in that (showing nothing, and its contents possibly logged as if they belonged to the shop being scanned) existed in the code but was never actually switched on. It's genuinely active now.
- **Adaptive scan-wait timing:** the pause between the auto-scanner's silent opens no longer uses one fixed number — it now sizes itself from how long recent opens actually took to resolve, so it stays snappy on a good connection but automatically backs off during lag instead of racing a slow-to-resolve manual open elsewhere.
- **Temporary:** an Advanced Settings toggle ("Show scan wait (temp)") displays the current adaptive wait time, in ms, in the top-right corner — off by default, here only to help verify the above during the 2.2 accuracy-check period, will be removed once that's done.
- **`/preview` formatting codes:** `/preview` now understands legacy formatting codes for **bold**, *italic*, ~~strikethrough~~, obfuscated and underlined text, so names generated by tools like Birdflop preview correctly instead of showing raw code characters (thanks ZyskiDev).

### Website
- **Mapart keywords:** artists can tag each mapart with up to 5 keywords. They show as `#tags` on the gallery card and the mapart's page (click one to find everything with that tag), and the gallery search matches them.
- **Mapart type:** each piece can be marked as a **flat** or **staircased** map, with a filter for it in the gallery.
- **New mapart category: Games.**
- **Bigger collabs:** a mapart can now list up to 16 artists.
- **Split wrongly-merged mapart** (admin): a stitched-together piece can be cut back into its individual maps, each keeping its own name and picture.

## 2.1 (mod 2.1, September 2026)

### Mod
- **`/preview <name>`:** live-preview a colored/styled rename on the item in your hand before you actually commit to it — type the name with `&#RRGGBB` hex color blocks (e.g. `/preview &#FF0000Cool &#00FF00Sword`) and it's applied to the held item's display name instantly, client-side only. Move or drop the item to clear the preview; nothing is actually renamed server-side.

## 2.0 (mod 2.0 + website, September 2026)

Everything since mod 1.6 (released 14 Sep 2026).

### Mod
- **Four builds now ship:** Fabric 26.2, Fabric 26.3, NeoForge 26.2 and NeoForge 26.3. Fabric 1.21.11 and 26.1 stay unsupported (dropped in 1.6). Each Fabric jar now refuses to load in the wrong Minecraft version instead of crashing on startup.
- **Mapart scanner (new, built in):** finds item-frame mapart near you, merges walls of maps into full pieces and uploads them to the mapart gallery.
  - Stitching, PNG encoding and uploading all run on one low-priority background thread — the game thread only reads frames and hashes their pixels, so it never freezes.
  - Nothing is ever printed to chat and there is no `/mapartworld` command: the world comes from the mod's own world detection, and it only scans once the world has been confirmed on the current connection.
  - A "Mapart Scanner" button on the X-menu shows what it found (thumbnails and upload status), with an on/off switch and "Re-send nearby". Scanning defaults to ON.
- **Advanced Settings screen:** chat scan log format (single/multiple lines), per-shop scan cooldown, teleport beam style, whether `/search` opens the GUI or chat, and "shop info on visit" (sends `/shops plot info` at most once an hour per shop).
- **Settings screen** reorganised and simplified.
- **Watchlist:** quick price buttons (1, 5, 10, 15, 20, 25, 32, 48 blocks) in item options; a "Search" button per row that jumps to the item's detail page; the watchlist screen keeps your search text and scroll position when you return from another screen; alerts now include marketplace listings with a clickable link to the listing on the website.
- **In-game reporting:** a red [Report] button on watchlist alerts and in the listings list — one click, once per listing per session.
- **Ignore this listing:** a grey [Ignore] button on watchlist alerts (shop listings and marketplace posts) stops that exact listing from alerting you again — the item stays on your watchlist and other sellers still alert. `/watchunignore` forgets everything you ignored.
- **Rare rentals:** optional Advanced setting (off by default) to also highlight rentable rares inside opened shulker boxes.
- **Auto-scanner:** no longer silently right-clicks while you hold a name tag or a feather (so it can't redeem fly tokens).
- Shop-visit alert fixes; proper names for music discs.

### Website — main table and search
- Hide any column with its × and bring it back from the "Columns ▾" menu (Report/Share always stay).
- Price filter and sort now work per single item in diamond-equivalent, with "≈ x dia each" under prices. A **"Convert currencies to diamond-equivalent"** switch (on by default, remembered) is on the main table, item pages, seller pages and the material-list searcher; off uses the raw price in each listing's own currency.
- "Did you mean…?" suggestions when a search finds 0–3 results.
- General price-check value per world on every rare item page.
- **Mapart of the day** on the home page.
- Redesigned navigation: More ▾ (Roadmap, Search by material list, World/Shop statistics) and Info ▾ (FAQ, Installation, Features going straight to those docs pages); the Rare-dle button is shown greyed out as "coming soon".

### Website — mapart
- Mapart gallery (`/mapart`) with a page per piece; owners claim, edit, abandon and upload pieces (with a crop tool) from the management page, and can request takedowns that a head admin approves.
- Automatic artist and title detection with nickname aliases; mapart also appears as gallery rows in the main listings table.
- **New fields:** optional price; **collab artists** (a dropdown arrow adds more artist fields — the first is the head artist and is shown first); **"Was this a commission?"** (artist becomes "built by" plus a "commissioned by" field). Commission info (open/closed, prices and details, Discord) is entered on the management page and shown on the artist's profile.
- **Search by image** (reverse image search) and near-duplicate detection on upload.
- **Reports and moderation:** anyone can report wrong artist, wrong world, wrong category or an inappropriate image from any mapart listing. Reports go into the existing reports queue; holders of the new `manageMapart` permission see and resolve them and can edit artist/world/category directly.
- New categories Seasonal and Advertisement; Fandom removed (its three pieces moved to Misc).

### Website — collections, profiles, games
- **Collections** (`/collection/`): tick off rare items and mapart per world, with full stats; public by default at `/collection/<username>` (private toggle). Ownership toggles on the item-library cards, the mapart catalog cards and both detail pages.
- **Public profiles:** the seller page (`/s/ff/<name>`) is now a tabbed profile — Shop, Mapart (with commission info), Collection, Marketplace. "My Profile" and "My Collection" in the account menu.
- **Rare-dle** (`/rare-dle/`, testing mode): a daily "guess the secret rare" game — login required, 8 tries, per-attribute feedback, a pixel hint of the rare's icon that sharpens from 2×2 (after 4 guesses) to 3×3, 4×4 and 8×8, points and streaks, a +125 "no peek" bonus for not opening the Rare Items pages during the game, and Today / All-time / Streak leaderboards. While in testing mode you can reset the daily game or play unlimited random practice rounds (practice never counts toward points or leaderboards).
- **Marketing studio (admin panel):** 13 ready-made templates (announcement, big statement, what's-new list, live "by the numbers", mapart and rare spotlights, mapart/rare collections, marketplace promo, mod release, Rare-dle teaser, event/giveaway, player shoutout, today's mapart) that open in the image maker, which can also download every size or every style in one go.
- **Home page:** a featured strip with a bigger mapart of the day, a slot reserved for Rare-dle, and a marketplace card with the live listing count.
- **Image maker:** shareable pictures in 13 formats (Discord, X, Instagram, story, YouTube, wallpaper, banners, custom…) and 12 styles with patterns, layouts and your own colours — for mapart of the day, mapart pages, rare item pages, profiles, the collection "still needed / owned" builder and Rare-dle results.

### Website — shops and marketplace
- **My Shop Statistics:** undercut alerts, "what to reprice" and "what to restock" hints.
- **Marketplace:** jobs board (post, express interest, close), replies to offers, listing ids with share links and deep links, nicer sharing, and a new-feature nav highlight.
- **Your store:** manual listings (up to 100) and store managers.
- **Downloads:** redesigned download popup with a loader and version picker, including NeoForge.
- Verification is now for mapart only, through single-use head-admin links; marketplace verification marks were removed.
- New registration helpline docs page; docs Features page updated for 2.0.
- Rare and vanilla catalogs: new 26.2 items, missing-item fixes, new rare textures; "Aquatica Crate Key" renamed "Aquatic Crate Key".

### Backend
- Migrations 0015–0028: marketplace jobs, listing ids, mapart (+ all-names, claim flags, uploads, takedowns), store managers, collections, mapart price, profiles/mapart-of-the-day/image-search, Rare-dle, Rare-dle practice, Rare-dle no-peek flag.
- New Worker endpoints for mapart reports and edits, collections, public profiles, commission info, mapart of the day, image search and its indexer, seller-shop stats hints, and Rare-dle.
- Admin panel: mapart of the day (re-roll and promo image), image index builder, mapart takedowns, verification links.
