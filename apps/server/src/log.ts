import { appendLog } from "@terret/store/log-file";

export type Logger = {
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
};

/**
 * Detached processes keep their logs even after the launching console closes.
 */
export function createLogger(file?: string): Logger {
  const write = (level: string, msg: string, extra?: Record<string, unknown>) => {
    const line = `${new Date().toISOString()} ${level} ${msg}${extra ? " " + JSON.stringify(extra) : ""}\n`;
    if (file) appendLog(file, line);
    else process.stderr.write(line);
  };
  return {
    info: (m, e) => write("INFO ", m, e),
    warn: (m, e) => write("WARN ", m, e),
    error: (m, e) => write("ERROR", m, e),
  };
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
