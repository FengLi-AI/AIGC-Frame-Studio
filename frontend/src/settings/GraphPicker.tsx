import { useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronUp, FileJson2, Plus, Upload } from 'lucide-react'
import { Labeled, Select } from '../ui/common'
import { open } from '../core/session'
import { errorMessage } from '../core/util'
import { newField, parseGraph, slotsFor, targets, type Graph, type WorkflowSpec } from './workflowSpec'

type Props = {
  data: WorkflowSpec
  graph: Graph
  setGraph: (g: Graph) => void
  patch: (p: Partial<WorkflowSpec>) => void
}
export function GraphPicker({ data, graph, setGraph, patch }: Props) {
  const file = useRef<HTMLInputElement>(null)
  const [paste, setPaste] = useState(false)
  const [raw, setRaw] = useState('')
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [show, setShow] = useState(!data.fields.length)
  const [cap, setCap] = useState(60)
  const direct = data.execution_mode === 'comfyui'
  const nodes = Object.entries(graph)
  const slots = useMemo(() => slotsFor(graph), [graph])
  const filtered = slots.filter((f) =>
    [f.nodeId, f.className, f.title, f.fieldName]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  )
  function load(text: string) {
    try {
      const next = parseGraph(text)
      function apply() {
        setError('')
        setPaste(false)
        setRaw('')
        setGraph(next)
        setQuery('')
        setShow(true)
        setCap(60)
        const saved = Object.entries(next).filter(([, n]) => n.class_type === 'SaveImage')
        patch({ output_node: direct && saved.length === 1 ? saved[0][0] : '' })
      }
      if (nodes.length && data.fields.length)
        open({
          kind: 'confirm',
          title: '换用新的节点文件？',
          message: '已配置参数会保留。请核对节点 ID 和输入名，避免把参数发到旧位置。',
          action: '更换节点文件',
          confirm: apply,
        })
      else apply()
    } catch (e) {
      setError(errorMessage(e))
    }
  }
  return (
    <div className="wf-loader">
      <div
        className="wf-drop"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          const f = e.dataTransfer.files[0]
          if (f) {
            if (f.size > 2_000_000) setError('文件不能超过 2 MB。')
            else
              void f
                .text()
                .then(load)
                .catch(() => setError('无法读取文件。'))
          }
        }}
      >
        <FileJson2 size={24} strokeWidth={1.6} />
        <div className="wf-title">
          <strong>
            {nodes.length ? nodes.length + ' 个节点 · ' + slots.length + ' 个可选输入' : '导入 ComfyUI 节点'}
          </strong>
          <small>
            {direct
              ? '请选择 API 格式 JSON，仅导入已信任的工作流。'
              : '可直接拖入 API 格式 JSON，也可以在下方手填节点。'}
          </small>
        </div>
        <button type="button" className="text-action" onClick={() => setPaste(!paste)}>
          {paste ? '收起粘贴' : '粘贴 JSON'}
        </button>
        <button type="button" className="btn small" onClick={() => file.current?.click()}>
          <Upload size={14} />
          {nodes.length ? '更换文件' : '导入文件'}
        </button>
        <input
          ref={file}
          type="file"
          accept=".json,application/json"
          aria-label="导入工作流文件"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (!f) return
            if (f.size > 2_000_000) {
              setError('文件不能超过 2 MB。')
              return
            }
            void f
              .text()
              .then(load)
              .catch(() => setError('无法读取文件。'))
          }}
        />
      </div>
      {paste && (
        <div className="wf-paste">
          <textarea
            rows={5}
            aria-label="工作流 JSON"
            placeholder="粘贴导出的 API JSON，例如含有 class_type 和 inputs 的节点列表"
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
          />
          <button type="button" className="btn small" disabled={!raw.trim()} onClick={() => load(raw)}>
            读取节点
          </button>
        </div>
      )}
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      {nodes.length > 0 && (
        <>
          <button className="text-action" type="button" aria-expanded={show} onClick={() => setShow(!show)}>
            {show ? '收起节点' : '选择节点输入'}
            {show ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>
          {show && (
            <div className="wf-browser">
              <input
                type="search"
                aria-label="查找节点"
                value={query}
                placeholder="按节点 ID、名称或输入名查找"
                onChange={(e) => {
                  setQuery(e.target.value)
                  setCap(60)
                }}
              />
              <div className="wf-node-list scroll" aria-label="可选输入">
                {filtered.slice(0, cap).map((s) => {
                  const active = data.fields.find((f) => targets(f, s))
                  return (
                    <button
                      type="button"
                      key={JSON.stringify([s.nodeId, s.fieldName])}
                      aria-label={'节点 ' + s.nodeId + ' ' + s.fieldName}
                      title={s.title + ' · ' + s.fieldName + '  ' + String(s.value).slice(0, 160)}
                      disabled={!active && data.fields.length >= 64}
                      aria-pressed={!!active}
                      onClick={() =>
                        patch({
                          fields: active
                            ? data.fields.filter((f) => f !== active)
                            : [...data.fields, newField(data.fields, s)],
                        })
                      }
                    >
                      <code>#{s.nodeId}</code>
                      <span className="wf-title">
                        <strong className="ellipsis">{s.title}</strong>
                        <small className="ellipsis">{s.className}</small>
                      </span>
                      <span className="wf-slot ellipsis">{s.fieldName}</span>
                      <small className="wf-node-value ellipsis">
                        {active?.label || String(s.value).slice(0, 80)}
                      </small>
                      {active ? <Check size={17} /> : <Plus size={17} />}
                    </button>
                  )
                })}
                {!filtered.length && <small>没有匹配的可调输入。节点间的连线不能直接改值。</small>}
                {filtered.length > cap && (
                  <button type="button" className="text-action" onClick={() => setCap(cap + 60)}>
                    继续显示
                  </button>
                )}
              </div>
              <small>选择要接入的输入。未选中的参数沿用源工作流，连线保持原样。</small>
            </div>
          )}
          {direct && (
            <Labeled title="收图节点">
              <Select
                label="收图节点"
                value={data.output_node}
                options={[
                  { value: '', label: '自动收取保存的图片' },
                  ...nodes.map(([id, node]) => ({
                    value: id,
                    label: '#' + id + ' · ' + (node._meta?.title || node.class_type),
                    note: node.class_type,
                  })),
                ]}
                onChange={(output_node) => patch({ output_node })}
              />
            </Labeled>
          )}
        </>
      )}
    </div>
  )
}
