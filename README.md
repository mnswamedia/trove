# Trove

A personal music and video library that runs in the browser. Songs are stored in a private Hugging Face bucket, and new ones are downloaded from YouTube on request.

## How it fits together

| Part | Runs on | Code |
| --- | --- | --- |
| Web app (installable, works offline) | GitHub Pages | `index.html`, `src/`, `public/` |
| API: downloads, playlists, lyrics, recommendations, statistics | Cloudflare Worker with a D1 database | `workers/` |
| Downloader | GitHub Actions, in a Docker image | `scripts/`, `Dockerfile` |
| Files | Hugging Face bucket | |

- **Playing a song:** the app asks the Worker for a link. The Worker gets one from Hugging Face that works for about an hour, and the song then goes straight from Hugging Face to the device. No audio passes through Cloudflare.
- **Downloading:** the app asks the Worker, the Worker starts the `ingest.yml` workflow, and the workflow uploads the files and reports progress back to the Worker. Each run gets its own token, which stops working when the run ends. The runner uses it to collect the Hugging Face token, which works only once per run.
- **Corrections and the trash:** edited titles, own covers and deleted songs are kept in the Worker's database and applied over the file list, so all of it can be undone. Files are deleted from Hugging Face only with "Delete for good" in the trash. The next download run then forgets those songs, so they can be downloaded again.
- **Song tags:** Gemini tags songs with mood, energy, language, style and more, 40 songs in one request (`workers/routes/tags.js`, values in `workers/tags.js`). The first run is a trial to check. After that the app tags new songs as soon as 4 or more wait. Tags corrected by hand are never overwritten. At most 40 requests a day.
- **Find a playlist:** searches public YouTube playlists by tags and words with the official API (`searchPlaylists()` in `workers/youtube-search.js`, `src/ui/finder.js`). One search counts as one of the 100 a day. Songs you have go into the new playlist at once, the ticked others are downloaded into it.
- **Several songs at once:** a long press, Ctrl+click or "Select songs" in a song's menu starts selecting (`src/ui/selection.js`).
- **Duplicates:** "Find duplicates" in the menu compares cleaned titles, artists and lengths on the device. The copy you keep takes the place of the other one in playlists and likes, and the other one goes to the trash.
- **Home, smart playlists and "Never stop playing":** all of it is worked out on the device from the library and the play counts (`src/services/mixes.js`).
- **Continue on another device:** while playing, a device tells the Worker the song and position once a minute and at every pause.
- **Kept playlists:** a playlist can be kept on a device. Songs that are added later are downloaded too.
- **Playlists, likes and the queue:** every edit is a small change with an ID. It applies on the device at once and is sent to the Worker when there is a connection.

### What is in the bucket

| Path | Content |
| --- | --- |
| `*.m4a`, `*.mp4` | The songs and videos |
| `downloads.json` | The manifest: title, artist, length, loudness and cover of every file |
| `covers/`, `metadata/` | One image and one JSON file per song |
| `backups/` | The last 10 versions of the manifest |
| `ingests/`, `all_songs.txt` | Run reports and the list of videos already downloaded |

The app hides everything except the songs and your own files.

## Keys

All keys are secrets of the Cloudflare Worker. Nothing else stores them.

| Secret | Purpose |
| --- | --- |
| `API_KEY` | Your password for the app. Use a long random string: `openssl rand -hex 32` |
| `HF_TOKEN` | Hugging Face token with read and write access to the bucket, and to nothing else |
| `GH_TOKEN` | Starts downloads. A fine-grained GitHub token for this repository with "Actions: read and write" |
| `GEMINI_API_KEY` | Optional, for AI lyrics and song tags |
| `YOUTUBE_API_KEY` | Optional, for YouTube search. A Google Cloud API key restricted to YouTube Data API v3, which must be enabled. About 100 searches a day are free |

On each device you enter only the `API_KEY`. Anyone who has it can use your library, so treat it like a password. To lock out a lost device, set a new `API_KEY`.

## Setup

Set up the parts in this order, because the app needs the Worker.

### 1. Worker

Create a private Hugging Face bucket and put its name in `workers/wrangler.toml` as `HF_BUCKET`. Then:

