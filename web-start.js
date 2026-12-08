// web-start.js: web-only start-up, loaded after WebToEpub's scripts (see web-shim.js).
// Instead of reading the page in the current browser tab, the user pastes the story's URL
// (or opens the app with ?url=<story>, e.g. from a bookmarklet or share link) and taps Load and Analyse.
"use strict";

window.webStart = function () {
    let button = document.getElementById("loadAndAnalyseButton");
    button.hidden = false;
    let input = document.getElementById("startingUrlInput");
    input.placeholder = "Paste the story's URL, e.g. https://www.royalroad.com/fiction/…";
    let params = new URLSearchParams(location.search);
    // ?url=… from a link, or a page shared to the installed app (Android puts the link in "text")
    let url = params.get("url") || (params.get("text") || "").match(/https?:\/\/\S+/)?.[0];
    if (url) {
        input.value = url;
        history.replaceState(null, "", location.pathname);
        button.click();
    }
    input.addEventListener("keydown", e => { if (e.key === "Enter") button.click(); });
};

if ("serviceWorker" in navigator && location.hostname !== "localhost") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
}

// While a book is being packed (Pack EPUB greyed out), show "Packing… chapter n of N" in a bar at the bottom
// and keep the screen awake: on a phone, a locked screen or switching apps pauses the downloads.
(function () {
    let bar = null, wakeLock = null;
    function progressText() {
        let p = document.getElementById("fetchProgress");
        let done = Math.max(0, Math.round(p.value) - 1), total = Math.max(0, Math.round(p.max) - 1);
        return total > 0 ? `Packing… chapter ${Math.min(done, total)} of ${total}. Keep this page open.` : "Packing… Keep this page open.";
    }
    async function start() {
        if (!bar) {
            bar = document.createElement("div");
            bar.id = "webPackBar";
            document.body.appendChild(bar);
        }
        bar.textContent = progressText();
        document.getElementById("webSaveBar")?.remove();
        try { wakeLock ??= await navigator.wakeLock?.request("screen"); } catch {}
    }
    function stop() {
        bar?.remove(); bar = null;
        wakeLock?.release().catch(() => {}); wakeLock = null;
    }
    window.addEventListener("load", () => {
        let button = document.getElementById("packEpubButton");
        let progress = document.getElementById("fetchProgress");
        let busy = () => button.disabled && window.workInProgress;
        new MutationObserver(() => busy() ? start() : stop()).observe(button, { attributes: true, attributeFilter: ["disabled"] });
        let update = () => { if (bar) bar.textContent = progressText(); };
        setInterval(update, 1000);
        progress?.addEventListener("change", update);
        // the screen lock is dropped when the page is hidden; take it again when it comes back
        document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && bar) { wakeLock = null; start(); } });
    });
})();
