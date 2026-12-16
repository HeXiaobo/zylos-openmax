// #475: end a service CLI only after everything it printed has reached the
// pipe. process.exit() right after console.log/console.error loses output when
// the writes complete asynchronously (macOS, a non-blocking pipe); waiting for
// an empty write on each stream lets the earlier writes finish first, then the
// exit is immediate, so a request still in flight (e.g. the other half of a
// Promise.all that already failed) cannot delay it or print after the result.
const flush = (stream) => new Promise((resolve) => stream.write('', resolve));

export async function exitAfterFlush(code) {
  await Promise.all([flush(process.stdout), flush(process.stderr)]);
  process.exit(code);
}
