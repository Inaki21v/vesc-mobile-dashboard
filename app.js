// app.js — UI controller: cockpit, profiles, battery model, persistence, safety interlocks.
import {
  erpmToKmh, tachometerToKm, patchMcconf, FAULT_CODES, FOC_SENSOR_MODE,
} from './vesc_protocol.js';
import { VescBleTransport, VescSerialTransport, VescDemoTransport } from './vesc_transport.js';
import {
  SENSOR_MODES, loadProfiles, saveProfiles, createProfile, updateProfile, duplicateProfile,
  deleteProfile, profileToMcconfPatch, profileToTempMcconf, LEGAL_SPEED_KMH,
} from './profiles.js';

const $ = (id) => document.getElementById(id);
const LEGAL_ID = 'legal-25';
const MOVING_KMH = 0.2;
const MOVING_ERPM = 20;

// ------------------------------------------------------------------ persistence
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};

const settings = {
  cells: 13, minV: 42.0, maxV: 54.6, capacityWh: 1248, rInt: 0.08,
  wheelDiameterM: 0.254, motorPoles: 30, gearRatio: 1,
  ...store.get('vesc_pwa_settings_v1', {}),
};
const odo = { odo: 0, trip: 0, ...store.get('vesc_pwa_odo_v1', {}) };

const state = {
  profiles: loadProfiles(),
  activeId: LEGAL_ID,       // always boot in the limited profile
  unlocked: false,
  transport: null,
  telemetry: null,
  speedKmh: 0,
  erpm: 0,
  gpsKmh: 0,
  speedSrc: store.get('vesc_pwa_speedsrc', 'vesc'),
  busy: false,              // MCCONF operation in progress
  filteredV: null,
  lastTach: null,
  base: null,               // { wh, km } session baseline for Wh/km
  sessionKm: 0,
  failures: 0,
};

const vehicle = () => ({
  wheelDiameterM: settings.wheelDiameterM, motorPoles: settings.motorPoles, gearRatio: settings.gearRatio,
});
const activeProfile = () => state.profiles.find((p) => p.id === state.activeId) ?? state.profiles[0];

// ------------------------------------------------------------------ utils
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '--');
function isStopped() {
  return !!state.telemetry && Math.abs(state.speedKmh) <= MOVING_KMH && Math.abs(state.erpm) <= MOVING_ERPM;
}

// ------------------------------------------------------------------ battery model
// Per-cell open-circuit curve of a Li-ion cell: [cell V, SoC %].
const CELL_CURVE = [
  [3.23, 0], [3.40, 5], [3.52, 10], [3.62, 20], [3.68, 30], [3.73, 40],
  [3.78, 50], [3.84, 60], [3.91, 70], [3.99, 80], [4.08, 90], [4.20, 100],
];

function socFromPackV(v) {
  // map the configurable [minV,maxV] window onto the 3.23..4.20 V/cell curve
  const span = Math.max(0.1, settings.maxV - settings.minV);
  const cellV = 3.23 + ((v - settings.minV) / span) * (4.20 - 3.23);
  if (cellV <= CELL_CURVE[0][0]) return 0;
  for (let i = 1; i < CELL_CURVE.length; i++) {
    if (cellV <= CELL_CURVE[i][0]) {
      const [v0, s0] = CELL_CURVE[i - 1];
      const [v1, s1] = CELL_CURVE[i];
      return s0 + (s1 - s0) * (cellV - v0) / (v1 - v0);
    }
  }
  return 100;
}

// Anti-sag: add back the I*R drop (battI is negative when regenerating), then low-pass
// asymmetrically so SoC drops slowly under load and recovers a bit faster at rest.
function filterVoltage(vIn, battI) {
  const comp = vIn + battI * settings.rInt;
  if (state.filteredV === null) state.filteredV = comp;
  const a = comp < state.filteredV ? 0.03 : 0.08;
  state.filteredV += (comp - state.filteredV) * a;
  return state.filteredV;
}

