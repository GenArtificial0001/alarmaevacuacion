/* Plan de Evacuación — cliente PWA (HTML + CSS + JS puro) */
(() => {
'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
/* Iconos lineales: librería Lucide (gratuita, licencia ISC). Se escribe <i data-lucide> y Lucide lo convierte en SVG. */
const LUCIDE = {drop:'droplet', alert:'triangle-alert', heart:'heart-pulse', alertc:'circle-alert', volume:'volume-2', volumex:'volume-x',
                phone:'smartphone', checkc:'circle-check', xc:'circle-x', compass:'navigation', flask:'flask-conical', pin:'map-pin', bolt:'zap'};
const I = (name, cls = '') => `<i data-lucide="${LUCIDE[name] || name}" class="i ${cls}"></i>`;
let luTimer = null;
const drawIcons = () => {
  clearTimeout(luTimer);
  luTimer = setTimeout(() => {          // setTimeout y no requestAnimationFrame: este último no corre con la app en segundo plano
    if (!window.lucide || !document.querySelector('i[data-lucide]')) return;      // nada nuevo que dibujar
    lucide.createIcons();
    document.querySelectorAll('svg[data-lucide]').forEach(s => s.removeAttribute('data-lucide'));   // evita redibujar en bucle
  }, 0);
};
new MutationObserver(drawIcons).observe(document.documentElement, {childList: true, subtree: true});   // cubre todo lo que se renderiza después
drawIcons();
const KINDS = {incendio:['flame','Incendio'], derrame:['drop','Derrame'], sismo:['activity','Sismo'], gas:['wind','Fuga de gas'],
               amenaza:['alert','Amenaza'], medica:['heart','Emergencia médica'], otro:['alertc','Otro peligro']};
const LS = localStorage;
const API = (window.EVAC_API || '').replace(/\/+$/, '');   // URL del servidor (vacío = mismo sitio); se configura en config.js

const S = {
  token: LS.getItem('evac_token'), me: null, alarm: null, active: null, points: [], users: new Map(),
  deps: [], ledBy: [], counts: {total:0, safe:0, unsafe:0, by_point:{}}, chat: [],
  pos: null, batt: null, target: null, silenced: false, unread: 0, synced: false,
  perm: {sound: false, guard: LS.getItem('evac_guard') === '1'},
};

/* ------------------------------------------------------------ utilidades */
const sleep = ms => new Promise(r => setTimeout(r, ms));
function toast(msg, ms = 3200) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, ms);
}
function dist(a, b) {
  const R = 6371000, rad = x => x * Math.PI / 180;
  const dp = rad(b.lat - a.lat), dl = rad(b.lng - a.lng);
  const h = Math.sin(dp/2)**2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dl/2)**2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const fmtDist = m => m < 1000 ? Math.round(m) + ' m' : (m/1000).toFixed(1) + ' km';
const fmtMin = s => Math.max(1, Math.round(s / 60)) + ' min';
function ago(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Date.now()/1000 - ts);
  return s < 60 ? 'ahora' : s < 3600 ? Math.round(s/60) + ' min' : Math.round(s/3600) + ' h';
}
const canEdit = () => S.me && (S.me.role === 'leader' || S.me.role === 'admin');
const meUser = () => S.me && S.users.get(S.me.id);

async function api(method, path, body) {
  const r = await fetch(API + path, {
    method, headers: {'Content-Type': 'application/json', ...(S.token ? {Authorization: 'Bearer ' + S.token} : {})},
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  let d = {}; try { d = await r.json(); } catch {}
  if (r.status === 401 && S.token) { logout(); throw new Error('Sesión expirada'); }
  if (!r.ok) throw new Error(d.error || 'Error ' + r.status);
  return d;
}

/* ------------------------------------------------------------ arranque */
async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (!S.token) return showOnboard();
  try { await loadState(); } catch (e) { if (!S.me) return showOnboard(); }
  startApp();
}

function logout() {
  LS.removeItem('evac_token'); S.token = null; S.me = null;
  if (S.es) S.es.close();
  location.reload();
}

async function loadState() {
  const d = await api('GET', '/api/state');
  S.me = d.me; S.points = d.points; S.deps = d.deps; S.ledBy = d.led_by; S.counts = d.counts; S.chat = d.chat;
  S.users = new Map(d.users.map(u => [u.id, u]));
  S.alarm = d.alarm;
  document.body.dataset.role = S.me.role;
  if (S.alarm) enterAlarm(S.alarm, false); else if (S.active) leaveAlarm();
  renderAll();
}

let started = false;
function startApp() {
  $('onboard').hidden = true; $('app').hidden = false;
  if (started) return; started = true;
  initMap(); initBattery(); connectSSE(); renderAll();
  setInterval(ping, 30000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      if (!S.es || S.es.readyState === 2) connectSSE();
      loadState().catch(() => {});
      if (S.active) { keepAwake(); startTracking(); }
    }
  });
  if (S.perm.guard) startGuard();
  if (navigator.geolocation && !S.alarm) navigator.geolocation.getCurrentPosition(p => {
    S.map.setView([p.coords.latitude, p.coords.longitude], 16);
  }, () => {}, {timeout: 6000, maximumAge: 600000});
}

