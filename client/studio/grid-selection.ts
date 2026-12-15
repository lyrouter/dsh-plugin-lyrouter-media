// The order of writes to a card must match the user's selection order.
// Different cards can save independently.
type Write = { index: number; result: Promise<number | null> }

export class GridSelection {
  private pending = new Map<string, Write>()

  async select(
    id: string,
    index: number,
    confirmed: number,
    persist: () => Promise<void>,
    reportError: (error: unknown) => void,
  ): Promise<void> {
    const previous = this.pending.get(id)
    if ((previous?.index ?? confirmed) === index) return

    const result = (async () => {
      if (previous) await previous.result
      try {
        await persist()
        return index
      } catch (error) {
        reportError(error)
        return null
      }
    })()
    const entry = { index, result }
    this.pending.set(id, entry)
    try {
      await result
    } finally {
      if (this.pending.get(id) === entry) this.pending.delete(id)
    }
  }

  async resolve(id: string, confirmed: number): Promise<number | null> {
    let write = this.pending.get(id)
    if (!write) return confirmed
    for (;;) {
      const result = await write.result
      const next = this.pending.get(id)
      // Cleanup can remove this entry before a waiting consumer resumes.
      // A failed write still cancels that consumer, even if the map is empty.
      if (!next || next === write) return result
      write = next
    }
  }
}
