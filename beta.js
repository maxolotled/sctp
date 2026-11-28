// "Beta mode" was the 3.1 site (no live prices, no watchlist join
// notifications, no marketplace: see /statement/) while it could only be seen
// with #beta. Since 3.1 it's the site for everyone, so this is always on.
// Loaded without defer in <head>, so every script on the page can read
// window.sctpBeta (site-nav.js and account-widget.js work it out themselves
// on pages that don't load this file).
window.sctpBeta = true;
