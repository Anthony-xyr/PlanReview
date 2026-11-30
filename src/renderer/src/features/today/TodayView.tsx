import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Category, PlanBlock, Settings, StartTimerInput, Task, TimeEntry } from '@shared/types'
import type { Mutate } from '../../shared/ui'
import { formatMinutes } from '@shared/format'
import { isCourseBlock } from '@shared/plan'
import {
  addMinutes,
  clamp,
  clockToOffset,
  dayOf,
  dayRange,
  hhmm,
  hhmmss,
  layoutLanes,
  minutesFrom,
  overlapMin,
  shiftDay,
  snap
} from '@shared/time'
import { BlockDialog, type BlockDraft } from './BlockDialog'
import { ResurfacePanel } from './Resurface'
import { advanceItemDrag, copyModifier, DAY_MIN, isPlanCopyTarget, itemDrop, PX_PER_MIN, timelineMinuteAt, type Drag, type DragPoint } from './timelineDrag'
import './TodayView.css'

interface Props {
  settings: Settings
  categories: Category[]
  version: number
  mutate: Mutate
  running: TimeEntry | null
  onStartTimer: (input: StartTimerInput) => void
  onOpenInbox: () => void
  onOpenReview: (day: string) => void
  onOpenPlanner: (day: string) => void
  notify: (text: string, error?: boolean) => void
}

type Kind = 'plan' | 'entry'

