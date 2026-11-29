/**
 * ssh2's generateKeyPairSync('ed25519') occasionally returns a private key that
 * ssh2 itself rejects ("Malformed OpenSSH private key"), which made tests that
 * start an in-process SSH server flaky. Regenerate until the key parses.
 */
import ssh2 from 'ssh2';

const { utils } = ssh2;

/** @returns {string} OpenSSH ed25519 private key that ssh2 can parse */
export function generateParseableKey() {
  for (let i = 0; i < 20; i += 1) {
    const key = utils.generateKeyPairSync('ed25519').private;
    if (!(utils.parseKey(key) instanceof Error)) return key;
  }
  throw new Error('could not generate a parseable ed25519 key');
}
