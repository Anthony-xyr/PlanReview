import { BrowserWindow, screen } from 'electron'
import type { TimeEntry, TimerOverlayState } from '@shared/types'
import { cursorNearTimer, TIMER_CURSOR_POLL_MS, TIMER_INITIAL_WIDTH, timerBounds, timerMaxWidth } from './desktopWindows'
import type { MacWorkspaces } from './macWorkspaces'

export class TimerWindow {
  private win: BrowserWindow | null = null
  private ready = false
  private visible = false
  private hideInFullscreen = true
  private width = TIMER_INITIAL_WIDTH
  private entry: TimerOverlayState['entry'] = null
  private hovered = false
  private hoverInterval: ReturnType<typeof setInterval> | null = null

  constructor(
    private preferences: () => Electron.WebPreferences,
    private load: (win: BrowserWindow, hash: string) => Promise<void>,
    private workspaces: MacWorkspaces
  ) {}

  owns(sender: Electron.WebContents): boolean {
    return this.win?.webContents === sender
  }

  accepts(event: Electron.IpcMainInvokeEvent): boolean {
    return this.owns(event.sender) && event.senderFrame === event.sender.mainFrame
  }

  snapshot(): TimerOverlayState {
    return { entry: this.entry, maxWidth: timerMaxWidth(screen.getPrimaryDisplay().workArea), hovered: this.hovered }
  }

  update(running: TimeEntry | null, visible: boolean, hideInFullscreen: boolean): void {
    const entry = running ? { id: running.id, title: running.title, startAt: running.startAt, targetEndAt: running.targetEndAt } : null
    const changed = entry?.id !== this.entry?.id || entry?.title !== this.entry?.title ||
      entry?.startAt !== this.entry?.startAt || entry?.targetEndAt !== this.entry?.targetEndAt
    this.entry = entry
    this.visible = visible && entry !== null
    this.hideInFullscreen = hideInFullscreen
    if (!this.win && this.visible) this.create()
    if (changed) this.sendState()
    this.syncVisibility()
  }

  resize(width: number): void {
    if (!Number.isFinite(width) || width <= 0) return
    this.width = Math.min(540, Math.ceil(width))
    this.position()
  }

  dispose(): void {
    this.visible = false
    this.win?.destroy()
  }

  private create(): void {
    const area = screen.getPrimaryDisplay().workArea
    const win = new BrowserWindow({
      ...timerBounds(area, this.width),
      title: '计划与复盘 · 本次计时',
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      movable: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      show: false,
      webPreferences: this.preferences()
    })
    this.win = win
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.setAlwaysOnTop(true, 'floating')
    win.setIgnoreMouseEvents(true)
    screen.on('display-metrics-changed', this.displayChanged)
    screen.on('display-added', this.displayChanged)
    screen.on('display-removed', this.displayChanged)
    win.once('ready-to-show', () => {
      this.ready = true
      this.sendState()
      this.syncVisibility()
    })
    win.on('show', () => this.pollCursor())
    win.on('hide', () => this.stopPolling())
    win.webContents.once('render-process-gone', () => win.destroy())
    win.once('closed', () => {
      this.stopPolling()
      this.workspaces.forget(win)
      this.win = null
      this.ready = false
      screen.removeListener('display-metrics-changed', this.displayChanged)
      screen.removeListener('display-added', this.displayChanged)
      screen.removeListener('display-removed', this.displayChanged)
    })
    void this.load(win, '#timer').catch((err: unknown) => {
      if (win.isDestroyed()) return
      console.error('Failed to load the desktop timer', err)
      win.destroy()
    })
  }

  private syncVisibility(): void {
    if (!this.win || !this.ready) return
    this.workspaces.update(this.win, this.visible && !this.hideInFullscreen)
    if (this.visible) {
      if (!this.win.isVisible()) this.win.showInactive()
      this.ensureWindowsTopmost()
    } else if (this.win.isVisible()) {
      this.win.hide()
    }
  }

  private ensureWindowsTopmost(): void {
    // Windows click-through/non-focusable topmost windows can slip behind active apps after sleep,
    // display changes, or Z-order shifts; re-asserting HWND_TOPMOST restores order without stealing focus.
    if (process.platform === 'win32' && this.win && !this.win.isDestroyed() && this.ready && this.visible) {
      this.win.setAlwaysOnTop(true, 'floating')
    }
  }

  private readonly displayChanged = () => {
    this.position()
    this.ensureWindowsTopmost()
    this.sendState()
  }

  private sendState(): void {
    if (this.ready) this.win?.webContents.send('timer-state', this.snapshot())
  }

  private position(): void {
    if (!this.win) return
    const current = this.win.getBounds()
    const next = timerBounds(screen.getPrimaryDisplay().workArea, this.width)
    if (next.x !== current.x || next.y !== current.y || next.width !== current.width || next.height !== current.height) {
      this.win.setBounds(next)
      this.ensureWindowsTopmost()
    }
  }

  private setHovered(hovered: boolean): void {
    if (hovered === this.hovered) return
    this.hovered = hovered
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send('timer-hover', hovered)
  }

  private pollCursor(): void {
    if (this.hoverInterval) return
    // This is a cross-platform Electron API on Windows and macOS. It is not available on Wayland.
    if (process.platform !== 'win32' && process.platform !== 'darwin') return
    const check = () => {
      if (this.win?.isVisible()) this.setHovered(cursorNearTimer(screen.getCursorScreenPoint(), this.win.getBounds(), this.hovered))
    }
    check()
    this.hoverInterval = setInterval(check, TIMER_CURSOR_POLL_MS)
  }

  private stopPolling(): void {
    if (this.hoverInterval) clearInterval(this.hoverInterval)
    this.hoverInterval = null
    this.setHovered(false)
  }
}
