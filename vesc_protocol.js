// vesc_protocol.js — VESC firmware 6.02 binary protocol (framing, CRC16, buffers, MCCONF).
// Source of truth: vedderb/bldc tag release_6_02 (datatypes.h, util/buffer.c, util/crc.c,
// confgenerator.c). See ARCHITECTURE.md.

export const COMM = Object.freeze({
  FW_VERSION: 0,
  GET_VALUES: 4,
  SET_MCCONF: 13,
  GET_MCCONF: 14,
  ALIVE: 30,
  SET_MCCONF_TEMP: 48,
  SET_MCCONF_TEMP_SETUP: 49,
  GET_VALUES_SELECTIVE: 50,
});

export const MCCONF_SIGNATURE_602 = 776184161;

export const FOC_SENSOR_MODE = Object.freeze({ SENSORLESS: 0, ENCODER: 1, HALL: 2, HFI: 3 });

export const FAULT_CODES = [
  'NONE', 'OVER_VOLTAGE', 'UNDER_VOLTAGE', 'DRV', 'ABS_OVER_CURRENT', 'OVER_TEMP_FET',
  'OVER_TEMP_MOTOR', 'GATE_DRIVER_OVER_VOLTAGE', 'GATE_DRIVER_UNDER_VOLTAGE', 'MCU_UNDER_VOLTAGE',
  'BOOTING_FROM_WATCHDOG_RESET', 'ENCODER_SPI', 'ENCODER_SINCOS_BELOW_MIN_AMPLITUDE',
  'ENCODER_SINCOS_ABOVE_MAX_AMPLITUDE', 'FLASH_CORRUPTION', 'HIGH_OFFSET_CURRENT_SENSOR_1',
  'HIGH_OFFSET_CURRENT_SENSOR_2', 'HIGH_OFFSET_CURRENT_SENSOR_3', 'UNBALANCED_CURRENTS', 'BRK',
  'RESOLVER_LOT', 'RESOLVER_DOS', 'RESOLVER_LOS', 'FLASH_CORRUPTION_APP_CFG',
  'FLASH_CORRUPTION_MC_CFG', 'ENCODER_NO_MAGNET', 'ENCODER_MAGNET_TOO_STRONG', 'PHASE_FILTER',
  'ENCODER_FAULT', 'LV_OUTPUT_FAULT',
];

// ---------------------------------------------------------------- CRC16 (CCITT, poly 0x1021, init 0)
const CRC_TAB = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 8;
    for (let j = 0; j < 8; j++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) : (c << 1);
    t[i] = c & 0xffff;
  }
  return t;
})();

export function crc16(buf) {
  let crc = 0;
  for (let i = 0; i < buf.length; i++) {
    crc = (CRC_TAB[((crc >> 8) ^ buf[i]) & 0xff] ^ (crc << 8)) & 0xffff;
  }
  return crc;
}

// ---------------------------------------------------------------- Framing
export function buildPacket(payload) {
  const len = payload.length;
  let head;
  if (len <= 255) head = [0x02, len];
  else if (len <= 65535) head = [0x03, (len >> 8) & 0xff, len & 0xff];
  else throw new Error('Payload demasiado grande');
  const crc = crc16(payload);
  const out = new Uint8Array(head.length + len + 3);
  out.set(head, 0);
  out.set(payload, head.length);
  out[head.length + len] = (crc >> 8) & 0xff;
  out[head.length + len + 1] = crc & 0xff;
  out[head.length + len + 2] = 0x03;
  return out;
}

// Streaming parser: feed arbitrary chunks (BLE notifications of ~20 bytes, serial reads).
export class VescPacketParser {
  constructor(onPacket) {
    this.onPacket = onPacket;
    this.buf = [];
  }

  reset() { this.buf = []; }

  push(chunk) {
    for (let i = 0; i < chunk.length; i++) this.buf.push(chunk[i]);
    this._drain();
  }

