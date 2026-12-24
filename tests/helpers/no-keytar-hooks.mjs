// Keeps CredentialStore off the real OS keychain: credentials go to the CODEMIE_HOME file store only. Loaded with
// `--import` of no-keytar-register.mjs (NODE_OPTIONS for child processes).
export async function resolve(s, c, n) {
  if (s === 'keytar') throw Object.assign(new Error('keytar blocked in tests'), { code: 'ERR_MODULE_NOT_FOUND' });
  return n(s, c);
}
