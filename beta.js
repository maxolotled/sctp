// "Beta mode" is the 3.1 site (no live prices, no watchlist join
// notifications, no marketplace: see /statement/). Since 3.1 it's on for
// everyone; opening a page with #nobeta shows that one page as the old 3.0
// site (nothing is remembered, the next page is the 3.1 site again).
// Loaded without defer in <head>, so every script on the page can read
// window.sctpBeta (site-nav.js works it out itself on pages that don't load
// this file).
window.sctpBeta = location.hash !== "#nobeta";
