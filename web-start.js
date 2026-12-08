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
    // tapping the words next to a checkbox (e.g. "Remove Author Notes") ticks it, like a normal label
    document.querySelectorAll("#inputSection tr").forEach(tr => {
        let box = tr.querySelector(":scope > td > input[type=checkbox]");
        if (!box) return;
        tr.addEventListener("click", e => {
            if (e.target === box) return;
            box.click();
        });
    });
};

if ("serviceWorker" in navigator && location.hostname !== "localhost") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
}

// While a book is being packed (Pack EPUB greyed out), show "Packing… chapter n of N" in a bar at the bottom
// and keep the screen awake: on a phone, a locked screen or switching apps pauses the downloads.
// Screen Wake Lock first; where iOS ignores it (older versions, home-screen apps), a tiny silent looping
// video (awake.mp4) does the same job, the way NoSleep.js does. It must start from the tap on Pack EPUB.
(function () {
    let bar = null, wakeLock = null, video = null;
    function awake() { return !!wakeLock && !wakeLock.released || (video && !video.paused); }
    function progressText() {
        let p = document.getElementById("fetchProgress");
        let done = Math.max(0, Math.round(p.value) - 1), total = Math.max(0, Math.round(p.max) - 1);
        let head = total > 0 && done >= total ? `All ${total} chapters downloaded. Putting the book together (can take a few minutes for big books)…`
            : total > 0 ? `Packing… chapter ${done} of ${total}.` : "Packing…";
        return head + (awake() ? " Your screen will stay on; keep this page open." : " Keep this page open and don't let the screen lock.");
    }
    function startVideo() {
        if (!video) {
            video = document.createElement("video");
            video.src = "awake.mp4";
            video.muted = true;
            video.loop = true;
            video.playsInline = true;
            video.setAttribute("playsinline", "");
            video.setAttribute("muted", "");
            video.style.cssText = "position:fixed;width:1px;height:1px;opacity:0.01;left:0;bottom:0;pointer-events:none";
            document.body.appendChild(video);
        }
        video.play().catch(() => {});
    }
    async function start() {
        if (!bar) {
            bar = document.createElement("div");
            bar.id = "webPackBar";
            document.body.appendChild(bar);
        }
        bar.textContent = progressText();
        document.getElementById("webSaveBar")?.remove();
        try { if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock?.request("screen"); } catch { wakeLock = null; }
    }
    function stop() {
        bar?.remove(); bar = null;
        wakeLock?.release().catch(() => {}); wakeLock = null;
        video?.pause();
    }
    window.addEventListener("load", () => {
        let button = document.getElementById("packEpubButton");
        let progress = document.getElementById("fetchProgress");
        let busy = () => button.disabled && window.workInProgress;
        // the video has to start inside the tap itself (iOS rule), so start it on every Pack EPUB / Add to Library tap
        for (let id of ["packEpubButton", "LibAddToLibrary"]) document.getElementById(id)?.addEventListener("click", startVideo);
        new MutationObserver(() => busy() ? start() : stop()).observe(button, { attributes: true, attributeFilter: ["disabled"] });
        let update = () => { if (bar) bar.textContent = progressText(); else if (video && !video.paused) video.pause(); };
        setInterval(update, 1000);
        progress?.addEventListener("change", update);
        // the wake lock is dropped when the page is hidden; take it again when it comes back
        document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && bar) { start(); video?.play().catch(() => {}); } });
    });
})();

// Debug mode (?debug=1, see web-shim.js): log each step of putting the book together, with timings.
(function () {
    if (!window.webLog || typeof EpubPacker === "undefined") return;
    let t = () => performance.now() | 0;
    let assemble = EpubPacker.prototype.assemble;
    EpubPacker.prototype.assemble = function (supplier) {
        let t0 = t();
        webLog("pack-start", { items: supplier?.epubItems?.length });
        for (let name of ["buildContentOpf", "buildTableOfContents", "buildNavigationDocument", "packContentFiles"]) {
            let f = this[name];
            if (typeof f !== "function") continue;
            this[name] = (...a) => {
                let s0 = t();
                try { return f.apply(this, a); }
                catch (e) { webLog("pack-step-error", { step: name, msg: String(e?.message ?? e), stack: e?.stack?.slice(0, 1500) }); throw e; }
                finally { webLog("pack-step", { step: name, ms: t() - s0 }); }
            };
        }
        let r;
        try { r = assemble.call(this, supplier); }
        catch (e) { webLog("pack-error", { msg: String(e?.message ?? e), stack: e?.stack?.slice(0, 1500) }); throw e; }
        webLog("pack-zipping", { ms: t() - t0 });
        Promise.resolve(r).then(
            b => webLog("pack-done", { ms: t() - t0, kb: Math.round((b?.size ?? 0) / 1024) }),
            e => webLog("pack-error", { msg: String(e?.message ?? e), stack: e?.stack?.slice(0, 1500) }));
        return r;
    };
    let save = Download.save;
    Download.save = function (blob, name, ...rest) {
        webLog("save", { name, kb: Math.round((blob?.size ?? 0) / 1024) });
        return save.call(this, blob, name, ...rest);
    };
})();
