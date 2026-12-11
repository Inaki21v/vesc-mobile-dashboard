// vesc_transport.js — BLE (Nordic UART), Web Serial (USB OTG) and Demo simulator transports.
// All expose the same interface: connect/disconnect/requestValues/getMcconf/setMcconf.

import {
  COMM, VescPacketParser, buildPacket, buildGetValues, parseGetValues, encodeValues,
  buildGetMcconf, buildSetMcconf, buildSetMcconfTemp, parseSetMcconfTemp, mcconfBody, parseMcconf, patchMcconf, checkMcconf,
  createDefaultMcconfBuffer, erpmToKmh, kmhToErpm,
} from './vesc_protocol.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class VescTransport {
  constructor() {
    this.mode = 'none';
    this.connected = false;
    this.onDisconnect = null;
    this.onLog = null;
    this._pending = null;
    this._chain = Promise.resolve();
    this._parser = new VescPacketParser((p) => this._onPacket(p));
  }

  getMode() { return this.mode; }
  isConnected() { return this.connected; }
  _log(msg) { if (this.onLog) this.onLog(msg); }

  _onPacket(payload) {
    const p = this._pending;
    if (p && payload[0] === p.id) {
      clearTimeout(p.timer);
      this._pending = null;
      p.resolve(payload);
    }
  }

  _handleClosed() {
    if (!this.connected) return;
    this.connected = false;
    if (this._pending) {
      clearTimeout(this._pending.timer);
      this._pending.reject(new Error('Desconectado'));
      this._pending = null;
    }
    if (this.onDisconnect) this.onDisconnect();
  }

  // Serialised request/response: sends `payload`, resolves with the reply whose first byte is replyId.
  request(payload, replyId = payload[0], timeoutMs = 1500) {
    const run = () => new Promise((resolve, reject) => {
      if (!this.connected) { reject(new Error('No conectado')); return; }
      const timer = setTimeout(() => {
        this._pending = null;
        reject(new Error('Timeout esperando respuesta ' + replyId));
      }, timeoutMs);
      this._pending = { id: replyId, resolve, reject, timer };
      this._write(buildPacket(payload)).catch((e) => {
        clearTimeout(timer);
        this._pending = null;
        reject(e);
      });
    });
    const res = this._chain.then(run, run);
    this._chain = res.catch(() => {});
    return res;
  }

  async requestValues() {
    return parseGetValues(await this.request(buildGetValues(), COMM.GET_VALUES));
  }

  async getMcconf() {
    const raw = mcconfBody(await this.request(buildGetMcconf(), COMM.GET_MCCONF, 3000));
    checkMcconf(raw);
    return { raw, parsed: parseMcconf(raw) };
  }

  // Resolves when the VESC acknowledges (it stores to flash and sleeps ~200 ms before replying).
  async setMcconf(raw) {
    await this.request(buildSetMcconf(raw), COMM.SET_MCCONF, 4000);
  }

  // RAM-only (store=0) limits override; see buildSetMcconfTemp. Waits for ACK unless params.ack === 0.
  async setMcconfTemp(params) {
    const payload = buildSetMcconfTemp(params);
    if (params.ack === 0) { await this._write(buildPacket(payload)); return; }
    await this.request(payload, COMM.SET_MCCONF_TEMP, 2500);
  }
}

// ------------------------------------------------------------------------------------ BLE
const BLE_SERVICES = [
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e', // Nordic UART Service (VESC Express / nRF52)
  '0000ffe0-0000-1000-8000-00805f9b34fb', // HM-10 / JDY / CC2541 BLE UART
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // Microchip / ISSC Transparent UART
];

export class VescBleTransport extends VescTransport {
  constructor() { super(); this.mode = 'ble'; }

  static supported() { return 'bluetooth' in navigator; }