  _drain() {
    const b = this.buf;
    for (;;) {
      // resync to a start byte
      while (b.length && b[0] !== 0x02 && b[0] !== 0x03 && b[0] !== 0x04) b.shift();
      if (!b.length) return;
      const lenBytes = b[0] - 1; // 02 -> 1, 03 -> 2, 04 -> 3
      if (b.length < 1 + lenBytes) return;
      let len = 0;
      for (let i = 0; i < lenBytes; i++) len = (len << 8) | b[1 + i];
      if (len === 0 || len > 65535) { b.shift(); continue; }
      const total = 1 + lenBytes + len + 3;
      if (b.length < total) return;
      if (b[total - 1] !== 0x03) { b.shift(); continue; }
      const payload = Uint8Array.from(b.slice(1 + lenBytes, 1 + lenBytes + len));
      const crc = (b[total - 3] << 8) | b[total - 2];
      if (crc !== crc16(payload)) { b.shift(); continue; }
      b.splice(0, total);
      this.onPacket(payload);
    }
  }
}

// ---------------------------------------------------------------- Buffer helpers (big-endian)
export class Writer {
  constructor() { this.a = []; }
  u8(v) { this.a.push(v & 0xff); return this; }
  u16(v) { this.a.push((v >> 8) & 0xff, v & 0xff); return this; }
  u32(v) { v = v >>> 0; this.a.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff); return this; }
  bytes() { return Uint8Array.from(this.a); }
}

function setF32Auto(dv, o, x) {
  // buffer_append_float32_auto produces exactly the IEEE754 binary32 bit pattern for normal
  // numbers; subnormals (|x| < 1.5e-38) are flushed to 0.
  if (!Number.isFinite(x) || Math.abs(x) < 1.5e-38) x = 0;
  dv.setFloat32(o, x, false);
}
const getF32Auto = (dv, o) => dv.getFloat32(o, false);

const TYPE_SIZE = { u8: 1, u16: 2, i16: 2, u32: 4, i32: 4, f16: 2, f32: 4, f32a: 4 };

function writeField(dv, o, type, scale, v) {
  switch (type) {
    case 'u8': dv.setUint8(o, v & 0xff); break;
    case 'u16': dv.setUint16(o, v, false); break;
    case 'i16': dv.setInt16(o, v, false); break;
    case 'u32': dv.setUint32(o, v >>> 0, false); break;
    case 'i32': dv.setInt32(o, v | 0, false); break;
    case 'f16': dv.setInt16(o, clampI16(Math.trunc(v * scale)), false); break;
    case 'f32': dv.setInt32(o, Math.trunc(v * scale) | 0, false); break;
    case 'f32a': setF32Auto(dv, o, v); break;
    default: throw new Error('tipo desconocido ' + type);
  }
}

function readField(dv, o, type, scale) {
  switch (type) {
    case 'u8': return dv.getUint8(o);
    case 'u16': return dv.getUint16(o, false);
    case 'i16': return dv.getInt16(o, false);
    case 'u32': return dv.getUint32(o, false);
    case 'i32': return dv.getInt32(o, false);
    case 'f16': return dv.getInt16(o, false) / scale;
    case 'f32': return dv.getInt32(o, false) / scale;
    case 'f32a': return getF32Auto(dv, o);
    default: throw new Error('tipo desconocido ' + type);
  }
}

const clampI16 = (v) => Math.max(-32768, Math.min(32767, v));

// ---------------------------------------------------------------- COMM_GET_VALUES
// Order verified in release_6_02/comm/commands.c (mask = 0xFFFFFFFF).
const VALUES_SCHEMA = [
  ['tempFet', 'f16', 10], ['tempMotor', 'f16', 10],
  ['avgMotorCurrent', 'f32', 100], ['avgInputCurrent', 'f32', 100],
  ['avgId', 'f32', 100], ['avgIq', 'f32', 100],
  ['duty', 'f16', 1000], ['rpm', 'f32', 1], ['vIn', 'f16', 10],
  ['ampHours', 'f32', 10000], ['ampHoursCharged', 'f32', 10000],
  ['wattHours', 'f32', 10000], ['wattHoursCharged', 'f32', 10000],
  ['tachometer', 'i32'], ['tachometerAbs', 'i32'], ['fault', 'u8'],
  ['pidPos', 'f32', 1e6], ['controllerId', 'u8'],
  ['tempMos1', 'f16', 10], ['tempMos2', 'f16', 10], ['tempMos3', 'f16', 10],
  ['vd', 'f32', 1000], ['vq', 'f32', 1000], ['status', 'u8'],
];

