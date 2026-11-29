import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import ssh2 from 'ssh2';
import { generateParseableKey } from './generate-parseable-ssh-key.js';
import { expandProxyCommand } from '../src/ssh/proxy-command-socket.js';
import { SSHConnection } from '../src/ssh/connection.js';

const { Server } = ssh2;
const dir = mkdtempSync(join(tmpdir(), 'mcp-ssh-proxy-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const node = JSON.stringify(process.execPath);
/** Write a node script and return a shell command line running it. */
function script(name, body) {
  const path = join(dir, name);
  writeFileSync(path, body);
  return `${node} ${JSON.stringify(path)}`;
}
// Minimal "nc": pipes stdio to host:port given as argv.
const relay = script('relay.cjs', `
const s = require('net').connect(Number(process.argv[3]), process.argv[2]);
process.stdin.pipe(s); s.pipe(process.stdout);
s.on('error', (e) => { console.error('relay: ' + e.message); process.exit(1); });
s.on('close', () => process.exit(0));
`);

/** In-process SSH server accepting any publickey auth; resolves with { port, close }. */
function startSshServer() {
  const hostKey = generateParseableKey();
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('authentication', (ctx) => (ctx.method === 'publickey' ? ctx.accept() : ctx.reject(['publickey'])));
    client.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close() }));
  });
}

function makeServer(extra) {
  const keyPath = join(dir, 'id');
  writeFileSync(keyPath, generateParseableKey());
  return {
    alias: 'P', host: '127.0.0.1', username: 'u', privateKeyPath: keyPath, useProxy: true,
    readyTimeout: 5000, keepaliveInterval: 0, keepaliveCountMax: 3, ...extra,
  };
}
const trustAll = () => ({ ok: true, fingerprint: 'SHA256:test', isNew: false, source: 'store' });

test('expandProxyCommand substitutes %h %p %r %% and rejects unknown/trailing %', () => {
  const s = { host: 'example.com', port: 2222, username: 'deploy' };
  assert.equal(expandProxyCommand('nc -x 127.0.0.1:40000 %h %p # %r 100%%', s), 'nc -x 127.0.0.1:40000 example.com 2222 # deploy 100%');
  assert.throws(() => expandProxyCommand('nc %x', s), /unsupported token "%x"/);
  assert.throws(() => expandProxyCommand('nc %h %', s), /unsupported token "%"/);
});

test('connects through proxyCommand and kills the proxy on disconnect', async () => {
  const sshd = await startSshServer();
  try {
    const conn = new SSHConnection(makeServer({ port: sshd.port, proxyCommand: `${relay} %h %p` }), { verifyHostKey: trustAll });
    await conn.connect();
    assert.equal(conn.isConnected(), true);
    const proxy = conn._proxy;
    assert.ok(proxy);
    conn.disconnect();
    assert.equal(conn._proxy, null);
    assert.equal(proxy.socket.destroyed, true);
  } finally {
    sshd.close();
  }
});

test('proxy failure rejects with its stderr', async () => {
  const failing = script('fail.cjs', "console.error('boom: proxy refused'); process.exit(3);");
  const conn = new SSHConnection(makeServer({ port: 22, proxyCommand: failing }), { verifyHostKey: trustAll });
  await assert.rejects(conn.connect(), /boom: proxy refused/);
  assert.equal(conn._proxy, null);
});

test('useProxy false connects directly and ignores proxyCommand', async () => {
  const sshd = await startSshServer();
  let spawned = false;
  try {
    const conn = new SSHConnection(makeServer({ port: sshd.port, useProxy: false, proxyCommand: 'nc %z' }), {
      verifyHostKey: trustAll, openProxyCommand: () => { spawned = true; },
    });
    await conn.connect();
    assert.equal(conn.isConnected(), true);
    assert.equal(spawned, false);
    conn.disconnect();
  } finally {
    sshd.close();
  }
});

test('bad token fails before spawning a proxy', async () => {
  let spawned = false;
  const conn = new SSHConnection(makeServer({ proxyCommand: 'nc %z' }), {
    verifyHostKey: trustAll, openProxyCommand: () => { spawned = true; },
  });
  assert.throws(() => conn.connect(), /unsupported token/);
  assert.equal(spawned, false);
});
