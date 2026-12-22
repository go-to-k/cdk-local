import { getEmbedConfig, type EmbedHostLogger } from '../local/embed-config.js';
import { displayToolOutput } from './ident-display.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export const LOG_CONTINUATION_INDENT = '  ';

/** Must stay idempotent: a host logger may call back into this logger with already-rendered text. */
export function renderLogText(text: string): string {
  const raw = typeof text === 'string' ? text : String(text);
  return displayToolOutput(raw.replace(/\r\n/g, '\n')).replace(
    /\n(?=[^ \t\n])/g,
    `\n${LOG_CONTINUATION_INDENT}`
  );
}

function renderLogArg(arg: unknown): unknown {
  return typeof arg === 'string' ? renderLogText(arg) : arg;
}

let forwarding = false;

/**
 * Skip the host logger under CDKL_LOG_STREAM / CDKL_LOG_LEVEL (studio children), and during a
 * forward to avoid recursion.
 */
function hostLogger(): EmbedHostLogger | undefined {
  if (forwarding) return undefined;
  if (process.env['CDKL_LOG_STREAM'] !== undefined || process.env['CDKL_LOG_LEVEL'] !== undefined) {
    return undefined;
  }
  return getEmbedConfig().logger;
}

function forward(run: () => void): boolean {
  forwarding = true;
  try {
    run();
    return true;
  } catch {
    return false;
  } finally {
    forwarding = false;
  }
}

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  setLevel(level: LogLevel): void;
  getLevel(): LogLevel;
  child(prefix: string): Logger;
}

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
} as const;

function formatTimestamp(): string {
  const now = new Date();
  return now.toISOString();
}

export function resolveDefaultUseColors(): boolean {
  const noColor = process.env['NO_COLOR'];
  if (noColor !== undefined && noColor !== '') {
    return false;
  }
  const forceColor = process.env['FORCE_COLOR'];
  if (
    forceColor !== undefined &&
    forceColor !== '' &&
    forceColor !== '0' &&
    forceColor !== 'false'
  ) {
    return true;
  }
  return !!process.stdout.isTTY;
}

export class ConsoleLogger implements Logger {
  protected level: LogLevel;
  private useColors: boolean;

  constructor(level: LogLevel = 'info', useColors: boolean = resolveDefaultUseColors()) {
    this.level = level;
    this.useColors = useColors;
  }

  private shouldLog(level: LogLevel): boolean {
    const levels: LogLevel[] = ['debug', 'info', 'warn', 'error'];
    const currentLevelIndex = levels.indexOf(this.level);
    const messageLevelIndex = levels.indexOf(level);
    return messageLevelIndex >= currentLevelIndex;
  }

  private formatMessage(level: LogLevel, message: string, ...args: unknown[]): string {
    const formattedArgs =
      args.length > 0 ? renderLogText(' ' + args.map((a) => JSON.stringify(a)).join(' ')) : '';

    if (this.level === 'debug') {
      const timestamp = formatTimestamp();
      const levelStr = level.toUpperCase().padEnd(5);

      if (this.useColors) {
        const levelColorMap: Record<LogLevel, string> = {
          debug: colors.gray,
          info: colors.blue,
          warn: colors.yellow,
          error: colors.red,
        };
        const levelColor = levelColorMap[level];

        return `${colors.dim}${timestamp}${colors.reset} ${levelColor}${levelStr}${colors.reset} ${message}${formattedArgs}`;
      }

      return `${timestamp} ${levelStr} ${message}${formattedArgs}`;
    }

    if (level === 'error') {
      const line = `ERROR: ${message}${formattedArgs}`;
      return this.useColors ? `${colors.red}${line}${colors.reset}` : line;
    }
    if (level === 'warn') {
      const line = `WARN: ${message}${formattedArgs}`;
      return this.useColors ? `${colors.yellow}${line}${colors.reset}` : line;
    }

    return `${message}${formattedArgs}`;
  }

