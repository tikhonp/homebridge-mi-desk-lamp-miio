'use strict';

const { isIPv4 } = require('node:net');
const Miio = require('./miio');

const plugin = 'homebridge-mi-desk-lamp-miio';
const platform = 'MiDeskLampMiio';
const mireds = kelvin => Math.round(1000000 / kelvin);
const coolest = mireds(6500);
const warmest = mireds(2700);
const tokenPattern = /^[0-9a-f]{32}$/i;

function kelvin(mired) {
  // Preserve the exact endpoints despite rounding to whole HomeKit mireds.
  if (mired <= coolest) return 6500;
  if (mired >= warmest) return 2700;
  return Math.round(1000000 / mired);
}

function decode(result) {
  if (!Array.isArray(result) || result.length !== 3) throw new Error('Incomplete lamp state');
  const [power, brightness, temperature] = result;
  const bright = typeof brightness === 'string' ? Number(brightness) : brightness;
  const ct = typeof temperature === 'string' ? Number(temperature) : temperature;
  if (!['on', 'off'].includes(power) ||
      !Number.isInteger(bright) || bright < 1 || bright > 100 ||
      !Number.isInteger(ct) || ct < 2700 || ct > 6500) {
    throw new Error('Invalid lamp state');
  }
  return { on: power === 'on', bright, ct: mireds(ct) };
}

const tokenUuid = (hap, token) => hap.uuid.generate(platform + ':MJTD01YL:' + token.toLowerCase());

class Lamp {
  constructor(entry, log, hap, abort) {
    this.ip = entry.ip;
    this.name = entry.name;
    this.id = entry.id;
    this.device = new Miio(entry.ip, entry.token);
    this.queue = Promise.resolve();
    this.log = log;
    this.hap = hap;
    this.abort = abort;
  }

  attach(accessory) {
    const { Service, Characteristic } = this.hap;
    accessory.updateDisplayName(this.name);
    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Name, this.name)
      .setCharacteristic(Characteristic.Manufacturer, 'Xiaomi')
      .setCharacteristic(Characteristic.Model, 'MJTD01YL')
      .setCharacteristic(Characteristic.SerialNumber, 'MJTD01YL');
    const bulb = accessory.getService(Service.Lightbulb) ?? accessory.addService(Service.Lightbulb, this.name);
    bulb.setCharacteristic(Characteristic.Name, this.name);
    this.power = bulb.getCharacteristic(Characteristic.On)
      .onGet(async () => (await this.read()).on)
      .onSet(value => this.write('set_power', value ? 'on' : 'off'));
    this.brightness = bulb.getCharacteristic(Characteristic.Brightness)
      .onGet(async () => (await this.read()).bright)
      .onSet(async value => {
        if (value === 0) {
          await this.write('set_power', 'off');
          this.power.updateValue(false);
        } else {
          await this.write('set_bright', Math.round(value));
        }
      });
    this.temperature = bulb.getCharacteristic(Characteristic.ColorTemperature)
      .updateValue(250)
      .setProps({ minValue: coolest, maxValue: warmest })
      .onGet(async () => (await this.read()).ct)
      .onSet(value => this.write('set_ct_abx', kelvin(value)));
  }

  // HomeKit can read or write several characteristics in parallel.
  enqueue(operation) {
    // Avoid replaying old slider positions when an unreachable lamp returns.
    const expires = performance.now() + 2500;
    const result = this.queue.then(async () => {
      if (performance.now() > expires) {
        throw new this.hap.HapStatusError(this.hap.HAPStatus.OPERATION_TIMED_OUT);
      }
      try {
        const value = await operation();
        if (this.failed) this.log.info(`${this.name} (${this.ip}) is responding again.`);
        this.failed = false;
        return value;
      } catch (error) {
        if (!this.abort.aborted) {
          if (!this.failed) this.log.warn(`${this.name} (${this.ip}): ${error.message}`);
          this.failed = true;
        }
        throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
    });
    this.queue = result.catch(() => {});
    return result;
  }

  read() {
    if (this.pendingRead) return this.pendingRead;
    const read = this.enqueue(async () => {
      const state = decode(await this.device.call('get_prop', ['power', 'bright', 'ct'], this.abort));
      this.power.updateValue(state.on);
      this.brightness.updateValue(state.bright);
      this.temperature.updateValue(state.ct);
      return state;
    });
    this.pendingRead = read;
    this.queue.then(() => {
      if (this.pendingRead === read) this.pendingRead = undefined;
    });
    return read;
  }

  write(method, value) {
    this.pendingRead = undefined;
    return this.enqueue(async () => {
      const result = await this.device.call(method, [value, 'sudden', 0], this.abort);
      if (!Array.isArray(result) || result[0] !== 'ok') throw new Error('Lamp rejected ' + method);
    });
  }
}