/* ------------------------------------------------------------ registro y permisos */
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; $('ob-install').hidden = false; $('me-install').hidden = false; });
function showOnboard() {
  $('app').hidden = true; $('onboard').hidden = false;
  if (/iphone|ipad/i.test(navigator.userAgent)) $('ob-ios').hidden = false;
  if (!API && location.hostname.endsWith('github.io')) $('ob-err').textContent = 'Esta página todavía no está conectada a un servidor: configuralo en config.js.';
}
$('ob-go').onclick = async () => {
  $('ob-err').textContent = '';
  try {
    const d = await api('POST', '/api/register', {name: $('ob-name').value, phone: $('ob-phone').value, code: $('ob-code').value});
    S.token = d.token; LS.setItem('evac_token', d.token);
    $('ob-step1').hidden = true; $('ob-step2').hidden = false; refreshPerms();
  } catch (e) { $('ob-err').textContent = e.message; }
};
$('ob-enter').onclick = async () => { await loadState().catch(() => {}); startApp(); };
$('ob-install').onclick = $('me-install').onclick = async () => { if (deferredInstall) { deferredInstall.prompt(); deferredInstall = null; } };

async function doPerm(kind) {
  try {
    if (kind === 'sound') { audioCtx(); await actx.resume(); beep(0.25); S.perm.sound = true; }
    if (kind === 'notif' && 'Notification' in window) await Notification.requestPermission();
    if (kind === 'geo') await new Promise(res => navigator.geolocation.getCurrentPosition(res, res, {timeout: 15000}));
    if (kind === 'mic') { await getMic(); }
    if (kind === 'guard') { toggleGuard(true); }
  } catch (e) { toast('No se pudo: ' + e.message); }
  refreshPerms();
}
document.querySelectorAll('[data-perm]').forEach(b => b.onclick = () => doPerm(b.dataset.perm));

async function permState(name) {
  try { return (await navigator.permissions.query({name})).state; } catch { return 'unknown'; }
}
async function refreshPerms() {
  const rows = {
    sound: S.perm.sound ? 'granted' : 'prompt',
    notif: 'Notification' in window ? (Notification.permission === 'default' ? 'prompt' : Notification.permission) : 'unsupported',
    geo: await permState('geolocation'), mic: await permState('microphone'),
    guard: S.perm.guard ? 'granted' : 'prompt',
  };
  const lbl = {granted:['listo','ok'], denied:['bloqueado','no'], prompt:['pendiente',''], unknown:['pendiente',''], unsupported:['no disponible','no']};
  for (const [k, v] of Object.entries(rows)) {
    const el = $('p-' + k); if (el) { el.textContent = lbl[v][0]; el.className = lbl[v][1]; }
  }
  const ul = $('me-perms');
  if (ul) ul.innerHTML = Object.entries({sound:['volume','Sonido'], notif:['bell','Notificaciones'], geo:['pin','Ubicación'], mic:['mic','Micrófono'], guard:['shield','Modo guardia']})
    .map(([k, [ico, n]]) => `<li><button class="btn" data-perm="${k}">${I(ico)}${n}</button><span class="${lbl[rows[k]][1]}">${lbl[rows[k]][0]}</span></li>`).join('');
  document.querySelectorAll('#me-perms [data-perm]').forEach(b => b.onclick = () => doPerm(b.dataset.perm));
}

/* ------------------------------------------------------------ audio: sirena y pitidos */
let actx = null, siren = null, sirenTimer = null, vibTimer = null;
function audioCtx() { return actx || (actx = new (window.AudioContext || window.webkitAudioContext)()); }
function beep(sec = 0.3) {
  const c = audioCtx(), o = c.createOscillator(), g = c.createGain();
  o.frequency.value = 880; g.gain.value = 0.2; o.connect(g).connect(c.destination); o.start(); o.stop(c.currentTime + sec);
}
function startSiren() {
  if (siren || S.silenced) return;
  const c = audioCtx(); c.resume().catch(() => {});
  const o = c.createOscillator(), g = c.createGain(); o.type = 'sawtooth'; g.gain.value = 1;
  o.connect(g).connect(c.destination);
  const plan = () => {                      // se programa en el hilo de audio: no depende de timers de la pestaña
    const t0 = c.currentTime; o.frequency.cancelScheduledValues(t0); o.frequency.setValueAtTime(650, t0);
    for (let i = 0; i < 50; i++) { o.frequency.linearRampToValueAtTime(1300, t0 + i*1.2 + .6); o.frequency.linearRampToValueAtTime(650, t0 + i*1.2 + 1.2); }
  };
  plan(); o.start(); siren = {o, g}; sirenTimer = setInterval(plan, 45000);
}
function stopSiren() {
  clearInterval(sirenTimer); sirenTimer = null;
  if (siren) { try { siren.o.stop(); } catch {} siren = null; }
}
function startVibration() {
  stopVibration();
  const v = () => navigator.vibrate && navigator.vibrate([700, 250, 700, 250, 700, 600]);
  v(); vibTimer = setInterval(v, 3500);
}
function stopVibration() { clearInterval(vibTimer); vibTimer = null; navigator.vibrate && navigator.vibrate(0); }
$('me-test').onclick = async () => { audioCtx(); await actx.resume(); const was = S.silenced; S.silenced = false; startSiren(); setTimeout(() => { stopSiren(); S.silenced = was; }, 3000); };

