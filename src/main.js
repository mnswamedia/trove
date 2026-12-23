import { $, attachMenu, setText } from "./lib/dom.js";
import { libraryChanged, loadSavedLibrary, refreshLibrary } from "./services/library.js";
import { hasWorker } from "./services/api.js";
import { checkIngest } from "./services/ingest.js";
import { sendListens } from "./services/listens.js";
import { loadOfflineIndex } from "./services/offline.js";
import { loadPlaylists } from "./services/playlists.js";
import { shareAccount } from "./services/settings.js";
import { checkForUpdate, startServiceWorker } from "./services/updates.js";
import { startMediaSession } from "./player/media-session.js";
import { refreshCurrentTrack, restorePlayer } from "./player/player.js";
import { openActivity, startActivity } from "./ui/activity.js";
import { startEffects } from "./ui/effects-sheet.js";
import { startExplorer } from "./ui/explorer.js";
import { openImport, startImporter, takeSharedText } from "./ui/importer.js";
import { startLyrics } from "./ui/lyrics-view.js";
import { startPlayerView } from "./ui/player-view.js";
import { openPlaylists, startPlaylists } from "./ui/playlists-sheet.js";
import { openRelated, startRelated } from "./ui/related.js";
import { checkLegacySecrets, openSettings, startSettings } from "./ui/settings-sheet.js";

function startTheme() {
  const root = document.documentElement;
  const show = () => {
    const dark = root.classList.contains("dark");
    $("theme-btn").setAttribute("aria-checked", dark);
    document.querySelector('meta[name="theme-color"]').content = dark ? "#0e1116" : "#fbf9f6";
  };
  $("theme-btn").addEventListener("click", () => {
    localStorage.setItem("trove_theme", root.classList.toggle("dark") ? "dark" : "light");
    show();
  });
  show();
}

function startHeader() {
  attachMenu($("menu-btn"), $("main-menu"));
  const open = { activity: openActivity, settings: openSettings };
  for (const button of document.querySelectorAll("[data-open]")) button.addEventListener("click", () => open[button.dataset.open]());
  $("activity-btn").addEventListener("click", openActivity);
  $("import-btn").addEventListener("click", () => openImport());
  $("playlists-btn").addEventListener("click", () => openPlaylists());
  $("queue-btn").addEventListener("click", () => openPlaylists({ tab: "queue" }));
  $("related-btn").addEventListener("click", openRelated);
  $("refresh-btn").addEventListener("click", refreshLibrary);
  setText($("version-btn"), __APP_VERSION__);
  $("version-btn").addEventListener("click", checkForUpdate);
}

async function start() {
  startTheme();
  startHeader();
  startExplorer({ openSettings, openImport });
  startPlaylists({ openImport });
  startImporter({ openActivity, openSettings });
  startActivity({ openImport });
  startRelated();
  startLyrics();
  startEffects();
  startSettings();
  startPlayerView();
  startMediaSession();
  libraryChanged.on(refreshCurrentTrack);

  await shareAccount().catch(() => {}); // before the service worker needs it
  startServiceWorker();
  await Promise.all([loadSavedLibrary(), loadPlaylists().catch(console.error), loadOfflineIndex()]);
  restorePlayer();
  if (hasWorker()) refreshLibrary();
  takeSharedText();
  checkIngest();
  sendListens();
  checkLegacySecrets();
}

start();
