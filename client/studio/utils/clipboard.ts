export function clipboardImageFiles(data: DataTransfer | null): File[] {
  return Array.from(data?.items ?? []).flatMap((item, index) => {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) return []
    const file = item.getAsFile()
    if (!file) return []
    if (file.name) return [file]
    const extension = file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png'
    return [new File([file], `paste-${Date.now()}-${index}.${extension}`, { type: file.type })]
  })
}

async function pngBlob(url: string): Promise<Blob> {
  const response = await fetch(url)
  if (!response.ok) throw new Error('图片读取失败')
  const blob = await response.blob()
  if (blob.type === 'image/png') return blob
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法转换图片')
    context.drawImage(bitmap, 0, 0)
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG 转换失败')), 'image/png'))
  } finally {
    bitmap.close()
  }
}

export async function copyImageUrlToClipboard(url: string): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('当前浏览器无法复制图片')
  // Start the clipboard write during the click gesture, while fetching/converting asynchronously.
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob(url) })])
}