// ------------------------------------------------------------------ telemetry -> UI
function thermalClass(t) {
  if (!Number.isFinite(t)) return '';
  if (t < 55) return 't-ok';
  if (t < 75) return 't-warm';
  if (t < 90) return 't-hot';
  return 't-crit';
}

function onTelemetry(t) {
  state.telemetry = t;
  state.failures = 0;
  state.erpm = t.rpm;
  state.speedKmh = erpmToKmh(t.rpm, vehicle());

  // distance (tachometerAbs: 6 steps per electrical revolution)
  if (state.lastTach !== null && t.tachometerAbs >= state.lastTach) {
    const km = tachometerToKm(t.tachometerAbs - state.lastTach, vehicle());
    if (km < 0.05) { odo.odo += km; odo.trip += km; state.sessionKm += km; }
  }
  state.lastTach = t.tachometerAbs;
  const netWh = t.wattHours - t.wattHoursCharged;
  if (!state.base) state.base = { wh: netWh };

  render();
}

function render() {
  const t = state.telemetry;
  const shown = state.speedSrc === 'gps' ? state.gpsKmh : Math.abs(state.speedKmh);
  $('speed').textContent = Math.round(shown);
  $('btn-speed-src').textContent = state.speedSrc === 'gps' ? 'GPS' : 'VESC';

  const dir = !t ? 'N' : state.speedKmh > 0.5 ? 'D' : state.speedKmh < -0.5 ? 'R' : 'N';
  const dEl = $('dir');
  dEl.textContent = dir;
  dEl.className = 'dir ' + dir;

  const st = $('status');
  if (!t) { st.textContent = state.transport ? 'SIN DATOS' : 'DESCONECTADO'; st.className = 'status'; }
  else if (t.fault) { st.textContent = 'FALLO: ' + (FAULT_CODES[t.fault] ?? t.fault); st.className = 'status fault'; }
  else { st.textContent = t.avgInputCurrent < -0.5 ? 'REGENERANDO' : Math.abs(state.speedKmh) > MOVING_KMH ? 'EN MARCHA' : 'LISTO'; st.className = 'status ok'; }

  // power bar (scaled to the active profile's limits)
  const w = t ? t.vIn * t.avgInputCurrent : 0;
  const prof = activeProfile();
  const maxPos = Math.max(500, prof.maxBatteryCurrent * (t?.vIn || 50));
  const maxNeg = Math.max(300, prof.regenBatteryCurrent * (t?.vIn || 50));
  const drive = $('power-drive');
  const regen = $('power-regen');
  if (w >= 0) {
    const f = Math.min(1, w / maxPos);
    drive.style.width = (f * 50) + '%';
    drive.className = 'power-drive' + (f > 0.85 ? ' high' : f > 0.6 ? ' mid' : '');
    regen.style.width = '0';
  } else {
    regen.style.width = (Math.min(1, -w / maxNeg) * 50) + '%';
    drive.style.width = '0';
  }
  const pv = $('power-val');
  pv.textContent = Math.round(w) + ' W';
  pv.className = w < -5 ? 'regen' : '';

  // battery
  if (t) {
    const vf = filterVoltage(t.vIn, t.avgInputCurrent);
    const soc = Math.round(socFromPackV(vf));
    $('batt-pct').textContent = soc;
    const fill = $('batt-fill');
    fill.style.width = soc + '%';
    fill.className = soc < 15 ? 'low' : soc < 35 ? 'mid' : '';
    $('batt-v').textContent = fmt(t.vIn, 1);
    $('batt-range').textContent = fmt(estimateRange(soc), 0);
    $('t-fet').textContent = fmt(t.tempFet, 0);
    $('t-fet').className = 'temp ' + thermalClass(t.tempFet);
    $('t-motor').textContent = fmt(t.tempMotor, 0);
    $('t-motor').className = 'temp ' + thermalClass(t.tempMotor);
    $('i-motor').textContent = fmt(t.avgMotorCurrent, 1);
    $('i-batt').textContent = fmt(t.avgInputCurrent, 1);
  }
  $('odo').textContent = fmt(odo.odo, 1);
  $('trip').textContent = fmt(odo.trip, 2);
  updateSafety();
}

