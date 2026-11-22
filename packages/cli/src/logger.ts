/** Console logger shared by the CLI commands (timestamped, level-tagged lines). */

export interface CliLogger {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
  debug: (...a: unknown[]) => void;
  log: (...a: unknown[]) => void;
}

export function ts() { return new Date().toISOString().replace('T', ' ').slice(0, 19); }

export function makeLogger(prefix: string): CliLogger {
  const log = (lvl: string, ...a: unknown[]) => {
    const line = `${ts()} [${lvl}] ${prefix} ${a.map(String).join(' ')}`;
    if (lvl === 'error') console.error(line);
    else console.log(line);
  };
  return {
    info: (...a: unknown[]) => log('info', ...a),
    warn: (...a: unknown[]) => log('warn', ...a),
    error: (...a: unknown[]) => log('error', ...a),
    debug: (...a: unknown[]) => log('debug', ...a),
    log: (...a: unknown[]) => log('info', ...a),
  };
}
