import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandlers } from '../src/tools/handlers.js';
import { getToolDefinitions } from '../src/tools/definitions.js';

const ok = (o) => ({ stdout: '', stderr: '', exitCode: 0, signal: null, timedOut: false, ...o });
const text = (r) => r.content[0].text;

/** Handlers over one fake session; records exec calls and password reads. */
function setup(server, { result = ok(), password = 'n3w:pw' } = {}) {
  const calls = { exec: [], read: [], connect: [] };
  const session = {
    alias: server.alias,
    server,
    exec: { async exec(command, opts) { calls.exec.push({ command, opts }); return result; } },
  };
  const pool = {
    getSession: async () => session,
    async connectWithPassword(alias, pw) { calls.connect.push({ alias, pw }); return { session, reused: false }; },
  };
  const handle = createHandlers(pool, {
    getSudoPassword: async (user, { alias }) => { calls.read.push({ user, alias }); return password; },
  });
  return { handle, calls };
}

const ROOT_PW_LOGIN = { alias: 'NEW', username: 'root', passwordAuth: true };

test('set_password root on a passwordAuth alias: chpasswd via stdin, reconnect note', async () => {
  const { handle, calls } = setup(ROOT_PW_LOGIN);
  const r = await handle('ssh_set_password', { server: 'NEW', user: 'root' });
  assert.ok(!r.isError);
  assert.deepEqual(calls.read, [{ user: 'root', alias: 'NEW' }]);
  assert.equal(calls.exec.length, 1);
  assert.equal(calls.exec[0].command, 'chpasswd', 'secret never in the command text');
  assert.equal(calls.exec[0].opts.input, 'root:n3w:pw\n');
  assert.match(text(r), /password of 'root' on NEW set from .*sudo:root/);
  assert.match(text(r), /NEW reconnects now log in with this stored password/);
  assert.doesNotMatch(text(r), /n3w/);
});

test('set_password for another user: no reconnect note', async () => {
  const { handle, calls } = setup(ROOT_PW_LOGIN);
  const r = await handle('ssh_set_password', { server: 'NEW', user: 'deploy' });
  assert.ok(!r.isError);
  assert.equal(calls.exec[0].opts.input, 'deploy:n3w:pw\n');
  assert.doesNotMatch(text(r), /reconnects/);
});

test('set_password refuses non-root aliases before reading the password', async () => {
  const { handle, calls } = setup({ alias: 'RR', username: 'deploy' });
  const r = await handle('ssh_set_password', { server: 'RR', user: 'deploy' });
  assert.equal(r.isError, true);
  assert.match(text(r), /needs a root alias; RR logs in as 'deploy'/);
  assert.deepEqual(calls.read, []);
  assert.deepEqual(calls.exec, []);
});

test('set_password rejects invalid usernames and passwords with line breaks', async () => {
  for (const user of ['a b', 'x:y', '-x', 'a\nb']) {
    const { handle, calls } = setup(ROOT_PW_LOGIN);
    const r = await handle('ssh_set_password', { server: 'NEW', user });
    assert.equal(r.isError, true, user);
    assert.match(text(r), /invalid sudo username/);
    assert.deepEqual(calls.exec, []);
  }
  const { handle, calls } = setup(ROOT_PW_LOGIN, { password: 'a\ndeploy:evil' });
  const r = await handle('ssh_set_password', { server: 'NEW', user: 'root' });
  assert.match(text(r), /contains a line break; not sent/);
  assert.deepEqual(calls.exec, []);
});

test('set_password: chpasswd failure -> isError', async () => {
  const { handle, calls } = setup(ROOT_PW_LOGIN, { result: ok({ exitCode: 1, stderr: "chpasswd: line 1: user 'ghost' does not exist" }) });
  const r = await handle('ssh_set_password', { server: 'NEW', user: 'root' });
  assert.equal(r.isError, true);
  assert.match(text(r), /chpasswd failed for 'root' on NEW: .*does not exist/);
});

test('password_connect: passes the password to the pool, never echoes it, redacts it afterwards', async () => {
  const { handle, calls } = setup(ROOT_PW_LOGIN);
  const r = await handle('ssh_password_connect', { server: 'NEW', password: 'Prov1der-Init!' });
  assert.ok(!r.isError);
  assert.deepEqual(calls.connect, [{ alias: 'NEW', pw: 'Prov1der-Init!' }]);
  assert.match(text(r), /one-time password \(not stored\)/);
  assert.match(text(r), /ssh_set_password \{ user: "root" \}/);
  const echoed = await handle('ssh_unknown_tool_Prov1der-Init!', {});
  assert.doesNotMatch(text(echoed), /Prov1der-Init!/, 'registered for redaction');
  const missing = await handle('ssh_password_connect', { server: 'NEW' });
  assert.match(text(missing), /"password" is required/);
});

test('ListTools: ssh_set_password takes server + user only', () => {
  const def = getToolDefinitions(['NEW']).find((d) => d.name === 'ssh_set_password');
  assert.deepEqual(Object.keys(def.inputSchema.properties).sort(), ['server', 'user']);
  assert.deepEqual(def.inputSchema.required, ['server', 'user']);
});