function estimateRange(soc) {
  const remainingWh = soc / 100 * settings.capacityWh;
  let whPerKm = 18;
  if (state.base && state.sessionKm > 0.2) {
    const used = (state.telemetry.wattHours - state.telemetry.wattHoursCharged) - state.base.wh;
    if (used > 0) whPerKm = Math.max(5, used / state.sessionKm);
  }
  return remainingWh / whPerKm;
}

setInterval(() => store.set('vesc_pwa_odo_v1', odo), 2000);
window.addEventListener('pagehide', () => store.set('vesc_pwa_odo_v1', odo));

// ------------------------------------------------------------------ GPS speed
let gpsWatch = null;
function updateGps() {
  if (state.speedSrc === 'gps' && gpsWatch === null && 'geolocation' in navigator) {
    gpsWatch = navigator.geolocation.watchPosition(
      (p) => { state.gpsKmh = (p.coords.speed ?? 0) * 3.6; render(); },
      () => toast('GPS no disponible'),
      { enableHighAccuracy: true, maximumAge: 1000 },
    );
  } else if (state.speedSrc !== 'gps' && gpsWatch !== null) {
    navigator.geolocation.clearWatch(gpsWatch);
    gpsWatch = null;
  }
}
$('btn-speed-src').addEventListener('click', () => {
  state.speedSrc = state.speedSrc === 'gps' ? 'vesc' : 'gps';
  store.set('vesc_pwa_speedsrc', state.speedSrc);
  updateGps();
  render();
});

// ------------------------------------------------------------------ connection
let pollTimer = null;
let polling = false;

function setConnUi() {
  const on = !!state.transport;
  $('conn-dot').classList.toggle('on', on);
  $('conn-text').textContent = on ? { ble: 'Bluetooth', serial: 'USB', demo: 'Demo' }[state.transport.getMode()] : 'Desconectado';
  $('demo-controls').hidden = !(on && state.transport.getMode() === 'demo');
}

async function connect(Transport) {
  $('dlg-conn').close();
  if (state.transport) await state.transport.disconnect();
  const tr = new Transport();
  tr.onLog = (m) => console.log('[vesc]', m);
  tr.onDisconnect = () => { stopPolling(); state.transport = null; state.telemetry = null; setConnUi(); render(); toast('Desconectado'); };
  try {
    await tr.connect();
  } catch (e) {
    console.error('[vesc] connect error:', e);
    toast('No se pudo conectar: ' + e.message, 5500);
    return;
  }
  state.transport = tr;
  state.filteredV = null;
  state.lastTach = null;
  state.base = null;
  state.sessionKm = 0;
  setConnUi();
  startPolling();
  toast('Conectado');
  // Boot limited: write the 25 km/h profile as soon as the first telemetry arrives.
  state.activeId = LEGAL_ID;
  state.unlocked = false;
  renderLock();
  renderQuick();
  setTimeout(() => applyProfile(activeProfile(), { silent: true }), 600);
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(async () => {
    if (polling || !state.transport) return;
    polling = true;
    try {
      onTelemetry(await state.transport.requestValues());
    } catch {
      if (++state.failures >= 8) { state.telemetry = null; render(); }
    } finally { polling = false; }
  }, 100);
}
function stopPolling() { clearInterval(pollTimer); pollTimer = null; polling = false; }

$('btn-conn').addEventListener('click', () => {
  $('c-ble').disabled = !VescBleTransport.supported();
  $('c-serial').disabled = !VescSerialTransport.supported();
  $('c-disc').disabled = !state.transport;
  $('dlg-conn').showModal();
});
$('c-ble').addEventListener('click', () => connect(VescBleTransport));
$('c-serial').addEventListener('click', () => connect(VescSerialTransport));
$('c-demo').addEventListener('click', () => connect(VescDemoTransport));
$('c-disc').addEventListener('click', async () => { $('dlg-conn').close(); await state.transport?.disconnect(); });

