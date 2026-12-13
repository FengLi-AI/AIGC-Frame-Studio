import { useState, useRef } from 'react'
import { ImagePlus, Plus, Images, X, Brush, Replace, Maximize2 } from 'lucide-react'
import { ASSET_DRAG_TYPE } from '../core/brand'
import type { Asset, UiField } from '../types'
import { Dialog, IconButton, Labeled, Picture, useJob, Popup } from '../ui/common'
import { open, notify } from '../core/session'
import { imageFiles, dimensions } from '../core/util'
import { BASE, MASK, STYLE, REFS, raw, required } from './form'
import { uploadFiles } from './actions'
import type { Inputs } from '../api'

export function References({
  pid,
  compact = false,
  custom = false,
  assets,
  images,
  values,
  free,
  limit,
  change,
  job,
}: {
  job: ReturnType<typeof useJob>
  pid: string
  compact?: boolean
  custom?: boolean
  assets: Asset[]
  images: UiField[]
  values: Inputs
  free: boolean
  limit: number
  change: (patch: Inputs) => void
}) {
  const [choosing, setChoosing] = useState('')
  const [over, setOver] = useState('')
  const { run, busy } = job
  const input = useRef<HTMLInputElement>(null)
  const target = useRef(REFS)
  const referenceIds = Array.isArray(values[REFS]) ? (values[REFS] as string[]) : []
  const find = (id: unknown) => assets.find((a) => a.id === id)
  const attach = (key: string, ids: string[]) => {
    if (!ids.length) return
    if (key === REFS) {
      const refs = [...new Set([...referenceIds, ...ids])].filter((id) => id !== values[BASE])
      if (refs.length > limit) {
        notify('当前模型可用的参考图槽已满。', true)
        return
      }
      if (refs.length <= referenceIds.length) {
        notify('这张图片已经在使用中。')
        return
      }
      change({ [REFS]: refs })
    } else
      change({
        [key]: ids[0],
        ...(key === BASE
          ? { [MASK]: null, ...(free ? { [REFS]: referenceIds.filter((id) => id !== ids[0]) } : {}) }
          : {}),
      })
  }
  const add = (key: string, list: FileList | File[]) =>
    run(async () => {
      const files = imageFiles(list)
      const available = key === REFS ? limit - referenceIds.length : 1
      if (available <= 0) {
        notify('当前模型可用的参考图槽已满。', true)
        return
      }
      if (!files.length) {
        notify('请选择图片文件。', true)
        return
      }
      if (files.length > available) notify('将使用前 ' + available + ' 张图片。')
      const added = await uploadFiles(pid, files.slice(0, available))
      attach(
        key,
        added.map((a) => a.id),
      )
    })
  const choose = (key: string) => {
    target.current = key
    input.current?.click()
  }
  function dropProps(key: string) {
    return {
      onDragOver: (event: React.DragEvent) => {
        event.preventDefault()
        event.stopPropagation()
        setOver(key)
      },
      onDragLeave: () => setOver(''),
      onDrop: (event: React.DragEvent) => {
        event.preventDefault()
        event.stopPropagation()
        setOver('')
        const id = event.dataTransfer.getData(ASSET_DRAG_TYPE)
        if (busy) return
        if (id && find(id) && find(id)?.kind !== 'mask') attach(key, [id])
        else void add(key, event.dataTransfer.files)
      },
    }
  }
  const library = (key: string) => (
    <IconButton
      label="从当前素材选择"
      className="tiny"
      onClick={() => setChoosing(key)}
      disabled={
        busy || !assets.some((a) => a.kind !== 'mask') || (key === REFS && referenceIds.length >= limit)
      }
    >
      <Images size={15} />
    </IconButton>
  )
  function thumb(id: string, key: string) {
    const asset = find(id)
    return (
      <div className="ref-thumb" key={id} {...dropProps(key)}>
        {asset ? (
          <button
            type="button"
            onClick={() => open({ kind: 'preview', title: dimensions(asset), url: asset.url })}
            title="查看参考图"
          >
            <Picture url={asset.url} alt="参考图" />
            <Maximize2 size={15} />
          </button>
        ) : (
          <span>待同步</span>
        )}
        <IconButton
          label="移除图片"
          disabled={busy}
          className="remove"
          onClick={() =>
            change(
              key === REFS
                ? { [REFS]: referenceIds.filter((x) => x !== id) }
                : { [key]: null, ...(key === BASE ? { [MASK]: null } : {}) },
            )
          }
        >
          <X size={12} />
        </IconButton>
      </div>
    )
  }
  function uploadBox(key: string, label: string) {
    return (
      <button
        type="button"
        className={'drop-area ' + (over === key ? 'dragging' : '')}
        {...dropProps(key)}
        disabled={busy}
        onClick={() => choose(key)}
        aria-label={'添加' + label}
      >
        {key === REFS && referenceIds.length ? (
          <Plus size={19} />
        ) : (
          <>
            <ImagePlus size={19} />
            <span>{busy ? '上传中…' : key === REFS ? '点击或拖入图片' : '添加图片'}</span>
          </>
        )}
      </button>
    )
  }
  const base = find(values[BASE])
  // The concept workflow has only one optional reference. Keep its empty state
  // as light as the free editor. Required white-model slots always stay visible.
  const singleStyle =
    compact &&
    !free &&
    !custom &&
    images.length === 1 &&
    images[0].key === STYLE &&
    !required(images[0], values)
  const pickKey = singleStyle ? STYLE : REFS
  const full = singleStyle ? false : referenceIds.length >= limit
  const pair =
    compact &&
    images.length === 2 &&
    images.some((f) => f.key === BASE) &&
    images.some((f) => f.key === STYLE)
  return (
    <>
      <input
        hidden
        type="file"
        accept="image/*"
        multiple
        ref={input}
        onChange={(e) => {
          if (e.target.files?.length) void add(target.current, Array.from(e.target.files))
          e.target.value = ''
        }}
      />
      {(free || singleStyle) && compact && (
        <>
          <Popup
            label="添加参考图"
            className="add-reference"
            disabled={busy}
            trigger={<Plus size={21} />}
            panelClass="ref-menu"
          >
            {(hide) => (
              <>
                <div className="menu-label">
                  {singleStyle ? '构图参考 · 1 张' : '参考图 · ' + referenceIds.length + ' / ' + limit}
                </div>
                <button
                  type="button"
                  className="menu-item"
                  disabled={full}
                  onClick={() => {
                    hide()
                    choose(pickKey)
                  }}
                >
                  <ImagePlus />
                  从电脑上传
                </button>
                <button
                  type="button"
                  className="menu-item"
                  disabled={full || !assets.some((a) => a.kind !== 'mask')}
                  onClick={() => {
                    hide()
                    setChoosing(pickKey)
                  }}
                >
                  <Images />
                  从当前素材选择
                </button>
                <div className="menu-label">
                  {singleStyle ? '添加后按参考图构图，可调重绘幅度。' : '也可直接拖入或粘贴图片'}
                </div>
              </>
            )}
          </Popup>
          {singleStyle && !!values[STYLE] && (
            <div className="ref-list active-refs" {...dropProps(STYLE)}>
              {thumb(raw(values[STYLE]), STYLE)}
              <small>构图参考　{find(values[STYLE]) && dimensions(find(values[STYLE])!)}</small>
              <IconButton label="替换参考图" disabled={busy} onClick={() => choose(STYLE)}>
                <Replace size={16} />
              </IconButton>
            </div>
          )}
          {free && !!referenceIds.length && (
            <div className="ref-list active-refs" {...dropProps(REFS)}>
              {referenceIds.map((id) => thumb(id, REFS))}
              <small>
                参考图　{referenceIds.length} / {limit}
              </small>
              {referenceIds.length > limit && <small className="form-error">请移除多余的图片</small>}
            </div>
          )}
        </>
      )}
      {free && !compact && (
        <Labeled
          title={
            <>
              参考图{' '}
              <span className="counter">
                {referenceIds.length} / {limit}
              </span>
            </>
          }
          extra={library(REFS)}
          className="reference-field"
        >
          <div className="ref-list" {...dropProps(REFS)}>
            {referenceIds.map((id) => thumb(id, REFS))}
            {referenceIds.length < limit && uploadBox(REFS, '参考图')}
            {!limit && <small>当前渠道没有可用的参考图槽</small>}
            {referenceIds.length > limit && <small>请移除多余参考图或更换模型</small>}
          </div>
        </Labeled>
      )}
      {!singleStyle && images.length > 0 && (
        <div className={'slots' + (pair ? ' paired' : '')}>
          {images.map((f) =>
            f.type === 'mask' ? (
              <Labeled title={custom ? f.label : '涂抹遮罩'} key={f.key}>
                <button
                  type="button"
                  className="drop-area"
                  disabled={!base || busy}
                  onClick={() =>
                    base &&
                    open({
                      kind: 'mask',
                      asset: base,
                      mask: find(values[f.key]),
                      onSave: (a) => change({ [f.key]: a.id }),
                    })
                  }
                >
                  {values[f.key] ? (
                    <>
                      <Picture url={find(values[f.key])?.url || ''} alt="遮罩" />
                      修改遮罩
                    </>
                  ) : (
                    <>
                      <Brush />
                      绘制遮罩
                    </>
                  )}
                </button>
              </Labeled>
            ) : (
              <Labeled
                title={
                  <>
                    {f.label}
                    {pair && !custom && (
                      <small className="slot-hint">
                        {f.key === BASE ? '保留构图与结构' : '参考材质与光线'}
                      </small>
                    )}
                    {!required(f, values) && <small> 可选</small>}
                  </>
                }
                key={f.key}
                className={required(f, values) && !values[f.key] ? 'missing-picture' : ''}
                extra={library(f.key)}
              >
                {values[f.key] ? (
                  <div className="ref-list">
                    {thumb(raw(values[f.key]), f.key)}
                    {pair && find(values[f.key]) && (
                      <small className="slot-spec ellipsis">{dimensions(find(values[f.key])!)}</small>
                    )}
                    <IconButton label={'替换' + f.label} disabled={busy} onClick={() => choose(f.key)}>
                      <Replace size={16} />
                    </IconButton>
                  </div>
                ) : (
                  uploadBox(f.key, f.label)
                )}
              </Labeled>
            ),
          )}
        </div>
      )}
      {choosing && (
        <Dialog title="选择已有素材" onClose={() => setChoosing('')} className="chooser-dialog">
          <div className="picker-grid">
            {assets
              .filter((a) => a.kind !== 'mask')
              .map((a) => (
                <button
                  type="button"
                  key={a.id}
                  title={dimensions(a)}
                  onClick={() => {
                    attach(choosing, [a.id])
                    setChoosing('')
                  }}
                >
                  <Picture url={a.url} lazy alt={dimensions(a)} />
                  <small>{dimensions(a)}</small>
                </button>
              ))}
          </div>
        </Dialog>
      )}
    </>
  )
}
