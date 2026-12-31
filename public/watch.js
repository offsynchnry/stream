const video = document.getElementById('video');
const fail = (message) => { document.getElementById('error').textContent = message; };

async function start() {
  const id = location.pathname.split('/')[2];
  const res = await fetch(`/api/streams/${id}`);
  const stream = await res.json();
  if (!res.ok) return fail(stream.error);
  document.title = stream.name;
  document.getElementById('name').textContent = stream.name;

  if (stream.kind === 'hls' && window.Hls?.isSupported()) return playHls(stream.mediaPath);
  video.onerror = () => fail('This browser cannot play the video. Try the VLC link from the stream list.');
  video.src = stream.mediaPath;
}

function playHls(src) {
  const hls = new Hls();
  let mediaRecoveries = 0;
  hls.on(Hls.Events.ERROR, (_, data) => {
    if (!data.fatal) return;
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries++ < 2) return hls.recoverMediaError();
    hls.destroy();
    fail(`Playback stopped (${data.details}). Reload the page to try again.`);
  });
  hls.loadSource(src);
  hls.attachMedia(video);
}

start().catch(() => fail('Could not reach the restream server.'));