// demo controls
function holdButton(id, throttle) {
  const b = $(id);
  const set = (v) => state.transport?.setControls?.({ throttle: v });
  b.addEventListener('pointerdown', (e) => { b.setPointerCapture(e.pointerId); set(throttle); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, () => set(0));
}
holdButton('demo-accel', 1);
holdButton('demo-brake', -1);
$('demo-rev').addEventListener('click', (e) => {
  const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
  e.currentTarget.setAttribute('aria-pressed', String(on));
  state.transport?.setControls?.({ reverse: on });
});

// ------------------------------------------------------------------ lock / unlock gesture
let taps = [];
$('speed').addEventListener('click', () => {
  const now = Date.now();
  taps = taps.filter((x) => now - x < 2000);
  taps.push(now);
  if (taps.length >= 5) {
    taps = [];
    state.unlocked = !state.unlocked;
    navigator.vibrate?.([40, 40, 80]);
    toast(state.unlocked ? 'Desbloqueado' : 'Bloqueado a 25 km/h');
    if (!state.unlocked && state.activeId !== LEGAL_ID) selectProfile(LEGAL_ID);
    renderLock();
    renderQuick();
    renderProfiles();
  }
});

function renderLock() {
  const b = $('lock-badge');
  b.textContent = state.unlocked ? '🔓' : '🔒 25';
  b.classList.toggle('unlocked', state.unlocked);
}

// ------------------------------------------------------------------ profiles
function renderQuick() {
  const box = $('quick-profiles');
  box.replaceChildren();
  for (const p of state.profiles) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = p.name;
    b.style.setProperty('--c', p.color);
    b.classList.toggle('active', p.id === state.activeId);
    b.disabled = !state.unlocked && p.id !== LEGAL_ID;
    b.addEventListener('click', () => selectProfile(p.id));
    box.append(b);
  }
}

async function selectProfile(id) {
  const p = state.profiles.find((x) => x.id === id);
  if (!p) return;
  if (await applyProfile(p)) { state.activeId = id; renderQuick(); renderProfiles(); render(); }
}

// Safety-critical: writes MCCONF only when completely stopped (and unlocked for non-base profiles).
async function applyProfile(p, { silent = false } = {}) {
  const say = (m) => { if (!silent || !m.startsWith('OK')) toast(m); };
  if (!state.transport) { say('Conecta primero'); return false; }
  if (!state.unlocked && p.id !== LEGAL_ID) { say('Bloqueado: solo perfil 25 km/h'); return false; }
  if (!isStopped()) { say('Bloqueado: el patinete debe estar parado (0 km/h)'); return false; }
  if (state.busy) return false;
  state.busy = true;
  updateSafety();
  try {
    const { raw, parsed } = await state.transport.getMcconf();   // COMM_GET_MCCONF (14)
    if (!isStopped()) throw new Error('El patinete se ha movido; cancelado');
    // 1) flash: always 25 km/h (+ capped duty if FW) -> boots limited even after power-off
    const patched = patchMcconf(raw, profileToMcconfPatch(p, vehicle(), parsed));
    await state.transport.setMcconf(patched);            // COMM_SET_MCCONF (13)
    // 2) RAM only: unlock the profile's real speed (COMM_SET_MCCONF_TEMP 48, store=0)
    if (p.maxSpeedKmh > LEGAL_SPEED_KMH || (p.fwEnabled && p.fwCurrentMax > 0)) {
      await new Promise((r) => setTimeout(r, 100));
      if (!isStopped()) throw new Error('El patinete se ha movido; desbloqueo cancelado (queda a 25 km/h)');
      await state.transport.setMcconfTemp(profileToTempMcconf(p, vehicle(), parsed));
    }
    if (!silent) toast('Perfil «' + p.name + '» aplicado');
    return true;
  } catch (e) {
    toast('Error MCCONF: ' + e.message);
    return false;
  } finally {
    state.busy = false;
    updateSafety();
  }
}