  async connect() {
    if (!VescBleTransport.supported()) throw new Error('Web Bluetooth no disponible en este navegador');
    const device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: BLE_SERVICES,
    });
    const label = device.name || device.id || 'BLE';
    device.addEventListener('gattserverdisconnected', () => this._handleClosed());

    let server;
    try {
      server = await device.gatt.connect();
    } catch (e) {
      throw new Error(`Error GATT al conectar con ${label}: ${e.message}`);
    }

    let service = null;
    const errors = [];
    for (const uuid of BLE_SERVICES) {
      try {
        service = await server.getPrimaryService(uuid);
        this._log(`BLE servicio encontrado (${label}): ${uuid}`);
        break;
      } catch (e) {
        errors.push(`${uuid.slice(0, 8)}: ${e.message}`);
      }
    }
    if (!service) {
      if (device.gatt.connected) device.gatt.disconnect();
      throw new Error(`Sin servicio UART BLE en ${label}. Probados: ${errors.join(' | ')}`);
    }

    let chars;
    try {
      chars = await service.getCharacteristics();
    } catch (e) {
      if (device.gatt.connected) device.gatt.disconnect();
      throw new Error(`Error leyendo características de ${service.uuid}: ${e.message}`);
    }

    const rx = chars.find((c) => c.properties.notify || c.properties.indicate);
    const tx = chars.find((c) => c.properties.writeWithoutResponse || c.properties.write);
    if (!rx || !tx) {
      const found = chars.map((c) => `${c.uuid.slice(0, 8)}[${Object.keys(c.properties).filter((k) => c.properties[k]).join(',')}]`).join('; ') || 'ninguna';
      if (device.gatt.connected) device.gatt.disconnect();
      throw new Error(`Características RX/TX no encontradas en ${service.uuid.slice(0, 8)} (${found})`);
    }

    try {
      await rx.startNotifications();
    } catch (e) {
      if (device.gatt.connected) device.gatt.disconnect();
      throw new Error(`Error activando notificaciones RX (${rx.uuid.slice(0, 8)}): ${e.message}`);
    }

    rx.addEventListener('characteristicvaluechanged', (e) => {
      const v = e.target.value;
      this._parser.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    });
    this._tx = tx;
    this._device = device;
    this.connected = true;
    this._log(`BLE conectado: ${label} (svc ${service.uuid.slice(0, 8)}, TX ${tx.uuid.slice(0, 8)}, RX ${rx.uuid.slice(0, 8)})`);
  }

  async _write(bytes) {
    const canNoResp = this._tx.properties.writeWithoutResponse && typeof this._tx.writeValueWithoutResponse === 'function';
    const canWithResp = typeof this._tx.writeValueWithResponse === 'function';
    for (let i = 0; i < bytes.length; i += 20) {
      const chunk = bytes.slice(i, i + 20);
      if (canNoResp) await this._tx.writeValueWithoutResponse(chunk);
      else if (canWithResp) await this._tx.writeValueWithResponse(chunk);
      else await this._tx.writeValue(chunk);
      if (bytes.length > 40) await sleep(8); // pace large packets (MCCONF ~ 500 bytes)
    }
  }

  async disconnect() {
    if (this._device?.gatt?.connected) this._device.gatt.disconnect();
    this._handleClosed();
  }
}

// ------------------------------------------------------------------------------------ Web Serial
export class VescSerialTransport extends VescTransport {
  constructor() { super(); this.mode = 'serial'; }

  static supported() { return 'serial' in navigator; }

  async connect() {
    if (!VescSerialTransport.supported()) throw new Error('Web Serial no disponible (usa Chrome/Edge)');
    this._port = await navigator.serial.requestPort();
    await this._port.open({ baudRate: 115200 });
    this._writer = this._port.writable.getWriter();
    this.connected = true;
    this._readLoop();
    this._log('USB serie conectado');
  }

  async _readLoop() {
    try {
      while (this._port.readable && this.connected) {
        this._reader = this._port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this._reader.read();
            if (done) break;
            if (value) this._parser.push(value);
          }
        } finally {
          this._reader.releaseLock();
        }
      }
    } catch (e) {
      this._log('Serie: ' + e.message);
    }
    this._handleClosed();
  }

  async _write(bytes) { await this._writer.write(bytes); }

  async disconnect() {
    this.connected = false;
    try { await this._reader?.cancel(); } catch { /* ignore */ }
    try { this._writer?.releaseLock(); } catch { /* ignore */ }
    try { await this._port?.close(); } catch { /* ignore */ }
    this.connected = true; // let _handleClosed fire the callback once
    this._handleClosed();
  }
}

