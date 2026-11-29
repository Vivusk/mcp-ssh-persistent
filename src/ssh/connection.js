/**
 * SSH connection wrapper (one ssh2 Client per server alias)
 * Hardened: host-key pinning via hostVerifier (D4), keepalive (D5); auth options
 * in connection-auth-options.js. Direct TCP by default; `useProxy: true` tunnels
 * through `proxyCommand` (proxy-command-socket.js).
 */
import { Client } from 'ssh2';
import { verify as verifyHostKey, getKnownHostsPath } from '../config/known-hosts-fingerprint-store.js';
import { log } from '../utils/logger.js';
import { expandProxyCommand, openProxyCommand } from './proxy-command-socket.js';
import { getSudoPassword } from '../security/sudo-password-store.js';
import { buildAuthOptions, resolveLoginPassword, answerPasswordPrompts } from './connection-auth-options.js';

export class SSHConnection {
  /**
   * @param {object} server - Resolved server settings (alias, host, port, username, ...)
   * @param {object} [deps] - { verifyHostKey, openProxyCommand, getSudoPassword } overrides for tests;
   *   `password`: one-time login password for a passwordAuth server (never stored)
   */
  constructor(server, deps = {}) {
    this.server = server;
    this.client = null;
    this.connected = false;
    this.fingerprintInfo = null; // { fingerprint, isNew, source } after host-key check
    this._closeHandlers = [];
    this._verify = deps.verifyHostKey || verifyHostKey;
    this._openProxy = deps.openProxyCommand || openProxyCommand;
    this._getStoredPassword = deps.getSudoPassword || getSudoPassword;
    this._oneTimePassword = deps.password || null;
    this._proxy = null;
  }

  /** Register a callback fired once the underlying connection closes. */
  onClose(callback) {
    this._closeHandlers.push(callback);
  }

  /**
   * Open the connection. Rejects on host-key mismatch, auth failure, timeout.
   * @returns {Promise<void>}
   */
  connect() {
    const server = this.server;
    const port = server.port || 22;
    const options = {
      host: server.host,
      port,
      username: server.username,
      readyTimeout: server.readyTimeout,
      keepaliveInterval: server.keepaliveInterval,
      keepaliveCountMax: server.keepaliveCountMax,
      ...buildAuthOptions(server),
    };
    let hostError = null;
    options.hostVerifier = (key) => {
      try {
        const res = this._verify(server.host, port, key, server.fingerprint);
        this.fingerprintInfo = { fingerprint: res.fingerprint, isNew: res.isNew, source: res.source };
        if (res.ok) {
          if (res.isNew) log('info', `pinned new host key for ${server.alias}`, { fingerprint: res.fingerprint });
          return true;
        }
        const where = res.source === 'config' ? 'the fingerprint in config.json' : `that entry in ${getKnownHostsPath()}`;
        hostError = new Error(
          `HOST KEY MISMATCH for ${server.alias} (${server.host}:${port}) expected ${res.expected} got ${res.fingerprint}` +
          ` — if the server was legitimately reinstalled, delete ${where}`
        );
      } catch (err) {
        hostError = new Error(`host key check failed for ${server.alias}: ${err.message}`);
      }
      return false;
    };

    // Expand before spawning so a bad template fails without starting a process.
    const proxyLine = server.useProxy
      ? expandProxyCommand(server.proxyCommand, { host: server.host, port, username: server.username })
      : null;

    if (!server.passwordAuth) return this._open(options, proxyLine, () => hostError);
    const once = this._oneTimePassword;
    this._oneTimePassword = null; // first connect only; reconnects use the stored password
    return resolveLoginPassword(server, once, this._getStoredPassword).then((password) => {
      options.password = password;
      return this._open(options, proxyLine, () => hostError);
    });
  }

  /** Start the ssh2 handshake; `getHostError` reads the verifier's failure. */
  _open(options, proxyLine, getHostError) {
    const server = this.server;
    return new Promise((resolve, reject) => {
      this._killProxy(); // a reconnect must not leak the previous proxy process
      let proxy = null;
      if (proxyLine) {
        proxy = this._openProxy(proxyLine);
        this._proxy = proxy;
        options.sock = proxy.socket;
      }
      // Proxy stderr (e.g. "nc: connection refused") explains most handshake failures.
      const withProxyInfo = (err) => {
        const tail = proxy?.stderrTail();
        return tail ? new Error(`${err.message} (proxyCommand stderr: ${tail})`) : err;
      };
      const client = new Client();
      this.client = client;
      this._closeFired = false;
      let settled = false;
      if (options.password) answerPasswordPrompts(client, options.password);
      client.on('ready', () => {
        settled = true;
        this.connected = true;
        resolve();
      });
      client.on('error', (err) => {
        this.connected = false;
        if (settled) {
          log('warn', `ssh connection error on ${server.alias}`, { error: err.message });
          return;
        }
        settled = true;
        const failure = getHostError() || withProxyInfo(this._describeError(err));
        if (this._proxy === proxy) this._killProxy();
        reject(failure);
      });
      client.on('close', () => {
        const wasClient = this.client === client;
        this.connected = false;
        if (!settled) {
          settled = true;
          reject(getHostError() || withProxyInfo(new Error(`connection to ${server.alias} closed during handshake`)));
        }
        if (this._proxy === proxy) this._killProxy();
        if (wasClient) this._fireClose();
      });
      try {
        client.connect(options);
      } catch (err) {
        settled = true;
        this._killProxy();
        reject(this._describeError(err));
      }
    });
  }

  /** Map low-level ssh2 errors to actionable messages. */
  _describeError(err) {
    const msg = err?.message || String(err);
    if (this.server.useAgent && /agent|ENOENT|EPIPE|connect/i.test(msg) && !/Timed out/i.test(msg)) {
      return new Error(`ssh-agent not available or failed for ${this.server.alias}: ${msg}`);
    }
    return new Error(`connect ${this.server.alias} failed: ${msg}`);
  }

  /** Close the connection (idempotent). */
  disconnect() {
    const client = this.client;
    this._killProxy();
    if (!client) return;
    this.connected = false;
    this.client = null; // cleared first so the late 'close' event is ignored
    try { client.end(); } catch { /* ignore */ }
    try { client.destroy(); } catch { /* ignore */ }
    this._fireClose();
  }

  /** Stop the proxy process of the current connection, if any (idempotent). */
  _killProxy() {
    const proxy = this._proxy;
    this._proxy = null;
    if (proxy) proxy.kill();
  }

  /** Run close callbacks once per connection lifetime. */
  _fireClose() {
    if (this._closeFired) return;
    this._closeFired = true;
    this._closeHandlers.forEach((cb) => { try { cb(); } catch { /* ignore */ } });
  }

  /** @returns {Client|null} underlying ssh2 client */
  getClient() {
    return this.client;
  }

  /** @returns {boolean} true while the connection is usable */
  isConnected() {
    return this.connected && this.client !== null;
  }
}