/* modo guardia: audio casi inaudible en bucle para que el navegador no duerma la pestaña */
let guardEl = null;
function silentWav() {
  const n = 8000, b = new Uint8Array(44 + n), dv = new DataView(b.buffer);
  const w = (o, s) => [...s].forEach((c, i) => b[o + i] = c.charCodeAt(0));
  w(0, 'RIFF'); dv.setUint32(4, 36 + n, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true); dv.setUint32(24, 8000, true); dv.setUint32(28, 8000, true); dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
  w(36, 'data'); dv.setUint32(40, n, true);
  for (let i = 0; i < n; i++) b[44 + i] = 128 + (i % 400 < 200 ? 1 : 0);
  return URL.createObjectURL(new Blob([b], {type: 'audio/wav'}));
}
function startGuard() {
  if (!guardEl) { guardEl = new Audio(silentWav()); guardEl.loop = true; guardEl.volume = 0.02; }
  guardEl.play().catch(() => {});
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({title: 'Evacuación — en guardia', artist: 'Alarma activa en segundo plano'});
}
function toggleGuard(on) {
  S.perm.guard = on; LS.setItem('evac_guard', on ? '1' : '0');
  if (on) startGuard(); else if (guardEl) guardEl.pause();
  refreshPerms();
}
$('me-guard').onclick = () => toggleGuard(!S.perm.guard);

let wake = null;
async function keepAwake() { try { if ('wakeLock' in navigator && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => wake = null); } } catch {} }
function releaseAwake() { if (wake) { wake.release().catch(() => {}); wake = null; } }

async function notify(title, body, tag, urgent) {
  if (!document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker.ready;
    reg.showNotification(title, {body, tag, renotify: true, requireInteraction: !!urgent, vibrate: [500, 200, 500, 200, 500],
      icon: 'icons/icon-192.png', badge: 'icons/icon-192.png'});
  } catch {}
}

/* ------------------------------------------------------------ tiempo real (SSE) */
function connectSSE() {
  if (S.es) S.es.close();
  const es = S.es = new EventSource(API + '/api/events?token=' + encodeURIComponent(S.token));
  es.onopen = () => { setConn(true); if (S.synced) loadState().catch(() => {}); S.synced = true; };
  es.onerror = () => setConn(false);
  es.onmessage = e => { try { onEvent(JSON.parse(e.data)); } catch (err) { console.error(err); } };
}
function setConn(on) { $('conn').className = 'dot ' + (on ? 'on' : 'off'); }

function onEvent(ev) {
  switch (ev.type) {
    case 'alarm':
      S.alarm = ev.alarm; S.counts = ev.counts; enterAlarm(ev.alarm, ev.re_alert);
      if (!ev.re_alert) loadState().catch(() => {});
      break;
    case 'alarm_end':
      S.counts = ev.counts; leaveAlarm(ev); break;
    case 'users': {
      ev.users.forEach(u => S.users.set(u.id, u)); S.counts = ev.counts;
      const m = meUser(); if (m && m.safe && S.active) { stopSiren(); stopVibration(); }
      renderTop(); renderUsersOnMap(); renderPeople(); renderPoints(); renderRouteBar(); break; }
    case 'points': S.points = ev.points; renderPoints(); renderPointsOnMap(); updateRoute(true); break;
    case 'deps': if (ev.users.includes(S.me.id)) loadState().catch(() => {}); break;
    case 'chat':
      S.chat.push(ev.msg); renderChat();
      if (ev.msg.user_id !== S.me.id) { if (curTab() !== 'chat') { S.unread++; renderBadge(); } notify(ev.msg.name, ev.msg.text, 'chat', false); }
      break;
    case 'ptt': if (ev.from !== S.me.id) playPtt(ev); break;
    case 'refresh': loadState().catch(() => {}); break;
  }
}

/* ------------------------------------------------------------ alarma */
function enterAlarm(alarm, reAlert) {
  const first = !S.active || S.active.id !== alarm.id;
  S.active = alarm; S.alarm = alarm;
  document.body.classList.add('alarm-on');
  const [kic, nm] = KINDS[alarm.kind] || KINDS.otro;
  const label = (alarm.drill ? 'SIMULACRO · ' : '') + nm.toUpperCase();
  if (first || reAlert) {
    S.silenced = false;
    const m = meUser();
    $('al-icon').innerHTML = I(kic); $('al-title').textContent = (alarm.drill ? 'SIMULACRO · ' : '') + 'ALARMA: ' + nm.toUpperCase();
    $('al-msg').textContent = alarm.message || 'Evacuá ahora hacia el punto de encuentro';
    $('al-by').textContent = 'Activada por ' + alarm.by_name;
    $('alarm').hidden = false;
    if (!(m && m.safe)) { startSiren(); startVibration(); }
    notify('ALARMA: ' + label, alarm.message || 'Evacuá ahora', 'alarm', true);
    showTab('map');
  }
  document.title = 'ALARMA · ' + label;
  startTracking(); keepAwake(); renderAll();
}

function leaveAlarm(ev) {
  const was = S.active; S.active = null; S.alarm = null;
  stopSiren(); stopVibration(); stopTracking(); releaseAwake();
  document.body.classList.remove('alarm-on'); $('alarm').hidden = true; document.title = 'Evacuación';
  clearRoute(); renderAll();
  if (was && ev) toast(`Alarma finalizada. A salvo: ${ev.counts.safe} de ${ev.counts.total}`, 7000);
  loadState().catch(() => {});
}

$('al-map').onclick = () => { $('alarm').hidden = true; showTab('map'); updateRoute(true); };
$('al-mute').onclick = () => { S.silenced = true; stopSiren(); stopVibration(); };
$('alarm').addEventListener('pointerdown', () => { if (actx) actx.resume().catch(() => {}); if (S.active && !S.silenced) startSiren(); });

