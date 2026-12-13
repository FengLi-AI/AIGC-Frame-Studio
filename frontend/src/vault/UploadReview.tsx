import { useEffect, useState } from 'react'
import { FileImage, X } from 'lucide-react'
import { snapshot, useSession } from '../core/session'
import { Dialog, IconButton } from '../ui/common'

type Preview = {
  file: File
  index: number
  size?: string
  error?: string
}

function describe(file: File, index: number): Preview {
  const valid = file.type
    ? /^image\/(?:png|jpe?g|webp)$/i.test(file.type)
    : /\.(?:png|jpe?g|webp)$/i.test(file.name)
  return { file, index, error: !valid ? '仅支持 PNG、JPEG 和 WebP' : file.size ? undefined : '文件为空' }
}

function LocalImage({ item, resolve }: { item: Preview; resolve: (size?: string) => void }) {
  const [url, setURL] = useState('')
  useEffect(() => {
    if (item.error) return
    const src = URL.createObjectURL(item.file)
    setURL(src)
    return () => URL.revokeObjectURL(src)
  }, [item.file, item.error])
  if (item.error || !url) return <FileImage aria-hidden="true" />
  return (
    <img
      src={url}
      alt={item.file.name}
      onError={() => resolve()}
      onLoad={({ currentTarget: img }) => resolve(img.naturalWidth + ' × ' + img.naturalHeight)}
    />
  )
}

export function UploadReview({
  files,
  busy,
  progress,
  cancel,
  submit,
}: {
  files: File[]
  busy: boolean
  progress: string
  cancel: () => void
  submit: (files: File[]) => void
}) {
  const [actor] = useState(() => ({ role: snapshot().role, name: snapshot().name }))
  const actorChanged = useSession((s) => s.role !== actor.role || s.name !== actor.name)
  const [rows, setRows] = useState(() => files.map(describe))
  const ready = rows.filter((row) => row.size)
  const loading = rows.some((row) => !row.error && !row.size)
  const invalid = rows.filter((row) => row.error).length
  function resolve(index: number, size?: string) {
    setRows((old) =>
      old.map((row) =>
        row.index === index ? { ...row, size, error: size ? undefined : '图片无法预览，请检查文件' } : row,
      ),
    )
  }
  return (
    <Dialog title="确认参考图" className="upload-review" onClose={cancel} busy={busy}>
      <section className="dialog-content scroll">
        <p>
          将以 <b>{actor.name}</b> 的名义提交给设计总监。通过后，团队成员可查看和下载原图。
        </p>
        <div className={'upload-checks' + (rows.length === 1 ? ' single' : '')}>
          {rows.map((item) => (
            <article key={item.index}>
              <div className="upload-image">
                <LocalImage item={item} resolve={(size) => resolve(item.index, size)} />
              </div>
              <div className="fill">
                <strong>{item.file.name}</strong>
                <small className={item.error ? 'invalid' : ''}>
                  {item.error || item.size || '正在读取…'}
                  {!item.error &&
                    ' · ' +
                      (item.file.size < 1048576
                        ? Math.ceil(item.file.size / 1024) + ' KB'
                        : (item.file.size / 1048576).toFixed(1) + ' MB')}
                </small>
              </div>
              {rows.length > 1 && (
                <IconButton
                  label={'移除 ' + item.file.name}
                  disabled={busy}
                  onClick={() => setRows((old) => old.filter((r) => r.index !== item.index))}
                >
                  <X size={16} />
                </IconButton>
              )}
            </article>
          ))}
        </div>
        {invalid > 0 && <p role="alert">{invalid} 个文件无法读取，将跳过。</p>}
        {actorChanged && <p role="alert">署名已变化，请重新选择文件。</p>}
      </section>
      <footer className="dialog-foot">
        <button type="button" disabled={busy} className="btn" data-initial-focus onClick={cancel}>
          取消
        </button>
        <button
          type="button"
          className="btn dark"
          disabled={busy || loading || !ready.length || actorChanged}
          onClick={() => submit(ready.map(({ file }) => file))}
          aria-live="polite"
        >
          {busy
            ? progress || '正在提交…'
            : loading
              ? '读取中…'
              : ready.length
                ? '提交审批 · ' + ready.length + ' 张'
                : '提交审批'}
        </button>
      </footer>
    </Dialog>
  )
}
