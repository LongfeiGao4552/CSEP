import type { BrowserWorkspaceState } from '../../src/shared/browser-workspace'

/** The host rejected an operation before it dispatched website input. */
export class BrowserWorkspaceActionDenied extends Error {}

export class BrowserWorkspacePolicyDenied extends BrowserWorkspaceActionDenied {}

export class BrowserWorkspaceNavigationFailed extends Error {}

export class BrowserWorkspaceWebsiteAuthRequired extends BrowserWorkspaceActionDenied {
  constructor() { super('网站需要登录或人工验证。请在客户端浏览器完成后重试定时任务。') }
}

export class BrowserWorkspaceDataResponse extends Error {
  constructor(readonly status: number) {
    super('请求已发送，返回的是原始数据，未展示。请在网页界面继续操作，勿重复提交。')
  }
}

/** The initial origin was requested, but an unapproved top-level redirect was stopped. */
export class BrowserWorkspaceRedirectBlocked extends Error {
  constructor(readonly origin: string, readonly authentication = false) {
    super(`网页尝试跳转到 ${origin}，请在浏览器地址栏手动打开并确认。`)
  }
}

export interface BrowserWorkspaceOwner {
  enterpriseId: string
  memberId: string
}

export type BrowserPageAction =
  | { action: 'snapshot'; generation: string; clicked?: { generation: string; index: number }; waitForChange?: 'open' | 'search'
      nextControl?: { label: string; role?: string; group?: string; writing: boolean; occurrence?: number; maskedContext?: string } }
  | { action: 'marks'; generation: string }
  | { action: 'visualMask' }
  | { action: 'authentication'; requireContent?: boolean }
  | { action: 'readTable'; generation: string; table: string; pager?: string; page: number; prepareNext?: boolean }
  | { action: 'waitForText'; text: string }
  | { action: 'waitFor'; text?: string; textGone?: string; timeoutMs?: number }
  | { action: 'verify'; generation: string; index: number; submit?: boolean; preview?: boolean; sequence?: boolean; writingText?: boolean; downloadButton?: boolean }
  | { action: 'matchesValue'; generation: string; index: number; value: string }
  | { action: 'verifyKey'; key: string }
  | { action: 'prepareTarget'; path: string; kind: 'click' | 'type' | 'checkbox' | 'radio' | 'slider'; text?: string; slowly?: boolean; want?: boolean; doubleClick?: boolean; timeoutMs?: number }
  | { action: 'selectOption'; path: string; values: string[] }
  | { action: 'prepareKeyAck' }
  | { action: 'waitInputAck'; kind: 'mouse' | 'key'; timeoutMs?: number }
  | { action: 'scroll'; container: string; direction?: 'up' | 'down' }
  | { action: 'extract'; container: string; item?: string; limit?: number; offset?: number;
      fields: Array<{ key: string; selector?: string; kind: 'text' | 'link' | 'media' }> }

export interface BrowserVisualSnapshot {
  png: Uint8Array
  viewport: { width: number; height: number }
  masks: Array<{ x: number; y: number; width: number; height: number }>
}

export type BrowserPageInteract =
  | { action: 'click'; path: string; button?: 'left' | 'right' | 'middle'; doubleClick?: boolean }
  | { action: 'type'; path: string; text: string; submit?: boolean; slowly?: boolean }
  | { action: 'fill_form'; fields: Array<{ path: string; type: 'textbox' | 'checkbox' | 'radio' | 'combobox' | 'slider'; value: string }> }
  | { action: 'select_option'; path: string; values: string[] }
  | { action: 'press_key'; key: string }

export interface BrowserPageTransport {
  send(message: object): void
  close(): void
  suspend?(): boolean
  resume?(signal: AbortSignal): boolean
  onmessage?: (message: object) => void
  onclose?: (reason?: string) => void
}

export interface BrowserWorkspacePage {
  readonly id: number
  readonly revision: number
  readonly url: string
  readonly status: number | undefined
  readonly error: string | null
  connect(signal: AbortSignal): BrowserPageTransport
  navigate(url: string, signal: AbortSignal, dispatch?: () => Promise<void>): Promise<void>
  goBack?(signal: AbortSignal): Promise<boolean>
  screenshot?(signal: AbortSignal): Promise<Uint8Array>
  visualSnapshot?(signal: AbortSignal): Promise<BrowserVisualSnapshot | null>
  interact?(input: BrowserPageInteract, signal: AbortSignal): Promise<void>
  inspect(action: BrowserPageAction): Promise<unknown>
  download?(url: string, signal: AbortSignal): Promise<Uint8Array>
  captureDownload?(signal: AbortSignal, dispatch: () => Promise<void>): Promise<Uint8Array>
}

export interface BrowserWorkspaceAgent {
  beginOperation(signal: AbortSignal): Promise<{ signal: AbortSignal; finish(): void }>
  navigationError(url: string): string | undefined
  state(): BrowserWorkspaceState
  current(): BrowserWorkspacePage | undefined
  open(): BrowserWorkspacePage
  prepareLogin?(url?: string): void
  waitForLogin?(signal: AbortSignal): Promise<boolean>
  waitForHandoff?(signal: AbortSignal, source?: string): Promise<void>
  select(id: number): void
  close(id: number): void
  reveal(handoff: boolean): void
  conceal(): void
  finishHandoff(): void
  release(): void
}

export interface BrowserWorkspaceRuntimePort {
  beginConversationTurn?(owner: BrowserWorkspaceOwner, taskId: string): (completed?: boolean) => void
  agent(owner: BrowserWorkspaceOwner, taskId: string): BrowserWorkspaceAgent
  scheduledAgent?(owner: BrowserWorkspaceOwner, runId: string, sources: readonly string[], manualLogin?: boolean): BrowserWorkspaceAgent
  close(owner: BrowserWorkspaceOwner, taskId: string): void
}
