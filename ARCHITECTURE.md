# VESC Cockpit PWA — Architecture & Handoff

Mobile-first PWA (vanilla HTML/CSS/ES modules, no build step, no dependencies) to monitor and
configure a controller running **VESC firmware 6.02** (`vedderb/bldc` tag `release_6_02`).

## File map

| File | Role |
|---|---|
| `index.html` | App shell: Cockpit screen, Profiles screen, dialogs (connect, editor, settings). |
| `styles.css` | Pure black (`#000`) high-contrast theme. |
| `app.js` | UI controller: telemetry → UI, battery model, odo/trip, lock gesture, profile apply + safety interlock. |
| `vesc_protocol.js` | **Pure protocol, no DOM.** CRC16, framing, stream parser, buffer codecs, `COMM_GET_VALUES`, MCCONF 6.02 schema/parse/patch, speed/ERPM helpers. |
| `vesc_transport.js` | `VescBleTransport` (Nordic UART), `VescSerialTransport` (Web Serial), `VescDemoTransport` (simulator incl. physics + real MCCONF binary). Common API. |
| `profiles.js` | Profile CRUD in `localStorage` + `profileToMcconfPatch()` (profile → MCCONF fields). |
| `manifest.json`, `sw.js`, `icons/` | PWA install + offline (precache, cache-first). **Bump `CACHE` in `sw.js` and add new files to `ASSETS` when assets change.** |
| `serve.py` | `python serve.py [--port 8080]` local server, prints PC and LAN URLs. |

Transport API (all three classes): `connect()`, `disconnect()`, `isConnected()`, `getMode()`,
`requestValues()` → parsed telemetry, `getMcconf()` → `{raw, parsed}`, `setMcconf(raw)`,
`onDisconnect`, `onLog`. Requests are serialised (one in flight) and matched by reply packet ID.

## VESC binary protocol (6.02)

Frame: `0x02 len(1) payload crc16(2,BE) 0x03` for payloads ≤ 255 bytes; otherwise
`0x03 len(2,BE) payload crc16 0x03`. MCCONF (≈482 bytes) always uses the long form.
CRC16 = CCITT, poly `0x1021`, init `0` over the payload only. First payload byte = `COMM_PACKET_ID`.

IDs used: `FW_VERSION 0`, `GET_VALUES 4`, `SET_MCCONF 13`, `GET_MCCONF 14`, `ALIVE 30`,
`SET_MCCONF_TEMP 48`, `SET_MCCONF_TEMP_SETUP 49`, `GET_VALUES_SELECTIVE 50`. All multi-byte values are big-endian. Codecs:
`float16(scale)` = int16 of `x*scale`; `float32(scale)` = int32 of `x*scale`;
`float32_auto` = custom float (for normal numbers identical to IEEE-754 binary32 bits; |x|<1.5e-38 → 0).

`GET_VALUES` reply order: tempFet f16/10, tempMotor f16/10, motorI f32/100, inputI f32/100,
id f32/100, iq f32/100, duty f16/1000, **rpm (ERPM)** f32/1, vIn f16/10, Ah, Ah chg, Wh, Wh chg
(f32/10000), tachometer i32, tachometerAbs i32, fault u8, … (see `VALUES_SCHEMA`).
Tachometer = 6 steps per electrical revolution. Speed: `erpm / polePairs / gear * π·D · 60/1000`.

### MCCONF
`COMM_GET_MCCONF` reply = `[14, <body>]`; body starts with `MCCONF_SIGNATURE = 776184161` (u32) followed
by every `mc_configuration` field in the exact order of `confgenerator_serialize_mcconf()` in
`confgenerator.c`. `COMM_SET_MCCONF` = `[13, <body>]`; the VESC deserialises into its current config,
stores to flash, sleeps 200 ms and replies `[13]`. A wrong signature is silently ignored (→ timeout).

**Strategy (never rebuild from scratch):** read body → `patchMcconf(raw, patch)` rewrites only the
listed fields at their byte offsets → send. Everything else (motor detection, offsets, BMS…) stays bit-identical.

