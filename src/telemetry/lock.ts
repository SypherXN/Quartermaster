// Process-wide async lock keyed by a caller-unique id: plugin instances share
// one storage domain, so a read-modify-write on the same key must not
// interleave between them. Per process only; a multi-process host would need a
// storage lease or CAS.
const LOCKS = Symbol.for("quartermaster.keyed-locks")
const shared = globalThis as { [LOCKS]?: Map<string, Promise<void>> }
const locks = shared[LOCKS] ??= new Map<string, Promise<void>>()

export function exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
  const task = (locks.get(id) ?? Promise.resolve()).then(operation)
  const settled: Promise<void> = task.then(() => {}, () => {}).then(() => {
    if (locks.get(id) === settled) locks.delete(id)
  })
  locks.set(id, settled)
  return task
}
