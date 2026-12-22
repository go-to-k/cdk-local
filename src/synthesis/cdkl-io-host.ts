import { NonInteractiveIoHost, type IoMessage } from '@aws-cdk/toolkit-lib';
import { renderLogText, resolveConfiguredLogLevel } from '../utils/logger.js';

// eslint-disable-next-line no-control-regex -- ESC is exactly what is matched.
const ANSI_SGR_RE = /\u001b\[[0-9;]*m/g;

/** toolkit-lib sends `result` messages to stdout; the stack-id hint has no code, so match its text. */
export class CdklIoHost extends NonInteractiveIoHost {
  private readonly suppressNonWarnings = (() => {
    const level = resolveConfiguredLogLevel();
    return level === 'warn' || level === 'error';
  })();

  async notify(msg: IoMessage<unknown>): Promise<void> {
    if (isStackIdTemplateHint(msg)) {
      return;
    }

    const reclassified =
      msg.code === 'CDK_ASSEMBLY_E1002' ||
      msg.code === 'CDK_TOOLKIT_I1901' ||
      msg.code === 'CDK_TOOLKIT_I1902'
        ? { ...msg, level: 'info' as const }
        : msg;

    if (
      this.suppressNonWarnings &&
      reclassified.level !== 'warn' &&
      reclassified.level !== 'error'
    ) {
      return;
    }
    if (typeof reclassified.message !== 'string') return super.notify(reclassified);
    return super.notify({
      ...reclassified,
      message: renderToolkitMessageText(reclassified.message),
    });
  }
}

/** Strip SGR before escaping, so an ESC left next to `[` is still escaped. */
export function renderToolkitMessageText(text: string): string {
  return renderLogText(text.replace(ANSI_SGR_RE, ''));
}

function isStackIdTemplateHint(msg: IoMessage<unknown>): boolean {
  return (
    msg.code === undefined &&
    typeof msg.message === 'string' &&
    msg.message.startsWith('Supply a stack id ') &&
    msg.message.includes('to display its template')
  );
}
