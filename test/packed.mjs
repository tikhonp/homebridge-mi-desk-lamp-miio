import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import simulate from './lamp.js';

const dir = mkdtempSync(join(tmpdir(), 'desk-lamp-'));
const plugins = join(dir, 'node_modules');
const npm = (...args) => execFileSync('npm', args, { encoding: 'utf8' });
let lamp;
let server;
try {
  const file = process.argv[2] ? resolve(process.argv[2]) :
    join(dir, npm('pack', '--silent', '--pack-destination', dir).trim());
  npm('install', '--prefix', dir, '--prefer-offline', '--no-audit', '--no-fund', 'homebridge@2.5.1', file);
  const schema = JSON.parse(readFileSync(join(plugins, 'homebridge-mi-desk-lamp-miio/config.schema.json')));
  const platform = schema.pluginAlias;
  assert.equal(schema.pluginType, 'platform');
  assert.deepEqual(schema.schema.required, ['ip', 'token']);
  const hb = name => import(pathToFileURL(join(plugins, 'homebridge/dist', name + '.js')));
  const { User } = await hb('user');
  User.setStoragePath(dir);
  const { Server } = await hb('server');

  let state = ['on', '23', '4000'];
  let ack = ['ok'];
  lamp = await simulate(({ method }, reply) => reply({ result: method === 'get_prop' ? state : ack }));
  writeFileSync(User.configPath(), JSON.stringify({
    bridge: { name: 'Test Bridge', hap: { enabled: false }, disableIpc: true },
    platforms: [{ platform, ip: lamp.ip, token: lamp.token }],
  }));
  server = new Server({ customPluginPath: plugins, strictPluginResolution: true });
  await server.start();
  const { Characteristic, Service } = server.api.hap;
  const accessories = server.bridgeService.bridge.bridgedAccessories;
  assert.equal(accessories.length, 1);
  assert.equal(accessories[0].displayName, 'Mi Desk Lamp');
  const id = server.api.hap.uuid.generate('MiDeskLampMiio:MJTD01YL');
  assert.equal(accessories[0].UUID, id);
  const bulb = accessories[0].getService(Service.Lightbulb);
  const power = bulb.getCharacteristic(Characteristic.On);
  const bright = bulb.getCharacteristic(Characteristic.Brightness);
  const ct = bulb.getCharacteristic(Characteristic.ColorTemperature);
  assert.deepEqual([ct.props.minValue, ct.props.maxValue], [154, 370]);
  const read = () => Promise.all([power, bright, ct].map(c => c.handleGetRequest()));
  assert.deepEqual(await read(), [true, 23, 250]);
  assert.deepEqual(lamp.calls, [['get_prop', ['power', 'bright', 'ct']]]);

  await Promise.all([power.handleSetRequest(true), bright.handleSetRequest(100), ct.handleSetRequest(200)]);
  await ct.handleSetRequest(154);
  await ct.handleSetRequest(370);
  await bright.handleSetRequest(1);
  await bright.handleSetRequest(0);
  assert.equal(power.value, false);
  await power.handleSetRequest(false);
  assert.deepEqual(lamp.calls.slice(1), [
    ['set_power', ['on', 'sudden', 0]],
    ['set_bright', [100, 'sudden', 0]],
    ['set_ct_abx', [5000, 'sudden', 0]],
    ['set_ct_abx', [6500, 'sudden', 0]],
    ['set_ct_abx', [2700, 'sudden', 0]],
    ['set_bright', [1, 'sudden', 0]],
    ['set_power', ['off', 'sudden', 0]],
    ['set_power', ['off', 'sudden', 0]],
  ]);

  const communicationError = code => code === server.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
  ack = ['fail'];
  await assert.rejects(power.handleSetRequest(true), communicationError);
  state = ['off', '42', '0'];
  await assert.rejects(bright.handleGetRequest(), communicationError);
  state = ['on', true, 4000];
  await assert.rejects(bright.handleGetRequest(), communicationError);
  state = ['off', 70, 6500];
  assert.deepEqual(await read(), [false, 70, 154]);
  state = ['on', 12, 2700];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No poll update')), 12000);
    ct.once('change', () => { clearTimeout(timer); resolve(); });
  });
  assert.deepEqual([power.value, bright.value, ct.value], [true, 12, 370]);
  await server.teardown();
  const cache = readFileSync(join(dir, 'accessories', 'cachedAccessories'), 'utf8');
  assert.equal(JSON.parse(cache).length, 1);
  assert.ok(!cache.includes(lamp.token));

  const config = JSON.parse(readFileSync(User.configPath()));
  config.platforms[0].name = 'Reading Lamp';
  writeFileSync(User.configPath(), JSON.stringify(config));
  server = new Server({ customPluginPath: plugins, strictPluginResolution: true });
  await server.start();
  const restored = server.bridgeService.bridge.bridgedAccessories;
  assert.equal(restored.length, 1);
  assert.equal(restored[0].UUID, id);
  assert.equal(restored[0].displayName, 'Reading Lamp');
  const bulbs = restored[0].services.filter(service => service.UUID === Service.Lightbulb.UUID);
  assert.equal(bulbs.length, 1);
  assert.equal(await bulbs[0].getCharacteristic(Characteristic.Brightness).handleGetRequest(), 12);
  await server.teardown();

  delete config.platforms[0].token;
  writeFileSync(User.configPath(), JSON.stringify(config));
  server = new Server({ customPluginPath: plugins, strictPluginResolution: true });
  await server.start();
  assert.equal(server.bridgeService.bridge.bridgedAccessories.length, 0);
  console.log('Packed plugin passed Homebridge 2.5.1 controls, recovery, polling and restart.');
} finally {
  await server?.teardown();
  lamp?.close();
  rmSync(dir, { recursive: true, force: true });
}
