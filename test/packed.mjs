import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import simulate from './lamp.js';

const dir = mkdtempSync(join(tmpdir(), 'desk-lamp-'));
const plugins = join(dir, 'node_modules');
const npm = (...args) => execFileSync('npm', args, { encoding: 'utf8' });
let lamp1;
let lamp2;
let server;

async function stopServer() {
  if (!server) return;
  await server.teardown();
  server = undefined;
}

async function startServer(Server, configPath, platformConfig) {
  await stopServer();
  writeFileSync(configPath, JSON.stringify({
    bridge: { name: 'Test Bridge', hap: { enabled: false }, disableIpc: true },
    platforms: [platformConfig],
  }));
  server = new Server({ customPluginPath: plugins, strictPluginResolution: true });
  await server.start();
  return server;
}

const readBulb = (bulb, Characteristic) => Promise.all([
  bulb.getCharacteristic(Characteristic.On).handleGetRequest(),
  bulb.getCharacteristic(Characteristic.Brightness).handleGetRequest(),
  bulb.getCharacteristic(Characteristic.ColorTemperature).handleGetRequest(),
]);

try {
  const file = process.argv[2] ? resolve(process.argv[2]) :
    join(dir, npm('pack', '--silent', '--pack-destination', dir).trim());
  npm('install', '--prefix', dir, '--prefer-offline', '--no-audit', '--no-fund', 'homebridge@2.5.1', file);
  const schema = JSON.parse(readFileSync(join(plugins, 'homebridge-mi-desk-lamp-miio/config.schema.json')));
  const platform = schema.pluginAlias;
  assert.equal(schema.pluginType, 'platform');
  assert.ok(schema.schema.properties.name);
  assert.deepEqual(schema.schema.required, ['lamps']);
  assert.equal(schema.schema.properties.lamps.type, 'array');
  assert.deepEqual(schema.schema.properties.lamps.items.required, ['ip', 'token']);

  const hb = name => import(pathToFileURL(join(plugins, 'homebridge/dist', name + '.js')));
  const { User } = await hb('user');
  User.setStoragePath(dir);
  const { Server } = await hb('server');

  let state1 = ['on', '23', '4000'];
  let ack1 = ['ok'];
  lamp1 = await simulate(({ method }, reply) => reply({ result: method === 'get_prop' ? state1 : ack1 }));
  const token1 = lamp1.token;

  // 1. Legacy single-lamp config works and preserves the 1.0.x UUID.
  await startServer(Server, User.configPath(), { platform, ip: lamp1.ip, token: token1 });
  const { Characteristic, Service } = server.api.hap;
  const accessories = server.bridgeService.bridge.bridgedAccessories;
  assert.equal(accessories.length, 1);
  assert.equal(accessories[0].displayName, 'Mi Desk Lamp');
  const legacyId = server.api.hap.uuid.generate('MiDeskLampMiio:MJTD01YL');
  assert.equal(accessories[0].UUID, legacyId);
  const bulb = accessories[0].getService(Service.Lightbulb);
  const power = bulb.getCharacteristic(Characteristic.On);
  const bright = bulb.getCharacteristic(Characteristic.Brightness);
  const ct = bulb.getCharacteristic(Characteristic.ColorTemperature);
  assert.deepEqual([ct.props.minValue, ct.props.maxValue], [154, 370]);
  assert.deepEqual(await readBulb(bulb, Characteristic), [true, 23, 250]);
  assert.deepEqual(lamp1.calls, [['get_prop', ['power', 'bright', 'ct']]]);

  await Promise.all([power.handleSetRequest(true), bright.handleSetRequest(100), ct.handleSetRequest(200)]);
  await ct.handleSetRequest(154);
  await ct.handleSetRequest(370);
  await bright.handleSetRequest(1);
  await bright.handleSetRequest(0);
  assert.equal(power.value, false);
  await power.handleSetRequest(false);
  assert.deepEqual(lamp1.calls.slice(1), [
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
  ack1 = ['fail'];
  await assert.rejects(power.handleSetRequest(true), communicationError);
  state1 = ['off', '42', '0'];
  await assert.rejects(bright.handleGetRequest(), communicationError);
  state1 = ['on', true, 4000];
  await assert.rejects(bright.handleGetRequest(), communicationError);
  state1 = ['off', 70, 6500];
  assert.deepEqual(await readBulb(bulb, Characteristic), [false, 70, 154]);
  state1 = ['on', 12, 2700];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No poll update')), 12000);
    ct.once('change', () => { clearTimeout(timer); resolve(); });
  });
  assert.deepEqual([power.value, bright.value, ct.value], [true, 12, 370]);
  await stopServer();

  // Strip context to simulate an authentic 1.0.2 cached accessory before straight migration.
  const cachePath = join(dir, 'accessories', 'cachedAccessories');
  const cache1 = readFileSync(cachePath, 'utf8');
  assert.ok(!cache1.includes(token1));
  const raw1 = JSON.parse(cache1);
  assert.equal(raw1.length, 1);
  raw1[0].context = {};
  writeFileSync(cachePath, JSON.stringify(raw1));

  // 2. Migrate straight from 1.0.2 to lamps array (new lamp first, old lamp renamed, leftover legacy token).
  const token2 = randomBytes(16).toString('hex');
  const state2 = ['off', '60', '3200'];
  try {
    lamp2 = await simulate(
      ({ method }, reply) => reply({ result: method === 'get_prop' ? state2 : ['ok'] }),
      { ip: '127.0.0.2', token: token2 }
    );
  } catch (error) {
    if (error.code !== 'EADDRNOTAVAIL') throw error;
  }

  await startServer(Server, User.configPath(), {
    platform,
    ip: '127.0.0.99',
    token: token1,
    lamps: [
      { ip: '127.0.0.2', token: token2, name: 'Bedroom Lamp' },
      { ip: lamp1.ip, token: token1, name: 'Reading Lamp' },
    ],
  });
  const pair = server.bridgeService.bridge.bridgedAccessories;
  assert.equal(pair.length, 2);
  const reading = pair.find(a => a.displayName === 'Reading Lamp');
  const bedroom = pair.find(a => a.displayName === 'Bedroom Lamp');
  assert.ok(reading && bedroom);
  assert.equal(reading.UUID, legacyId);
  assert.notEqual(bedroom.UUID, legacyId);
  const bedroomId = bedroom.UUID;
  assert.equal(reading.services.filter(s => s.UUID === Service.Lightbulb.UUID).length, 1);
  assert.equal(await reading.getService(Service.Lightbulb).getCharacteristic(Characteristic.Brightness).handleGetRequest(), 12);
  if (lamp2) {
    const b2 = bedroom.getService(Service.Lightbulb);
    assert.deepEqual(await readBulb(b2, Characteristic), [false, 60, 313]);
    await b2.getCharacteristic(Characteristic.On).handleSetRequest(true);
    assert.deepEqual(lamp2.calls.at(-1), ['set_power', ['on', 'sudden', 0]]);
  }
  await stopServer();

  const cache2 = readFileSync(cachePath, 'utf8');
  assert.equal(JSON.parse(cache2).length, 2);
  assert.ok(!cache2.includes(token1) && !cache2.includes(token2));

  // 3. Swap IPs and reorder lamps: both keep their UUIDs and the second lamp works live.
  await lamp1.close();
  lamp1 = undefined;
  if (lamp2) {
    await lamp2.close();
    lamp2 = undefined;
  }
  lamp2 = await simulate(
    ({ method }, reply) => reply({ result: method === 'get_prop' ? state2 : ['ok'] }),
    { ip: '127.0.0.1', token: token2 }
  );
  await startServer(Server, User.configPath(), {
    platform,
    lamps: [
      { ip: '127.0.0.2', token: token1, name: 'Reading Lamp' },
      { ip: '127.0.0.1', token: token2, name: 'Bedroom Lamp' },
    ],
  });
  const swapped = server.bridgeService.bridge.bridgedAccessories;
  assert.equal(swapped.length, 2);
  assert.equal(swapped.find(a => a.displayName === 'Reading Lamp').UUID, legacyId);
  const liveBedroom = swapped.find(a => a.displayName === 'Bedroom Lamp');
  assert.equal(liveBedroom.UUID, bedroomId);
  const b2 = liveBedroom.getService(Service.Lightbulb);
  assert.deepEqual(await readBulb(b2, Characteristic), [false, 60, 313]);
  await b2.getCharacteristic(Characteristic.On).handleSetRequest(true);
  assert.deepEqual(lamp2.calls.at(-1), ['set_power', ['on', 'sudden', 0]]);

  // 4. Typo in one lamp keeps cached accessories instead of deleting them.
  await startServer(Server, User.configPath(), {
    platform,
    lamps: [
      { ip: '127.0.0.2', token: 'typo', name: 'Reading Lamp' },
      { ip: '127.0.0.1', token: token2, name: 'Bedroom Lamp' },
    ],
  });
  assert.equal(server.bridgeService.bridge.bridgedAccessories.length, 2);

  // 5. Removing one lamp unregisters only that lamp.
  await startServer(Server, User.configPath(), {
    platform,
    lamps: [{ ip: '127.0.0.1', token: token2, name: 'Bedroom Lamp' }],
  });
  const remaining = server.bridgeService.bridge.bridgedAccessories;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].UUID, bedroomId);

  // 6. Empty lamps list is authoritative even if leftover legacy ip/token remain.
  await startServer(Server, User.configPath(), {
    platform,
    ip: '127.0.0.1',
    token: token2,
    lamps: [],
  });
  assert.equal(server.bridgeService.bridge.bridgedAccessories.length, 0);
  console.log('Packed plugin passed Homebridge 2.5.1 multi-lamp controls, recovery, polling and restart.');
} finally {
  await stopServer();
  await lamp1?.close();
  await lamp2?.close();
  rmSync(dir, { recursive: true, force: true });
}
