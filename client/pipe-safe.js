// Guard child-process stdin against asynchronous EPIPE crashes when a WinDivert helper exits mid-write.
// Node emits EPIPE as an async 'error' event on the Socket object, which try/catch around .write() cannot catch.
export function attachStdinErrorGuard(child, onError) {
  if (!child || !child.stdin || typeof child.stdin.on !== 'function') return false;
  if (child.stdin.__pipeGuardAttached) return true;
  child.stdin.__pipeGuardAttached = true;
  child.stdin.on('error', (err) => {
    if (typeof onError === 'function') {
      try { onError(err); } catch { /* reporter errors never crash proxy */ }
    }
  });
  return true;
}

export function safeStdinWrite(child, data) {
  if (!child || !child.stdin || child.stdin.destroyed || child.stdin.writable === false) return false;
  attachStdinErrorGuard(child);
  try {
    child.stdin.write(data, (err) => {
      // Write-callback error is also delivered to 'error' listener on stream (already guarded).
      if (err) { /* pipe closing / helper exited: frame dropped safely */ }
    });
    return true;
  } catch {
    return false;
  }
}