$('sos').onclick = () => {
  $('kinds').innerHTML = Object.entries(KINDS).map(([k, [ico, n]]) => `<span class="chip ${k === 'incendio' ? 'sel' : ''}" data-k="${k}">${I(ico)}${n}</span>`).join('');
  $('kinds').onclick = e => { const c = e.target.closest('.chip'); if (!c) return; document.querySelectorAll('#kinds .chip').forEach(x => x.classList.remove('sel')); c.classList.add('sel'); };
  $('alarm-msg').value = ''; $('alarm-drill').checked = false; $('dlg-alarm').showModal();
};
$('alarm-cancel').onclick = () => $('dlg-alarm').close();
$('alarm-form').onsubmit = async e => {
  e.preventDefault();
  audioCtx(); actx.resume().catch(() => {});
  const kind = document.querySelector('#kinds .chip.sel')?.dataset.k || 'otro';
  const body = {kind, message: $('alarm-msg').value, drill: $('alarm-drill').checked};
  if (S.pos) { body.lat = S.pos.lat; body.lng = S.pos.lng; }
  $('dlg-alarm').close();
  try { await api('POST', '/api/alarm', body); } catch (err) { toast(err.message); }
};

/* fin de alarma (líderes): se agrega en la barra de ruta y en el banner */
async function endAlarm() {
  if (!confirm('¿Finalizar la alarma para todos?')) return;
  try { await api('POST', '/api/alarm/end', {}); } catch (e) { toast(e.message); }
}

/* ------------------------------------------------------------ GPS y batería */
let watchId = null, lastSend = 0;
function startTracking() {
  if (watchId !== null || !navigator.geolocation) return;
  watchId = navigator.geolocation.watchPosition(onPos, err => {
    S.gpsErr = err.code === 1 ? 'Activá el permiso de ubicación para ver tu ruta' : 'Buscando señal GPS…';
    if (err.code === 1) { navigator.geolocation.clearWatch(watchId); watchId = null; }   // se reintenta al volver a la app
    renderBanner(); renderRouteBar();
  }, {enableHighAccuracy: true, maximumAge: 2000, timeout: 30000});
}
function stopTracking() { if (watchId !== null) navigator.geolocation.clearWatch(watchId); watchId = null; S.gpsErr = null; S.pos = null; if (S.meMarker) { S.meMarker.remove(); S.meCircle.remove(); S.meMarker = null; } }
function onPos(p) {
  S.gpsErr = null;
  S.pos = {lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy};
  drawMe(); updateRoute(false); renderBanner();
  const now = Date.now();
  if (now - lastSend > 4000) { lastSend = now; sendLocation(); }
}
function sendLocation() {
  const b = S.batt ? {battery: S.batt.level, charging: S.batt.charging} : {};
  if (S.pos && S.active) Object.assign(b, S.pos);
  return api('POST', '/api/location', b).catch(() => {});
}
function ping() { if (S.token && !S.active) sendLocation(); }

async function initBattery() {
  if (!navigator.getBattery) return;
  try {
    S.batt = await navigator.getBattery();
    ['levelchange', 'chargingchange'].forEach(ev => S.batt.addEventListener(ev, () => { renderBattery(); sendLocation(); }));
    renderBattery(); sendLocation();
  } catch {}
}
let lowWarned = false;
function renderBattery() {
  const b = S.batt, el = $('batt');
  if (!b) { el.hidden = true; return; }
  const pct = Math.round(b.level * 100), low = pct <= 20 && !b.charging;
  $('batt-n').innerHTML = pct + '%' + (b.charging ? I('bolt', 'sm') : ''); el.classList.toggle('low', low);
  if (low && !lowWarned) {
    lowWarned = true; toast('Batería baja: conectá el cargador', 6000);
    navigator.vibrate && navigator.vibrate([200, 100, 200]); notify('Batería baja', 'Cargá tu celular: lo necesitás durante la evacuación', 'batt', false);
  }
  if (!low) lowWarned = false;
  renderBanner();
}
function renderBanner() {
  const b = S.batt, bn = $('banner'), msgs = [];
  if (S.gpsErr) msgs.push(I('pin') + esc(S.gpsErr));
  if (b && b.level <= 0.2 && !b.charging) msgs.push(I('battery') + esc(`Batería ${Math.round(b.level*100)}%: cargá tu celular ahora`));
  if (S.active && !msgs.length) { bn.hidden = false; bn.className = ''; bn.innerHTML = I('siren') + 'ALARMA ACTIVA — ' + esc((KINDS[S.active.kind] || KINDS.otro)[1]) + (S.active.message ? ': ' + esc(S.active.message) : ''); return; }
  bn.hidden = !msgs.length; bn.className = S.active ? '' : 'warn'; bn.innerHTML = msgs.join('<br>');
}

