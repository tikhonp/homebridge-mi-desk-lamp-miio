'use strict';

const { isIPv4 } = require('node:net');
const Miio = require('./miio');

const plugin = 'homebridge-mi-desk-lamp-miio';
const platform = 'MiDeskLampMiio';
const mireds = kelvin => Math.round(1000000 / kelvin);
const coolest = mireds(6500);
const warmest = mireds(2700);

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

class DeskLamp {
  constructor(log, config, api) {
    this.api = api;
    this.cached = [];
    api.once('didFinishLaunching', () => {
      try {
        this.start();
      } catch (error) {
        log.error('Could not set up the lamp: ' + error.message);
      }
    });
    const ip = String(config?.ip ?? '').trim();
    const token = String(config?.token ?? '').trim();
    if (!isIPv4(ip) || !/^[0-9a-f]{32}$/i.test(token)) {
      log.error('Enter a lamp IPv4 address and a 32-character hexadecimal miIO token in Settings.');
      return;
    }

    this.name = String(config.name ?? '').trim() || 'Mi Desk Lamp';
    this.device = new Miio(ip, token);
    this.queue = Promise.resolve();
    this.log = log;
    this.hap = api.hap;
    // Preserve the accessory ID from the static platform in 1.0.1.
    this.id = api.hap.uuid.generate(platform + ':MJTD01YL');
  }

  configureAccessory(accessory) {
    this.cached.push(accessory);
  }

  start() {
    // Homebridge adds cached accessories to the bridge before this event.
    const cached = this.device && this.cached.find(item => item.UUID === this.id);
    const stale = this.cached.filter(item => item !== cached);
    if (stale.length) this.api.unregisterPlatformAccessories(plugin, platform, stale);
    if (!this.device) return;

    const { Service, Characteristic } = this.hap;
    const accessory = cached ?? new this.api.platformAccessory(this.name, this.id);
    accessory.updateDisplayName?.(this.name);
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

    if (cached) this.api.updatePlatformAccessories([accessory]);
    else this.api.registerPlatformAccessories(plugin, platform, [accessory]);

    // Pick up changes from the physical dial without blocking bridge startup.
    const poll = () => this.read().catch(() => {});
    poll();
    const timer = setInterval(poll, 10000);
    this.api.once('shutdown', () => clearInterval(timer));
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
        if (this.failed) this.log.info('Lamp is responding again.');
        this.failed = false;
        return value;
      } catch (error) {
        if (!this.failed) this.log.warn(error.message);
        this.failed = true;
        throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
    });
    this.queue = result.catch(() => {});
    return result;
  }

  read() {
    if (this.pendingRead) return this.pendingRead;
    const read = this.enqueue(async () => {
      const state = decode(await this.device.call('get_prop', ['power', 'bright', 'ct']));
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
      const result = await this.device.call(method, [value, 'sudden', 0]);
      if (!Array.isArray(result) || result[0] !== 'ok') throw new Error('Lamp rejected ' + method);
    });
  }
}

module.exports = api => api.registerPlatform(platform, DeskLamp);
