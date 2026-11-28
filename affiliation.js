// "Not affiliated with Snailcraft" at the bottom of every page. Goes inside the
// page's own footer when it has one (footer.site, or the docs' footer), else in
// a small footer of its own. Pages that already say it are left alone.
(function () {
	"use strict";
	var TEXT = "Not affiliated with Snailcraft";

	function add() {
		if (/not affiliated with snailcraft/i.test(document.body.innerText || "")) return;
		var css = document.createElement("style");
		css.textContent =
			".sctp-affil{margin:6px 0 0;font:12px/1.4 var(--font-body,system-ui,sans-serif);color:var(--muted,#8FA593);text-align:center;opacity:.9;}" +
			"footer.sctp-affil-foot{padding:14px 16px calc(14px + env(safe-area-inset-bottom,0px));border-top:1px solid var(--line,#33453A);}" +
			"footer.sctp-affil-foot .sctp-affil{margin:0;}";
		document.head.appendChild(css);
		var note = document.createElement("p");
		note.className = "sctp-affil";
		note.textContent = TEXT;
		var foot = document.querySelector("footer.site, .VPFooter, footer");
		if (foot) {
			(foot.querySelector(".wrap, .container") || foot).appendChild(note);
		} else {
			var f = document.createElement("footer");
			f.className = "sctp-affil-foot";
			f.appendChild(note);
			document.body.appendChild(f);
		}
	}
	if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", add);
	else add();
})();