export function buildGetValues() { return Uint8Array.of(COMM.GET_VALUES); }

export function encodeValues(v) {
  const size = 1 + VALUES_SCHEMA.reduce((s, f) => s + TYPE_SIZE[f[1]], 0);
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  out[0] = COMM.GET_VALUES;
  let o = 1;
  for (const [name, type, scale] of VALUES_SCHEMA) {
    writeField(dv, o, type, scale, v[name] ?? 0);
    o += TYPE_SIZE[type];
  }
  return out;
}

export function parseGetValues(payload) {
  if (payload[0] !== COMM.GET_VALUES) throw new Error('No es COMM_GET_VALUES');
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const r = {};
  let o = 1;
  for (const [name, type, scale] of VALUES_SCHEMA) {
    const sz = TYPE_SIZE[type];
    if (o + sz > payload.length) break; // older/shorter firmware replies
    r[name] = readField(dv, o, type, scale);
    o += sz;
  }
  return r;
}

// ---------------------------------------------------------------- MCCONF 6.02
// Exact order of confgenerator_serialize_mcconf() in release_6_02/confgenerator.c.
// Entry: [name, type, scale?]. Struct sub-fields use '_' (bms.type -> bms_type, arrays -> name_i).
// Add/remove nothing here unless the firmware version changes (see ARCHITECTURE.md).
export const MCCONF_602_SCHEMA = [
  ['signature', 'u32'],
  ['pwm_mode', 'u8'],
  ['comm_mode', 'u8'],
  ['motor_type', 'u8'],
  ['sensor_mode', 'u8'],
  ['l_current_max', 'f32a'],
  ['l_current_min', 'f32a'],
  ['l_in_current_max', 'f32a'],
  ['l_in_current_min', 'f32a'],
  ['l_abs_current_max', 'f32a'],
  ['l_min_erpm', 'f32a'],
  ['l_max_erpm', 'f32a'],
  ['l_erpm_start', 'f16', 10000],
  ['l_max_erpm_fbrake', 'f32a'],
  ['l_max_erpm_fbrake_cc', 'f32a'],
  ['l_min_vin', 'f32a'],
  ['l_max_vin', 'f32a'],
  ['l_battery_cut_start', 'f32a'],
  ['l_battery_cut_end', 'f32a'],
  ['l_slow_abs_current', 'u8'],
  ['l_temp_fet_start', 'f16', 10],
  ['l_temp_fet_end', 'f16', 10],
  ['l_temp_motor_start', 'f16', 10],
  ['l_temp_motor_end', 'f16', 10],
  ['l_temp_accel_dec', 'f16', 10000],
  ['l_min_duty', 'f16', 10000],
  ['l_max_duty', 'f16', 10000],
  ['l_watt_max', 'f32a'],
  ['l_watt_min', 'f32a'],
  ['l_current_max_scale', 'f16', 10000],
  ['l_current_min_scale', 'f16', 10000],
  ['l_duty_start', 'f16', 10000],
  ['sl_min_erpm', 'f32a'],
  ['sl_min_erpm_cycle_int_limit', 'f32a'],
  ['sl_max_fullbreak_current_dir_change', 'f32a'],
  ['sl_cycle_int_limit', 'f16', 10],
  ['sl_phase_advance_at_br', 'f16', 10000],
  ['sl_cycle_int_rpm_br', 'f32a'],
  ['sl_bemf_coupling_k', 'f32a'],
  ['hall_table_0', 'u8'],
  ['hall_table_1', 'u8'],
  ['hall_table_2', 'u8'],
  ['hall_table_3', 'u8'],
  ['hall_table_4', 'u8'],
  ['hall_table_5', 'u8'],
  ['hall_table_6', 'u8'],
  ['hall_table_7', 'u8'],
  ['hall_sl_erpm', 'f32a'],
  ['foc_current_kp', 'f32a'],
  ['foc_current_ki', 'f32a'],
  ['foc_f_zv', 'f32a'],
  ['foc_dt_us', 'f32a'],
  ['foc_encoder_inverted', 'u8'],
  ['foc_encoder_offset', 'f32a'],
  ['foc_encoder_ratio', 'f32a'],
  ['foc_sensor_mode', 'u8'],
  ['foc_pll_kp', 'f32a'],
  ['foc_pll_ki', 'f32a'],
  ['foc_motor_l', 'f32a'],
  ['foc_motor_ld_lq_diff', 'f32a'],
  ['foc_motor_r', 'f32a'],
  ['foc_motor_flux_linkage', 'f32a'],
  ['foc_observer_gain', 'f32a'],
  ['foc_observer_gain_slow', 'f32a'],
  ['foc_observer_offset', 'f16', 1000],
  ['foc_duty_dowmramp_kp', 'f32a'],
  ['foc_duty_dowmramp_ki', 'f32a'],
  ['foc_start_curr_dec', 'f16', 10000],
  ['foc_start_curr_dec_rpm', 'f32a'],
  ['foc_openloop_rpm', 'f32a'],
  ['foc_openloop_rpm_low', 'f16', 1000],
  ['foc_d_gain_scale_start', 'f16', 1000],
  ['foc_d_gain_scale_max_mod', 'f16', 1000],
  ['foc_sl_openloop_hyst', 'f16', 100],
  ['foc_sl_openloop_time_lock', 'f16', 100],
  ['foc_sl_openloop_time_ramp', 'f16', 100],
  ['foc_sl_openloop_time', 'f16', 100],
  ['foc_sl_openloop_boost_q', 'f16', 100],
  ['foc_sl_openloop_max_q', 'f16', 100],
  ['foc_hall_table_0', 'u8'],
  ['foc_hall_table_1', 'u8'],
  ['foc_hall_table_2', 'u8'],
  ['foc_hall_table_3', 'u8'],
  ['foc_hall_table_4', 'u8'],
  ['foc_hall_table_5', 'u8'],
  ['foc_hall_table_6', 'u8'],
  ['foc_hall_table_7', 'u8'],
  ['foc_hall_interp_erpm', 'f32a'],
  ['foc_sl_erpm', 'f32a'],
  ['foc_sample_v0_v7', 'u8'],
  ['foc_sample_high_current', 'u8'],
  ['foc_sat_comp_mode', 'u8'],
  ['foc_sat_comp', 'f16', 1000],
  ['foc_temp_comp', 'u8'],
  ['foc_temp_comp_base_temp', 'f16', 100],
  ['foc_current_filter_const', 'f16', 10000],
  ['foc_cc_decoupling', 'u8'],
  ['foc_observer_type', 'u8'],
  ['foc_hfi_voltage_start', 'f16', 10],
  ['foc_hfi_voltage_run', 'f16', 10],
  ['foc_hfi_voltage_max', 'f16', 10],
  ['foc_hfi_gain', 'f16', 1000],
  ['foc_hfi_hyst', 'f16', 100],
  ['foc_sl_erpm_hfi', 'f32a'],
  ['foc_hfi_start_samples', 'u16'],
  ['foc_hfi_obs_ovr_sec', 'f32a'],
  ['foc_hfi_samples', 'u8'],
  ['foc_offsets_cal_on_boot', 'u8'],
  ['foc_offsets_current_0', 'f32a'],
  ['foc_offsets_current_1', 'f32a'],
  ['foc_offsets_current_2', 'f32a'],
  ['foc_offsets_voltage_0', 'f16', 10000],
  ['foc_offsets_voltage_1', 'f16', 10000],
  ['foc_offsets_voltage_2', 'f16', 10000],
  ['foc_offsets_voltage_undriven_0', 'f16', 10000],
  ['foc_offsets_voltage_undriven_1', 'f16', 10000],
  ['foc_offsets_voltage_undriven_2', 'f16', 10000],
  ['foc_phase_filter_enable', 'u8'],
  ['foc_phase_filter_disable_fault', 'u8'],
  ['foc_phase_filter_max_erpm', 'f32a'],
  ['foc_mtpa_mode', 'u8'],
  ['foc_fw_current_max', 'f32a'],
  ['foc_fw_duty_start', 'f16', 10000],
  ['foc_fw_ramp_time', 'f16', 1000],
  ['foc_fw_q_current_factor', 'f16', 10000],
  ['foc_speed_soure', 'u8'],
  ['gpd_buffer_notify_left', 'i16'],
  ['gpd_buffer_interpol', 'i16'],
  ['gpd_current_filter_const', 'f16', 10000],
  ['gpd_current_kp', 'f32a'],
  ['gpd_current_ki', 'f32a'],
  ['sp_pid_loop_rate', 'u8'],
  ['s_pid_kp', 'f32a'],
  ['s_pid_ki', 'f32a'],
  ['s_pid_kd', 'f32a'],
  ['s_pid_kd_filter', 'f16', 10000],
  ['s_pid_min_erpm', 'f32a'],
  ['s_pid_allow_braking', 'u8'],
  ['s_pid_ramp_erpms_s', 'f32a'],
  ['p_pid_kp', 'f32a'],
  ['p_pid_ki', 'f32a'],
  ['p_pid_kd', 'f32a'],
  ['p_pid_kd_proc', 'f32a'],
  ['p_pid_kd_filter', 'f16', 10000],
  ['p_pid_ang_div', 'f32a'],
  ['p_pid_gain_dec_angle', 'f16', 10],
  ['p_pid_offset', 'f32a'],
  ['cc_startup_boost_duty', 'f16', 10000],
  ['cc_min_current', 'f32a'],
  ['cc_gain', 'f32a'],
  ['cc_ramp_step_max', 'f16', 10000],
  ['m_fault_stop_time_ms', 'i32'],
  ['m_duty_ramp_step', 'f16', 10000],
  ['m_current_backoff_gain', 'f32a'],
  ['m_encoder_counts', 'u32'],
  ['m_encoder_sin_amp', 'f16', 1000],
  ['m_encoder_cos_amp', 'f16', 1000],
  ['m_encoder_sin_offset', 'f16', 1000],
  ['m_encoder_cos_offset', 'f16', 1000],
  ['m_encoder_sincos_filter_constant', 'f16', 1000],
  ['m_encoder_sincos_phase_correction', 'f16', 1000],
  ['m_sensor_port_mode', 'u8'],
  ['m_invert_direction', 'u8'],
  ['m_drv8301_oc_mode', 'u8'],
  ['m_drv8301_oc_adj', 'u8'],
  ['m_bldc_f_sw_min', 'f32a'],
  ['m_bldc_f_sw_max', 'f32a'],
  ['m_dc_f_sw', 'f32a'],
  ['m_ntc_motor_beta', 'f32a'],
  ['m_out_aux_mode', 'u8'],
  ['m_motor_temp_sens_type', 'u8'],
  ['m_ptc_motor_coeff', 'f32a'],
  ['m_ntcx_ptcx_res', 'f16', 0.1],
  ['m_ntcx_ptcx_temp_base', 'f16', 10],
  ['m_hall_extra_samples', 'u8'],
  ['m_batt_filter_const', 'u8'],
  ['si_motor_poles', 'u8'],
  ['si_gear_ratio', 'f32a'],
  ['si_wheel_diameter', 'f32a'],
  ['si_battery_type', 'u8'],
  ['si_battery_cells', 'u8'],
  ['si_battery_ah', 'f32a'],
  ['si_motor_nl_current', 'f32a'],
  ['bms_type', 'u8'],
  ['bms_limit_mode', 'u8'],
  ['bms_t_limit_start', 'f16', 100],
  ['bms_t_limit_end', 'f16', 100],
  ['bms_soc_limit_start', 'f16', 1000],
  ['bms_soc_limit_end', 'f16', 1000],
  ['bms_fwd_can_mode', 'u8']
];

