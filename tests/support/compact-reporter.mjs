/* node:test reporter that prints one summary line for a passing run and full
   detail only for failures. The slowest tests are named so that a test which
   starts to drag is noticed before it slows every run. */
import path from 'node:path';

function relative(file) {
  return file ? path.relative(process.cwd(), file.replace(/^file:\/\//, '')) : '';
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function describeFailure(data) {
  const error = data.details?.error;
  const cause = error?.cause ?? error;
  const where = data.file ? ` (${relative(data.file)}:${data.line})` : '';
  const stack = String(cause?.stack ?? cause?.message ?? cause ?? 'unknown failure')
    .split('\n')
    .filter(line => !/\((node:|.*node_modules)/.test(line) && !/^\s+at node:/.test(line))
    .join('\n');
  return `\n✖ ${data.name}${where}\n${stack.replace(/^/gm, '  ')}\n`;
}

export default async function* compactReporter(source) {
  const startedAt = performance.now();
  const timings = [];
  let passed = 0, failed = 0, skipped = 0;
  for await (const {type, data} of source) {
    if (type === 'test:stdout' || type === 'test:stderr') {
      yield data.message;
      continue;
    }
    if ((type !== 'test:pass' && type !== 'test:fail') || data.details?.type === 'suite') continue;
    if (data.skip || data.todo) {
      skipped++;
      continue;
    }
    timings.push([data.details?.duration_ms ?? 0, data.name]);
    if (type === 'test:pass') {
      passed++;
    } else {
      failed++;
      yield describeFailure(data);
    }
  }
  const slowest = timings.filter(([ms]) => ms >= 100).sort((a, b) => b[0] - a[0]).slice(0, 3)
    .map(([ms, name]) => `${seconds(ms)} ${name}`).join('; ');
  const counts = [failed && `${failed} failed`, `${passed} passed`, skipped && `${skipped} skipped`]
    .filter(Boolean).join(', ');
  const mark = failed || passed === 0 ? '✖' : '✔';
  yield `${failed ? '\n' : ''}${mark} ${counts} in ${seconds(performance.now() - startedAt)}` +
    `${slowest ? ` · slowest: ${slowest}` : ''}\n`;
}