// ------------------------------------------------------------------------------------ Demo simulator
// Emulates a VESC 6.02: real framing/CRC, real MCCONF binary, and a simple scooter physics model.
const OCV_13S = [ // [pack V, SoC %] for 13S (per-cell table x13)
  [42.0, 0], [44.2, 5], [45.8, 10], [47.1, 20], [47.8, 30], [48.5, 40], [49.1, 50],
  [49.9, 60], [50.8, 70], [51.9, 80], [53.0, 90], [54.6, 100],
];

function ocvFromSoc(soc) {
  for (let i = 1; i < OCV_13S.length; i++) {
    if (soc <= OCV_13S[i][1]) {
      const [v0, s0] = OCV_13S[i - 1];
      const [v1, s1] = OCV_13S[i];
      return v0 + (v1 - v0) * (soc - s0) / (s1 - s0);
    }
  }
  return 54.6;
}

export class VescDemoTransport extends VescTransport {
  constructor() {
    super();
    this.mode = 'demo';
    this.flashMcconf = createDefaultMcconfBuffer(); // survives reboot()
    this.mcconf = this.flashMcconf.slice();         // active (RAM) configuration
    this.vehicle = { wheelDiameterM: 0.254, motorPoles: 30, gearRatio: 1 };
    this.controls = { throttle: 0, reverse: false };
    this.s = {
      speedKmh: 0, soc: 82, wattHours: 0, wattHoursCharged: 0, tach: 0,
      tempFet: 28, tempMotor: 27, motorI: 0, battI: 0, duty: 0, vin: 52, fault: 0,
    };
    this.capacityWh = 1248;
    this._deviceParser = new VescPacketParser((p) => this._deviceHandle(p));
  }

  setControls(c) { Object.assign(this.controls, c); }

  async connect() {
    this.connected = true;
    this._last = performance.now();
    this._timer = setInterval(() => this._step(), 50);
    this._log('Demo conectado');
  }

  async disconnect() {
    clearInterval(this._timer);
    this._handleClosed();
  }

  async _write(bytes) { this._deviceParser.push(bytes); }

  _reply(payload) {
    const pkt = buildPacket(payload);
    setTimeout(() => this._parser.push(pkt), 15);
  }

  _deviceHandle(p) {
    switch (p[0]) {
      case COMM.GET_VALUES: this._reply(this._valuesPayload()); break;
      case COMM.GET_MCCONF: this._reply(Uint8Array.from([COMM.GET_MCCONF, ...this.mcconf])); break;
      case COMM.SET_MCCONF: {
        const raw = p.slice(1);
        try {
          checkMcconf(raw);
        } catch (e) {
          this._log('Demo: SET_MCCONF rechazado: ' + e.message);
          return;
        }
        this.mcconf = raw;
        this.flashMcconf = raw.slice();
        setTimeout(() => this._reply(Uint8Array.of(COMM.SET_MCCONF)), 200);
        break;
      }
      case COMM.SET_MCCONF_TEMP: {
        const t = parseSetMcconfTemp(p);
        const patch = {};
        for (const k of ['l_current_min_scale', 'l_current_max_scale', 'l_min_erpm', 'l_max_erpm', 'l_min_duty', 'l_max_duty', 'l_watt_min', 'l_watt_max', 'l_in_current_min', 'l_in_current_max']) patch[k] = t[k];
        this.mcconf = patchMcconf(this.mcconf, patch);
        if (t.store) this.flashMcconf = this.mcconf.slice();
        if (t.ack) this._reply(Uint8Array.of(COMM.SET_MCCONF_TEMP));
        break;
      }
      default: break;
    }
  }

