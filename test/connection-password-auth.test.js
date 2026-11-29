import { test } from 'node:test';
import assert from 'node:assert/strict';
import ssh2 from 'ssh2';
import { generateParseableKey } from './generate-parseable-ssh-key.js';
import { SSHConnection } from '../src/ssh/connection.js';
import { SSHExec } from '../src/ssh/exec.js';

const { Server } = ssh2;
const PASSWORD = 'pw-for-test:1';
const trustAll = () => ({ ok: true, fingerprint: 'SHA256:test', isNew: false, source: 'store' });

/**
 * In-process SSH server: accepts `method` with PASSWORD only; exec echoes stdin
 * back as "<command>|<stdin>". Resolves with { port, close }.
 */
function startSshServer(method) {
  const hostKey = generateParseableKey();
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (method === 'password' && ctx.method === 'password') {
        return ctx.password === PASSWORD ? ctx.accept() : ctx.reject();
      }
      if (method === 'keyboard-interactive' && ctx.method === 'keyboard-interactive') {
        return ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => (
          answers[0] === PASSWORD ? ctx.accept() : ctx.reject()
        ));
      }
      return ctx.reject([method]);
    });
    client.on('ready', () => client.on('session', (accept) => {
      accept().on('exec', (acceptExec, _reject, info) => {
        const ch = acceptExec();
        let input = '';
        ch.on('data', (d) => { input += d; });
        ch.on('end', () => { ch.write(`${info.command}|${input}`); ch.exit(0); ch.end(); });
      });
    }));
    client.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close() }));
  });
}

const makeServer = (port) => ({
  alias: 'NEW', host: '127.0.0.1', port, username: 'root', passwordAuth: true,
  readyTimeout: 5000, keepaliveInterval: 0, keepaliveCountMax: 3,
});

for (const method of ['password', 'keyboard-interactive']) {
  test(`passwordAuth logs in via ${method} with the stored password of the login user; exec input reaches stdin`, async () => {
    const sshd = await startSshServer(method);
    const asked = [];
    const conn = new SSHConnection(makeServer(sshd.port), {
      verifyHostKey: trustAll,
      getSudoPassword: async (user, { alias }) => { asked.push({ user, alias }); return PASSWORD; },
    });
    try {
      await conn.connect();
      assert.equal(conn.isConnected(), true);
      assert.deepEqual(asked, [{ user: 'root', alias: 'NEW' }]);
      const exec = new SSHExec(() => conn.getClient(), { alias: 'NEW' });
      const r = await exec.exec('chpasswd', { input: 'root:secret\n' });
      assert.equal(r.stdout, 'chpasswd|root:secret\n');
      assert.equal(r.exitCode, 0);
    } finally {
      conn.disconnect();
      sshd.close();
    }
  });
}

test('one-time password is used for the first connect only, then the stored password', async () => {
  const sshd = await startSshServer('password');
  let storedReads = 0;
  const conn = new SSHConnection(makeServer(sshd.port), {
    verifyHostKey: trustAll,
    password: PASSWORD,
    getSudoPassword: async () => { storedReads += 1; return 'stale'; },
  });
  try {
    await conn.connect();
    assert.equal(storedReads, 0, 'store not read when a one-time password is given');
    conn.disconnect();
    await assert.rejects(conn.connect(), /All configured authentication methods failed/);
    assert.equal(storedReads, 1, 'reconnect falls back to the stored password');
  } finally {
    conn.disconnect();
    sshd.close();
  }
});

test('passwordAuth with a wrong password rejects', async () => {
  const sshd = await startSshServer('password');
  const conn = new SSHConnection(makeServer(sshd.port), { verifyHostKey: trustAll, getSudoPassword: async () => 'nope' });
  try {
    await assert.rejects(conn.connect(), /connect NEW failed: All configured authentication methods failed/);
  } finally {
    sshd.close();
  }
});

test('passwordAuth: missing stored password rejects before any network I/O', async () => {
  const conn = new SSHConnection(makeServer(1), {
    verifyHostKey: trustAll,
    getSudoPassword: async () => { throw new Error('No sudo password in the OS credential store'); },
  });
  await assert.rejects(conn.connect(), /No sudo password in the OS credential store .*log in once with ssh_password_connect/);
  assert.equal(conn.getClient(), null);
});

test('exec input cannot be combined with sudo or pty', async () => {
  const exec = new SSHExec(() => null, { alias: 'X' });
  await assert.rejects(exec.exec('cat', { input: 'x', pty: true }), /input cannot be combined/);
  await assert.rejects(exec.exec('cat', { input: 'x', sudo: { username: 'u', getPassword: async () => 'p' } }), /input cannot be combined/);
});