```bash
npm run worker:deploy                      # not needed when Cloudflare builds from GitHub
cd workers
npx wrangler@4 secret put API_KEY
npx wrangler@4 secret put HF_TOKEN
npx wrangler@4 secret put GH_TOKEN
npx wrangler@4 secret put GEMINI_API_KEY   # optional
npx wrangler@4 secret put YOUTUBE_API_KEY  # optional
```

To deploy on every push, connect this repository to the Worker in the Cloudflare dashboard, with `workers` as the root directory. The Worker creates and updates its database by itself.

You can also add the secrets in the Cloudflare dashboard, under the Worker's **Settings > Variables and Secrets**. If your repository is not `mnswamedia/trove`, also set `GH_OWNER` and `GH_REPO`.

### 2. GitHub repository

Under **Settings > Pages**, set the source to **GitHub Actions**. Run the **Build Ingest Image** workflow once. No keys are needed here. These settings are optional, under **Settings > Secrets and variables > Actions**:

| Name | Kind | Purpose |
| --- | --- | --- |
| `TROVE_WORKER_URL` | Variable | The Worker's address, built into the app so that new devices only need the API key |
| `WARP_WG_CONF` | Secret | A WireGuard profile to use instead of a generated one |

### 3. App

Open the site, go to **Settings**, enter the API key (and the Worker address, if it is empty) and press **Save and check**.

## Limits for downloads

Downloads run on GitHub Actions, which can cost money in a private repository. The Worker refuses to start a run that would break one of these limits. Change them in `workers/wrangler.toml`.

| Limit | Default | What happens |
| --- | --- | --- |
| `RUN_MINUTES` | 90 | The run stops cleanly. The songs it did not reach can be started from **Activity** |
| `RUN_SONGS` | 150 | The same |
| `DAILY_RUNS` | 20 | No new run for up to 24 hours |
| `MONTHLY_MINUTES` | 1500 | The last run gets only the minutes that are left, then no new run until the 1st |

- Nothing starts or repeats a run by itself. Only a tap in the app does.
- One run works and one can wait. The same links are never started twice at the same time.
- A song is tried once more after a network error, and not at all when YouTube says it is gone. After 5 failures in a row the run stops.
- **Stop** in **Activity** also cancels the job on GitHub. Every 15 minutes the Worker looks for runs that are past their limit and stops them.
- GitHub ends the job after 100 minutes, whatever happens. If you raise `RUN_MINUTES`, raise `timeout-minutes` in `ingest.yml` too.

## Development

You need Node 22 and, for the downloader, Python 3.11 with ffmpeg.

```bash
npm ci
npm run dev        # the app, without the service worker
npm run lint
npm test           # queue, sync, library and Worker tests
npm run test:e2e   # the built app in Chrome, with stand-ins for Hugging Face and YouTube

pip install -r requirements.txt pytest ruff
ruff check scripts tests && pytest
```

A push to `main` runs all of these and publishes `dist/` only if they pass.

### Where things are in `src/`

| Folder | Content |
| --- | --- |
| `lib/` | Building blocks without app knowledge: elements, sheets, gestures, the virtual list |
| `services/` | Data: settings, storage, library, playlists and sync, offline songs, downloads |
| `player/` | `play-queue.js` picks the next song, `engine.js` makes the sound, `effects.js` is the equalizer, `player.js` connects them |
| `ui/` | One file per screen or panel |
| `sw.js` | Service worker. The build adds the version and the file list |

Rules that keep it simple:

- Create elements with `el()`, never with `innerHTML`. Song names come from outside.
- Colours have names (`text-muted`, `bg-surface`). Their light and dark values are at the top of `styles.css`.
- Panels use `createSheet()`, which handles Back, Escape, focus and swiping. A view opened inside a panel uses `createStep()` from `src/lib/back-stack.js`, so Back leaves it first.
- To change the database, add an entry at the end of `workers/schema.js`. Do not edit an existing one. The Worker applies it by itself.

## When something goes wrong

- **The manifest is damaged or missing songs:** in the app, open **Settings** and press **Rebuild** next to **Song list**. It rebuilds `downloads.json` from the files. You can also copy a file from `backups/` over it.
- **Downloads fail for every song:** YouTube has probably changed. Merge the open Dependabot update for `yt-dlp`, which rebuilds the image.
- **A run seems stuck:** it ends by itself at its time limit. To end it now, open **Activity** and press **Stop**.
