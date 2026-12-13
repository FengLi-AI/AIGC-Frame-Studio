import {
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
  type RefObject,
  type ReactNode,
  type ButtonHTMLAttributes,
} from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, CircleAlert, FileImage, LoaderCircle, Search, X } from 'lucide-react'
import { api } from '../api'
import { dismiss, report, useSession } from '../core/session'
import { clamp, errorMessage } from '../core/util'

export function IconButton({
  label,
  children,
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button type="button" className={'icon-button ' + className} aria-label={label} title={label} {...props}>
      {children}
    </button>
  )
}
export function Notices({ inDialog = false }: { inDialog?: boolean }) {
  const queue = useSession((s) => s.notices)
  // A newly opened modal should not inherit the toasts behind it. A task
  // finishing in the background must not put a navigation target over the art.
  const [earlier] = useState(() => new Set(inDialog ? queue.map((t) => t.id) : []))
  const notices = inDialog ? queue.filter((t) => !earlier.has(t.id) && !t.action).slice(-1) : queue
  return (
    <div className="notices" aria-live="polite">
      {notices.map((t) => (
        <button
          key={t.id}
          className={'toast' + (t.error ? ' error' : '')}
          onClick={(e) => {
            e.stopPropagation()
            dismiss(t.id)
            t.action?.run()
          }}
        >
          {t.error ? <CircleAlert /> : <Check />}
          <span>{t.message}</span>
          {t.action ? <strong>{t.action.label} →</strong> : <X size={13} />}
        </button>
      ))}
    </div>
  )
}
export function Dialog({
  title,
  children,
  onClose,
  className = '',
  header = true,
  tools,
  busy = false,
}: {
  title: string
  children: ReactNode
  onClose: () => void
  className?: string
  header?: boolean
  tools?: ReactNode
  busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const backdrop = useRef(false)
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    el.querySelector<HTMLElement>('[data-initial-focus]')?.focus()
    return () => el.close()
  }, [])
  return createPortal(
    <dialog
      ref={ref}
      aria-label={title}
      className={'dialog ' + className}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onClose()
      }}
      onPointerDown={(e) => {
        // Portals still bubble through their React parent, including the canvas.
        e.stopPropagation()
        backdrop.current = e.target === e.currentTarget
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      onPaste={(e) => e.stopPropagation()}
      onDragOver={(e) => {
        e.stopPropagation()
        if (e.dataTransfer.types.includes('Files')) e.preventDefault()
      }}
      onDrop={(e) => {
        e.stopPropagation()
        if (e.dataTransfer.files.length) e.preventDefault()
      }}
      onClick={(e) => {
        if (!busy && backdrop.current && e.target === e.currentTarget) onClose()
        e.stopPropagation()
      }}
    >
      <div className="dialog-body">
        {header && (
          <header className="dialog-head">
            <h2>{title}</h2>
            {tools}
            <IconButton label="关闭" disabled={busy} onClick={onClose}>
              <X />
            </IconButton>
          </header>
        )}
        {children}
      </div>
      <Notices inDialog />
    </dialog>,
    document.body,
  )
}
export function useJob() {
  const lock = useRef(false)
  const [busy, setBusy] = useState(false)
  async function run<T>(job: () => Promise<T>, onError: (e: unknown) => void = report) {
    if (lock.current) return
    setBusy(true)
    lock.current = true
    try {
      return await job()
    } catch (e) {
      onError(e)
    } finally {
      setBusy(false)
      lock.current = false
    }
  }
  return { busy, run }
}
export function Pending({ label = '正在读取…' }: { label?: string }) {
  return (
    <div className="empty" role="status">
      <LoaderCircle className="spin" />
      {label}
    </div>
  )
}
export function Failure({ error, retry }: { error: unknown; retry?: () => unknown }) {
  return (
    <div className="failure" role="alert">
      <CircleAlert size={17} />
      <span>{errorMessage(error)}</span>
      {retry && (
        <button className="text-action" onClick={() => retry()}>
          重试
        </button>
      )}
    </div>
  )
}
export function Empty({
  icon,
  title,
  detail,
  children,
}: {
  icon?: ReactNode
  title: string
  detail?: string
  children?: ReactNode
}) {
  return (
    <div className="empty">
      {icon}
      <strong>{title}</strong>
      {detail && <p>{detail}</p>}
      {children}
    </div>
  )
}
export type Option<T extends string> = {
  value: T
  label: string
  icon?: ReactNode
  note?: string
  disabled?: boolean
}
export function Segments<T extends string>({
  options,
  value,
  onChange,
  label,
  className = '',
}: {
  options: Option<T>[]
  value: T
  onChange: (v: T) => void
  label: string
  className?: string
}) {
  return (
    <div role="group" aria-label={label} className={'segments ' + className}>
      {options.map((o) => (
        <button
          type="button"
          key={o.value}
          title={o.note}
          disabled={o.disabled}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  )
}
export function Labeled({
  title,
  children,
  extra,
  className = '',
}: {
  title: ReactNode
  children: ReactNode
  extra?: ReactNode
  className?: string
}) {
  return (
    <div className={'field ' + className}>
      <div className="field-head">
        <span>{title}</span>
        {extra}
      </div>
      {children}
    </div>
  )
}

function usePopupPosition(
  anchor: RefObject<HTMLButtonElement>,
  popup: RefObject<HTMLDivElement>,
  opened: boolean,
  onClose: () => void,
  align: 'left' | 'right',
) {
  const latest = useRef(onClose)
  latest.current = onClose
  useLayoutEffect(() => {
    const el = popup.current,
      trigger = anchor.current
    if (!el || !trigger || !opened) return
    function place() {
      const rect = trigger!.getBoundingClientRect(),
        box = el!.getBoundingClientRect()
      const w = window.innerWidth,
        h = window.innerHeight
      const top =
        rect.bottom + 6 + box.height > h - 8 && rect.top > h - rect.bottom
          ? rect.top - box.height - 6
          : rect.bottom + 6
      el!.style.top = clamp(top, 8, h - box.height - 8) + 'px'
      el!.style.left =
        clamp(align === 'left' ? rect.left : rect.right - box.width, 8, w - box.width - 8) + 'px'
      el!.style.minWidth = Math.min(rect.width, w - 16) + 'px'
    }
    const outside = (event: Event) => {
      if (!el.contains(event.target as Node) && !trigger.contains(event.target as Node)) latest.current()
    }
    const keyboard = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      const dialogs = document.querySelectorAll('dialog[open]')
      if (dialogs.length && !dialogs[dialogs.length - 1].contains(el)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        latest.current()
        trigger.focus({ preventScroll: true })
        return
      }
      if (event.key === 'Tab') {
        const controls = Array.from(
          el.querySelectorAll<HTMLElement>(
            'button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),a[href]',
          ),
        ).filter((x) => x.getClientRects().length)
        if (document.activeElement === trigger && !event.shiftKey && controls.length) {
          event.preventDefault()
          controls[0].focus()
        } else if (event.shiftKey && document.activeElement === controls[0]) {
          event.preventDefault()
          latest.current()
          trigger.focus({ preventScroll: true })
        } else if (
          (!event.shiftKey && document.activeElement === controls[controls.length - 1]) ||
          document.activeElement === trigger
        ) {
          trigger.focus({ preventScroll: true })
          latest.current()
        }
        return
      }
      if (
        event.target instanceof Element &&
        event.target.closest('input,textarea,select,[contenteditable=true]')
      )
        return
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const list = Array.from(el.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        if (!list.length) return
        event.preventDefault()
        event.stopPropagation()
        const index = list.indexOf(document.activeElement as HTMLButtonElement)
        list[
          index < 0
            ? event.key === 'ArrowDown'
              ? 0
              : list.length - 1
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length
        ]?.focus()
      }
    }
    const resize = new ResizeObserver(place)
    resize.observe(el)
    resize.observe(trigger)
    const visibility = new IntersectionObserver((entries) => {
      if (entries.some((e) => !e.isIntersecting)) latest.current()
    })
    visibility.observe(trigger)
    place()
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', keyboard, true)
    document.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', keyboard, true)
      document.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
      resize.disconnect()
      visibility.disconnect()
    }
  }, [opened, align, anchor, popup])
}
export function Popup({
  trigger,
  children,
  label,
  className = '',
  panelClass = '',
  align = 'left',
  disabled = false,
}: {
  trigger: ReactNode
  children: (hide: () => void) => ReactNode
  label: string
  className?: string
  panelClass?: string
  align?: 'left' | 'right'
  disabled?: boolean
}) {
  const anchor = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [opened, set] = useState(false)
  const hide = () => set(false)
  usePopupPosition(anchor, panel, opened, hide, align)
  return (
    <>
      <button
        type="button"
        ref={anchor}
        className={className}
        title={label}
        disabled={disabled}
        aria-label={label}
        aria-expanded={opened}
        onClick={() => set(!opened)}
      >
        {trigger}
      </button>
      {opened &&
        createPortal(
          <div ref={panel} className={'popup ' + panelClass} onPointerDown={(e) => e.stopPropagation()}>
            {children(hide)}
          </div>,
          anchor.current?.closest('dialog') ?? document.body,
        )}
    </>
  )
}
export function Select<T extends string>({
  options,
  value,
  onChange,
  label,
  className = '',
  placeholder = '请选择',
  disabled = false,
}: {
  options: Option<T>[]
  value: T
  onChange: (v: T) => void
  label: string
  className?: string
  placeholder?: string
  disabled?: boolean
}) {
  const selected = options.find((o) => o.value === value)
  return (
    <Popup
      label={label}
      disabled={disabled}
      className={'select ' + className}
      panelClass="options"
      trigger={
        <>
          {selected?.icon}
          <span className="ellipsis">{selected?.label || placeholder}</span>
          <ChevronDown size={15} />
        </>
      }
    >
      {(hide) =>
        options.map((o) => (
          <button
            type="button"
            className="menu-item"
            aria-pressed={o.value === value}
            key={o.value}
            disabled={o.disabled}
            onClick={() => {
              hide()
              onChange(o.value)
            }}
          >
            {o.icon}
            <span>
              {o.label}
              {o.note && <small>{o.note}</small>}
            </span>
            {o.value === value && <Check size={15} />}
          </button>
        ))
      }
    </Popup>
  )
}
export function SearchBox({
  value,
  set,
  placeholder = '搜索',
  autoFocus = false,
  suggestions,
}: {
  value: string
  set: (v: string) => void
  placeholder?: string
  autoFocus?: boolean
  suggestions?: { id: string; active?: string }
}) {
  return (
    <label className="search">
      <Search size={16} />
      <input
        autoFocus={autoFocus}
        data-initial-focus={autoFocus || undefined}
        {...(suggestions
          ? {
              role: 'combobox',
              'aria-expanded': true,
              'aria-controls': suggestions.id,
              'aria-activedescendant': suggestions.active,
              'aria-autocomplete': 'list' as const,
            }
          : {})}
        aria-label={placeholder}
        value={value}
        placeholder={placeholder}
        onChange={(e) => set(e.target.value)}
      />
      {value && (
        <IconButton label="清空搜索" onClick={() => set('')}>
          <X size={14} />
        </IconButton>
      )}
    </label>
  )
}
export function Picture({
  url,
  alt = '',
  className = '',
  restricted = false,
  lazy = false,
}: {
  url: string
  alt?: string
  className?: string
  restricted?: boolean
  lazy?: boolean
}) {
  const ref = useRef<HTMLImageElement>(null)
  const identity = useSession((s) => (restricted ? s.role + '/' + s.name : ''))
  const token = identity + '|' + url
  const [loaded, setLoaded] = useState<{ token: string; src: string }>()
  const [failed, setFailed] = useState<string>()
  const src = restricted ? (loaded?.token === token ? loaded.src : undefined) : url || undefined
  useEffect(() => {
    setFailed(undefined)
    if (!restricted || !url) return
    const ctrl = new AbortController()
    let temp = ''
    const fetchImage = () => {
      if (ctrl.signal.aborted) return
      api
        .file(url, ctrl.signal)
        .then((blob) => {
          if (!ctrl.signal.aborted) {
            temp = URL.createObjectURL(blob)
            setLoaded({ token, src: temp })
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setFailed(token)
        })
    }
    let observer: IntersectionObserver | undefined
    if (lazy && ref.current && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            observer?.disconnect()
            fetchImage()
          }
        },
        { rootMargin: '250px' },
      )
      observer.observe(ref.current)
    } else fetchImage()
    return () => {
      observer?.disconnect()
      ctrl.abort()
      if (temp) URL.revokeObjectURL(temp)
    }
  }, [url, restricted, token, lazy])
  if (failed === token)
    return (
      <span className="unavailable" title={alt + ' · 图片不可用'}>
        <FileImage size={22} />
        图片不可用
      </span>
    )
  return (
    <img
      ref={ref}
      className={className}
      src={src}
      onLoad={({ currentTarget: img }) => {
        const aspect = img.naturalWidth / img.naturalHeight
        img.dataset.shape =
          aspect < 0.88 ? 'portrait' : aspect < 1.18 ? 'compact' : aspect > 2.15 ? 'wide' : 'landscape'
      }}
      onError={() => {
        if (src) setFailed(token)
      }}
      alt={alt}
      draggable={false}
      loading={lazy ? 'lazy' : 'eager'}
      decoding="async"
    />
  )
}
