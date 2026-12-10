// profiles.js — rider profiles (localStorage) and their mapping onto VESC 6.02 MCCONF fields.
import { kmhToErpm } from './vesc_protocol.js';

const KEY = 'vesc_pwa_profiles_v1';

export const LEGAL_SPEED_KMH = 25;
export const FULL_MAX_DUTY = 0.95;

export const SENSOR_MODES = [
  { value: 0, label: 'Sensorless' },
  { value: 2, label: 'Hall Sensors' },
  { value: 3, label: 'HFI' },
];

const DEFAULTS = [
  { id: 'legal-25', name: 'Legal 25', color: '#00e5ff', base: true, maxSpeedKmh: 25, maxBatteryCurrent: 20, maxMotorCurrent: 35, focSensorMode: 2, fwEnabled: false, fwCurrentMax: 0, regenMotorCurrent: 25, regenBatteryCurrent: 12 },
  { id: 'ciudad', name: 'Ciudad', color: '#39ff14', maxSpeedKmh: 38, maxBatteryCurrent: 30, maxMotorCurrent: 55, focSensorMode: 2, fwEnabled: false, fwCurrentMax: 0, regenMotorCurrent: 35, regenBatteryCurrent: 15 },
  { id: 'sport', name: 'Sport', color: '#ff9f1c', maxSpeedKmh: 52, maxBatteryCurrent: 45, maxMotorCurrent: 80, focSensorMode: 2, fwEnabled: true, fwCurrentMax: 15, regenMotorCurrent: 45, regenBatteryCurrent: 20 },
  { id: 'track', name: 'Track FW', color: '#ff2a55', maxSpeedKmh: 65, maxBatteryCurrent: 55, maxMotorCurrent: 100, focSensorMode: 0, fwEnabled: true, fwCurrentMax: 30, regenMotorCurrent: 50, regenBatteryCurrent: 25 },
];

export function loadProfiles() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY));
    if (Array.isArray(list) && list.some((p) => p.id === 'legal-25')) return list;
  } catch { /* fall through to defaults */ }
  const list = structuredClone(DEFAULTS);
  saveProfiles(list);
  return list;
}

export function saveProfiles(list) {
  localStorage.setItem(KEY, JSON.stringify(list));
}

export function createProfile(list, data = {}) {
  const p = { ...structuredClone(DEFAULTS[1]), ...data, id: 'p' + Date.now().toString(36), base: false, name: data.name || 'Nuevo perfil' };
  list.push(p);
  saveProfiles(list);
  return p;
}

export function updateProfile(list, id, data) {
  const p = list.find((x) => x.id === id);
  if (!p) return null;
  Object.assign(p, data, { id: p.id, base: p.base });
  saveProfiles(list);
  return p;
}

export function duplicateProfile(list, id) {
  const src = list.find((x) => x.id === id);
  if (!src) return null;
  return createProfile(list, { ...src, name: src.name + ' (copia)' });
}

export function deleteProfile(list, id) {
  const i = list.findIndex((x) => x.id === id);
  if (i < 0 || list[i].base) return false; // the 25 km/h base profile is permanent
  list.splice(i, 1);
  saveProfiles(list);
  return true;
}

// PERMANENT (flash) patch sent with COMM_SET_MCCONF. The stored top speed is ALWAYS 25 km/h so a
// power cycle boots limited; the profile's real speed is unlocked in RAM by profileToTempMcconf().
// With Field Weakening the duty is capped below foc_fw_duty_start so FW cannot exceed 25 km/h after reboot.
// Everything else in MCCONF is preserved untouched.
export function profileToMcconfPatch(p, vehicle, currentMcconf = {}) {
  const fw = p.fwEnabled && Number(p.fwCurrentMax) > 0;
  const fwStart = currentMcconf.foc_fw_duty_start || 0.90;
  return {
    l_max_duty: fw ? Math.min(0.85, Math.max(0.50, fwStart - 0.05)) : FULL_MAX_DUTY,
    l_max_erpm: kmhToErpm(LEGAL_SPEED_KMH, vehicle),
    l_min_erpm: -kmhToErpm(Math.min(p.maxSpeedKmh, 15), vehicle), // reverse capped at 15 km/h
    l_current_max: Math.abs(p.maxMotorCurrent),
    l_in_current_max: Math.abs(p.maxBatteryCurrent),
    l_current_min: -Math.abs(p.regenMotorCurrent),
    l_in_current_min: -Math.abs(p.regenBatteryCurrent),
    foc_sensor_mode: Number(p.focSensorMode),
    foc_fw_current_max: p.fwEnabled ? Math.abs(p.fwCurrentMax) : 0,
  };
}

// RAM-only unlock sent right after the flash write with COMM_SET_MCCONF_TEMP (store = 0):
// the profile's real top speed and full duty; lost on power cycle (boots back at 25 km/h).
export function profileToTempMcconf(p, vehicle, currentMcconf = {}) {
  return {
    store: 0, forwardCan: 0, ack: 1, divideByControllers: 0,
    l_current_min_scale: currentMcconf.l_current_min_scale ?? 1,
    l_current_max_scale: currentMcconf.l_current_max_scale ?? 1,
    l_min_erpm: -kmhToErpm(Math.min(p.maxSpeedKmh, 15), vehicle),
    l_max_erpm: kmhToErpm(p.maxSpeedKmh, vehicle),
    l_min_duty: currentMcconf.l_min_duty ?? 0.005,
    l_max_duty: FULL_MAX_DUTY,
    l_watt_min: currentMcconf.l_watt_min ?? -1500000,
    l_watt_max: currentMcconf.l_watt_max ?? 1500000,
    l_in_current_min: -Math.abs(p.regenBatteryCurrent),
    l_in_current_max: Math.abs(p.maxBatteryCurrent),
  };
}