  private emit(level: LogLevel, formatted: string): void {
    if (process.env['CDKL_LOG_STREAM'] === 'stdout') {
      console.log(formatted);
      return;
    }
    if (level === 'error') console.error(formatted);
    else if (level === 'warn') console.warn(formatted);
    else if (level === 'info') console.info(formatted);
    else console.debug(formatted);
  }

  debug(message: string, ...args: unknown[]): void {
    const text = renderLogText(message);
    const host = hostLogger();
    if (host && forward(() => host.debug(text, ...args.map(renderLogArg)))) return;
    if (this.shouldLog('debug')) {
      this.emit('debug', this.formatMessage('debug', text, ...args));
    }
  }

  info(message: string, ...args: unknown[]): void {
    const text = renderLogText(message);
    const host = hostLogger();
    if (host && forward(() => host.info(text, ...args.map(renderLogArg)))) return;
    if (this.shouldLog('info')) {
      this.emit('info', this.formatMessage('info', text, ...args));
    }
  }

  warn(message: string, ...args: unknown[]): void {
    const text = renderLogText(message);
    const host = hostLogger();
    if (host && forward(() => host.warn(text, ...args.map(renderLogArg)))) return;
    if (this.shouldLog('warn')) {
      this.emit('warn', this.formatMessage('warn', text, ...args));
    }
  }

  error(message: string, ...args: unknown[]): void {
    const text = renderLogText(message);
    const host = hostLogger();
    if (host && forward(() => host.error(text, ...args.map(renderLogArg)))) return;
    if (this.shouldLog('error')) {
      this.emit('error', this.formatMessage('error', text, ...args));
    }
  }

  setLevel(level: LogLevel): void {
    this.level = level;
    const host = hostLogger();
    if (host) forward(() => host.setLevel(level));
  }

  getLevel(): LogLevel {
    const host = hostLogger();
    let level: LogLevel | undefined;
    if (host) forward(() => (level = host.getLevel()));
    return level ?? this.level;
  }

  child(prefix: string): ChildLogger {
    return new ChildLogger(prefix, this.useColors);
  }
}

class ChildLogger extends ConsoleLogger {
  private readonly prefix: string;

  constructor(prefix: string, useColors: boolean) {
    super('info', useColors);
    this.prefix = prefix;
  }

  private syncLevel(): void {
    // Assign the field, not setLevel(), which would push the level back into an embedding host's
    // logger.
    if (globalLogger) {
      this.level = globalLogger.getLevel();
    }
  }

  override debug(message: string, ...args: unknown[]): void {
    this.syncLevel();
    super.debug(`[${this.prefix}] ${message}`, ...args);
  }

  override info(message: string, ...args: unknown[]): void {
    this.syncLevel();
    const msg = this.getLevel() === 'debug' ? `[${this.prefix}] ${message}` : message;
    super.info(msg, ...args);
  }

  override warn(message: string, ...args: unknown[]): void {
    this.syncLevel();
    const msg = this.getLevel() === 'debug' ? `[${this.prefix}] ${message}` : message;
    super.warn(msg, ...args);
  }

  override error(message: string, ...args: unknown[]): void {
    this.syncLevel();
    const msg = this.getLevel() === 'debug' ? `[${this.prefix}] ${message}` : message;
    super.error(msg, ...args);
  }
}

export function resolveConfiguredLogLevel(): LogLevel {
  const env = process.env['CDKL_LOG_LEVEL'];
  if (env === 'debug' || env === 'info' || env === 'warn' || env === 'error') {
    return env;
  }
  return 'info';
}

let globalLogger: ConsoleLogger | null = null;

export function getLogger(): ConsoleLogger {
  if (!globalLogger) {
    globalLogger = new ConsoleLogger(resolveConfiguredLogLevel());
  }
  return globalLogger;
}

export function setLogger(logger: ConsoleLogger): void {
  globalLogger = logger;
}
