// Maintenance mode (switched on in the admin portal, "Maintenance mode").
// Loaded first on every page, in <head>, without defer: while maintenance is
// on, visitors only get an "under maintenance" screen with the reason.
// Accounts with any admin permission still get the whole site, plus a small
// bar saying maintenance is on; the screen has a sign-in for them.
//
// To avoid a flash of the site, the last state seen is remembered
// (localStorage "sctp_maintenance"): when it was on, the page stays hidden
// until the worker answers. The worker (GET /maintenance) decides who counts
// as an admin, from the signed-in session.
(function () {
	"use strict";
	var API = "https://snailcraft-trading-post.snailcraft-trading-post.workers.dev";
	var STATE_KEY = "sctp_maintenance", SESSION_KEY = "sctp_session";
	var root = document.documentElement;

	function read(key) {
		try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (e) { return null; }
	}
	function write(key, value) {
		try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private window etc. */ }
	}
	function session() {
		var s = read(SESSION_KEY);
		return s && s.token && Date.parse(s.expiresAt) > Date.now() ? s : null;
	}
	function looksAdmin(s) {
		return !!(s && (s.isHeadAdmin || (s.permissions && s.permissions.length)));
	}
	function esc(t) {
		return String(t == null ? "" : t).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; });
	}

	// Hidden from the start if maintenance was on last time (and this isn't an admin).
	var hold = document.createElement("style");
	hold.textContent =
		"html.sctp-maint{overflow:hidden!important;}" +
		"html.sctp-maint body>*:not(#sctpMaint){display:none!important;}" +
		"html.sctp-maint body::before,html.sctp-maint body::after{display:none!important;}";
	(document.head || root).appendChild(hold);
	var last = read(STATE_KEY);
	if (last && last.enabled && !looksAdmin(session())) root.classList.add("sctp-maint");

	function whenBody(fn) {
		if (document.body) fn();
		else document.addEventListener("DOMContentLoaded", fn);
	}

	function check() {
		var s = session();
		var opts = { cache: "no-store" };
		if (s) opts.headers = { Authorization: "Bearer " + s.token };
		return fetch(API + "/maintenance", opts).then(function (r) {
			if (!r.ok) throw new Error("HTTP " + r.status);
			return r.json();
		});
	}

	check().then(function (d) {
		write(STATE_KEY, { enabled: !!d.enabled, reason: d.reason || "", since: d.since || null });
		if (d.enabled && !d.admin) whenBody(function () { showScreen(d); });
		else {
			root.classList.remove("sctp-maint");
			if (d.enabled) whenBody(function () { showAdminBar(d); });
		}
	}).catch(function () {
		// Can't reach the worker: go by the last state seen.
		if (root.classList.contains("sctp-maint")) whenBody(function () { showScreen(last); });
	});

	// ---------------- the screen visitors get ----------------
	var CSS =
		"#sctpMaint{position:fixed;inset:0;z-index:2147483000;overflow:auto;display:flex;align-items:center;justify-content:center;padding:24px 16px;box-sizing:border-box;" +
			"background:radial-gradient(900px 420px at 50% -10%,rgba(var(--accent-rgb,183,226,61),.10),transparent 60%),var(--bg,#101B14);color:var(--text,#EAEFE7);font-family:var(--font-body,'Inter',system-ui,sans-serif);line-height:1.5;}" +
		"#sctpMaint *{box-sizing:border-box;}" +
		"#sctpMaint .m-card{width:100%;max-width:520px;background:var(--panel,#1B2A20);border:1px solid var(--line,#33453A);border-radius:16px;padding:28px 26px;text-align:center;}" +
		"#sctpMaint .m-icon{font-size:44px;line-height:1;margin-bottom:12px;}" +
		"#sctpMaint .m-kicker{margin:0;font:700 12px/1.3 var(--font-body,'Inter',system-ui,sans-serif);letter-spacing:.09em;text-transform:uppercase;color:var(--accent,#B7E23D);}" +
		"#sctpMaint h1{margin:6px 0 10px;font:700 clamp(24px,5vw,30px)/1.15 var(--font-display,'Fraunces',Georgia,serif);text-wrap:balance;color:var(--text,#EAEFE7);}" +
		"#sctpMaint .m-lead{margin:0;color:var(--muted,#8FA593);font-size:15px;}" +
		"#sctpMaint .m-reason{margin:16px 0 0;padding:12px 14px;border-radius:12px;background:var(--panel-alt,#22332A);border:1px solid var(--line,#33453A);text-align:left;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14.5px;}" +
		"#sctpMaint .m-reason b{display:block;font-size:11.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted,#8FA593);margin-bottom:4px;}" +
		"#sctpMaint .m-since{margin:12px 0 0;font-size:12.5px;color:var(--muted,#8FA593);}" +
		"#sctpMaint .m-foot{margin-top:22px;padding-top:16px;border-top:1px solid var(--line,#33453A);font-size:13px;color:var(--muted,#8FA593);}" +
		"#sctpMaint button{font-family:inherit;font-size:13px;font-weight:600;line-height:1.2;border-radius:9px;padding:9px 14px;cursor:pointer;}" +
		"#sctpMaint .m-link{background:transparent;border:1px solid var(--line,#33453A);color:var(--text,#EAEFE7);}" +
		"#sctpMaint .m-link:hover{border-color:var(--accent,#B7E23D);}" +
		"#sctpMaint .m-primary{background:var(--accent,#B7E23D);border:none;color:var(--accent-ink,#16210F);font-weight:700;width:100%;padding:10px;}" +
		"#sctpMaint form{display:flex;flex-direction:column;gap:8px;max-width:280px;margin:14px auto 0;text-align:left;}" +
		"#sctpMaint input{width:100%;background:var(--panel-alt,#22332A);border:1px solid var(--line,#33453A);color:var(--text,#EAEFE7);border-radius:8px;padding:9px 12px;font-family:inherit;font-size:14px;}" +
		"#sctpMaint button:focus-visible,#sctpMaint input:focus-visible{outline:2px solid var(--accent,#B7E23D);outline-offset:2px;}" +
		"#sctpMaint .m-err{margin:0;color:#E2643D;font-size:12.5px;}";

	function since(d) {
		if (!d || !d.since) return "";
		var t = new Date(d.since);
		if (isNaN(t)) return "";
		return "Since " + t.toLocaleString(undefined, { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
	}

	function showScreen(d) {
		root.classList.add("sctp-maint");
		if (document.getElementById("sctpMaint")) return;
		var style = document.createElement("style");
		style.textContent = CSS;
		document.head.appendChild(style);
		document.title = "Under maintenance - SCTP";
		var reason = d && d.reason ? d.reason : "";
		var el = document.createElement("div");
		el.id = "sctpMaint";
		el.setAttribute("role", "main");
		el.innerHTML =
			'<div class="m-card">' +
				'<div class="m-icon" aria-hidden="true">&#128736;&#65039;</div>' +
				'<p class="m-kicker">SCTP &middot; Snailcraft Trading Post</p>' +
				"<h1>We're down for maintenance</h1>" +
				'<p class="m-lead">The website is switched off for a little while. We\'ll be back soon: this page reloads by itself once we are.</p>' +
				(reason ? '<p class="m-reason"><b>What\'s going on</b>' + esc(reason) + "</p>" : "") +
				(since(d) ? '<p class="m-since">' + esc(since(d)) + "</p>" : "") +
				'<div class="m-foot"><span id="sctpMaintAdminNote">SCTP admin? </span><button type="button" class="m-link" id="sctpMaintSignIn">Sign in</button><div id="sctpMaintForm"></div></div>' +
			"</div>";
		document.body.appendChild(el);
		document.getElementById("sctpMaintSignIn").onclick = openSignIn;
		poll();
	}

	// Back once it's switched off (or once you're signed in as an admin).
	var polling = false;
	function poll() {
		if (polling) return;
		polling = true;
		setInterval(function () {
			check().then(function (d) {
				write(STATE_KEY, { enabled: !!d.enabled, reason: d.reason || "", since: d.since || null });
				if (!d.enabled || d.admin) location.reload();
			}).catch(function () { /* try again next time */ });
		}, 60000);
	}

	function openSignIn() {
		var host = document.getElementById("sctpMaintForm");
		document.getElementById("sctpMaintSignIn").hidden = true;
		document.getElementById("sctpMaintAdminNote").hidden = true;
		host.innerHTML =
			'<form id="sctpMaintLogin" autocomplete="on">' +
				'<p class="m-err" id="sctpMaintErr" hidden></p>' +
				'<input type="text" id="sctpMaintUser" placeholder="Username" autocomplete="username" aria-label="Username">' +
				'<input type="password" id="sctpMaintPass" placeholder="Password" autocomplete="current-password" aria-label="Password">' +
				'<button type="submit" class="m-primary">Sign in</button>' +
				'<p style="margin:2px 0 0;font-size:12px;">Only accounts with an admin permission can see the site right now.</p>' +
			"</form>";
		document.getElementById("sctpMaintUser").focus();
		document.getElementById("sctpMaintLogin").onsubmit = function (e) {
			e.preventDefault();
			var err = document.getElementById("sctpMaintErr");
			var username = document.getElementById("sctpMaintUser").value.trim();
			var password = document.getElementById("sctpMaintPass").value;
			err.hidden = true;
			if (!username || !password) return;
			function fail(msg) { err.textContent = msg; err.hidden = false; }
			fetch(API + "/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: username, password: password }) })
				.then(function (r) { return r.json().then(function (data) { return { ok: r.ok, data: data }; }); })
				.then(function (res) {
					if (!res.ok) return fail(res.data.error || "Sign-in failed.");
					// same session the account button uses, so you stay signed in on every page
					write(SESSION_KEY, res.data);
					return check().then(function (d) {
						if (!d.enabled || d.admin) location.reload();
						else fail("You're signed in, but this account has no admin permission, so the site stays closed for you until maintenance is over.");
					});
				})
				.catch(function () { fail("Network error. Try again."); });
		};
	}

	// ---------------- the bar admins get ----------------
	function showAdminBar(d) {
		if (document.getElementById("sctpMaintBar") || /^\/admin(\.html|\/|$)/.test(location.pathname)) return;
		var bar = document.createElement("div");
		bar.id = "sctpMaintBar";
		bar.setAttribute("role", "status");
		bar.style.cssText = "position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:2147483000;display:flex;align-items:center;gap:10px;max-width:calc(100% - 32px);" +
			"background:#2A1F0B;color:#F6E3B4;border:1px solid #E2A33D;border-radius:999px;padding:8px 8px 8px 14px;font:600 13px/1.3 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35);";
		bar.innerHTML = '<span>&#128736;&#65039; Maintenance mode is on: only admins can see the site.</span>' +
			'<a href="/admin.html" style="color:#2A1F0B;background:#E2A33D;border-radius:999px;padding:5px 11px;text-decoration:none;white-space:nowrap;">Manage</a>' +
			'<button type="button" aria-label="Hide this bar" style="background:transparent;border:none;color:#F6E3B4;font-size:16px;line-height:1;cursor:pointer;padding:2px 6px;">&times;</button>';
		bar.querySelector("button").onclick = function () { bar.remove(); };
		document.body.appendChild(bar);
	}
})();
