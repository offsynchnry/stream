// Starts a stream in a <video> element. Returns a function that stops it and
// closes its connections.
export function play(video, stream, onError, { src = stream.mediaPath, hlsOptions = {} } = {}) {
  if (stream.kind === 'hls' && window.Hls?.isSupported()) return playHls(video, src, onError, hlsOptions);
  video.onerror = () => onError('This browser cannot play the video. Try the VLC link from the stream list.');
  video.src = src;
  return () => {
    video.onerror = null;
    video.removeAttribute('src');
    video.load();
  };
}

function playHls(video, src, onError, options) {
  const hls = new Hls(options);
  let mediaRecoveries = 0;
  hls.on(Hls.Events.ERROR, (_, data) => {
    if (!data.fatal) return;
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries++ < 2) return hls.recoverMediaError();
    hls.destroy();
    onError(`Playback stopped (${data.details}).`);
  });
  hls.loadSource(src);
  hls.attachMedia(video);
  return () => hls.destroy();
}
