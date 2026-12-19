'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const simulate = require('./lamp');
const Miio = require('../miio');
const schema = require('../config.schema.json');

let Platform;
require('..')({ registerPlatform(alias, constructor) {
  assert.equal(alias, schema.pluginAlias);
  Platform = constructor;
} });

function createMockApi() {
  const api = new EventEmitter();
  const registered = [];
  const updated = [];
  const removed = [];
  const char = { onGet: () => char, onSet: () => char, setProps: () => char, updateValue: () => char };
  const svc = { setCharacteristic: () => svc, getCharacteristic: () => char };
  class PlatformAccessory {
    constructor(displayName, UUID) {
      this.displayName = displayName;
      this.UUID = UUID;
      this.context = {};
    }
    updateDisplayName(name) { this.displayName = name; }
    getService() { return svc; }
    addService() { return svc; }
  }
  api.hap = {
    uuid: { generate: input => createHash('sha1').update(input).digest('hex').slice(0, 32) },
    Service: { AccessoryInformation: 'Info', Lightbulb: 'Bulb' },
    Characteristic: {
      Name: 'Name', Manufacturer: 'Manufacturer', Model: 'Model', SerialNumber: 'SerialNumber',
      On: 'On', Brightness: 'Brightness', ColorTemperature: 'ColorTemperature',
    },
    HAPStatus: { OPERATION_TIMED_OUT: 1, SERVICE_COMMUNICATION_FAILURE: 2 },
    HapStatusError: class extends Error {},
  };
  api.platformAccessory = PlatformAccessory;
  api.registerPlatformAccessories = (_, __, list) => registered.push(...list);
  api.updatePlatformAccessories = list => updated.push(...list);
  api.unregisterPlatformAccessories = (_, __, list) => removed.push(...list);
  return { api, registered, updated, removed };
}

test('empty settings unregister cached accessories without leaking tokens', () => {
  const token = 'a'.repeat(32);
  for (const config of [undefined, null, {}, { lamps: [] }, { lamps: [], ip: '127.0.0.10', token }]) {
    const errors = [];
    const { api, removed } = createMockApi();
    const cached = new api.platformAccessory('Old', 'old-uuid');
    const platform = new Platform({ error: msg => errors.push(msg) }, config, api);
    platform.configureAccessory(cached);
    assert.deepEqual(removed, []);
    api.emit('didFinishLaunching');
    assert.deepEqual(removed, [cached]);
    assert.equal(errors.length, 1);
    assert.ok(!errors[0].includes(token));
  }
});

test('invalid settings keep cached accessories and never log tokens', () => {
  const configs = [
    { ip: '300.0.0.1', token: 'f'.repeat(32) },
    { ip: '127.0.0.10', token: 'invalid-token' },
    { lamps: 'not-an-array' },
    { lamps: 'not-an-array', ip: '127.0.0.10', token: 'f'.repeat(32) },
    { lamps: [{ ip: '300.0.0.1', token: 'f'.repeat(32) }] },
  ];
  for (const config of configs) {
    const errors = [];
    const { api, removed } = createMockApi();
    const cached = new api.platformAccessory('Old', 'old-uuid');
    const platform = new Platform({ error: msg => errors.push(msg) }, config, api);
    platform.configureAccessory(cached);
    api.emit('didFinishLaunching');
    assert.deepEqual(removed, []);
    assert.equal(errors.length, 1);
    const token = config.token ?? config.lamps?.[0]?.token;
    if (token) assert.ok(!errors[0].includes(token));
  }
});

test('lamps list skips invalid entries and duplicates without leaking tokens or deleting cache', () => {
  const token1 = 'a'.repeat(32);
  const token2 = 'b'.repeat(32);
  const token3 = 'c'.repeat(32);
  const errors = [];
  const { api, registered, removed } = createMockApi();
  const cached = new api.platformAccessory('Other', 'other-uuid');
  const config = {
    lamps: [
      { ip: '127.0.0.10', token: token1, name: 'Desk' },
      { ip: '127.0.0.10', token: token2, name: 'Dup IP' },
      { ip: '127.0.0.11', token: token1.toUpperCase(), name: 'Dup Token' },
      { ip: 'bad-ip', token: token3, name: 'Bad IP' },
      { ip: '127.0.0.12', token: token2, name: 'Bedroom' },
    ],
  };
  const platform = new Platform({ error: msg => errors.push(msg), warn() {}, info() {} }, config, api);
  platform.configureAccessory(cached);
  api.emit('didFinishLaunching');
  api.emit('shutdown');

  assert.equal(registered.length, 2);
  assert.deepEqual(registered.map(a => a.displayName), ['Desk', 'Bedroom']);
  assert.notEqual(registered[0].UUID, registered[1].UUID);
  assert.deepEqual(removed, []);
  assert.equal(errors.length, 3);
  for (const message of errors) {
    for (const token of [token1, token2, token3]) assert.ok(!message.includes(token));
  }
});

