import { useEffect, useState } from 'react'
import { Check, Maximize2 } from 'lucide-react'
import { api, STREAM } from '../api'
import type { Task } from '../types'
import { mergeTask, refresh } from '../core/cache'
import { close, open, setSession, notify, report, snapshot, go } from '../core/session'
import { documentFor } from '../canvas/document'
import { titleForTask } from '../studio/workflows'
import { taskCaption } from '../studio/taskStatus'
import { Dialog, IconButton, useJob } from './common'

export default function ChooseResult({ task }: { task: Task }) {
  const [selected, select] = useState(-1)
  const [sizes, mark] = useState<Record<number, string>>({})
  const { busy, run } = useJob()
  const count = task.candidate_count ?? 0
  useEffect(() => {
    const controller = new AbortController()
    api
      .task(task.id, controller.signal)
      .then((t) => {
        if (!controller.signal.aborted && !t.candidate_count) {
          mergeTask(t)
          close()
          notify('选片已经完成，请查看任务记录。')
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [task.id])
  function save() {
    if (!sizes[selected]) return
    void run(
      async () => {
        const result = await api.choose(task, selected)
        mergeTask(result)
        refresh('projects', 'tasks', 'assets', 'providers')
        close()
        if (result.project_id === STREAM) {
          if (snapshot().page === 'history') setSession({ focusTask: task.id })
          notify('已保存 1 张成图', false, {
            label: '看结果',
            run: () => {
              go('history')
              setSession({ focusTask: task.id })
            },
          })
        } else {
          const doc = documentFor(result.project_id)
          if (snapshot().page === 'canvas' && snapshot().project === result.project_id) {
            if (!doc.get().nodes.some((n) => n.task_id === result.id))
              doc.insert(result.output_assets, undefined, undefined, titleForTask(result))
            await doc.flush()
            notify(doc.dirty ? '图片已收取，画布位置暂未保存。' : '已添加到当前画布', doc.dirty)
          } else
            notify('已保存到原项目素材', false, {
              label: '打开项目',
              run: () => go('canvas', { project: result.project_id }),
            })
        }
      },
      (e) => {
        report(e)
        refresh('tasks', 'assets')
      },
    )
  }
  return (
    <Dialog title="选择一张成图" busy={busy} onClose={() => close()} className="choice-dialog">
      <div className="dialog-content">
        <p>
          {taskCaption(task)} ·
          本机额外返回了成图。确认后仅保留所选图片，其他候选副本将清除，不会再次调用模型。
        </p>
        <div className="result-choices">
          {Array.from({ length: count }, (_, i) => (
            <div key={i} className="result-choice">
              <button
                type="button"
                onClick={() => select(i)}
                aria-pressed={selected === i}
                disabled={busy || !sizes[i]}
              >
                <img
                  src={api.candidate(task, i)}
                  alt={'候选图 ' + (i + 1)}
                  onLoad={({ currentTarget: image }) => {
                    const size = image.naturalWidth + ' × ' + image.naturalHeight
                    mark((s) => ({ ...s, [i]: size }))
                  }}
                  onError={() => mark((s) => ({ ...s, [i]: '' }))}
                />
                <span>
                  {selected === i && <Check size={16} />}候选 {i + 1}
                  <small>
                    {sizes[i] ?? '正在读取…'}
                    {sizes[i] === '' && '无法读取'}
                  </small>
                </span>
              </button>
              {sizes[i] && (
                <IconButton
                  label={'检查候选 ' + (i + 1) + ' 原图'}
                  disabled={busy}
                  onClick={() =>
                    open({
                      kind: 'preview',
                      url: api.candidate(task, i),
                      title: '候选 ' + (i + 1) + ' · ' + sizes[i],
                    })
                  }
                >
                  <Maximize2 size={15} />
                </IconButton>
              )}
            </div>
          ))}
        </div>
      </div>
      <footer className="dialog-foot">
        <button className="btn" disabled={busy} onClick={() => close()}>
          稍后再选
        </button>
        <button className="btn primary" disabled={busy || !sizes[selected]} onClick={save}>
          {busy ? '正在保存' : '保存所选成图'}
        </button>
      </footer>
    </Dialog>
  )
}
