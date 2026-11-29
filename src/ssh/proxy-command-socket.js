/**
 * ProxyCommand support (OpenSSH-style): run a local command whose stdin/stdout
 * carry the SSH byte stream, e.g. `nc -X 5 -x 127.0.0.1:40000 %h %p` to go
 * through a SOCKS5 proxy (Cloudflare WARP proxy mode).
 */
import { spawn } from 'child_process';
import { Duplex } from 'stream';

const STDERR_TAIL_BYTES = 2048;

/**
 * Expand OpenSSH tokens: %h host, %p port, %r remote user, %% literal %.
 * Values come from the user's own config and are inserted unquoted, like OpenSSH.
 * @param {string} template
 * @param {{host: string, port: number, username: string}} server
 * @returns {string}
 */
export function expandProxyCommand(template, { host, port, username }) {
  return template.replace(/%([\s\S]?)/g, (match, token) => {
    switch (token) {
      case 'h': return host;
      case 'p': return String(port);
      case 'r': return username;
      case '%': return '%';
      default: throw new Error(`proxyCommand: unsupported token "${match}" (use %h, %p, %r, %%)`);
    }
  });
}

/**
 * Spawn the proxy command (through the platform shell) and wrap its stdio as a socket for ssh2.
 * @param {string} command - already expanded command line
 * @param {object} [deps] - { spawn } override for tests
 * @returns {{ socket: Duplex, stderrTail: () => string, kill: () => void }}
 */
export function openProxyCommand(command, deps = {}) {
  const child = (deps.spawn || spawn)(command, {
    shell: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
  });
  const socket = Duplex.from({ readable: child.stdout, writable: child.stdin });
  // A failed spawn (or the proxy dying) must surface as a socket error so ssh2 rejects/closes.
  child.on('error', (err) => socket.destroy(err));
  child.on('exit', (code, signal) => {
    if (code !== 0 && !socket.destroyed) {
      const why = signal ? `killed by ${signal}` : `exited with code ${code}`;
      socket.destroy(new Error(`proxyCommand ${why}`));
    }
  });
  return {
    socket,
    stderrTail: () => stderr.trim(),
    kill() {
      socket.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch { /* already gone */ }
      }
    },
  };
}
