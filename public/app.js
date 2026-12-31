const $ = (id) => document.getElementById(id);

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

function showError(err) {
  $('error').textContent = err?.message ?? '';
  $('error').hidden = !err;
}

async function refresh() {
  const { lanOrigin, streams } = await api('/api/streams');
  // "localhost" links would not work on other devices, so share the LAN address.
  const onThisComputer = ['localhost', '127.0.0.1'].includes(location.hostname);
  const origin = onThisComputer && lanOrigin ? lanOrigin : location.origin;
  $('empty').hidden = streams.length > 0;
  $('streams').replaceChildren(...streams.map((s) => renderStream(s, origin)).reverse());
}

function renderStream(stream, origin) {
  const item = $('item').content.cloneNode(true).firstElementChild;
  const find = (selector) => item.querySelector(selector);
  find('strong').textContent = stream.name;
  find('.title span').textContent = `from ${stream.host}`;
  find('.watch').value = origin + stream.watchPath;
  find('.media').value = origin + stream.mediaPath;
  find('a').href = stream.watchPath;
  for (const input of item.querySelectorAll('input')) input.onfocus = () => input.select();
  find('.copy').onclick = () => {
    // navigator.clipboard only exists on https, which a LAN address is not.
    find('.watch').focus();
    find('.watch').select();
    find('.copy').textContent = document.execCommand('copy') ? 'Copied' : 'Press Ctrl/Cmd+C';
  };
  find('.remove').onclick = () =>
    api(`/api/streams/${stream.id}`, { method: 'DELETE' }).then(refresh).catch(showError);
  return item;
}

$('add').onsubmit = async (event) => {
  event.preventDefault();
  showError(null);
  $('submit').disabled = true;
  $('submit').textContent = 'Checking…';
  try {
    await api('/api/streams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: $('url').value, referer: $('referer').value }),
    });
    $('url').value = '';
    await refresh();
  } catch (err) {
    showError(err);
  } finally {
    $('submit').disabled = false;
    $('submit').textContent = 'Restream';
  }
};

refresh().catch(showError);