`MCCONF_602_SCHEMA` in `vesc_protocol.js` is the ordered list `[name, type, scale?]`
(190 entries, 481 bytes) — generated mechanically from the 6.02 source. Struct members use `_`
(`bms.type` → `bms_type`, `foc_offsets_current[0]` → `foc_offsets_current_0`). Types: `u8 u16 i16 u32 i32 f16 f32 f32a`.
Offsets are derived at load (`MCCONF_602_OFFSETS`). **Do not reorder/edit the schema unless targeting another firmware**
(then update signature + schema from that tag's `confgenerator.c`).

### Adding a new MCCONF parameter to profiles
1. Confirm the field name exists in `MCCONF_602_SCHEMA` (e.g. `foc_current_kp`, `l_watt_max`).
2. `profiles.js`: add the property to `DEFAULTS` (and rendering default in `app.js` `openEditor`), and add one line to
   `profileToMcconfPatch()` returning `field_name: value` in firmware units (A, ERPM, V, …).
3. `index.html` (`#form-editor`): add an `<input name="yourProp">`; `app.js`: add it to the `openEditor` field list and to the
   `data` object in the editor `close` handler; optionally a chip in `renderProfiles()`.
4. If it should be read back by "Leer VESC", map it in the `#btn-read` handler.
5. Test with the Demo transport (it uses the same binary MCCONF) — no hardware needed.

## Safety rules (keep them)
- **Always boots at 25 km/h.** Applying any profile is a 2-step sequence (`applyProfile()` in app.js):
  1. `COMM_SET_MCCONF` (13, flash): `profileToMcconfPatch()` forces `l_max_erpm` = 25 km/h whatever the profile says
     (profile's sensor mode, FW current and currents are kept). If the profile uses Field Weakening, `l_max_duty` is also capped
     (≤ 0.85 and below `foc_fw_duty_start`) so FW cannot push past 25 km/h after a reboot; otherwise it is restored to 0.95.
  2. ~100 ms later (only if the profile exceeds 25 km/h or uses FW) `COMM_SET_MCCONF_TEMP` (48, `store = 0`, RAM only):
     `profileToTempMcconf()` sets the profile's real `l_max_erpm` and `l_max_duty = 0.95`. Lost on power-off.
  `COMM_SET_MCCONF_TEMP` payload: `[48, store, forwardCan, ack, divideByControllers]` + 10 × float32_auto:
  `l_current_min_scale, l_current_max_scale, l_min_erpm, l_max_erpm, l_min_duty, l_max_duty, l_watt_min, l_watt_max,
  l_in_current_min, l_in_current_max` (`buildSetMcconfTemp`/`parseSetMcconfTemp`). The Demo transport keeps separate flash/RAM
  configs; `reboot()` reloads flash to test this behaviour.
- Boot is always profile `legal-25` and **locked**: other profiles are disabled until the hidden gesture
  (5 taps within 2 s on the big speed number, toggles lock). On connect the app writes the 25 km/h profile.
- `applyProfile()` (app.js) refuses any MCCONF write unless telemetry exists and `|speed| ≤ 0.2 km/h`
  and `|ERPM| ≤ 20`; it re-checks after reading MCCONF and before writing. The UI also disables Apply buttons.
- Reverse speed is capped at 15 km/h by `profileToMcconfPatch()`.

## Battery model (app.js)
Pack voltage is compensated for sag (`vIn + I·R`, R = `rInt` setting; I<0 on regen), low-passed
(alpha 0.03 falling / 0.08 rising), mapped through a Li-ion per-cell OCV curve (3.23–4.20 V/cell; default 13S =
42.0–54.6 V, configurable). Range = remaining Wh / session Wh·km⁻¹ (18 Wh/km until 0.2 km ridden).

## Persistence (`localStorage`)
`vesc_pwa_profiles_v1`, `vesc_pwa_settings_v1`, `vesc_pwa_odo_v1` (ODO/TRIP), `vesc_pwa_speedsrc`.

## Running / testing
- `python serve.py` → `http://localhost:8080`. Web Bluetooth/Serial and service workers require a **secure context**:
  `localhost` works; for a phone on Wi-Fi use the Chrome flag `unsafely-treat-insecure-origin-as-secure`,
  `adb reverse tcp:8080 tcp:8080`, or HTTPS.
- Connect → **Simulador Demo**: hold ACEL/FRENO, R toggles reverse. Applying profiles changes the simulated top speed.
- BLE needs a module exposing the Nordic UART Service (`6e400001-b5a3-f393-e0a9-e50e24dcca9e`, TX `…0002…`, RX `…0003…`) as in
  VESC Express / BLE UART bridges. Web Bluetooth works in Chrome Android; iOS Safari does not support it.
- Real hardware paths (BLE/Serial) are implemented per the protocol but have only been verified against the simulator.

## Known limitations / ideas
- No CAN forwarding, no COMM_ALIVE keep-alive (not needed for monitoring).
- Only the MCCONF fields in `profileToMcconfPatch()` are written; `l_current_max_scale`/`lo_*` are recomputed by the firmware.
- Sensor modes exposed: Sensorless (0), Hall (2), HFI (3); Encoder (1) exists in `FOC_SENSOR_MODE` but isn't offered.