/* ------------------------------------------------------------ mapa */
let ptLayers = new Map(), userMarkers = new Map(), routeLine = null;
function initMap() {
  S.map = L.map('map', {zoomControl: false}).setView([-34.6037, -58.3816], 15);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom: 19, attribution: '© OpenStreetMap'}).addTo(S.map);
  L.control.zoom({position: 'topright'}).addTo(S.map);
  S.map.on('click', e => { if (S.addMode) { S.addMode = false; openPointDialog({lat: e.latlng.lat, lng: e.latlng.lng}); } });
  renderPointsOnMap();
  if (S.points.length) S.map.fitBounds(L.latLngBounds(S.points.map(p => [p.lat, p.lng])).pad(.4));
}
$('locate').onclick = () => {
  if (S.pos) S.map.setView([S.pos.lat, S.pos.lng], 17);
  else navigator.geolocation.getCurrentPosition(p => { S.map.setView([p.coords.latitude, p.coords.longitude], 17); }, () => toast('No se pudo obtener tu ubicación'), {enableHighAccuracy: true, timeout: 10000});
};
function drawMe() {
  if (!S.map || !S.pos) return;
  const ll = [S.pos.lat, S.pos.lng];
  if (!S.meMarker) {
    S.meCircle = L.circle(ll, {radius: S.pos.acc, color: '#2563eb', weight: 1, fillOpacity: .1, interactive: false}).addTo(S.map);
    S.meMarker = L.marker(ll, {icon: L.divIcon({className: '', html: '<div class="me-dot"></div>', iconSize: [18, 18]}), zIndexOffset: 1000}).addTo(S.map);
    S.map.setView(ll, Math.max(S.map.getZoom(), 17));
  } else { S.meMarker.setLatLng(ll); S.meCircle.setLatLng(ll).setRadius(S.pos.acc); }
}
function renderPointsOnMap() {
  if (!S.map) return;
  const seen = new Set();
  for (const p of S.points) {
    seen.add(p.id);
    const n = S.counts.by_point[p.id] || 0;
    const html = `<div class="pt">${I('map-pin')}${esc(p.name)}<br><small>${n} a salvo</small></div>`;
    let l = ptLayers.get(p.id);
    if (!l) {
      l = {circle: L.circle([p.lat, p.lng], {radius: p.radius, color: '#16a34a', fillOpacity: .15, weight: 2}).addTo(S.map),
           marker: L.marker([p.lat, p.lng], {draggable: canEdit(), zIndexOffset: 500}).addTo(S.map)};
      l.marker.on('dragend', async () => {
        const ll = l.marker.getLatLng();
        try { await api('PUT', '/api/points/' + p.id, {...S.points.find(x => x.id === p.id), lat: ll.lat, lng: ll.lng}); toast('Punto movido'); } catch (e) { toast(e.message); }
      });
      ptLayers.set(p.id, l);
    }
    l.marker.setIcon(L.divIcon({className: '', html, iconSize: [110, 40], iconAnchor: [55, 40]}));
    l.marker.setLatLng([p.lat, p.lng]); l.circle.setLatLng([p.lat, p.lng]).setRadius(p.radius);
    l.marker.dragging && (canEdit() ? l.marker.dragging.enable() : l.marker.dragging.disable());
    l.marker.bindPopup(`<b>${esc(p.name)}</b><br>${esc(p.note)}<br>Radio: ${p.radius} m<br>A salvo aquí: ${n}<br><button class="btn" data-go="${p.id}">Ir a este punto</button>`);
  }
  for (const [id, l] of ptLayers) if (!seen.has(id)) { l.marker.remove(); l.circle.remove(); ptLayers.delete(id); }
}
function renderUsersOnMap() {
  if (!S.map) return;
  const seen = new Set();
  for (const u of S.users.values()) {
    if (u.lat == null || (S.me && u.id === S.me.id)) continue;
    seen.add(u.id);
    const stale = !u.online || (u.loc_at && Date.now()/1000 - u.loc_at > 90);
    const cls = u.safe ? 'ok' : stale ? 'off' : 'bad';
    const ini = u.name.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase();
    const icon = L.divIcon({className: '', html: `<div class="mk ${cls}" style="width:28px;height:28px">${esc(ini)}</div>`, iconSize: [28, 28]});
    const pop = `<b>${esc(u.name)}</b><br>${u.safe ? I('circle-check') + 'A salvo' : I('circle-x') + 'Sin salvar'}${stale ? ' · sin señal' : ''}${u.battery != null ? '<br>' + I('battery') + Math.round(u.battery*100) + '%' : ''}`;
    let m = userMarkers.get(u.id);
    if (!m) { m = L.marker([u.lat, u.lng], {icon}).addTo(S.map).bindPopup(pop); userMarkers.set(u.id, m); }
    else { m.setLatLng([u.lat, u.lng]).setIcon(icon); m.setPopupContent(pop); }
  }
  for (const [id, m] of userMarkers) if (!seen.has(id)) { m.remove(); userMarkers.delete(id); }
}
document.addEventListener('click', e => {
  const g = e.target.closest('[data-go]'); if (!g) return;
  S.target = Number(g.dataset.go); showTab('map'); S.map.closePopup(); updateRoute(true);
});

