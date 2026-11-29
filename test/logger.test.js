import { describe, it } from 'node:test';
import assert from 'node:assert';

let seq = 0;

async function loadLoggerWithLevel(level) {
  const prev = process.env.LOG_LEVEL;
  if (level === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = level;
  try {
    const mod = await import(`../src/logger.js?case=${++seq}`);
    return mod.createLogger;
  } finally {
    if (prev === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = prev;
  }
}

function captureConsole(fn) {
  const calls = { debug: [], info: [], warn: [], error: [] };
  const orig = {
    debug: console.debug,
    info:  console.info,
    warn:  console.warn,
    error: console.error,
  };
  for (const k of Object.keys(calls)) {
    console[k] = (...args) => calls[k].push(args.join(' '));
  }
  try {
    fn();
  } finally {
    for (const k of Object.keys(orig)) console[k] = orig[k];
  }
  return calls;
}

describe('createLogger', () => {
  it('formats messages with ISO timestamp, level, and module name', async () => {
    const createLogger = await loadLoggerWithLevel('debug');
    const log = createLogger('fetcher');
    const calls = captureConsole(() => {
      log.debug('d-msg');
      log.info('i-msg');
      log.warn('w-msg');
      log.error('e-msg');
    });

    assert.match(calls.debug[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[DEBUG\] \[fetcher\] d-msg$/);
    assert.match(calls.info[0],  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[INFO\] \[fetcher\] i-msg$/);
    assert.match(calls.warn[0],  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[WARN\] \[fetcher\] w-msg$/);
    assert.match(calls.error[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[ERROR\] \[fetcher\] e-msg$/);
  });

  it('defaults to info when LOG_LEVEL is unset or unknown', async () => {
    for (const level of [undefined, 'verbose']) {
      const createLogger = await loadLoggerWithLevel(level);
      const log = createLogger('mod');
      const calls = captureConsole(() => {
        log.debug('d');
        log.info('i');
        log.warn('w');
        log.error('e');
      });
      assert.strictEqual(calls.debug.length, 0);
      assert.strictEqual(calls.info.length, 1);
      assert.strictEqual(calls.warn.length, 1);
      assert.strictEqual(calls.error.length, 1);
    }
  });

  it('respects warn and error thresholds (case-insensitive)', async () => {
    const warnLogger = (await loadLoggerWithLevel('WARN'))('mod');
    const warnCalls = captureConsole(() => {
      warnLogger.debug('d');
      warnLogger.info('i');
      warnLogger.warn('w');
      warnLogger.error('e');
    });
    assert.strictEqual(warnCalls.debug.length, 0);
    assert.strictEqual(warnCalls.info.length, 0);
    assert.strictEqual(warnCalls.warn.length, 1);
    assert.strictEqual(warnCalls.error.length, 1);

    const errLogger = (await loadLoggerWithLevel('error'))('mod');
    const errCalls = captureConsole(() => {
      errLogger.debug('d');
      errLogger.info('i');
      errLogger.warn('w');
      errLogger.error('e');
    });
    assert.strictEqual(errCalls.debug.length, 0);
    assert.strictEqual(errCalls.info.length, 0);
    assert.strictEqual(errCalls.warn.length, 0);
    assert.strictEqual(errCalls.error.length, 1);
  });
});
