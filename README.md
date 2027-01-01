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

## Watch everything on one page

Open `/overview` on the watching device (for example `http://192.168.0.10:8080/overview`)
and bookmark it. It lists and plays every current stream; streams that are added or
removed later appear and disappear by themselves.

- **Layout**: *Auto* fills the window as well as possible (four videos become a 2×2
  square), *1* to *4* set the number of columns, *One large* puts the others beside it.
- **Swap places**: drag a video by its title bar onto another one.
- **Show or hide**: tick or untick a stream at the top. Hidden streams use no bandwidth.
- **Sound**: all videos start muted; unmuting one mutes the others.
- **Fullscreen**: shows only the videos. Press Esc to leave.

Each browser remembers its own arrangement until the program is restarted.

## Command line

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
- With more than four video files at once, the overview also uses three extra ports that
  the system picks. A firewall on this computer must allow them for `node`.
- The computer must stay awake while others are watching.

Run the tests with `npm test`.
