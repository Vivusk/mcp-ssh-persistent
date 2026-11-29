/**
 * ssh2 auth options for SSHConnection: private key or ssh-agent (no passwords).
 */
import { readFileSync } from 'fs';

const WIN_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent';

/**
 * Key / agent options (sync, throws on a missing key or agent).
 * @param {object} server - Resolved server settings
 * @returns {object} partial ssh2 connect options
 */
export function buildAuthOptions(server) {
  if (server.useAgent) {
    const agent = process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? WIN_AGENT_PIPE : '');
    if (!agent) throw new Error(`ssh-agent not available for ${server.alias} (SSH_AUTH_SOCK unset)`);
    return { agent };
  }
  if (!server.privateKeyPath) {
    throw new Error(`server alias "${server.alias}" has no privateKeyPath and useAgent is false`);
  }
  let privateKey;
  try {
    privateKey = readFileSync(server.privateKeyPath);
  } catch (err) {
    throw new Error(`cannot read privateKeyPath for ${server.alias}: ${err.code || err.message}`);
  }
  const opts = { privateKey };
  if (process.env.MCP_SSH_KEY_PASSPHRASE) opts.passphrase = process.env.MCP_SSH_KEY_PASSPHRASE;
  return opts;
}