export const MCCONF_602_OFFSETS = {};
export let MCCONF_602_BYTE_LENGTH = 0;
for (const [name, type, scale] of MCCONF_602_SCHEMA) {
  MCCONF_602_OFFSETS[name] = { offset: MCCONF_602_BYTE_LENGTH, type, scale };
  MCCONF_602_BYTE_LENGTH += TYPE_SIZE[type];
}

function mcconfView(raw) {
  return new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
}

// `raw` here is the MCCONF body (the bytes after the COMM id), starting with the signature.
export function mcconfBody(payload, expectedId = COMM.GET_MCCONF) {
  if (payload[0] !== expectedId) throw new Error('ID de paquete inesperado: ' + payload[0]);
  return payload.slice(1);
}

export function checkMcconf(raw) {
  if (raw.length < MCCONF_602_BYTE_LENGTH) {
    throw new Error(`MCCONF demasiado corto (${raw.length} < ${MCCONF_602_BYTE_LENGTH}); firmware no es 6.02`);
  }
  if (mcconfView(raw).getUint32(0, false) !== MCCONF_SIGNATURE_602) {
    throw new Error('Firma MCCONF no coincide con 6.02 (776184161); firmware distinto');
  }
}

export function parseMcconf(raw) {
  checkMcconf(raw);
  const dv = mcconfView(raw);
  const r = {};
  for (const [name, { offset, type, scale }] of Object.entries(MCCONF_602_OFFSETS)) {
    r[name] = readField(dv, offset, type, scale);
  }
  return r;
}

