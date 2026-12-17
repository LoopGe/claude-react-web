/** Serialize async work per key. The stored tail never rejects, so one failed
 *  operation cannot wedge later work for the same key. */
export function runKeyed<T>(
  queues: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const next = prev.then(fn)
  const tail = next.then(() => undefined, () => undefined)
  queues.set(key, tail)
  void tail.finally(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return next
}