test('1.0.x migration matches unambiguously by single lamp, token, IP, or unique name', () => {
  const token1 = '1'.repeat(32);
  const token2 = '2'.repeat(32);
  const log = { error() {}, warn() {}, info() {} };
  const cases = [
    { name: 'Renamed', config: { lamps: [{ ip: '127.0.0.10', token: token1, name: 'Renamed' }] } },
    {
      name: 'Renamed',
      config: {
        token: token1,
        lamps: [
          { ip: '127.0.0.11', token: token2, name: 'Bedroom' },
          { ip: '127.0.0.12', token: token1, name: 'Renamed' },
        ],
      },
    },
    {
      name: 'Renamed',
      config: {
        ip: '127.0.0.10',
        lamps: [
          { ip: '127.0.0.11', token: token2, name: 'Bedroom' },
          { ip: '127.0.0.10', token: token1, name: 'Renamed' },
        ],
      },
    },
    {
      name: 'Office',
      config: {
        lamps: [
          { ip: '127.0.0.11', token: token2, name: 'Bedroom' },
          { ip: '127.0.0.12', token: token1, name: 'Office' },
        ],
      },
    },
  ];
  for (const { name, config } of cases) {
    const run = createMockApi();
    const legacyId = run.api.hap.uuid.generate('MiDeskLampMiio:MJTD01YL');
    const legacy = new run.api.platformAccessory('Office', legacyId);
    const platform = new Platform(log, config, run.api);
    platform.configureAccessory(legacy);
    run.api.emit('didFinishLaunching');
    run.api.emit('shutdown');
    assert.deepEqual(run.removed, []);
    assert.deepEqual(run.updated, [legacy]);
    assert.equal(legacy.displayName, name);
    assert.equal(legacy.context.lampId, run.api.hap.uuid.generate('MiDeskLampMiio:MJTD01YL:' + token1));
  }
});