// Returns a copy of `raw` with ONLY the fields in `patch` rewritten; everything else is
// preserved bit-for-bit (motor detection, offsets, BMS... all untouched).
export function patchMcconf(raw, patch) {
  checkMcconf(raw);
  const out = raw.slice();
  const dv = mcconfView(out);
  for (const [name, value] of Object.entries(patch)) {
    const f = MCCONF_602_OFFSETS[name];
    if (!f) throw new Error('Campo MCCONF desconocido: ' + name);
    writeField(dv, f.offset, f.type, f.scale, value);
  }
  return out;
}

export function buildGetMcconf() { return Uint8Array.of(COMM.GET_MCCONF); }

export function buildSetMcconf(raw) {
  checkMcconf(raw);
  const out = new Uint8Array(raw.length + 1);
  out[0] = COMM.SET_MCCONF;
  out.set(raw, 1);
  return out;
}

// COMM_SET_MCCONF_TEMP (48): applies limits to RAM only (store=0) or also to flash (store=1).
// Layout (release_6_02 commands.c): [id, store, forwardCan, ack, divideByControllers] followed by
// ten float32_auto: current_min_scale, current_max_scale, min_erpm, max_erpm, min_duty, max_duty,
// watt_min, watt_max, in_current_min, in_current_max.
const TEMP_FIELDS = [
  'l_current_min_scale', 'l_current_max_scale', 'l_min_erpm', 'l_max_erpm', 'l_min_duty',
  'l_max_duty', 'l_watt_min', 'l_watt_max', 'l_in_current_min', 'l_in_current_max',
];
const TEMP_DEFAULTS = {
  l_current_min_scale: 1, l_current_max_scale: 1, l_min_duty: 0.005, l_max_duty: 0.95,
  l_watt_min: -1500000, l_watt_max: 1500000,
};

