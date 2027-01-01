import { play } from '/player.js';

const video = document.getElementById('video');
const fail = (message) => { document.getElementById('error').textContent = message; };

async function start() {
  const id = location.pathname.split('/')[2];
  const res = await fetch(`/api/streams/${id}`);
  const stream = await res.json();
  if (!res.ok) return fail(stream.error);
  document.title = stream.name;
  document.getElementById('name').textContent = stream.name;
  play(video, stream, (message) => fail(`${message} Reload the page to try again.`));
}

start().catch(() => fail('Could not reach the restream server.'));