test('ambiguous migration, typos, and legacy fallback never reassign accessories', () => {
  const token1 = '1'.repeat(32);
  const token2 = '2'.repeat(32);
  const token3 = '3'.repeat(32);
  const log = { error() {}, warn() {}, info() {} };

  // Unmigrated 1.0.2 accessory (empty context) with two renamed lamps and no legacy fields: do not guess.
  const run1 = createMockApi();
  const legacyId = run1.api.hap.uuid.generate('MiDeskLampMiio:MJTD01YL');
  const unmigrated = new run1.api.platformAccessory('Old Name', legacyId);
  const p1 = new Platform(log, {
    lamps: [
      { ip: '127.0.0.11', token: token2, name: 'Lamp A' },
      { ip: '127.0.0.10', token: token1, name: 'Lamp B' },
    ],
  }, run1.api);
  p1.configureAccessory(unmigrated);
  run1.api.emit('didFinishLaunching');
  run1.api.emit('shutdown');
  assert.deepEqual(run1.removed, [unmigrated]);
  assert.equal(run1.registered.length, 2);

  // Already-migrated legacy accessory replaced by a new lamp: remove legacy rather than hijacking it.
  const run2 = createMockApi();
  const migrated = new run2.api.platformAccessory('Office', legacyId);
  migrated.context.lampId = run2.api.hap.uuid.generate('MiDeskLampMiio:MJTD01YL:' + token1);
  const p2 = new Platform(log, {
    lamps: [{ ip: '127.0.0.12', token: token3, name: 'Guest' }],
  }, run2.api);
  p2.configureAccessory(migrated);
  run2.api.emit('didFinishLaunching');
  run2.api.emit('shutdown');
  assert.deepEqual(run2.removed, [migrated]);
  assert.equal(run2.registered.length, 1);
  assert.notEqual(run2.registered[0].UUID, legacyId);

  // Two default-named lamps with a typo on the original: new lamp must not steal legacy across restarts.
  const run3 = createMockApi();
  const pendingLegacy = new run3.api.platformAccessory('Mi Desk Lamp', legacyId);
  const p3 = new Platform(log, {
    lamps: [
      { ip: '127.0.0.11', token: token2 },
      { ip: '127.0.0.10', token: 'typo' },
    ],
  }, run3.api);
  p3.configureAccessory(pendingLegacy);
  run3.api.emit('didFinishLaunching');
  run3.api.emit('shutdown');
  assert.deepEqual(run3.removed, []);
  assert.deepEqual(run3.updated, []);
  assert.equal(run3.registered.length, 1);
  assert.notEqual(run3.registered[0].UUID, legacyId);
  assert.equal(pendingLegacy.context.lampId, undefined);

  const run4 = createMockApi();
  const p4 = new Platform(log, {
    token: token1,
    lamps: [
      { ip: '127.0.0.11', token: token2 },
      { ip: '127.0.0.10', token: token1 },
    ],
  }, run4.api);
  p4.configureAccessory(pendingLegacy);
  p4.configureAccessory(run3.registered[0]);
  run4.api.emit('didFinishLaunching');
  run4.api.emit('shutdown');
  assert.deepEqual(run4.removed, []);
  assert.equal(run4.registered.length, 0);
  assert.equal(pendingLegacy.context.lampId, run4.api.hap.uuid.generate('MiDeskLampMiio:MJTD01YL:' + token1));

  // Returning to legacy top-level config for lamp 2 keeps lamp 2's own accessory and removes lamp 1.
  const run5 = createMockApi();
  const p5 = new Platform(log, { ip: '127.0.0.11', token: token2, name: 'Bedroom' }, run5.api);
  p5.configureAccessory(pendingLegacy);
  p5.configureAccessory(run3.registered[0]);
  run5.api.emit('didFinishLaunching');
  run5.api.emit('shutdown');
  assert.deepEqual(run5.removed, [pendingLegacy]);
  assert.deepEqual(run5.updated, [run3.registered[0]]);
  assert.equal(run5.registered.length, 0);

  // Mirrored typo: original default-named lamp gets a new UUID while new lamp has a typo; fixing it must not bind legacy to new lamp.
  const run6 = createMockApi();
  const mirroredLegacy = new run6.api.platformAccessory('Mi Desk Lamp', legacyId);
  const p6 = new Platform(log, {
    lamps: [
      { ip: '127.0.0.10', token: token1 },
      { ip: '127.0.0.11', token: 'typo' },
    ],
  }, run6.api);
  p6.configureAccessory(mirroredLegacy);
  run6.api.emit('didFinishLaunching');
  run6.api.emit('shutdown');
  assert.equal(run6.registered.length, 1);

  const run7 = createMockApi();
  const p7 = new Platform(log, {
    lamps: [
      { ip: '127.0.0.10', token: token1 },
      { ip: '127.0.0.11', token: token2 },
    ],
  }, run7.api);
  p7.configureAccessory(mirroredLegacy);
  p7.configureAccessory(run6.registered[0]);
  run7.api.emit('didFinishLaunching');
  run7.api.emit('shutdown');
  assert.deepEqual(run7.removed, [mirroredLegacy]);
  assert.deepEqual(run7.updated, [run6.registered[0]]);
  assert.equal(run7.registered.length, 1);
  assert.notEqual(run7.registered[0].UUID, legacyId);
});

test('ignores bad signatures and stale replies and retries a dropped request', async t => {
  const lamp = await simulate(({ id }, reply) => {
    if (lamp.calls.length === 1) return;
    reply({ result: ['bad checksum'] }, true);
    reply({ id: id - 1, result: ['stale'] });
    reply({ result: ['on', '23', '4000'] });
  });
  t.after(lamp.close);
  const client = new Miio(lamp.ip, lamp.token);
  const result = await client.call('get_prop', ['power', 'bright', 'ct']);
  assert.deepEqual(result, ['on', '23', '4000']);
  assert.equal(lamp.calls.length, 2);
});

test('rejects device errors without echoing response content', async t => {
  const lamp = await simulate((_, reply) => reply({ error: { message: 'private' } }));
  t.after(lamp.close);
  await assert.rejects(new Miio(lamp.ip, lamp.token).call('set_power', ['off', 'sudden', 0]),
    { message: 'Lamp rejected set_power' });
});

test('a silent device times out after one retry', async t => {
  const lamp = await simulate(() => {});
  t.after(lamp.close);
  await assert.rejects(new Miio(lamp.ip, lamp.token).call('get_prop', ['power']), /No miIO response/);
  assert.equal(lamp.calls.length, 2);
});

test('aborting an in-flight call rejects without retrying', async t => {
  const lamp = await simulate(() => {});
  t.after(lamp.close);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 50);
  t.after(() => clearTimeout(timer));
  await assert.rejects(new Miio(lamp.ip, lamp.token).call('get_prop', ['power'], controller.signal));
  assert.equal(lamp.calls.length, 1);
});