/* ------------------------------------------------------------ ruta al punto más cercano */
function nearest(pos) {
  let best = null;
  for (const p of S.points) { const d = dist(pos, p); if (!best || d < best.d) best = {p, d}; }
  return best;
}
function clearRoute() { if (routeLine) { routeLine.remove(); routeLine = null; } S.route = null; S.routeTarget = null; renderRouteBar(); }
async function updateRoute(force) {
  if (!S.active || !S.pos || !S.points.length) { renderRouteBar(); return; }
  const tgt = (S.target && S.points.find(p => p.id === S.target)) || nearest(S.pos).p;
  const moved = S.routeFrom ? dist(S.routeFrom, S.pos) : 1e9;
  if (!force && S.routeTarget === tgt.id && moved < 25 && Date.now() - S.routeAt < 45000) { renderRouteBar(); return; }
  if (S.routing) return; S.routing = true;
  S.routeTarget = tgt.id; S.routeFrom = {...S.pos}; S.routeAt = Date.now();
  let coords = null, meters = dist(S.pos, tgt), secs = meters / 1.3, real = false;
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 7000);
    const r = await fetch(`https://router.project-osrm.org/route/v1/foot/${S.pos.lng},${S.pos.lat};${tgt.lng},${tgt.lat}?overview=full&geometries=geojson`, {signal: ctl.signal});
    clearTimeout(t);
    const j = await r.json();
    if (j.routes && j.routes[0]) { coords = j.routes[0].geometry.coordinates.map(c => [c[1], c[0]]); meters = j.routes[0].distance; secs = j.routes[0].duration; real = true; }
  } catch {}
  S.routing = false;
  if (routeLine) routeLine.remove();
  routeLine = L.polyline(coords || [[S.pos.lat, S.pos.lng], [tgt.lat, tgt.lng]], {color: '#2563eb', weight: 6, opacity: .85, dashArray: real ? null : '10 10'}).addTo(S.map);
  S.route = {tgt, meters, secs, real};
  if (force || !S.fitted) { S.fitted = true; S.map.fitBounds(routeLine.getBounds().pad(.3)); }
  renderRouteBar();
}
function renderRouteBar() {
  const bar = $('routebar');
  if (!S.active) { bar.hidden = true; return; }
  bar.hidden = false;
  const m = meUser(), endBtn = canEdit() ? '<button class="btn" data-end>Finalizar alarma</button>' : '';
  const head = (ic, small, big) => `<div class="rb-top"><div class="rb-ic">${ic}</div><div class="rb-t"><small>${small}</small><b>${big}</b></div></div>`;
  if (!S.points.length) bar.innerHTML = head(I('alert'), 'Sin puntos de encuentro', canEdit() ? 'Agregalos en Puntos' : 'Avisá a un líder') + endBtn;
  else if (S.gpsErr || !S.pos) bar.innerHTML = head(I('pin'), 'Ubicación', esc(S.gpsErr || 'Buscando tu ubicación…')) + endBtn;
  else if (m && m.safe) bar.innerHTML = `<div class="rb-ok">${head(I('check'), 'Estás a salvo', esc(m.safe_point_id ? ((S.points.find(p => p.id === m.safe_point_id) || {}).name || 'En el punto') : 'Confirmado'))}</div><button class="btn" data-unsafe>Todavía no estoy a salvo</button>` + endBtn;
  else if (S.route) bar.innerHTML = `<div class="rb-top"><div class="rb-ic">${I('compass')}</div><div class="rb-t"><small>Rumbo a</small><b>${esc(S.route.tgt.name)}</b></div><div class="rb-d"><b>${fmtDist(S.route.meters)}</b><small>${fmtMin(S.route.secs)} a pie${S.route.real ? '' : ' · recta'}</small></div></div><button class="btn ok" data-safe>${I('check')}Ya estoy a salvo</button>` + endBtn;
  else bar.innerHTML = head(I('compass'), 'Ruta', 'Calculando…');
  const goTxt = $('al-go');
  if (goTxt) goTxt.innerHTML = S.route ? `${I('arrow-right')}Dirigite a <b>${esc(S.route.tgt.name)}</b><br>${fmtDist(S.route.meters)} · ${fmtMin(S.route.secs)}` : (S.points.length ? 'Buscando tu ubicación…' : 'Sin puntos de encuentro cargados');
}
$('routebar').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.matches('[data-safe]')) setSafe(true);
  if (b.matches('[data-unsafe]')) setSafe(false);
  if (b.matches('[data-end]')) endAlarm();
});
async function setSafe(v) { try { await api('POST', '/api/safe', {safe: v, point_id: S.route && S.route.tgt.id}); if (v) { stopSiren(); stopVibration(); } } catch (e) { toast(e.message); } }
$('me-safe').onclick = () => { const m = meUser(); setSafe(!(m && m.safe)); };