export function TodayView({ settings, categories, version, mutate, running, onStartTimer, onOpenInbox, onOpenReview, onOpenPlanner, notify }: Props) {
  const [day, setDay] = useState(() => dayOf(new Date(), settings.dayStartHour))
  const [blocks, setBlocks] = useState<PlanBlock[]>([])
  const [entries, setEntries] = useState<TimeEntry[]>([])
  const [tasks, setTasks] = useState<Task[]>([])
  const [drag, setDrag] = useState<Drag | null>(null)
  const [draft, setDraft] = useState<BlockDraft | null>(null)
  const [surfaced, setSurfaced] = useState<Set<string>>(new Set())
  const [aiReady, setAiReady] = useState(false)

  useEffect(() => {
    window.api.ai.getConfig().then((c) => setAiReady(c.enabled && !!c.baseUrl && !!c.model))
  }, [version])
  const [now, setNow] = useState(() => new Date())
  const gridRef = useRef<HTMLDivElement>(null)
  const planRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrolled = useRef(false)

  const { start: dayStart, end: dayEnd } = useMemo(() => dayRange(day, settings.dayStartHour), [day, settings.dayStartHour])
  const isToday = day === dayOf(now, settings.dayStartHour)
  const catById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories])

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    const from = dayStart.toISOString()
    const to = dayEnd.toISOString()
    Promise.all([
      window.api.plan.list(from, to),
      window.api.entries.list(from, to),
      window.api.tasks.list({ status: ['inbox', 'active'] })
    ]).then(([b, e, t]) => {
      setBlocks(b)
      setEntries(e)
      setTasks(t)
    })
  }, [dayStart, dayEnd, version, running?.id])

  // 首次打开滚到当前时间附近
  useEffect(() => {
    if (scrolled.current || !gridRef.current) return
    scrolled.current = true
    const target = isToday ? minutesFrom(dayStart, now) - 90 : 180
    gridRef.current.parentElement!.scrollTop = Math.max(0, target * PX_PER_MIN)
  })

  // ---------- 统计 ----------

  const nowMin = clamp(minutesFrom(dayStart, now), 0, DAY_MIN)
  const sleepMin = clockToOffset(settings.sleepStart, settings.dayStartHour)
  const sleepEndMin = clockToOffset(settings.sleepEnd, settings.dayStartHour)
  const span = (s: string, e: string | null) => [minutesFrom(dayStart, s), e ? minutesFrom(dayStart, e) : nowMin] as const

  const planned = blocks.reduce((sum, b) => sum + overlapMin(...span(b.startAt, b.endAt), 0, DAY_MIN), 0)
  const actual = entries.reduce((sum, e) => sum + overlapMin(...span(e.startAt, e.endAt), 0, DAY_MIN), 0)
  // 现在到睡眠窗口之间，还没被计划占用的时间
  const freeUntilSleep = isToday
    ? Math.max(0, sleepMin - nowMin) - blocks.reduce((s, b) => s + overlapMin(...span(b.startAt, b.endAt), nowMin, sleepMin), 0)
    : null

  // 计划 vs 实际（按任务）
  const plannedByTask = new Map<string, number>()
  for (const b of blocks) if (b.taskId) plannedByTask.set(b.taskId, (plannedByTask.get(b.taskId) ?? 0) + overlapMin(...span(b.startAt, b.endAt), 0, DAY_MIN))
  const scheduledIds = new Set(blocks.map((b) => b.taskId).filter(Boolean))
  // 只列正式待办，收件箱的先整理再排；找回区已经列出来的不在「待安排」里重复
  const unscheduled = tasks.filter((t) => t.status === 'active' && !scheduledIds.has(t.id) && !surfaced.has(t.id))

  // ---------- 拖拽 ----------

  const minuteAt = (clientY: number) => timelineMinuteAt(clientY, gridRef.current!.getBoundingClientRect().top)

  // 拖拽状态同时存在 ref 里：pointerup 可能在界面重绘之前到达，必须读到最新值
  const dragRef = useRef<Drag | null>(null)
  const pointerOwner = useRef<Element | null>(null)
  const lastPointer = useRef<(DragPoint & { startX: number }) | null>(null)
  const dragging = drag !== null
  const isMac = navigator.platform.startsWith('Mac')

  const updateDrag = (d: Drag | null) => {
    const pointerId = dragRef.current?.pointerId
    dragRef.current = d
    setDrag(d)
    if (!d) {
      lastPointer.current = null
      const owner = pointerOwner.current
      pointerOwner.current = null
      if (pointerId !== undefined && owner?.hasPointerCapture(pointerId)) owner.releasePointerCapture(pointerId)
    }
  }

  useLayoutEffect(() => {
    if (!dragging) return
    const onKey = (e: KeyboardEvent) => {
      const d = dragRef.current
      if (!d) return
      if (e.key === 'Escape' && e.type === 'keydown') {
        e.preventDefault()
        updateDrag(null)
      } else if (d.op === 'move' && d.kind === 'plan') {
        const copyHeld = copyModifier(e, isMac)
        if (copyHeld !== d.copyHeld) updateDrag({ ...d, copyHeld })
      }
    }
    const onBlur = () => updateDrag(null)
    const onMove = (event: PointerEvent) => movePointer(event)
    const onUp = (event: PointerEvent) => finishPointer(event)
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKey)
    window.addEventListener('blur', onBlur)
    // 刻度与实际列不是起始列的子节点。即使系统未及时转发 pointer capture，窗口也能收到落点。
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', cancelPointer)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKey)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', cancelPointer)
    }
  }, [dragging, isMac])

  const dragAtPoint = (d: Drag, point: DragPoint & { startX: number }, copyHeld: boolean): Drag => {
    const m = minuteAt(point.y)
    if (d.op === 'create') return { ...d, cur: m }
    const plan = d.kind === 'plan' ? planRef.current?.getBoundingClientRect() : null
    const scroll = scrollRef.current
    const bounds = scroll?.getBoundingClientRect()
    const onPlan = !!(plan && scroll && bounds && isPlanCopyTarget(point, plan, {
      left: bounds.left, top: bounds.top, right: bounds.left + scroll.clientWidth, bottom: bounds.top + scroll.clientHeight
    }))
    return advanceItemDrag(d, m, copyHeld, onPlan, point.x - point.startX)
  }

  const pointerDrag = (e: PointerEvent): Drag | null => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId || !lastPointer.current) return null
    const point = { x: e.clientX, y: e.clientY, startX: lastPointer.current.startX }
    lastPointer.current = point
    return dragAtPoint(d, point, copyModifier(e, isMac))
  }

  const onTimelineScroll = () => {
    const d = dragRef.current
    const point = lastPointer.current
    // 滚轮不会产生 pointermove，仍用上次光标位置和当前滚动后的网格重算。
    if (d && point) updateDrag(dragAtPoint(d, point, d.op !== 'create' && d.copyHeld))
  }

  const movePointer = useEffectEvent((e: PointerEvent) => {
    const d = pointerDrag(e)
    if (d) updateDrag(d)
  })

  const finishPointer = useEffectEvent((e: PointerEvent) => {
    const d = pointerDrag(e)
    if (!d) return
    updateDrag(null)
    commitDrag(d)
  })

  const cancelPointer = (e: { pointerId: number }) => {
    if (dragRef.current?.pointerId === e.pointerId) updateDrag(null)
  }

  const commitDrag = (d: Drag) => {
    if (d.op === 'create') {
      let [a, b] = [d.anchor, d.cur].sort((x, y) => x - y)
      if (b - a < 10) {
        // 单击：默认一小时
        a = snap(a, 30)
        b = a + 60
      } else {
        a = snap(a)
        b = snap(b)
      }
      b = clamp(b, a + 15, DAY_MIN)
      if (d.kind === 'entry') {
        b = Math.min(b, Math.floor(nowMin))
        if (b - a < 1) return
      }
      setDraft({ kind: d.kind, startAt: addMinutes(dayStart, a).toISOString(), endAt: addMinutes(dayStart, b).toISOString() })
      return
    }
    if (!d.moved) {
      if (d.op === 'move' && d.kind === 'plan' && d.copyHeld) return
      // 没拖动就是点击：打开编辑
      const item = d.kind === 'plan' ? blocks.find((b) => b.id === d.id) : entries.find((e) => e.id === d.id)
      if (item) setDraft({ kind: d.kind, id: item.id, taskId: item.taskId, title: item.title, categoryId: item.categoryId, startAt: item.startAt, endAt: item.endAt ?? null })
      return
    }
    const drop = itemDrop(d)
    if (!drop.valid) return
    const patch = { startAt: addMinutes(dayStart, drop.span.start).toISOString(), endAt: addMinutes(dayStart, drop.span.end).toISOString() }
    if (drop.op === 'copy') {
      mutate(() => window.api.plan.copy(d.id, patch.startAt))
      return
    }
    mutate<unknown>(() => (d.kind === 'plan' ? window.api.plan.update(d.id, patch) : window.api.entries.update(d.id, patch)))
  }

  const beginCreate = (kind: Kind) => (e: React.PointerEvent) => {
    if (e.button !== 0 || dragRef.current || e.target !== e.currentTarget) return
    const m = minuteAt(e.clientY)
    if (kind === 'entry' && m > nowMin) return
    e.currentTarget.setPointerCapture(e.pointerId)
    pointerOwner.current = e.currentTarget
    lastPointer.current = { x: e.clientX, y: e.clientY, startX: e.clientX }
    updateDrag({ op: 'create', kind, pointerId: e.pointerId, anchor: m, cur: m })
  }

  const beginItem = (kind: Kind, id: string, s: number, en: number, fullStart: number, fullEnd: number, op: 'move' | 'resize') => (e: React.PointerEvent) => {
    if (e.button !== 0 || dragRef.current) return
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    pointerOwner.current = e.currentTarget
    lastPointer.current = { x: e.clientX, y: e.clientY, startX: e.clientX }
    const grab = minuteAt(e.clientY)
    updateDrag({
      op, kind, id, pointerId: e.pointerId, origin: { start: s, end: en }, copyOrigin: { start: fullStart, end: fullEnd },
      grab, pointer: grab, moved: false, copyHeld: copyModifier(e, isMac), onPlan: kind === 'plan'
    })
  }

  // ---------- 放置任务（从左侧列表拖进计划列） ----------

  const onDropTask = (e: React.DragEvent) => {
    e.preventDefault()
    const taskId = e.dataTransfer.getData('text/task-id')
    const task = tasks.find((t) => t.id === taskId)
    if (!task) return
    const a = snap(minuteAt(e.clientY))
    const len = clamp(task.estimateMin ? task.estimateMin - task.spentMin : 60, 30, 120)
    mutate(() =>
      window.api.plan.create({ taskId, startAt: addMinutes(dayStart, a).toISOString(), endAt: addMinutes(dayStart, Math.min(a + len, DAY_MIN)).toISOString() })
    )
  }

  // ---------- 渲染 ----------

  const hours = Array.from({ length: 24 }, (_, i) => (settings.dayStartHour + i) % 24)
  const copyDrag = drag?.op === 'move' && drag.kind === 'plan' && drag.moved && drag.copyHeld ? drag : null
  const invalidCopy = copyDrag && !itemDrop(copyDrag).valid
    ? !copyDrag.onPlan ? '移回计划列即可复制' : '请选择另一个可用时段'
    : null

  const renderColumn = (kind: Kind) => {
    const items =
      kind === 'plan'
        ? blocks.map((b) => ({ id: b.id, title: b.title, cat: b.categoryId, s: minutesFrom(dayStart, b.startAt), e: minutesFrom(dayStart, b.endAt), done: b.taskStatus === 'done', live: false, taskId: b.taskId, course: isCourseBlock(b), loc: b.location }))
        : entries.map((en) => ({ id: en.id, title: en.title, cat: en.categoryId, s: minutesFrom(dayStart, en.startAt), e: en.endAt ? minutesFrom(dayStart, en.endAt) : nowMin, done: false, live: !en.endAt, taskId: en.taskId, course: false, loc: '' }))

    const itemDrag = drag && drag.op !== 'create' && drag.kind === kind && drag.moved ? drag : null
    const drop = itemDrag ? itemDrop(itemDrag) : null
    const source = itemDrag ? items.find((it) => it.id === itemDrag.id) : undefined
    const copy = drop?.op === 'copy'
    // 副本和原块一起参与重叠分道；移动只替换原块的预览位置。
    const shown = items.map((it) => source === it && drop && !copy ? { ...it, s: drop.span.start, e: drop.span.end } : it)
    const preview = source && drop && copy ? { ...source, s: drop.span.start, e: drop.span.end } : null
    const validPreview = !!(preview && drop?.valid)
    if (validPreview && preview) shown.push(preview)
    const lanes = layoutLanes(shown.map((it) => ({ start: it.s, end: it.e })))
    if (preview && !validPreview) shown.push(preview)
    const ghost =
      drag?.op === 'create' && drag.kind === kind
        ? [Math.min(drag.anchor, drag.cur), Math.max(drag.anchor, drag.cur)]
        : null

    return (
      <div
        ref={kind === 'plan' ? planRef : undefined}
        className={`col col-${kind}${copy ? ' is-copy-drag' : ''}${copy && !validPreview ? ' is-invalid-copy' : ''}`}
        onPointerDown={beginCreate(kind)}
        onLostPointerCapture={cancelPointer}
        onDragOver={kind === 'plan' ? (e) => e.preventDefault() : undefined}
        onDrop={kind === 'plan' ? onDropTask : undefined}
        aria-label={kind === 'plan' ? '计划列' : '实际列'}
      >
        {kind === 'entry' && isToday && (
          <div className="future-mask" style={{ top: nowMin * PX_PER_MIN }} title="还没到的时间不能补录" />
        )}
        {shown.map((it, i) => {
          const s = clamp(it.s, 0, DAY_MIN)
          const e = clamp(it.e, 0, DAY_MIN)
          const c = it.cat ? catById.get(it.cat) : undefined
          const { lane, lanes: n } = lanes[i] ?? { lane: 0, lanes: 1 }
          const short = (e - s) * PX_PER_MIN < 34
          const isCopy = it === preview
          const clock = kind === 'entry' && !it.live && it.e - it.s < 1 ? hhmmss : hhmm
          const time = `${clock(addMinutes(dayStart, s))}–${it.live ? '进行中' : clock(addMinutes(dayStart, e))}`
          return (
            <div
              key={isCopy ? `copy:${it.id}` : it.id}
              className={`block block-${kind} ${it.done ? 'is-done' : ''} ${it.live ? 'is-live' : ''} ${short ? 'is-short' : ''} ${it.course ? 'is-course' : ''}${isCopy ? ` block-copy-preview${validPreview ? '' : ' is-invalid'}${lane === n - 1 && n > 1 ? ' align-end' : ''}` : ''}`}
              style={{
                top: s * PX_PER_MIN,
                height: Math.max(12, (e - s) * PX_PER_MIN),
                left: `calc(${(lane / n) * 100}% + 2px)`,
                width: `calc(${100 / n}% - 4px)`,
                ['--c' as string]: c?.color ?? 'var(--faint)'
              }}
              onPointerDown={it.live || isCopy ? undefined : beginItem(kind, it.id, s, e, it.s, it.e, 'move')}
              aria-hidden={isCopy || undefined}
              title={`${it.title}  ${time}`}
            >
              {isCopy ? <div className="block-copy-card">
                <span className="block-copy-label">{validPreview ? '＋复制' : '无法复制'}</span>
                <span className="block-copy-time">{time}</span>
                <span className="block-copy-title">{it.title}</span>
              </div> : <>
                <div className="block-title">{it.done && '✓ '}{it.title}</div>
                {!short && <div className="block-time">
                  {time} · {formatMinutes(Math.round(e - s))}
                  {it.loc && <span className="block-loc"> · {it.loc}</span>}
                </div>}
              </>}
              {kind === 'plan' && !short && !it.course && !isCopy && (
                <button
                  className="block-start"
                  aria-label={`开始计时「${it.title}」`}
                  onPointerDown={(ev) => ev.stopPropagation()}
                  onClick={() => onStartTimer({ taskId: it.taskId, title: it.title, categoryId: it.cat, planBlockId: it.id })}
                >
                  ▶
                </button>
              )}
              {!it.live && !isCopy && <div className="resize" onPointerDown={beginItem(kind, it.id, s, e, it.s, it.e, 'resize')} aria-hidden />}
            </div>
          )
        })}
        {ghost && (
          <div className="block ghost" style={{ top: ghost[0] * PX_PER_MIN, height: Math.max(8, (ghost[1] - ghost[0]) * PX_PER_MIN) }}>
            {hhmm(addMinutes(dayStart, snap(ghost[0])))}–{hhmm(addMinutes(dayStart, snap(ghost[1])))}
          </div>
        )}
      </div>
    )
  }

  const weekday = '日一二三四五六'[new Date(`${day}T12:00`).getDay()]

  return (
    <div className="today">
      <header className="page-head">
        <div className="day-nav">
          <button className="secondary icon" aria-label="前一天" onClick={() => setDay(shiftDay(day, -1))}>
            ‹
          </button>
          <h1>
            {isToday ? '今天' : day.slice(5).replace('-', '月') + '日'}
            <span className="sub">
              {day} 周{weekday}
            </span>
          </h1>
          <button className="secondary icon" aria-label="后一天" onClick={() => setDay(shiftDay(day, 1))}>
            ›
          </button>
          {!isToday && (
            <button className="secondary" onClick={() => setDay(dayOf(new Date(), settings.dayStartHour))}>
              回到今天
            </button>
          )}
          {aiReady && day >= dayOf(now, settings.dayStartHour) && (
            <button onClick={() => onOpenPlanner(day)} title="AI 往剩下的空档里放待办，勾选后才写入">
              请 AI 排一下
            </button>
          )}
        </div>
        <div className="stats">
          <Stat label="计划" value={formatMinutes(Math.round(planned)) || '0m'} />
          <Stat label="实际" value={formatMinutes(Math.round(actual)) || '0m'} />
          {freeUntilSleep !== null && <Stat label="距睡眠窗口可安排" value={formatMinutes(Math.round(freeUntilSleep)) || '0m'} />}
        </div>
      </header>

      <div className="today-body">
        <aside className="pool" aria-label="待安排">
          {isToday && (
            <ResurfacePanel
              day={day}
              isToday={isToday}
              version={version}
              categories={categories}
              mutate={mutate}
              onStartTimer={onStartTimer}
              onOpenInbox={onOpenInbox}
              onOpenReview={onOpenReview}
              notify={notify}
              onSurfaced={setSurfaced}
            />
          )}
          <h2>待安排</h2>
          <p className="muted">把任务拖到右边的「计划」列。估时会扣掉已投入的部分。</p>
          {unscheduled.length === 0 && <p className="muted">待办里的任务都已经排进今天了。</p>}
          <ul className="pool-list">
            {unscheduled.map((t) => {
              const c = t.categoryId ? catById.get(t.categoryId) : undefined
              return (
                <li
                  key={t.id}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('text/task-id', t.id)
                    e.dataTransfer.effectAllowed = 'copy'
                  }}
                  className="pool-item"
                  style={{ ['--c' as string]: c?.color ?? 'var(--faint)' }}
                >
                  <div className="pool-title">{t.title}</div>
                  <div className="pool-meta">
                    {t.estimateMin != null && (
                      <span>
                        已投入 {formatMinutes(t.spentMin) || '0m'} / 估 {formatMinutes(t.estimateMin)}
                      </span>
                    )}
                    <button
                      className="link"
                      onClick={() => onStartTimer({ taskId: t.id, title: t.title })}
                      disabled={running?.taskId === t.id}
                    >
                      {running?.taskId === t.id ? '计时中' : '▶ 开始'}
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
          {plannedByTask.size > 0 && (
            <>
              <h2>今天的任务</h2>
              <ul className="compare">
                {[...plannedByTask].map(([id, plan]) => {
                  const b = blocks.find((x) => x.taskId === id)!
                  const act = entries.filter((e) => e.taskId === id).reduce((s, e) => s + overlapMin(...span(e.startAt, e.endAt), 0, DAY_MIN), 0)
                  const ratio = Math.min(1.5, act / plan)
                  return (
                    <li key={id}>
                      <div className="compare-head">
                        <span>{b.taskStatus === 'done' ? '✓ ' : ''}{b.title}</span>
                        <span className="muted">
                          {formatMinutes(Math.round(act)) || '0m'} / {formatMinutes(Math.round(plan))}
                        </span>
                      </div>
                      <div className="bar" aria-hidden>
                        <div className={`bar-fill ${act > plan ? 'over' : ''}`} style={{ width: `${(ratio / 1.5) * 100}%` }} />
                        <div className="bar-mark" style={{ left: `${100 / 1.5}%` }} />
                      </div>
                    </li>
                  )
                })}
              </ul>
            </>
          )}
        </aside>

        <section className="timeline" aria-label="时间轴">
          <div className="timeline-head">
            <div className="gutter" />
            <div className="col-head">
              计划<span className={invalidCopy ? 'hint-error copy-drop-hint' : 'muted'}>{invalidCopy || '在空白处拖动来安排'}</span>
            </div>
            <div className="col-head">
              实际<span className="muted">在空白处拖动来补录</span>
            </div>
          </div>
          <div className="timeline-scroll" ref={scrollRef} onScroll={onTimelineScroll}>
            <div className="grid" ref={gridRef} style={{ height: DAY_MIN * PX_PER_MIN }}>
              <div className="gutter">
                {hours.map((h, i) => (
                  <div key={i} className="hour-label" style={{ top: i * 60 * PX_PER_MIN }}>
                    {String(h).padStart(2, '0')}:00
                  </div>
                ))}
              </div>
              <div className="cols">
                {hours.map((_, i) => (
                  <div key={i} className="hour-line" style={{ top: i * 60 * PX_PER_MIN }} />
                ))}
                <SleepBand start={sleepMin} end={sleepEndMin} />
                {renderColumn('plan')}
                {renderColumn('entry')}
                {isToday && <div className="now-line" style={{ top: nowMin * PX_PER_MIN }} aria-label={`现在 ${hhmm(now)}`} />}
              </div>
            </div>
          </div>
        </section>
      </div>

      {draft && (
        <BlockDialog
          draft={draft}
          tasks={tasks}
          categories={categories}
          onClose={() => setDraft(null)}
          mutate={mutate}
        />
      )}
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  )
}

/** 睡眠窗口可能跨过一天的终点，此时分两段画 */
function SleepBand({ start, end }: { start: number; end: number }) {
  const segs: [number, number][] = start < end ? [[start, end]] : [[start, DAY_MIN], [0, end]]
  return (
    <>
      {segs.map(([a, b], i) => (
        <div key={i} className="sleep-band" style={{ top: a * PX_PER_MIN, height: (b - a) * PX_PER_MIN }}>
          {i === 0 && <span>睡眠窗口</span>}
        </div>
      ))}
    </>
  )
}
