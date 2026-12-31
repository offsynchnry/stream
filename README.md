# Restream

Fetches a video link on one computer and plays it on any other device in the
local network. The other devices only contact this computer, never the original site.

## Use

Needs [Node.js](https://nodejs.org) 20 or newer.

```sh
npm install
npm start
```

Open the address it prints (for example `http://192.168.0.10:8080`) on any device
in the network, paste a video link, and press **Restream**. Each stream gets a link
for browsers and one for VLC or TV apps.

You can also pass the link, and optionally a referer, on the command line:

```sh
node server.js "https://example.com/video.m3u8" "https://example.com/"
```

Use another port with `PORT=9000 npm start`.

## What works

- Direct video files (`.mp4`, `.webm`, `.mkv`, …), including seeking
- HLS streams (`.m3u8`), live or recorded

Not supported: web pages such as YouTube, DASH (`.mpd`), and DRM-protected video.
Video is passed through unconverted, so the player must support its format; VLC
plays files that browsers cannot.

## Good to know

- Anyone in your network can open the page, add links and watch.
- Streams are forgotten when the program stops.
- The computer must stay awake while others are watching.

Run the tests with `npm test`.
