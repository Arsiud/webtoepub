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
