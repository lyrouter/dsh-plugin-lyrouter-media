import assert from 'node:assert/strict'
import test from 'node:test'
import { GridSelection } from '../client/studio/grid-selection.ts'

test('failed selection cancels all waiting consumers, even after cleanup', async () => {
  const queue = new GridSelection()
  const pending = Promise.withResolvers()
  const errors = []
  const saving = queue.select('a', 1, 0, () => pending.promise, err => errors.push(err.message))
  const consumers = Array.from({ length: 5 }, () => queue.resolve('a', 0))
  pending.reject(new Error('save failed'))
  await saving
  assert.deepEqual(await Promise.all(consumers), [null, null, null, null, null])
  assert.deepEqual(errors, ['save failed'])
  await queue.select('a', 1, 0, async () => {}, assert.fail)
  assert.equal(await queue.resolve('a', 1), 1)
})

test('writes to one card are ordered, other cards remain independent', async () => {
  const queue = new GridSelection()
  const first = Promise.withResolvers()
  const order = []
  const save = queue.select('a', 1, 0, async () => {
    await first.promise
    order.push(1)
  }, assert.fail)
  const waiting = queue.resolve('a', 0)
  const last = queue.select('a', 2, 0, async () => order.push(2), assert.fail)
  await queue.select('b', 1, 0, async () => order.push('b'), assert.fail)
  assert.deepEqual(order, ['b'])
  first.resolve()
  assert.equal(await waiting, 2)
  await Promise.all([save, last])
  assert.deepEqual(order, ['b', 1, 2])
})

test('repeat selection is idempotent and changing back while saving works', async () => {
  const queue = new GridSelection()
  const first = Promise.withResolvers()
  const writes = []
  const choose = i => queue.select('a', i, 0, async () => {
    writes.push(i)
    await first.promise
  }, assert.fail)
  await choose(0)
  const a = choose(1)
  await choose(1)
  const b = choose(0)
  const selection = queue.resolve('a', 0)
  first.resolve()
  await Promise.all([a, b])
  assert.equal(await selection, 0)
  assert.deepEqual(writes, [1, 0])
})

test('latest failure cannot fall back to an earlier successful selection', async () => {
  const queue = new GridSelection()
  const first = Promise.withResolvers()
  const a = queue.select('a', 1, 0, () => first.promise, assert.fail)
  const waiting = queue.resolve('a', 0)
  const b = queue.select('a', 2, 0, async () => { throw new Error('failed') }, () => {})
  first.resolve()
  await Promise.all([a, b])
  assert.equal(await waiting, null)
})
