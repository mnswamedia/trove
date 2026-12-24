import { $, attachMenu, setText } from "./lib/dom.js";
import { warnBeforeClosing } from "./lib/back-stack.js";
import { toast } from "./lib/toast.js";
import { libraryChanged, loadSavedLibrary, refreshLibrary } from "./services/library.js";
import { hasWorker } from "./services/api.js";
import { checkIngest } from "./services/ingest.js";
import { sendListens } from "./services/listens.js";
import { startKeeping } from "./services/keep.js";
import { loadOfflineIndex } from "./services/offline.js";
import { loadPlaylists } from "./services/playlists.js";
import { settingsChanged, shareAccount } from "./services/settings.js";
import { checkForUpdate, startServiceWorker } from "./services/updates.js";
import { loadStats, refreshStats } from "./services/stats.js";
import { loadTags, startTagging } from "./services/tags.js";
import { lookForOffer, startHandoff } from "./player/handoff.js";
import { startMediaSession } from "./player/media-session.js";
import { refreshCurrentTrack, restorePlayer } from "./player/player.js";
import { openActivity, startActivity } from "./ui/activity.js";
import { startDuplicates } from "./ui/duplicates-sheet.js";
import { startEffects } from "./ui/effects-sheet.js";
import { openGroup, showSongs, startExplorer } from "./ui/explorer.js";
import { openFinder, startFinder } from "./ui/finder.js";
import { startHome } from "./ui/home.js";
import { openImport, startImporter, takeSharedText } from "./ui/importer.js";
import { startLyrics } from "./ui/lyrics-view.js";
import { startPlayerView } from "./ui/player-view.js";
import { openPlaylists, startPlaylists } from "./ui/playlists-sheet.js";
import { openRelated, openSearch, startRelated } from "./ui/related.js";
import { checkLegacySecrets, openSettings, startSettings } from "./ui/settings-sheet.js";
import { startSmart } from "./ui/smart-sheet.js";
import { startTags } from "./ui/tags-sheet.js";
import { startTrackEditor } from "./ui/track-editor.js";
import { startTrackMenu } from "./ui/track-menu.js";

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
  document.querySelector("[data-open=settings]").addEventListener("click", openSettings);
  $("activity-btn").addEventListener("click", openActivity);
  $("import-btn").addEventListener("click", () => openImport());
  $("playlists-btn").addEventListener("click", () => openPlaylists());
  $("queue-btn").addEventListener("click", () => openPlaylists({ tab: "queue" }));
  $("related-btn").addEventListener("click", openRelated);
  $("refresh-btn").addEventListener("click", refreshLibrary);
  setText($("version-btn"), __APP_VERSION__);
  setText($("settings-version"), __APP_VERSION__);
  for (const id of ["version-btn", "update-btn"]) $(id).addEventListener("click", checkForUpdate);
}

async function start() {
  startTheme();
  startHeader();
  warnBeforeClosing(() => toast("Press Back again to close Trove."));
  const openArtist = (name) => openGroup("artist", name);
  startHome({ openArtist, openMix: (name) => openGroup("mix", name), showSongs, openFinder, openPlaylist: (id) => openPlaylists({ tab: "playlists", id }) });
  startExplorer({ openSettings, openImport, openSearch });
  startTrackMenu({ openArtist, openAlbum: (name) => openGroup("album", name) });
  startTrackEditor();
  startSmart();
  startTags();
  startDuplicates();
  startFinder();
  startPlaylists({ openImport, openFinder });
  startImporter({ openActivity, openSettings });
  startActivity({ openImport });
  startRelated();
  startLyrics();
  startEffects();
  startSettings();
  startPlayerView({ openArtist });
  startMediaSession();
  libraryChanged.on(refreshCurrentTrack);

  await shareAccount().catch(() => {}); // before the service worker needs it
  startServiceWorker();
  await Promise.all([loadSavedLibrary(), loadPlaylists().catch(console.error), loadOfflineIndex(), loadStats(), loadTags()]);
  restorePlayer();
  if (hasWorker()) refreshLibrary();
  takeSharedText();
  checkIngest();
  sendListens().then(refreshStats);
  startTagging();
  startHandoff();
  startKeeping();
  settingsChanged.on((names) => { if (names.has("workerKey") || names.has("workerUrl")) { refreshStats(); lookForOffer(); } });
  checkLegacySecrets();
}

start();
