import assert from 'node:assert/strict'
import test from 'node:test'
import { audioMentionWarning } from '../dist/audio-references.js'

test('AUD-15 原词未写音频标记时，允许润色补充有效编号，也允许不补', () => {
  assert.equal(audioMentionWarning('鼓手演奏', '鼓手在霓虹舞台演奏', 0), undefined)
  assert.equal(audioMentionWarning('鼓手演奏', '鼓手按 @音频1 的节奏演奏', 1), undefined)
  assert.equal(audioMentionWarning('@图1 与 @视频2', '先按 @音频10 再按 @音频1 剪辑', 10), undefined)
})

test('AUD-15 同段重复提及可增减，按首次出现顺序保留音频编号', () => {
  assert.equal(audioMentionWarning('前半段按 @音频1 铺垫，结尾按 @音频1 收束', '用 @音频1 贯穿全片', 1), undefined)
  assert.equal(audioMentionWarning('@音频2 @音频1', '@音频2 @音频2 @音频1 @音频2', 2), undefined)
  assert.equal(audioMentionWarning('@音频10 @图1 @音频1 @音频10', '@音频10 @音频1', 10), undefined)
})

test('AUD-15 原词指定音频后，润色不能乱序、漏掉或另加其他段', () => {
  assert.match(audioMentionWarning('@音频1 @音频2 @音频3', '@音频2 @音频1 @音频3', 3), /顺序，已保留原提示词/)
  assert.match(audioMentionWarning('@音频1 @音频10', '@音频1 @音频1', 10), /遗漏.*已保留原提示词/)
  assert.match(audioMentionWarning('@音频1', '只提到音频1', 1), /遗漏.*已保留原提示词/)
  assert.match(audioMentionWarning('@音频2', '@音频2 @音频1', 2), /新增.*已保留原提示词/)
})

test('AUD-15 无原标记、相同标记和多位数标记均须检查结果是否越界', () => {
  for (const [original, enhanced, count] of [
    ['', '@音频1', 0],
    ['节拍', '@音频0', 1],
    ['节拍', '@音频10', 1],
    ['@音频2', '@音频2', 1],
    ['@音频1', '@音频1 @音频11', 10],
  ]) {
    assert.match(audioMentionWarning(original, enhanced, count), /无效的音频编号，已保留原提示词/)
  }
})
