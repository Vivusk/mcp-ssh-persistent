/**
 * ssh_set_password: set a remote user's password to the value stored in the OS
 * credential store (`sudo:<user>`) via `chpasswd`. The secret travels only on
 * the exec channel's stdin, never in the command text or a tool argument.
 * Root aliases only (fresh-VPS bootstrap: rotate root, set the new user's password).
 * After rotating root on a passwordAuth alias, reconnects read that same stored
 * `sudo:root` entry, so nothing else needs updating.
 */
import { credentialLocation } from '../security/sudo-password-store.js';

const CHPASSWD_TIMEOUT_MS = 15000;

/**
 * @param {object} session - pool session ({ alias, server, exec })
 * @param {string} user - remote user whose password is set (validated as a username)
 * @param {object} deps - { getSudoPassword(user, {alias}) }
 * @returns {Promise<{ok: boolean, text: string}>}
 */
export async function setRemoteUserPassword(session, user, { getSudoPassword }) {
  const location = credentialLocation(user); // validates user before anything runs
  if (session.server.username !== 'root') {
    throw new Error(`ssh_set_password needs a root alias; ${session.alias} logs in as '${session.server.username}'`);
  }
  const password = await getSudoPassword(user, { alias: session.alias });
  // chpasswd reads "user:password" lines; a line break would inject a second line.
  if (/[\r\n]/.test(password)) throw new Error(`stored password for '${user}' contains a line break; not sent`);

  const r = await session.exec.exec('chpasswd', { timeout: CHPASSWD_TIMEOUT_MS, input: `${user}:${password}\n` });
  if (r.timedOut || r.exitCode !== 0) {
    const why = (r.stderr || r.stdout || '').trim() || (r.timedOut ? 'timed out' : `exit ${r.exitCode}`);
    return { ok: false, text: `chpasswd failed for '${user}' on ${session.alias}: ${why}` };
  }
  const lines = [`password of '${user}' on ${session.alias} set from ${location}`];
  if (session.server.passwordAuth && user === session.server.username) {
    lines.push(`${session.alias} reconnects now log in with this stored password`);
  }
  return { ok: true, text: lines.join('\n') };
}