export function buildSetMcconfTemp(params) {
  const p = { ...TEMP_DEFAULTS, ...params };
  const out = new Uint8Array(5 + TEMP_FIELDS.length * 4);
  const dv = new DataView(out.buffer);
  out[0] = COMM.SET_MCCONF_TEMP;
  out[1] = p.store ? 1 : 0;
  out[2] = p.forwardCan ? 1 : 0;
  out[3] = p.ack === 0 || p.ack === false ? 0 : 1;
  out[4] = p.divideByControllers ? 1 : 0;
  TEMP_FIELDS.forEach((name, i) => {
    if (typeof p[name] !== 'number') throw new Error('Falta ' + name);
    setF32Auto(dv, 5 + i * 4, p[name]);
  });
  return out;
}

export function parseSetMcconfTemp(payload) {
  if (payload[0] !== COMM.SET_MCCONF_TEMP || payload.length < 45) throw new Error('SET_MCCONF_TEMP inválido');
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const r = { store: !!payload[1], forwardCan: !!payload[2], ack: !!payload[3], divideByControllers: !!payload[4] };
  TEMP_FIELDS.forEach((name, i) => { r[name] = getF32Auto(dv, 5 + i * 4); });
  return r;
}

// Plausible 13S scooter defaults for the demo simulator.
export const DEFAULT_MCCONF_VALUES = {
  signature: MCCONF_SIGNATURE_602, motor_type: 2, sensor_mode: 0,
  l_current_max: 35, l_current_min: -25, l_in_current_max: 20, l_in_current_min: -12,
  l_abs_current_max: 120, l_min_erpm: -15000, l_max_erpm: 15000, l_erpm_start: 0.8,
  l_max_erpm_fbrake: 300, l_max_erpm_fbrake_cc: 1500, l_min_vin: 36, l_max_vin: 58,
  l_battery_cut_start: 41, l_battery_cut_end: 39, l_temp_fet_start: 85, l_temp_fet_end: 100,
  l_temp_motor_start: 90, l_temp_motor_end: 110, l_min_duty: 0.005, l_max_duty: 0.95,
  l_watt_max: 1500000, l_watt_min: -1500000, l_current_max_scale: 1, l_current_min_scale: 1,
  l_duty_start: 1, foc_current_kp: 0.02, foc_current_ki: 40, foc_f_zv: 25000, foc_dt_us: 0.8,
  foc_sensor_mode: FOC_SENSOR_MODE.HALL, foc_motor_l: 0.00003, foc_motor_r: 0.02,
  foc_motor_flux_linkage: 0.01, foc_observer_gain: 1e6, foc_fw_current_max: 0,
  foc_fw_duty_start: 0.9, foc_fw_ramp_time: 0.2, foc_fw_q_current_factor: 0.02,
  m_fault_stop_time_ms: 500, si_motor_poles: 30, si_gear_ratio: 1, si_wheel_diameter: 0.254,
  si_battery_type: 0, si_battery_cells: 13, si_battery_ah: 26,
};

