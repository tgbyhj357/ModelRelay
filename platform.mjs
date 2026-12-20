import os from 'node:os';
import path from 'node:path';

export function userRoot(platform = process.platform, env = process.env, home = os.homedir()) {
  const valid = value => value && path.isAbsolute(value);
  if (platform === 'win32') return path.join(valid(env.LOCALAPPDATA) ? env.LOCALAPPDATA : path.join(home, 'AppData', 'Local'), 'ModelRelay');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'ModelRelay');
  return path.join(valid(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share'), 'modelrelay');
}
export const kimiHome = () => path.join(userRoot(), 'KimiPlatform');
export function dataHome() {
  const value = process.env.MODELRELAY_DATA_DIR;
  if (value && !path.isAbsolute(value)) throw Error('MODELRELAY_DATA_DIR requires an absolute path.');
  return value || path.join(userRoot(), 'workspace');
}