function updateSafety() {
  const el = $('safety');
  const connected = !!state.transport;
  const stopped = isStopped();
  const ok = connected && stopped;
  el.className = 'safety ' + (ok ? 'ok' : 'bad');
  el.textContent = !connected ? 'SIN CONEXIÓN — no se puede escribir MCCONF'
    : stopped ? 'PARADO (0 km/h) — Seguro escribir MCCONF'
      : 'EN MOVIMIENTO — Escritura MCCONF bloqueada';
  for (const b of document.querySelectorAll('[data-apply], #btn-read')) {
    b.disabled = !ok || state.busy || (b.dataset.apply !== undefined && !state.unlocked && b.dataset.apply !== LEGAL_ID);
  }
}

function renderProfiles() {
  const box = $('profile-list');
  box.replaceChildren();
  for (const p of state.profiles) {
    const c = document.createElement('div');
    c.className = 'pcard' + (p.id === state.activeId ? ' active' : '');
    c.style.setProperty('--c', p.color);
    const mode = SENSOR_MODES.find((m) => m.value === Number(p.focSensorMode))?.label ?? '?';
    c.innerHTML = `<h3></h3><div class="chips">
      <span>${p.maxSpeedKmh} km/h</span><span>Batt ${p.maxBatteryCurrent} A</span><span>Motor ${p.maxMotorCurrent} A</span>
      <span>${mode}</span><span>FW ${p.fwEnabled ? p.fwCurrentMax : 0} A</span>
      <span>Regen ${p.regenMotorCurrent}/${p.regenBatteryCurrent} A</span></div>
      <div class="pactions"></div>`;
    c.querySelector('h3').textContent = p.name + (p.id === state.activeId ? ' ✓' : '');
    const acts = c.querySelector('.pactions');
    const mk = (label, fn, extra = {}) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn'; b.textContent = label;
      Object.assign(b.dataset, extra);
      b.addEventListener('click', fn);
      acts.append(b);
      return b;
    };
    mk('Aplicar', () => selectProfile(p.id), { apply: p.id });
    mk('Editar', () => openEditor(p));
    mk('Duplicar', () => { duplicateProfile(state.profiles, p.id); renderQuick(); renderProfiles(); });
    if (!p.base) {
      mk('Eliminar', () => {
        if (!confirm('¿Eliminar «' + p.name + '»?')) return;
        deleteProfile(state.profiles, p.id);
        if (state.activeId === p.id) state.activeId = LEGAL_ID;
        renderQuick(); renderProfiles();
      });
    }
    box.append(c);
  }
  updateSafety();
}

// editor
let editingId = null;
const form = $('form-editor');
$('ed-sensors').innerHTML = SENSOR_MODES.map((m) =>
  `<label><input type="radio" name="focSensorMode" value="${m.value}">${m.label}</label>`).join('');

function syncFw() {
  const on = form.elements.fwEnabled.checked;
  form.elements.fwCurrentMax.disabled = !on;
  if (!on) form.elements.fwCurrentMax.value = 0;
}
form.elements.fwEnabled.addEventListener('change', syncFw);

function openEditor(p) {
  editingId = p?.id ?? null;
  const d = p ?? { name: '', maxSpeedKmh: 30, maxBatteryCurrent: 25, maxMotorCurrent: 45, focSensorMode: 2, fwEnabled: false, fwCurrentMax: 0, regenMotorCurrent: 30, regenBatteryCurrent: 15 };
  $('ed-title').textContent = p ? 'Editar perfil' : 'Nuevo perfil';
  for (const k of ['name', 'maxSpeedKmh', 'maxBatteryCurrent', 'maxMotorCurrent', 'fwCurrentMax', 'regenMotorCurrent', 'regenBatteryCurrent']) form.elements[k].value = d[k];
  form.elements.fwEnabled.checked = !!d.fwEnabled;
  for (const r of form.querySelectorAll('input[name=focSensorMode]')) r.checked = Number(r.value) === Number(d.focSensorMode);
  syncFw();
  $('dlg-editor').showModal();
}
$('btn-new').addEventListener('click', () => openEditor(null));
$('dlg-editor').addEventListener('close', () => {
  if ($('dlg-editor').returnValue !== 'save') return;
  const f = form.elements;
  const data = {
    name: f.name.value.trim() || 'Perfil',
    maxSpeedKmh: Number(f.maxSpeedKmh.value),
    maxBatteryCurrent: Number(f.maxBatteryCurrent.value),
    maxMotorCurrent: Number(f.maxMotorCurrent.value),
    focSensorMode: Number(form.querySelector('input[name=focSensorMode]:checked')?.value ?? FOC_SENSOR_MODE.HALL),
    fwEnabled: f.fwEnabled.checked,
    fwCurrentMax: f.fwEnabled.checked ? Number(f.fwCurrentMax.value) : 0,
    regenMotorCurrent: Number(f.regenMotorCurrent.value),
    regenBatteryCurrent: Number(f.regenBatteryCurrent.value),
  };
  if (editingId) updateProfile(state.profiles, editingId, data);
  else createProfile(state.profiles, data);
  renderQuick(); renderProfiles();
});

