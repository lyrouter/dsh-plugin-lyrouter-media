import { rm } from 'node:fs/promises'

// Only the generated distribution for this checkout.
await rm(new URL('../dist/', import.meta.url), { recursive: true, force: true })
