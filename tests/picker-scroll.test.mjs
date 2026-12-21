import assert from 'node:assert/strict'
import test from 'node:test'
import { revealMention, scrollAssetWheel } from '../client/studio/dock/picker-scroll.ts'

function mentionList(count) {
  // Four 46px entries, 3px gaps and 5px padding at each end.
  const list = {
    clientHeight: 203, clientTop: 0, scrollTop: 0,
    getBoundingClientRect: () => ({ top: 117 }),
    children: Array.from({length: count}, (_, index) => ({
      getBoundingClientRect() {
        const top = 117 + 5 + 49 * index - list.scrollTop
        return { top, bottom: top + 46, height: 46 }
      },
    })),
  }
  return list
}

test('mention selection stays in view after row four, on wrap and on filtering', () => {
  const list = mentionList(24)
  revealMention(list, 3)
  assert.equal(list.scrollTop, 0)
  revealMention(list, 4)
  assert.equal(list.scrollTop, 49)
  for (const index of [5, 6, 7, 23, 0, 23, 22, 19, 8, 1, 0]) {
    revealMention(list, index)
    const bounds = list.children[index].getBoundingClientRect()
    assert.ok(bounds.top >= 117 && bounds.bottom <= 117 + list.clientHeight)
  }
  revealMention(list, 21)
  list.children.length = 2
  revealMention(list, 0)
  assert.equal(list.scrollTop, 0)
  revealMention(list, -1)
  assert.equal(list.scrollTop, 0)
})

function wheel(strip, init) {
  let prevented = false
  let stopped = false
  scrollAssetWheel(strip, {
    deltaX: 0, deltaY: 0, deltaMode: 0, ...init,
    preventDefault() { prevented = true },
    stopPropagation() { stopped = true },
  })
  assert.equal(prevented, stopped)
  return prevented
}

test('asset strip maps vertical wheel pixels, lines and pages to horizontal movement', () => {
  const strip = { scrollLeft: 0, scrollWidth: 2392, clientWidth: 248 }
  assert.equal(wheel(strip, { deltaY: 110 }), true)
  assert.equal(strip.scrollLeft, 110)
  assert.equal(wheel(strip, { deltaY: -2, deltaMode: 1 }), true)
  assert.equal(strip.scrollLeft, 46)
  assert.equal(wheel(strip, { deltaY: 1, deltaMode: 2 }), true)
  assert.equal(strip.scrollLeft, 294)
})

test('asset strip leaves horizontal gestures, zoom and non-overflowing lists alone', () => {
  const strip = { scrollLeft: 45, scrollWidth: 2392, clientWidth: 670 }
  for (const init of [{ deltaX: 44 }, { ctrlKey: true }, { metaKey: true }, { defaultPrevented: true }]) {
    assert.equal(wheel(strip, { deltaY: 12, ...init }), false)
  }
  strip.scrollWidth = strip.clientWidth
  assert.equal(wheel(strip, { deltaY: 120 }), false)
  assert.equal(strip.scrollLeft, 45)
})
