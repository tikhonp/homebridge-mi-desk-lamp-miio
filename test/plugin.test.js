'use strict';

const assert = require('node:assert/strict');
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

test('invalid settings skip the accessory and never log the token', () => {
  for (const config of [undefined, null, { ip: '300.0.0.1', token: 'f'.repeat(32) }, { ip: '127.0.0.1', token: 'invalid-token' }]) {
    const errors = [];
    const cached = {};
    const removed = [];
    const api = new EventEmitter();
    api.unregisterPlatformAccessories = (plugin, alias, list) => removed.push(...list);
    const platform = new Platform({ error: msg => errors.push(msg) }, config, api);
    platform.configureAccessory(cached);
    assert.deepEqual(removed, []);
    api.emit('didFinishLaunching');
    assert.deepEqual(removed, [cached]);
    assert.equal(errors.length, 1);
    if (config) assert.ok(!errors[0].includes(config.token));
  }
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