  // Power cycle: RAM-only (TEMP) changes are lost, flash content is loaded again.
  reboot() { this.mcconf = this.flashMcconf.slice(); }

  _step() {
    const now = performance.now();
    const dt = Math.min(0.2, (now - this._last) / 1000);
    this._last = now;
    const s = this.s;
    const c = parseMcconf(this.mcconf);
    const veh = this.vehicle;
    // Field weakening only reaches past base speed when the duty limit lets it start
    const fwActive = c.foc_fw_current_max > 0 && c.l_max_duty >= c.foc_fw_duty_start;
    const fwBoost = fwActive ? 1 + Math.min(c.foc_fw_current_max, 60) * 0.004 : 1;
    const vMaxFwd = erpmToKmh(c.l_max_erpm, veh) * fwBoost;
    const vMaxRev = Math.abs(erpmToKmh(c.l_min_erpm, veh));
    const dir = this.controls.reverse ? -1 : 1;
    const th = this.controls.throttle;

    // reversing direction only when (almost) stopped
    const moving = Math.abs(s.speedKmh) > 0.5;
    const effDir = moving ? Math.sign(s.speedKmh) : dir;
    const vLimit = effDir > 0 ? vMaxFwd : vMaxRev;
    const vAbs = Math.abs(s.speedKmh);
    const vNorm = Math.min(1, vAbs / Math.max(1, vMaxFwd));

    let motorI;
    if (th >= 0) {
      motorI = th * c.l_current_max * (vAbs >= vLimit ? 0 : 1);
    } else {
      motorI = vAbs > 0.3 ? th * -c.l_current_min : 0; // negative current = regen
    }
    motorI = Math.max(Math.min(motorI, c.l_current_max), c.l_current_min);
    let battI = motorI * (0.08 + 0.92 * vNorm);
    battI = Math.max(Math.min(battI, c.l_in_current_max), c.l_in_current_min);
    if (motorI > 0 && battI >= c.l_in_current_max) motorI = Math.min(motorI, battI / (0.08 + 0.92 * vNorm));

    const v = vAbs / 3.6;
    const drag = 6 + 0.045 * v * v;
    // motorI>0 pushes along the travel direction; motorI<0 (regen) opposes it
    const net = (motorI * 5.5) - (drag * (vAbs > 0.05 ? 1 : 0));
    let vNew = v + (net / 110) * dt;
    if (vNew < 0) vNew = 0;
    s.speedKmh = (moving || th > 0.02 ? effDir : 0) * vNew * 3.6;
    if (vNew * 3.6 < 0.05 && th <= 0.02) s.speedKmh = 0;

    const power = s.vin * battI;
    const whDelta = power * dt / 3600;
    if (whDelta >= 0) s.wattHours += whDelta; else s.wattHoursCharged += -whDelta;
    s.soc = Math.max(0, Math.min(100, s.soc - whDelta / this.capacityWh * 100));
    s.vin = ocvFromSoc(s.soc) - battI * 0.08;
    s.motorI = motorI;
    s.battI = battI;
    s.duty = Math.min(0.95, vNorm * 0.9 * effDir);
    const erpm = kmhToErpm(s.speedKmh, veh);
    s.tach += Math.round(erpm * dt / 60 * 6);
    s.tempFet += (28 + Math.abs(motorI) * 0.45 - s.tempFet) * dt * 0.05;
    s.tempMotor += (27 + Math.abs(motorI) * 0.6 - s.tempMotor) * dt * 0.03;
    s.erpm = erpm;
  }

  _valuesPayload() {
    const s = this.s;
    return encodeValues({
      tempFet: s.tempFet, tempMotor: s.tempMotor,
      avgMotorCurrent: s.motorI, avgInputCurrent: s.battI,
      avgId: 0, avgIq: s.motorI, duty: s.duty, rpm: kmhToErpm(s.speedKmh, this.vehicle),
      vIn: s.vin, wattHours: s.wattHours, wattHoursCharged: s.wattHoursCharged,
      tachometer: s.tach, tachometerAbs: Math.abs(s.tach), fault: s.fault,
    });
  }
}
