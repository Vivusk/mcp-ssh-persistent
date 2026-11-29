/**
 * ssh2 auth options for SSHConnection: private key, ssh-agent, or password
 * (`passwordAuth: true`, fresh-VPS bootstrap). Password login uses the one-time
 * password given to the connection (provider's initial root password, from
 * ssh_password_connect), else the login user's stored password (`sudo:<user>`).
 */
import { readFileSync } from 'fs';

const WIN_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent';

/**
 * Key / agent options (sync, throws on a missing key or agent). For passwordAuth
 * only `tryKeyboard`; the password is added by resolveLoginPassword().
 * @param {object} server - Resolved server settings
 * @returns {object} partial ssh2 connect options
 */
export function buildAuthOptions(server) {
  if (server.passwordAuth) return { tryKeyboard: true };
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

/**
 * Password for a passwordAuth login: `oneTime` when given, else the stored one.
 * @param {object} server - { alias, username }
 * @param {string|null} oneTime
 * @param {Function} getStoredPassword - (username, {alias}) -> Promise<string>
 * @returns {Promise<string>}
 */
export async function resolveLoginPassword(server, oneTime, getStoredPassword) {
  if (oneTime) return oneTime;
  try {
    return await getStoredPassword(server.username, { alias: server.alias });
  } catch (err) {
    throw new Error(`${err.message} (passwordAuth alias: or log in once with ssh_password_connect and the provider's password)`);
  }
}

/**
 * PAM servers ask via keyboard-interactive; answer only hidden "Password" prompts.
 * @param {import('ssh2').Client} client
 * @param {string} password
 */
export function answerPasswordPrompts(client, password) {
  client.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
    const ok = prompts.length > 0 && prompts.every((p) => !p.echo && /password/i.test(p.prompt));
    finish(ok ? prompts.map(() => password) : []);
  });
}