// read current VESC config -> import as profile
$('btn-read').addEventListener('click', async () => {
  if (!state.transport || state.busy) return;
  try {
    const { parsed: c } = await state.transport.getMcconf();
    settings.motorPoles = c.si_motor_poles || settings.motorPoles;
    settings.gearRatio = c.si_gear_ratio || settings.gearRatio;
    settings.wheelDiameterM = c.si_wheel_diameter || settings.wheelDiameterM;
    store.set('vesc_pwa_settings_v1', settings);
    createProfile(state.profiles, {
      name: 'VESC actual',
      maxSpeedKmh: Math.round(erpmToKmh(c.l_max_erpm, vehicle())),
      maxBatteryCurrent: Math.round(c.l_in_current_max),
      maxMotorCurrent: Math.round(c.l_current_max),
      focSensorMode: [0, 2, 3].includes(c.foc_sensor_mode) ? c.foc_sensor_mode : 2,
      fwEnabled: c.foc_fw_current_max > 0,
      fwCurrentMax: Math.round(c.foc_fw_current_max),
      regenMotorCurrent: Math.round(Math.abs(c.l_current_min)),
      regenBatteryCurrent: Math.round(Math.abs(c.l_in_current_min)),
      color: '#b388ff',
    });
    renderQuick(); renderProfiles();
    toast('Configuración leída e importada como perfil');
  } catch (e) { toast('Error al leer: ' + e.message); }
});

// ------------------------------------------------------------------ settings
const sForm = $('form-settings');
// Changing the series count refreshes the min/max pack voltage (still editable afterwards)
sForm.elements.cells.addEventListener('input', () => {
  const c = Number(sForm.elements.cells.value);
  if (c >= 3) {
    sForm.elements.minV.value = (c * 3.23).toFixed(1);
    sForm.elements.maxV.value = (c * 4.2).toFixed(1);
  }
});
$('btn-settings').addEventListener('click', () => {
  for (const k of Object.keys(settings)) if (sForm.elements[k]) sForm.elements[k].value = settings[k];
  $('dlg-settings').showModal();
});
$('dlg-settings').addEventListener('close', () => {
  if ($('dlg-settings').returnValue !== 'save') return;
  for (const k of Object.keys(settings)) {
    const v = Number(sForm.elements[k]?.value);
    if (Number.isFinite(v) && v > 0) settings[k] = v;
  }
  store.set('vesc_pwa_settings_v1', settings);
  state.filteredV = null;
  render();
});

// ------------------------------------------------------------------ misc UI
$('btn-trip').addEventListener('click', () => {
  if (confirm('¿Poner TRIP a cero?')) { odo.trip = 0; store.set('vesc_pwa_odo_v1', odo); render(); }
});
for (const b of document.querySelectorAll('.nav button')) {
  b.addEventListener('click', () => {
    for (const x of document.querySelectorAll('.nav button')) x.classList.toggle('active', x === b);
    for (const s of document.querySelectorAll('.screen')) s.classList.toggle('active', s.id === 'screen-' + b.dataset.screen);
  });
}

renderLock();
renderQuick();
renderProfiles();
setConnUi();
updateGps();
render();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