class DeskLamp {
  constructor(log, config, api) {
    this.api = api;
    this.cached = [];
    this.lamps = [];
    this.hasErrors = false;
    this.shutdown = new AbortController();
    api.once('didFinishLaunching', () => {
      try {
        this.start();
      } catch (error) {
        log.error('Could not set up the lamps: ' + error.message);
      }
    });

    const hasList = Array.isArray(config?.lamps);
    if (config?.lamps !== undefined && !hasList) {
      this.hasErrors = true;
      log.error('Lamps setting must be a list.');
      return;
    }
    const hasLegacy = !hasList && (config?.ip !== undefined || config?.token !== undefined);
    this.legacyMode = hasLegacy;
    this.legacyIp = String(config?.ip ?? '').trim();
    const legacyToken = String(config?.token ?? '').trim();
    this.legacyTokenId = tokenPattern.test(legacyToken) ? tokenUuid(api.hap, legacyToken) : '';

    const entries = hasList ? config.lamps : (hasLegacy ? [config] : []);
    if (!entries.length) {
      log.error('Add at least one lamp with an IPv4 address and a 32-character hexadecimal miIO token in Settings.');
      return;
    }

    const seenIps = new Set();
    const seenIds = new Set();
    for (const [index, entry] of entries.entries()) {
      const ip = String(entry?.ip ?? '').trim();
      const token = String(entry?.token ?? '').trim();
      const label = hasList ? `Lamp ${index + 1}: ` : '';
      if (!isIPv4(ip) || !tokenPattern.test(token)) {
        this.hasErrors = true;
        log.error(label + 'Enter a lamp IPv4 address and a 32-character hexadecimal miIO token in Settings.');
        continue;
      }
      if (seenIps.has(ip)) {
        this.hasErrors = true;
        log.error(`${label}Duplicate lamp IPv4 address ${ip} skipped.`);
        continue;
      }
      const id = tokenUuid(api.hap, token);
      if (seenIds.has(id)) {
        this.hasErrors = true;
        log.error(`${label}Duplicate miIO token for ${ip} skipped.`);
        continue;
      }
      seenIps.add(ip);
      seenIds.add(id);
      const name = String(entry.name ?? '').trim() || 'Mi Desk Lamp';
      this.lamps.push(new Lamp({ ip, token, name, id }, log, api.hap, this.shutdown.signal));
    }
  }

  configureAccessory(accessory) {
    this.cached.push(accessory);
  }

  start() {
    // Homebridge adds cached accessories to the bridge before this event.
    if (!this.lamps.length) {
      if (!this.hasErrors && this.cached.length) {
        this.api.unregisterPlatformAccessories(plugin, platform, this.cached);
      }
      return;
    }

    const legacyId = this.api.hap.uuid.generate(platform + ':MJTD01YL');
    const byId = new Map(this.cached.map(item => [item.context.lampId ?? item.UUID, item]));
    const legacy = this.cached.find(item => item.UUID === legacyId);
    const matches = new Map();

    for (const lamp of this.lamps) {
      const cached = byId.get(lamp.id);
      if (cached) matches.set(lamp, cached);
    }
    if (legacy && !new Set(matches.values()).has(legacy)) {
      const unmatched = this.lamps.filter(lamp => !matches.has(lamp));
      let claimant;
      if (this.legacyMode) {
        claimant = unmatched[0];
      } else if (!legacy.context.lampId) {
        const byName = this.lamps.filter(lamp => lamp.name === legacy.displayName);
        claimant =
          unmatched.find(lamp => lamp.id === this.legacyTokenId) ??
          unmatched.find(lamp => lamp.ip === this.legacyIp) ??
          (this.hasErrors ? undefined
            : this.lamps.length === 1 ? unmatched[0]
            : byName.length === 1 && !matches.has(byName[0]) ? byName[0] : undefined);
      }
      if (claimant) matches.set(claimant, legacy);
    }

    const kept = new Set(matches.values());
    const stale = this.cached.filter(item => !kept.has(item));
    if (!this.hasErrors && stale.length) {
      this.api.unregisterPlatformAccessories(plugin, platform, stale);
    }

    const added = [];
    const updated = [];
    for (const lamp of this.lamps) {
      const cached = matches.get(lamp);
      const uuid = this.legacyMode ? legacyId : lamp.id;
      const accessory = cached ?? new this.api.platformAccessory(lamp.name, uuid);
      if (accessory.UUID === legacyId) accessory.context.lampId = lamp.id;
      lamp.attach(accessory);
      (cached ? updated : added).push(accessory);
    }

    if (updated.length) this.api.updatePlatformAccessories(updated);
    if (added.length) this.api.registerPlatformAccessories(plugin, platform, added);

    // Pick up changes from physical dials without blocking bridge startup.
    const poll = () => {
      for (const lamp of this.lamps) lamp.read().catch(() => {});
    };
    poll();
    const timer = setInterval(poll, 10000);
    this.api.once('shutdown', () => {
      this.shutdown.abort();
      clearInterval(timer);
    });
  }
}

module.exports = api => api.registerPlatform(platform, DeskLamp);