/* ------------------------------------------------------------ pestañas y render */
function curTab() { return document.querySelector('.tab.active').id.slice(4); }
function showTab(t) {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x.id === 'tab-' + t));
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
  if (t === 'chat') { S.unread = 0; renderBadge(); const l = $('chat-log'); l.scrollTop = l.scrollHeight; }
  if (t === 'map' && S.map) setTimeout(() => S.map.invalidateSize(), 50);
}
document.querySelectorAll('#nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
function renderBadge() { const b = $('chat-badge'); b.hidden = !S.unread; b.textContent = S.unread; }

function renderAll() { if (!S.me) return; renderTop(); renderBanner(); renderPeople(); renderChat(); renderPoints(); renderMe(); renderPointsOnMap(); renderUsersOnMap(); renderRouteBar(); renderBattery(); refreshPerms(); }
function renderTop() {
  $('c-safe').textContent = S.counts.safe; $('c-unsafe').textContent = S.counts.unsafe; $('c-total').textContent = S.counts.total;
  $('prog-bar').style.width = (S.counts.total ? Math.round(S.counts.safe / S.counts.total * 100) : 0) + '%';
  const st = $('state'), a = S.active;
  st.textContent = a ? (a.drill ? 'Simulacro' : 'Alarma activa') : 'En espera'; st.className = 'state' + (a ? (a.drill ? ' drill' : ' on') : '');
  const m = meUser(); $('me-safe').innerHTML = m && m.safe ? I('circle-x') + 'Todavía no estoy a salvo' : I('circle-check') + 'Estoy a salvo';
  $('me-safe').className = 'btn big ' + (m && m.safe ? '' : 'ok');
}
function statusTag(u) {
  if (u.safe) { const p = S.points.find(x => x.id === u.safe_point_id); return `<span class="tag ok">${I('check')}${esc(p ? p.name : 'a salvo')}</span>`; }
  if (!u.online) return `<span class="tag off">${I('wifi-off')}sin señal</span>`;
  return `<span class="tag bad">${I('x')}sin salvar</span>`;
}
function battTxt(u) { return u.battery != null ? ` · ${I('battery', 'sm')}${Math.round(u.battery*100)}%` : ''; }
function renderPeople() {
  $('ledby').innerHTML = S.ledBy.map(l => `<div class="item"><div class="nm"><b>${I('user')}${esc(l.leader_name)} te tiene a su cargo</b><small>Si tenés la app, podés contarte por tu cuenta.</small></div><button class="btn" data-unlink="${l.id}">Desligarme</button></div>`).join('');
  $('dep-list-box').innerHTML = S.deps.map(d => {
    const u = d.user_id ? S.users.get(d.user_id) : null;
    const st = u ? statusTag(u) : `<span class="tag ${d.safe ? 'ok' : 'bad'}">${d.safe ? I('check') + 'a salvo' : I('x') + 'sin salvar'}</span>`;
    const act = u ? '<small>usa la app</small>' : `<button class="btn" data-dep="${d.id}" data-v="${d.safe ? 0 : 1}">${d.safe ? 'Quitar' : 'A salvo'}</button>`;
    return `<div class="item">${avatar(d.name, (u ? u.safe : d.safe) ? 'ok' : 'bad')}<div class="nm"><b>${esc(d.name)}</b><small>${u ? 'tiene la app' : 'sin celular'}</small></div>${st}${act}<button class="btn" data-depdel="${d.id}" title="Quitar de mi lista">${I('x')}</button></div>`;
  }).join('') || '<p class="muted small">Todavía no agregaste a nadie.</p>';
  const f = norm($('people-filter').value);
  const list = [...S.users.values()].filter(u => !f || norm(u.name).includes(f))
    .sort((a, b) => (a.safe - b.safe) || a.name.localeCompare(b.name));
  $('people-n').textContent = `(${S.counts.safe}/${S.counts.total})`;
  $('people-list').innerHTML = list.map(u => `<div class="item">${avatar(u.name, u.safe ? 'ok' : u.online ? 'bad' : '')}<div class="nm"><b>${esc(u.name)}${u.role !== 'user' ? I('star', 'sm') : ''}</b><small>${u.online ? 'en línea' : 'visto hace ' + ago(u.loc_at)}${battTxt(u)}</small></div>${statusTag(u)}</div>`).join('');
}
const avatar = (name, cls) => `<div class="av ${cls}">${esc((name || '?').split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase())}</div>`;
const norm = s => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
$('people-filter').oninput = renderPeople;
$('tab-people').addEventListener('click', async e => {
  const t = e.target.closest('button') || e.target;
  try {
    if (t.dataset.unlink) { await api('POST', '/api/unlink', {dependent_id: Number(t.dataset.unlink)}); toast('Ahora contás como persona independiente'); await loadState(); }
    if (t.dataset.dep) { await api('PUT', '/api/dependents/' + t.dataset.dep, {safe: t.dataset.v === '1'}); await loadState(); }
    if (t.dataset.depdel) { await api('DELETE', '/api/dependents/' + t.dataset.depdel); await loadState(); }
  } catch (err) { toast(err.message); }
});
$('dep-form').onsubmit = async e => {
  e.preventDefault(); const name = $('dep-name').value.trim(); if (!name) return;
  try { const r = await api('POST', '/api/dependents', {name}); $('dep-name').value = ''; toast(r.linked ? 'Agregado: ya tiene la app, se vincula' : 'Agregado'); await loadState(); } catch (err) { toast(err.message); }
};
$('dep-name').oninput = async () => {
  const v = $('dep-name').value.trim(); if (v.length < 2) return;
  try { const r = await api('GET', '/api/users?q=' + encodeURIComponent(v)); $('dep-list').innerHTML = r.map(u => `<option value="${esc(u.name)}">`).join(''); } catch {}
};
$('dep-all').onclick = async () => { try { await api('POST', '/api/dependents/allsafe', {safe: true}); toast('Marcados a salvo'); await loadState(); } catch (e) { toast(e.message); } };

/* chat */
function renderChat() {
  const l = $('chat-log'), atEnd = l.scrollTop + l.clientHeight > l.scrollHeight - 60;
  l.innerHTML = S.chat.map(m => {
    const t = new Date(m.ts * 1000).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
    if (m.system) return `<div class="msg sys">${esc(m.text)}<small>${t}</small></div>`;
    return `<div class="msg ${S.me && m.user_id === S.me.id ? 'me' : ''}"><small>${esc(m.name)} · ${t}</small>${esc(m.text)}</div>`;
  }).join('');
  if (atEnd) l.scrollTop = l.scrollHeight;
}
$('chat-form').onsubmit = async e => {
  e.preventDefault(); const t = $('chat-input').value.trim(); if (!t) return; $('chat-input').value = '';
  try { await api('POST', '/api/chat', {text: t}); } catch (err) { toast(err.message); }
};

/* puntos */
function renderPoints() {
  $('points-list').innerHTML = S.points.map(p => `<div class="item"><div class="av pt">${I('map-pin')}</div><div class="nm"><b>${esc(p.name)}</b><small>${S.counts.by_point[p.id] || 0} a salvo · radio ${p.radius} m${p.note ? ' · ' + esc(p.note) : ''}</small></div>
    <button class="btn" data-go="${p.id}">${I('navigation')}Ir</button>${canEdit() ? `<button class="btn" data-pedit="${p.id}">Editar</button>` : ''}</div>`).join('') || '<p class="muted">No hay puntos de encuentro. Los líderes pueden agregarlos.</p>';
}
$('tab-points').addEventListener('click', e => { const id = (e.target.closest('button') || e.target).dataset.pedit; if (id) openPointDialog(S.points.find(p => p.id === Number(id))); });
$('pt-add').onclick = () => { S.addMode = true; showTab('map'); toast('Tocá en el mapa donde va el punto de encuentro', 5000); };
function openPointDialog(p) {
  $('pt-title').textContent = p.id ? 'Editar punto' : 'Nuevo punto de encuentro';
  $('point-form').dataset.id = p.id || '';
  $('pt-name').value = p.name || ''; $('pt-radius').value = p.radius || 40; $('pt-note').value = p.note || '';
  $('pt-lat').value = (+p.lat).toFixed(6); $('pt-lng').value = (+p.lng).toFixed(6); $('pt-del').hidden = !p.id; $('dlg-point').showModal();
}
$('pt-cancel').onclick = () => $('dlg-point').close();
$('pt-here').onclick = () => navigator.geolocation.getCurrentPosition(p => { $('pt-lat').value = p.coords.latitude.toFixed(6); $('pt-lng').value = p.coords.longitude.toFixed(6); }, () => toast('No se pudo obtener tu ubicación'), {enableHighAccuracy: true, timeout: 10000});
$('point-form').onsubmit = async e => {
  e.preventDefault(); const id = e.target.dataset.id;
  const body = {name: $('pt-name').value, radius: Number($('pt-radius').value), note: $('pt-note').value, lat: Number($('pt-lat').value), lng: Number($('pt-lng').value)};
  try { await (id ? api('PUT', '/api/points/' + id, body) : api('POST', '/api/points', body)); $('dlg-point').close(); toast('Guardado'); if (!id) S.map.setView([body.lat, body.lng], 17); } catch (err) { toast(err.message); }
};
$('pt-del').onclick = async () => {
  if (!confirm('¿Eliminar este punto de encuentro?')) return;
  try { await api('DELETE', '/api/points/' + $('point-form').dataset.id); $('dlg-point').close(); } catch (e) { toast(e.message); }
};

/* perfil */
function renderMe() {
  const r = {user: 'Persona', leader: 'Líder de evacuación', admin: 'Administrador'}[S.me.role];
  $('me-info').innerHTML = `<div class="item"><div class="nm"><b>${esc(S.me.name)}</b><small>${r}${S.me.phone ? ' · ' + esc(S.me.phone) : ''}</small></div></div>`;
}
$('me-logout').onclick = () => { if (confirm('¿Cerrar sesión en este celular?')) logout(); };
$('me-leave').onclick = async () => { if (!confirm('Te das de baja del plan de evacuación. ¿Seguro?')) return; try { await api('POST', '/api/leave', {}); } catch {} logout(); };

/* ------------------------------------------------------------ radio (walkie-talkie) */
let micStream = null, rec = null, recChunks = [], recStart = 0, recTimer = null;
async function getMic() { if (!micStream) micStream = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: true, noiseSuppression: true}}); return micStream; }
function pickMime() { return ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg'].find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || ''; }
async function pttStart(e) {
  e.preventDefault(); if (rec) return;
  try { await getMic(); } catch { toast('Permiso de micrófono denegado'); return; }
  const mime = pickMime();
  recChunks = []; rec = new MediaRecorder(micStream, mime ? {mimeType: mime} : undefined);
  rec.ondataavailable = ev => ev.data.size && recChunks.push(ev.data);
  rec.onstop = async () => {
    const dur = Date.now() - recStart, type = rec.mimeType || mime || 'audio/webm'; rec = null;
    $('ptt').classList.remove('rec'); $('ptt-status').innerHTML = '&nbsp;';
    if (dur < 400) return;
    const blob = new Blob(recChunks, {type});
    const b64 = await new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result.split(',')[1]); r.readAsDataURL(blob); });
    try { await api('POST', '/api/ptt', {mime: type, data: b64}); addPttLog('Vos (enviado)'); } catch (err) { toast(err.message); }
  };
  recStart = Date.now(); rec.start(); $('ptt').classList.add('rec'); $('ptt-status').innerHTML = I('radio') + 'Transmitiendo…';
  navigator.vibrate && navigator.vibrate(40);
  recTimer = setTimeout(pttStop, 30000);
}
function pttStop() { clearTimeout(recTimer); if (rec && rec.state !== 'inactive') rec.stop(); }
const ptt = $('ptt');
ptt.addEventListener('pointerdown', pttStart); ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => ptt.addEventListener(ev, pttStop));
ptt.addEventListener('contextmenu', e => e.preventDefault());
function addPttLog(who) { const d = document.createElement('div'); d.className = 'item'; d.innerHTML = `<div class="nm"><b>${I('mic')}${esc(who)}</b><small>${new Date().toLocaleTimeString()}</small></div>`; $('ptt-log').prepend(d); while ($('ptt-log').children.length > 6) $('ptt-log').lastChild.remove(); }
let pttQueue = [], pttPlaying = false;
function playPtt(ev) {
  pttQueue.push(ev); if (!pttPlaying) nextPtt();
  if (curTab() !== 'radio') toast(ev.name + ' está hablando por radio', 2500);
}
function nextPtt() {
  const ev = pttQueue.shift(); if (!ev) { pttPlaying = false; $('ptt-status').innerHTML = '&nbsp;'; return; }
  pttPlaying = true; addPttLog(ev.name); $('ptt-status').innerHTML = I('volume') + esc(ev.name) + ' habla…';
  try {
    const bin = atob(ev.data), arr = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const a = new Audio(URL.createObjectURL(new Blob([arr], {type: ev.mime})));
    a.onended = a.onerror = nextPtt; a.play().catch(nextPtt);
  } catch { nextPtt(); }
}

/* ------------------------------------------------------------ varios */
$('banner').addEventListener('click', () => { if (S.active) $('alarm').hidden = false; });
window.addEventListener('online', () => { if (S.token && (!S.es || S.es.readyState === 2)) connectSSE(); });
boot();
})();
