// In-process serialization for one host's App Plugin operations. The file
// lease (`<hostRoot>/package-ops.lock`) serializes other processes; this queue
// serializes callers in one process (file leases are reference-counted there).

export class OperationQueue {
  private tail: Promise<void> = Promise.resolve()

  run<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(operation, operation)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}