export function createDefaultMcconfBuffer(overrides = {}) {
  const raw = new Uint8Array(MCCONF_602_BYTE_LENGTH);
  const dv = mcconfView(raw);
  const vals = { ...DEFAULT_MCCONF_VALUES, ...overrides };
  for (const [name, value] of Object.entries(vals)) {
    const f = MCCONF_602_OFFSETS[name];
    if (!f) throw new Error('Campo MCCONF desconocido: ' + name);
    writeField(dv, f.offset, f.type, f.scale, value);
  }
  return raw;
}

// ---------------------------------------------------------------- Speed / distance helpers
// motorPoles = number of magnet poles (si_motor_poles); pole pairs = poles / 2.
export function erpmToKmh(erpm, { wheelDiameterM, motorPoles, gearRatio = 1 }) {
  const wheelRpm = erpm / (motorPoles / 2) / gearRatio;
  return wheelRpm * Math.PI * wheelDiameterM * 60 / 1000;
}

export function kmhToErpm(kmh, { wheelDiameterM, motorPoles, gearRatio = 1 }) {
  const wheelRpm = kmh * 1000 / 60 / (Math.PI * wheelDiameterM);
  return wheelRpm * gearRatio * (motorPoles / 2);
}

export function tachometerToKm(steps, { wheelDiameterM, motorPoles, gearRatio = 1 }) {
  const motorRevs = steps / (motorPoles * 3); // 6 steps per electrical rev, pairs = poles/2
  return (motorRevs / gearRatio) * Math.PI * wheelDiameterM / 1000;
}
