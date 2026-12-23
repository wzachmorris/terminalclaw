// app.json is the config; this only fills in the iOS build number.
// iOS silently skips an OTA reinstall when the incoming build number matches
// the installed one, so every build needs its own. Builds run on the Mac
// (`build-ios terminalclaw`, a full clone of this repo), where the number is
// 1000 + the commit count: always rising, and above every number the GitHub
// builds used. The GitHub workflow (kept as a manual backup) stamps app.json
// itself, and that stamp is left alone.
const { execSync } = require('child_process');

module.exports = ({ config }) => {
  if (process.env.GITHUB_RUN_NUMBER || config.ios?.buildNumber) return config;
  let count = 0;
  try {
    count = parseInt(execSync('git rev-list --count HEAD', { cwd: __dirname }).toString(), 10) || 0;
  } catch {
    // not a git checkout: fall through to the base number
  }
  return { ...config, ios: { ...config.ios, buildNumber: String(1000 + count) } };
};
