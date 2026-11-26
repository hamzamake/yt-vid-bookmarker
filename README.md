# YouTube Timestamp Bookmarker

A Chrome extension that remembers where you stopped in every YouTube video, and takes you back there when you open it again. No buttons to press: it just works while you watch.

Optional: a small self-hosted server and website that shows your bookmarks from any device, behind a passkey.

## What it does

- **Bookmarks automatically.** Once you've watched a video for 10 seconds straight, its spot is saved and kept up to date as you watch.
- **Resumes where you left off.** Reopen the video and it jumps to your bookmark, even if YouTube tries to resume somewhere else.
- **Ignores skimming.** Skipping around a video doesn't create a bookmark, and a big jump only moves an existing bookmark after you keep watching there for 10 seconds. Until then the time turns amber.
- **Cleans up after itself.** A bookmark is deleted when the video ends, or when you leave it in its last 10 seconds.
- **Shows the bookmark on the video.** A blue mark on the progress bar, and the time display turns blue.
- **Shorts are ignored.** The miniplayer counts.

### Controls

| | |
|---|---|
| <kbd>B</kbd> | Jump back to the bookmark |
| <kbd>Shift</kbd>+<kbd>Space</kbd> | **Hold bookmark**: keep it where it is while you rewatch an earlier part. <kbd>B</kbd>, or watching past the bookmark, turns bookmarking back on. Plain <kbd>Space</kbd> still pauses. |
| **⏸ Hold bookmark** button | Same as <kbd>Shift</kbd>+<kbd>Space</kbd> |
| **🚫 Don't bookmark** button | Never bookmark this video. Stored only on your PC. Click again to undo. |

Both buttons sit next to the video title and in the player's control bar (they hide with YouTube's controls).

The toolbar popup lists all your bookmarks with thumbnails, progress and time left, with search, remove (with undo) and a sync button.

## Install the extension

1. Download or clone this repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick the repo folder.

After changing the code, press the reload button on the extension's card. Open YouTube tabs pick up the new version without refreshing.

## Optional: sync server

`server/` is a standalone Node server (Node 18+, no dependencies) that stores your bookmarks and serves a website to view them. From the website you can also add a video by link, change a bookmark's time, or remove one, and the extension picks up those changes.

```
cd server
node server.js                  # starts on port 3007, prints a generated passkey on first run
node server.js --port 8080      # another port (or set $PORT)
node server.js --passkey <key>  # set your own passkey (at least 8 characters)
```

Then in the extension's settings (⚙ in the popup), turn on sync and enter the server's address and passkey. Chrome will ask for permission to reach that address.

The server writes `config.json` (passkey hash and session secret) and `data.json` (your bookmarks) next to `server.js`. Both are git-ignored. Put it behind HTTPS (for example a Cloudflare tunnel or a reverse proxy) if you reach it over the internet.

## Privacy

Everything stays in your browser's extension storage unless you turn on sync, and then it only goes to the server you set up. The "Don't bookmark" list is never synced.
