'use strict';

const assert = require('node:assert/strict');
const { createSocket } = require('node:dgram');
const { randomBytes, createHash, createCipheriv, createDecipheriv } = require('node:crypto');
const { once } = require('node:events');

async function simulate(handle, { ip = '127.0.0.1', token: hex } = {}) {
  const socket = createSocket('udp4');
  const token = hex ? Buffer.from(hex, 'hex') : randomBytes(16);
  const md5 = data => createHash('md5').update(data).digest();
  const key = md5(token);
  const iv = md5(Buffer.concat([key, token]));
  const hello = Buffer.from('21310020' + 'ff'.repeat(28), 'hex');
  const reply = Buffer.from('2131002000000000123456780000002a' + '00'.repeat(16), 'hex');
  const calls = [];

  socket.on('message', (packet, peer) => {
    const send = data => socket.send(data, peer.port, peer.address);
    if (packet.equals(hello)) return send(reply);
    const expected = Buffer.from(reply.subarray(0, 16));
    expected.writeUInt16BE(packet.length, 2);
    assert.deepEqual(packet.subarray(0, 16), expected);
    const signed = Buffer.from(packet);
    token.copy(signed, 16);
    assert.deepEqual(packet.subarray(16, 32), md5(signed));

    const decrypt = createDecipheriv('aes-128-cbc', key, iv);
    const json = decrypt.update(packet.subarray(32), undefined, 'utf8') + decrypt.final('utf8');
    const { method, params, id } = JSON.parse(json.replace(/\0$/, ''));
    calls.push([method, params]);
    handle({ method, params, id }, (response, corrupt = false) => {
      const encrypt = createCipheriv('aes-128-cbc', key, iv);
      const body = encrypt.update(JSON.stringify({ id, ...response }) + '\0');
      const data = Buffer.concat([reply, body, encrypt.final()]);
      data.writeUInt16BE(data.length, 2);
      token.copy(data, 16);
      md5(data).copy(data, 16);
      if (corrupt) data[16] ^= 1;
      send(data);
    });
  });
  try {
    socket.bind(54321, ip);
    await once(socket, 'listening');
  } catch (error) {
    socket.close();
    throw error;
  }
  let closed;
  const close = () => closed ??= new Promise(resolve => socket.close(resolve));
  return { ip, token: token.toString('hex'), calls, close };
}

module.exports = simulate;
