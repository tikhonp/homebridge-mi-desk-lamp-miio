'use strict';

const { createSocket } = require('node:dgram');
const { createCipheriv, createDecipheriv, createHash, randomInt, timingSafeEqual } = require('node:crypto');
const { once, on } = require('node:events');

const hello = Buffer.alloc(32, 0xff);
hello.writeUInt32BE(0x21310020);

function md5(...parts) {
  const hash = createHash('md5');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

class Miio {
  constructor(ip, token) {
    this.ip = ip;
    this.token = Buffer.from(token, 'hex');
    this.key = md5(this.token);
    this.iv = md5(this.key, this.token);
    this.id = randomInt(1, 1000000);
  }

  async call(method, params, abort) {
    // All four supported methods are idempotent. Retry a lost datagram once.
    for (let attempt = 0; ; attempt++) {
      if (abort?.aborted) throw new Error('Cancelled');
      try {
        return await this.exchange({ id: ++this.id, method, params }, abort);
      } catch (error) {
        if (abort?.aborted || error.name !== 'AbortError') throw error;
        if (attempt) throw new Error('No miIO response. Check the IP, token and UDP port 54321.');
      }
    }
  }

  async exchange(request, abort) {
    const socket = createSocket('udp4');
    const timeout = AbortSignal.timeout(1200);
    const signal = abort ? AbortSignal.any([timeout, abort]) : timeout;
    try {
      // A connected socket accepts replies only from this lamp and port.
      socket.connect(54321, this.ip);
      await once(socket, 'connect', { signal });
      const messages = on(socket, 'message', { signal });
      socket.send(hello);
      let header;
      for await (const [packet] of messages) {
        if (packet.length < 32 || packet.readUInt16BE() !== 0x2131 ||
            packet.readUInt16BE(2) !== packet.length) continue;
        if (!header) {
          if (packet.length !== 32) continue;
          // Echo the device ID and its own clock, even if the lamp has no NTP.
          const cipher = createCipheriv('aes-128-cbc', this.key, this.iv);
          const body = Buffer.concat([cipher.update(JSON.stringify(request) + '\0'), cipher.final()]);
          header = Buffer.alloc(16);
          header.writeUInt16BE(0x2131);
          header.writeUInt16BE(32 + body.length, 2);
          packet.copy(header, 8, 8, 16);
          socket.send(Buffer.concat([header, md5(header, this.token, body), body]));
          continue;
        }
        if (packet.length === 32 || packet.readUInt32BE(8) !== header.readUInt32BE(8)) continue;
        const body = packet.subarray(32);
        const digest = md5(packet.subarray(0, 16), this.token, body);
        if (!timingSafeEqual(digest, packet.subarray(16, 32))) continue;

        const decipher = createDecipheriv('aes-128-cbc', this.key, this.iv);
        const plain = Buffer.concat([decipher.update(body), decipher.final()]);
        let response;
        try {
          response = JSON.parse(plain.toString().replace(/\0+$/, ''));
        } catch {
          throw new Error('Invalid miIO response');
        }
        if (response?.id !== request.id) continue;
        if (response.error) throw new Error('Lamp rejected ' + request.method);
        return response.result;
      }
    } finally {
      socket.close();
    }
  }
}

module.exports = Miio;
