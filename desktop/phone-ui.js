// Phone window: switch, addresses and the pairing code (refreshed every few seconds).
const $ = (id) => document.getElementById(id);

function render(s) {
  $('toggle').checked = s.enabled;
  $('on').hidden = !s.enabled;
  const list = $('addresses');
  list.replaceChildren(
    ...s.addresses.map((a) => {
      const li = document.createElement('li');
      const addr = document.createElement('span');
      addr.className = 'addr';
      addr.textContent = a.url;
      const kind = document.createElement('span');
      kind.className = 'muted small';
      kind.textContent = a.kind === 'tailscale' ? 'Tailscale · 밖에서도' : '같은 Wi-Fi';
      li.append(addr, kind);
      return li;
    }),
  );
  $('no-address').hidden = s.addresses.length > 0;
  if (s.pairing) {
    $('code').textContent = s.pairing.code.replace(/(\d{3})(\d{3})/, '$1 $2');
    const min = Math.max(1, Math.round((s.pairing.expiresAt - Date.now()) / 60000));
    $('code-note').textContent = s.pairing.locked ? '틀린 코드가 여러 번 들어와 30초 동안 잠갔어요.' : `${min}분 동안 쓸 수 있어요. 한 번 쓰면 새 코드로 바뀌어요.`;
  }
}

async function refresh() {
  render(await window.phone.state());
}

$('toggle').addEventListener('change', async (e) => {
  e.target.disabled = true;
  try {
    render(await window.phone.set(e.target.checked));
  } finally {
    e.target.disabled = false;
  }
});
$('revoke').addEventListener('click', () => window.phone.revoke());

refresh();
setInterval(refresh, 3000);
