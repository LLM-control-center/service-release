// Connect screen of the Android app. Pairing itself runs in MainActivity (window.LLMCC).
const $ = (id) => document.getElementById(id);
const bridge = window.LLMCC;

function showError(msg) {
  $('error').textContent = msg || '';
  $('error').hidden = !msg;
}

const fromHash = decodeURIComponent(location.hash.slice(1) || '');
if (fromHash) showError(fromHash);

const saved = JSON.parse((bridge && bridge.saved()) || '{}');
if (saved.address) $('address').value = saved.address;
if (saved.connected) {
  $('saved').hidden = false;
  $('saved-name').textContent = saved.name || 'Mac';
  $('saved-address').textContent = saved.address;
}

$('reconnect').addEventListener('click', () => bridge.reconnect());
$('forget').addEventListener('click', () => {
  bridge.forget();
  $('saved').hidden = true;
  $('address').value = '';
});

// "482 913" or "482913" both work.
$('code').addEventListener('input', (e) => {
  const d = e.target.value.replace(/\D/g, '').slice(0, 6);
  e.target.value = d.length > 3 ? `${d.slice(0, 3)} ${d.slice(3)}` : d;
});

$('form').addEventListener('submit', (e) => {
  e.preventDefault();
  const address = $('address').value.trim();
  const code = $('code').value.replace(/\D/g, '');
  if (!address) return showError('Mac 주소를 입력해 주세요.');
  if (code.length !== 6) return showError('6자리 코드를 입력해 주세요.');
  showError('');
  $('submit').disabled = true;
  $('submit').textContent = '연결하는 중…';
  bridge.pair(address, code);
});

// MainActivity calls this when pairing failed (on success it opens the app).
window.onPairResult = (error) => {
  $('submit').disabled = false;
  $('submit').textContent = '연결';
  showError(error);
};
