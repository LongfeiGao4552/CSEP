import * as Dialog from '@radix-ui/react-dialog'
import {
  AtSign,
  Bot,
  Box,
  Check,
  Database,
  LoaderCircle,
  Mail,
  Paperclip,
  Pin,
  Plug,
  RefreshCw,
  Settings,
  Sparkles,
  X,
} from 'lucide-react'
import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import type { ConnectorId } from '../../../shared/connectors'
import {
  CONNECTOR_SEARCH_KEYWORDS,
  filterAndRankSlashItems,
  groupSlashItems,
  highlightSlashText,
  insertSlashTrigger,
  removeSlashQuery,
  slashCommandQuery,
  type SlashCategoryFilter,
  type SlashItemKind,
  type SlashQuery,
  type SlashSearchableItem,
} from '../../../shared/slash-command'
import { CONNECTOR_CATALOG, type ConnectorDefinition } from '../../../features/enterprise/connector-catalog'
import type { ComposerConnectorSelection, ComposerCustomMcpSelection } from '../../../features/enterprise/composer-connectors'
import { connectorPreparationText } from '../../../features/enterprise/connector-preparation'
import {
  useKnownStandaloneSkills,
  usePinnedSlashKeys,
  useSlashSkills,
  useSlashTools,
} from '../../../features/enterprise/slash-catalog'
import { useConnectors } from '../../../features/enterprise/use-connectors'
import { MediaPreferenceScopeContext } from '../../workspace/media-preference-scope'
import { GitHubConnectDialog } from '../GitHubConnectDialog'
import { MailAssistantConnectDialog } from '../MailAssistantConnectDialog'
import { QQMailConnectDialog } from '../QQMailConnectDialog'
import { WangdiantongConnectDialog } from '../WangdiantongConnectDialog'
import { YutongConnectDialog } from '../YutongConnectDialog'
import './slash-command-picker.css'

const ConnectorsPage = lazy(() =>
  import('../../../pages/enterprise/ConnectorsPage').then(module => ({ default: module.ConnectorsPage })),
)

export interface UseSlashCommandOptions {
  input: RefObject<HTMLTextAreaElement | null>
  text: string
  update: (value: string) => void
  disabled?: boolean
  demo?: boolean
  scopeKey?: string
  selectedSkillIds?: readonly string[]
  onSkillsChange?: (ids: string[]) => void
  selectedConnector?: ComposerConnectorSelection
  onConnectorChange?: (id?: ConnectorId) => void
  onSelectCustomMcp?: (selection: ComposerCustomMcpSelection) => void
  allowSkills?: boolean
  allowConnectors?: boolean
  allowCustomMcp?: boolean
  onAttachFile?: () => void
  onOpenFileMention?: () => void
  onManageConnectors?: () => void
  onOpenEmployeePicker?: () => void
  onBeforeOpen?: () => void
}

type ConnectDialogKind = 'github' | 'wangdiantong' | 'yutong' | 'mail-assistant' | 'qqmail' | 'manage'

interface SlashEntry extends SlashSearchableItem {
  badge?: string
  badgeTone?: 'brand' | 'ready' | 'muted' | 'attention'
  disabled?: boolean
  busy?: boolean
  connector?: ConnectorDefinition
  customMcp?: { id: string; name: string; enabled: boolean }
  skillId?: string
  commandId?: 'file-mention' | 'attach-file' | 'employee' | 'manage-connectors'
}

const SECTION_LABELS: Readonly<Record<SlashItemKind, string>> = {
  skill: '技能',
  tool: '工具与连接器',
  command: '指令',
}

const TAB_LABELS: Readonly<Record<SlashCategoryFilter, string>> = {
  all: '全部',
  skill: '技能',
  tool: '工具',
  command: '指令',
}

function slashPortalHost(anchor: HTMLElement): HTMLElement {
  return anchor.closest<HTMLElement>('[role="dialog"], .ent-shell') ?? document.body
}

function composerContainer(input: HTMLElement): HTMLElement {
  return input.closest<HTMLElement>('.sep-home-composer, .ent-chat-ask, .ent-ask, .ent-goal') ?? input
}

export function useSlashCommand(options: UseSlashCommandOptions) {
  const {
    input,
    text,
    update,
    disabled = false,
    demo = false,
    scopeKey,
    selectedSkillIds = EMPTY_IDS,
    onSkillsChange,
    selectedConnector,
    onConnectorChange,
    onSelectCustomMcp,
    allowSkills = Boolean(onSkillsChange),
    allowConnectors = Boolean(onConnectorChange),
    allowCustomMcp = Boolean(onSelectCustomMcp),
    onAttachFile,
    onOpenFileMention,
    onManageConnectors,
    onOpenEmployeePicker,
    onBeforeOpen,
  } = options

  const mediaScope = useContext(MediaPreferenceScopeContext)
  const resolvedScope = scopeKey ?? (mediaScope ? `${mediaScope.enterpriseId}:${mediaScope.memberId}` : undefined)
  const id = useId()
  const [query, setQuery] = useState<SlashQuery | null>(null)
  const [activeTab, setActiveTab] = useState<SlashCategoryFilter>('all')
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [connectDialog, setConnectDialog] = useState<ConnectDialogKind | null>(null)
  const pendingConnectTarget = useRef<{ query: SlashQuery; text: string } | null>(null)
  const composing = useRef(false)
  const nextCaret = useRef<number | undefined>(undefined)
  const textRef = useRef(text)
  textRef.current = text

  const expanded = Boolean(query && !disabled)
  const skillsEnabled = allowSkills && !demo
  const connectorsEnabled = allowConnectors && !demo

  const skills = useSlashSkills(resolvedScope, expanded && skillsEnabled, query?.query ?? '')
  const tools = useSlashTools(resolvedScope, expanded && connectorsEnabled, allowCustomMcp && !demo)
  const { pinnedKeys, togglePin } = usePinnedSlashKeys(resolvedScope)

  useLayoutEffect(() => {
    const caret = nextCaret.current
    if (caret !== undefined) {
      input.current?.setSelectionRange(caret, caret)
      nextCaret.current = undefined
    }
  }, [input, text])

  useEffect(() => {
    if (disabled) setQuery(null)
  }, [disabled])

  const close = useCallback(() => {
    setQuery(null)
  }, [])

  const availableTabs = useMemo<SlashCategoryFilter[]>(() => {
    const tabs: SlashCategoryFilter[] = ['all']
    if (skillsEnabled) tabs.push('skill')
    if (connectorsEnabled) tabs.push('tool')
    if (onOpenFileMention || onAttachFile || onOpenEmployeePicker || onManageConnectors || connectorsEnabled) {
      tabs.push('command')
    }
    return tabs
  }, [connectorsEnabled, onAttachFile, onManageConnectors, onOpenEmployeePicker, onOpenFileMention, skillsEnabled])

  useEffect(() => {
    if (!availableTabs.includes(activeTab)) setActiveTab('all')
  }, [activeTab, availableTabs])

  const allEntries = useMemo<SlashEntry[]>(() => {
    const entries: SlashEntry[] = []

    if (skillsEnabled) {
      const selectedSet = new Set(selectedSkillIds)
      for (const skill of skills.items) {
        const selected = selectedSet.has(skill.id)
        entries.push({
          key: `skill:${skill.id}`,
          kind: 'skill',
          name: skill.name,
          description: skill.description || '可用技能',
          keywords: [skill.id, 'skill', '技能'],
          selected,
          pinnable: true,
          badge: selected ? '已选' : undefined,
          badgeTone: selected ? 'brand' : undefined,
          skillId: skill.id,
        })
      }
    }

    if (connectorsEnabled) {
      const selectedMcpId = typeof selectedConnector === 'object' ? selectedConnector.id : undefined
      const selectedBuiltInId = typeof selectedConnector === 'string' ? selectedConnector : undefined

      if (allowCustomMcp) {
        for (const mcp of tools.customMcps) {
          const selected = selectedMcpId === mcp.id
          const busy = tools.enablingMcpId === mcp.id
          entries.push({
            key: `mcp:${mcp.id}`,
            kind: 'tool',
            name: mcp.name,
            description: `自定义 MCP · ${mcp.tools.length ? `${mcp.tools.length} 个工具` : mcp.origin}`,
            keywords: ['mcp', 'custom', '自定义', mcp.origin],
            connected: mcp.enabled,
            selected,
            pinnable: true,
            busy,
            badge: busy ? '启用中…' : selected ? '已选' : mcp.enabled ? '已启用' : '点击启用',
            badgeTone: selected ? 'brand' : mcp.enabled ? 'ready' : 'muted',
            customMcp: { id: mcp.id, name: mcp.name, enabled: mcp.enabled },
          })
        }
      }

      for (const connector of CONNECTOR_CATALOG) {
        const state = tools.connectorStates.get(connector.id)
        const status = state?.status ?? 'disconnected'
        const connected = status === 'connected'
        const preparing = status === 'preparing'
        const authorizing = status === 'authorizing'
        const unavailable = Boolean(state?.unavailable)
        const selected = selectedBuiltInId === connector.id
        const busy = tools.connectingId === connector.id || preparing || authorizing
        const badge = busy
          ? preparing && state ? connectorPreparationText(state) : '连接中…'
          : selected
            ? '已选'
            : connected
              ? '已连接'
              : unavailable
                ? '暂不可用'
                : '未连接'
        const badgeTone: SlashEntry['badgeTone'] = selected
          ? 'brand'
          : connected
            ? 'ready'
            : busy
              ? 'attention'
              : 'muted'

        entries.push({
          key: `connector:${connector.id}`,
          kind: 'tool',
          name: connector.name,
          description: connector.description,
          keywords: [...(CONNECTOR_SEARCH_KEYWORDS[connector.id] ?? []), connector.category],
          connected,
          selected,
          pinnable: true,
          disabled: unavailable || (connector.id !== 'douyin' && (preparing || authorizing)),
          busy,
          badge,
          badgeTone,
          connector,
        })
      }
    }

    if (onOpenFileMention) {
      entries.push({
        key: 'cmd:file-mention',
        kind: 'command',
        name: '引用文件',
        description: '唤起 @ 引用本轮附件、会话历史或工作成果',
        keywords: ['file', 'at', 'mention', '引用', '文件', '附件'],
        commandId: 'file-mention',
      })
    }
    if (onAttachFile) {
      entries.push({
        key: 'cmd:attach-file',
        kind: 'command',
        name: '上传本地文件',
        description: '从本机选择文件添加到当前对话',
        keywords: ['upload', 'attach', 'file', '上传', '添加文件', '本地文件'],
        commandId: 'attach-file',
      })
    }
    if (onOpenEmployeePicker) {
      entries.push({
        key: 'cmd:employee',
        kind: 'command',
        name: '选择硅基员工',
        description: '切换协助完成当前需求的员工',
        keywords: ['employee', 'agent', '员工', '助手', '切换'],
        commandId: 'employee',
      })
    }
    if (onManageConnectors || connectorsEnabled) {
      entries.push({
        key: 'cmd:manage-connectors',
        kind: 'command',
        name: '管理连接器与 MCP',
        description: '查看并配置外部平台授权与自定义 MCP 工具',
        keywords: ['connectors', 'mcp', 'tools', 'settings', '连接器', '工具', '管理'],
        commandId: 'manage-connectors',
      })
    }

    return entries
  }, [
    allowCustomMcp,
    connectorsEnabled,
    onAttachFile,
    onManageConnectors,
    onOpenEmployeePicker,
    onOpenFileMention,
    selectedConnector,
    selectedSkillIds,
    skills.items,
    skillsEnabled,
    tools.connectingId,
    tools.connectorStates,
    tools.customMcps,
    tools.enablingMcpId,
  ])

  const queryTerm = query?.query ?? ''
  const counts = useMemo(() => {
    const matched = filterAndRankSlashItems(allEntries, queryTerm, pinnedKeys, 'all')
    let skill = 0
    let tool = 0
    let command = 0
    for (const item of matched) {
      if (item.kind === 'skill') skill++
      else if (item.kind === 'tool') tool++
      else command++
    }
    return { all: matched.length, skill, tool, command }
  }, [allEntries, pinnedKeys, queryTerm])

  const visibleItems = useMemo(
    () => filterAndRankSlashItems(allEntries, queryTerm, pinnedKeys, activeTab),
    [activeTab, allEntries, pinnedKeys, queryTerm],
  )
  const groups = useMemo(() => groupSlashItems(visibleItems), [visibleItems])
  const activeIndex = useMemo(() => {
    if (!visibleItems.length) return 0
    if (!activeKey) return 0
    const found = visibleItems.findIndex(item => item.key === activeKey)
    return found >= 0 ? found : 0
  }, [activeKey, visibleItems])

  const activate = useCallback((index: number) => {
    const item = visibleItems[index]
    setActiveKey(item?.key ?? null)
  }, [visibleItems])

  const detect = useCallback((element: HTMLTextAreaElement) => {
    const caret = element.selectionStart
    const found = caret === element.selectionEnd ? slashCommandQuery(element.value, caret) : null
    if (found) {
      onBeforeOpen?.()
      setQuery(previous => {
        if (!previous) setActiveTab('all')
        return found
      })
      setActiveKey(null)
    } else {
      setQuery(null)
    }
  }, [onBeforeOpen])

  const change = useCallback((element: HTMLTextAreaElement) => {
    if (!disabled && !composing.current) detect(element)
    else setQuery(null)
  }, [detect, disabled])

  const open = useCallback(() => {
    if (disabled || composing.current || !input.current) return
    const element = input.current
    if (query) {
      close()
      element.focus()
      return
    }
    onBeforeOpen?.()
    const currentText = textRef.current
    const start = element.selectionStart
    const end = element.selectionEnd
    const existing = start === end ? slashCommandQuery(currentText, start) : null
    if (existing) {
      setActiveTab('all')
      setQuery(existing)
      setActiveKey(null)
      element.focus()
      return
    }
    const inserted = insertSlashTrigger(currentText, start, end, element.maxLength)
    if (!inserted) return
    setActiveTab('all')
    update(inserted.text)
    nextCaret.current = inserted.caret
    setQuery(inserted.query)
    setActiveKey(null)
    element.focus()
  }, [close, disabled, input, onBeforeOpen, query, update])

  const consumeQuery = useCallback((target: SlashQuery, expectedText?: string) => {
    const current = textRef.current
    if (expectedText !== undefined && current !== expectedText) return
    const cleaned = removeSlashQuery(current, target)
    update(cleaned.text)
    nextCaret.current = cleaned.caret
  }, [update])

  const execute = useCallback(async (entry: SlashEntry | undefined) => {
    if (!entry || entry.disabled || entry.busy || !query || disabled) return
    const target = query
    const snapshot = textRef.current

    if (entry.kind === 'skill' && entry.skillId && onSkillsChange) {
      consumeQuery(target, snapshot)
      const exists = selectedSkillIds.includes(entry.skillId)
      onSkillsChange(exists ? selectedSkillIds.filter(item => item !== entry.skillId) : [...selectedSkillIds, entry.skillId])
      setQuery(null)
      input.current?.focus()
      return
    }

    if (entry.kind === 'tool' && entry.customMcp && onSelectCustomMcp) {
      const { id: mcpId, name: mcpName, enabled: isEnabled } = entry.customMcp
      if (isEnabled) {
        consumeQuery(target, snapshot)
        const alreadySelected = typeof selectedConnector === 'object' && selectedConnector.id === mcpId
        if (alreadySelected) onConnectorChange?.(undefined)
        else onSelectCustomMcp({ id: mcpId, name: mcpName })
        setQuery(null)
        input.current?.focus()
        return
      }
      const activated = await tools.enableCustomMcp(mcpId)
      if (activated) {
        consumeQuery(target, snapshot)
        onSelectCustomMcp({ id: activated.id, name: activated.name })
        setQuery(null)
        input.current?.focus()
      }
      return
    }

    if (entry.kind === 'tool' && entry.connector && onConnectorChange) {
      const connectorId = entry.connector.id
      const isConnected = tools.connectorStates.get(connectorId)?.status === 'connected'
      if (isConnected) {
        consumeQuery(target, snapshot)
        const alreadySelected = selectedConnector === connectorId
        onConnectorChange(alreadySelected ? undefined : connectorId)
        setQuery(null)
        input.current?.focus()
        return
      }
      if (connectorId === 'github' || connectorId === 'wangdiantong' || connectorId === 'yutong' || connectorId === 'mail-assistant' || connectorId === 'qqmail') {
        pendingConnectTarget.current = { query: target, text: snapshot }
        setQuery(null)
        setConnectDialog(connectorId)
        return
      }
      if (connectorId === 'database' || connectorId === 'douyin') {
        consumeQuery(target, snapshot)
        setQuery(null)
        if (onManageConnectors) onManageConnectors()
        else setConnectDialog('manage')
        return
      }
      const connectedNow = await tools.connectBuiltIn(connectorId)
      if (connectedNow) {
        consumeQuery(target, snapshot)
        onConnectorChange(connectorId)
        setQuery(null)
        input.current?.focus()
      }
      return
    }

    if (entry.kind === 'command') {
      consumeQuery(target, snapshot)
      setQuery(null)
      if (entry.commandId === 'file-mention') {
        queueMicrotask(() => onOpenFileMention?.())
      } else if (entry.commandId === 'attach-file') {
        onAttachFile?.()
      } else if (entry.commandId === 'employee') {
        onOpenEmployeePicker?.()
      } else if (entry.commandId === 'manage-connectors') {
        if (onManageConnectors) onManageConnectors()
        else setConnectDialog('manage')
      }
    }
  }, [
    consumeQuery,
    disabled,
    input,
    onAttachFile,
    onConnectorChange,
    onManageConnectors,
    onOpenEmployeePicker,
    onOpenFileMention,
    onSelectCustomMcp,
    onSkillsChange,
    query,
    selectedConnector,
    selectedSkillIds,
    tools,
  ])

  const completePendingConnect = useCallback((connectorId: ConnectorId) => {
    const pending = pendingConnectTarget.current
    pendingConnectTarget.current = null
    if (pending) consumeQuery(pending.query, pending.text)
    onConnectorChange?.(connectorId)
    tools.refresh()
    input.current?.focus()
  }, [consumeQuery, input, onConnectorChange, tools])

  const keyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (!expanded) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key === 'Tab' && availableTabs.length > 1) {
      event.preventDefault()
      const idx = availableTabs.indexOf(activeTab)
      const step = event.shiftKey ? -1 : 1
      setActiveTab(availableTabs[(idx + step + availableTabs.length) % availableTabs.length])
      setActiveKey(null)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!visibleItems.length) return
      event.preventDefault()
      const delta = event.key === 'ArrowUp' ? -1 : 1
      const next = visibleItems[(activeIndex + delta + visibleItems.length) % visibleItems.length]
      setActiveKey(next?.key ?? null)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (!event.repeat && visibleItems[activeIndex]) {
        void execute(visibleItems[activeIndex])
      }
    }
  }, [activeIndex, activeTab, availableTabs, close, execute, expanded, visibleItems])

  const handleSelectCaret = useCallback((event: { currentTarget: HTMLTextAreaElement }) => {
    if (nextCaret.current !== undefined) return
    if (query && (event.currentTarget.selectionStart !== query.end || event.currentTarget.selectionEnd !== query.end)) {
      close()
    }
  }, [close, query])

  return {
    id,
    input,
    disabled,
    scopeKey: resolvedScope,
    query: expanded ? query : null,
    expanded,
    activeTab,
    availableTabs,
    setActiveTab: (tab: SlashCategoryFilter) => { setActiveTab(tab); setActiveKey(null) },
    counts,
    items: visibleItems,
    groups,
    activeIndex,
    activate,
    activateKey: setActiveKey,
    pinnedKeys,
    togglePin,
    skills,
    tools,
    connectDialog,
    closeConnectDialog: () => { pendingConnectTarget.current = null; setConnectDialog(null) },
    completePendingConnect,
    open,
    close,
    change,
    keyDown,
    execute,
    onSelectCaret: handleSelectCaret,
    compositionStart: () => { composing.current = true; close() },
    compositionEnd: (element: HTMLTextAreaElement) => { composing.current = false; if (!disabled) detect(element) },
    editorAria: {
      'aria-controls': expanded ? id : undefined,
      'aria-activedescendant': expanded && visibleItems[activeIndex] ? `${id}-${activeIndex}` : undefined,
      'aria-autocomplete': 'list' as const,
    },
  }
}

export type SlashCommandController = ReturnType<typeof useSlashCommand>

export function mergeComposerAria(
  mentionAria: {
    'aria-controls'?: string
    'aria-activedescendant'?: string
    'aria-autocomplete'?: 'list'
    onSelect?: (event: { currentTarget: HTMLTextAreaElement }) => void
  } | undefined,
  slash: Pick<SlashCommandController, 'expanded' | 'editorAria' | 'onSelectCaret'>,
) {
  return {
    'aria-controls': slash.expanded ? slash.editorAria['aria-controls'] : mentionAria?.['aria-controls'],
    'aria-activedescendant': slash.expanded ? slash.editorAria['aria-activedescendant'] : mentionAria?.['aria-activedescendant'],
    'aria-autocomplete': 'list' as const,
    onSelect: (event: { currentTarget: HTMLTextAreaElement }) => {
      mentionAria?.onSelect?.(event)
      slash.onSelectCaret(event)
    },
  }
}

function Highlighted({ text, query }: { text: string; query: string }) {
  const segments = highlightSlashText(text, query)
  return <>
    {segments.map((segment, index) =>
      segment.matched
        ? <mark key={index} className="ent-slash-match">{segment.text}</mark>
        : <Fragment key={index}>{segment.text}</Fragment>,
    )}
  </>
}

function SlashItemIcon({ entry }: { entry: SlashEntry }) {
  if (entry.busy) {
    return <span className={`ent-slash-icon${entry.kind === 'skill' ? ' is-skill' : ''}`} aria-hidden="true">
      <LoaderCircle size={14} className="spin" />
    </span>
  }
  if (entry.kind === 'skill') {
    return <span className="ent-slash-icon is-skill" aria-hidden="true"><Sparkles size={14} /></span>
  }
  if (entry.customMcp) {
    return <span className="ent-slash-icon" aria-hidden="true"><Plug size={14} /></span>
  }
  if (entry.connector) {
    return <span className="ent-slash-icon" aria-hidden="true">
      {entry.connector.id === 'cad-toolbox' ? <Box size={15} />
        : entry.connector.id === 'database' ? <Database size={14} />
        : entry.connector.id === 'mail-assistant' ? <Mail size={14} />
        : entry.connector.logoUrl ? <img src={entry.connector.logoUrl} alt="" />
        : <Plug size={14} />}
    </span>
  }
  const Icon = entry.commandId === 'file-mention' ? AtSign
    : entry.commandId === 'attach-file' ? Paperclip
    : entry.commandId === 'employee' ? Bot
    : Settings
  return <span className="ent-slash-icon is-command" aria-hidden="true"><Icon size={14} /></span>
}

export function SlashCommandPicker({ slash }: { slash: SlashCommandController }) {
  const popup = useRef<HTMLDivElement>(null)
  const lastPointer = useRef<{ x: number; y: number } | null>(null)
  const [placement, setPlacement] = useState<{ left: number; edge: number; above: boolean; width: number; maxHeight: number } | null>(null)
  const { query, input, close } = slash
  const closeRef = useRef(close)
  closeRef.current = close
  const visible = Boolean(query)
  const host = visible && input.current ? slashPortalHost(input.current) : null

  useLayoutEffect(() => {
    if (!visible || !input.current) return
    const element = input.current
    const box = composerContainer(element)
    const place = () => {
      const rect = box.getBoundingClientRect()
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      const width = Math.max(0, Math.min(760, viewportWidth - 24, Math.max(300, rect.width)))
      const spaceAbove = rect.top - 12
      const spaceBelow = viewportHeight - rect.bottom - 12
      const above = spaceAbove >= 220 || spaceAbove >= spaceBelow
      const space = above ? spaceAbove : spaceBelow
      setPlacement({
        left: Math.max(12, Math.min(rect.left, viewportWidth - width - 12)),
        width,
        edge: above ? viewportHeight - rect.top + 8 : rect.bottom + 8,
        above,
        maxHeight: Math.max(160, Math.min(390, space)),
      })
    }
    const outside = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && !element.contains(target) && !popup.current?.contains(target)) {
        closeRef.current()
      }
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    document.addEventListener('pointerdown', outside, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      document.removeEventListener('pointerdown', outside, true)
    }
  }, [input, visible])

  useEffect(() => {
    if (!visible) return
    popup.current?.querySelector('.ent-slash-list [aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [slash.activeIndex, slash.activeTab, visible])

  const indexMap = useMemo(() => new Map(slash.items.map((item, index) => [item.key, index])), [slash.items])
  const errorText = slash.skills.error || slash.tools.error
  const loadingInitial = (slash.skills.loading && !slash.skills.items.length) || (slash.tools.loading && !slash.tools.connectorStates.size)
  const queryTerm = query?.query ?? ''
  const restoreFocus = () => input.current?.focus()

  return <>
    {visible && placement && host && createPortal(
      <div
        ref={popup}
        className="ent-slash-popup"
        style={{
          left: placement.left,
          width: placement.width,
          maxHeight: placement.maxHeight,
          ...(placement.above ? { bottom: placement.edge } : { top: placement.edge }),
        }}
      >
        <div className="ent-slash-header">
          <div className="ent-slash-tabs" role="tablist" aria-label="快捷分类">
            {slash.availableTabs.map(tab => {
              const count = tab === 'all' ? slash.counts.all
                : tab === 'skill' ? slash.counts.skill
                : tab === 'tool' ? slash.counts.tool
                : slash.counts.command
              return (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  tabIndex={-1}
                  className="ent-slash-tab"
                  aria-selected={slash.activeTab === tab}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => slash.setActiveTab(tab)}
                >
                  <span>{TAB_LABELS[tab]}</span>
                  <span className="ent-slash-tab-count">{count}</span>
                </button>
              )
            })}
          </div>
          <div className="ent-slash-header-status">
            {(slash.skills.loading || slash.skills.searching || slash.tools.loading) && (
              <LoaderCircle size={13} className="spin" aria-hidden />
            )}
            {queryTerm ? <span className="ent-slash-query-pill" title={`/${queryTerm}`}>/{queryTerm}</span> : null}
          </div>
        </div>

        {errorText ? (
          <div className="ent-slash-banner" role="alert">
            <span>{errorText}</span>
            <button
              type="button"
              tabIndex={-1}
              onMouseDown={event => event.preventDefault()}
              onClick={() => { slash.skills.retry(); slash.tools.refresh() }}
            >
              <RefreshCw size={11} aria-hidden />重试
            </button>
          </div>
        ) : null}

        <div id={slash.id} role="listbox" aria-label="技能、工具与指令" className="ent-slash-list">
          {loadingInitial && !slash.items.length ? (
            <div className="ent-slash-loading-row" role="status">
              <LoaderCircle size={14} className="spin" aria-hidden />
              <span>正在加载技能与工具…</span>
            </div>
          ) : !slash.items.length ? (
            <div className="ent-slash-empty" role="status">
              <p>{queryTerm ? `未找到与「${queryTerm}」匹配的技能或工具` : '暂无可用的技能或工具'}</p>
            </div>
          ) : (
            slash.groups.map(group => {
              const sectionCount = group.kind === 'skill' && !queryTerm && slash.skills.total > group.items.length
                ? slash.skills.total
                : group.items.length
              return (
                <div key={group.kind} className="ent-slash-section" role="group" aria-label={SECTION_LABELS[group.kind]}>
                  <div className="ent-slash-section-title" aria-hidden="true">
                    <span>{SECTION_LABELS[group.kind]} ({sectionCount})</span>
                    {group.kind === 'skill' && slash.skills.loading ? <LoaderCircle size={11} className="spin" /> : null}
                  </div>
                  {group.items.map(entry => {
                    const index = indexMap.get(entry.key) ?? 0
                    const active = index === slash.activeIndex
                    const pinned = slash.pinnedKeys.has(entry.key)
                    return (
                      <div
                        key={entry.key}
                        id={`${slash.id}-${index}`}
                        role="option"
                        aria-selected={active}
                        aria-disabled={entry.disabled || undefined}
                        className={`ent-slash-row${entry.disabled ? ' is-disabled' : ''}`}
                        onMouseDown={event => event.preventDefault()}
                        onPointerMove={event => {
                          if (lastPointer.current && lastPointer.current.x === event.clientX && lastPointer.current.y === event.clientY) return
                          lastPointer.current = { x: event.clientX, y: event.clientY }
                          slash.activate(index)
                        }}
                        onClick={() => { void slash.execute(entry) }}
                      >
                        <div className="ent-slash-row-main">
                          <SlashItemIcon entry={entry} />
                          <div className="ent-slash-copy">
                            <strong className="ent-slash-name" title={entry.name}>
                              <Highlighted text={entry.name} query={queryTerm} />
                            </strong>
                            {entry.description ? (
                              <span className="ent-slash-desc" title={entry.description}>
                                <Highlighted text={entry.description} query={queryTerm} />
                              </span>
                            ) : null}
                          </div>
                        </div>
                        <div className="ent-slash-meta">
                          {entry.badge ? (
                            <span className={`ent-slash-badge is-${entry.badgeTone ?? 'muted'}`}>
                              {entry.selected ? <Check size={11} aria-hidden /> : entry.badgeTone === 'ready' ? <span className="ent-slash-dot" aria-hidden /> : null}
                              {entry.badge}
                            </span>
                          ) : null}
                          {entry.pinnable ? (
                            <button
                              type="button"
                              tabIndex={-1}
                              className="ent-slash-pin"
                              aria-pressed={pinned}
                              aria-label={pinned ? `取消置顶 ${entry.name}` : `置顶 ${entry.name}`}
                              title={pinned ? '取消置顶' : '置顶'}
                              onMouseDown={event => { event.preventDefault(); event.stopPropagation() }}
                              onClick={event => {
                                event.stopPropagation()
                                slash.activateKey(entry.key)
                                slash.togglePin(entry.key)
                              }}
                            >
                              <Pin size={13} aria-hidden />
                            </button>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )
            })
          )}
        </div>

        <footer className="ent-slash-footer">
          <div className="ent-slash-hints">
            <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
            <span><kbd>↵</kbd> 确认</span>
            {slash.availableTabs.length > 1 ? <span><kbd>Tab</kbd> 分类</span> : null}
            <span><kbd>Esc</kbd> 关闭</span>
          </div>
          {slash.skills.total > slash.skills.items.length ? (
            <span className="ent-slash-more-hint">共 {slash.skills.total} 项技能，输入关键词检索更多</span>
          ) : null}
        </footer>
      </div>,
      host,
    )}

    {slash.connectDialog === 'github' ? (
      <SlashConnectDialog
        id="github"
        onClose={slash.closeConnectDialog}
        onConnected={() => slash.completePendingConnect('github')}
        restoreFocus={restoreFocus}
      />
    ) : null}
    {slash.connectDialog === 'wangdiantong' ? (
      <SlashConnectDialog
        id="wangdiantong"
        onClose={slash.closeConnectDialog}
        onConnected={() => slash.completePendingConnect('wangdiantong')}
        restoreFocus={restoreFocus}
      />
    ) : null}
    {slash.connectDialog === 'yutong' ? (
      <SlashConnectDialog
        id="yutong"
        onClose={slash.closeConnectDialog}
        onConnected={() => slash.completePendingConnect('yutong')}
        restoreFocus={restoreFocus}
      />
    ) : null}
    {slash.connectDialog === 'mail-assistant' ? (
      <SlashConnectDialog
        id="mail-assistant"
        onClose={slash.closeConnectDialog}
        onConnected={() => slash.completePendingConnect('mail-assistant')}
        restoreFocus={restoreFocus}
      />
    ) : null}
    {slash.connectDialog === 'qqmail' ? (
      <SlashConnectDialog
        id="qqmail"
        onClose={slash.closeConnectDialog}
        onConnected={() => slash.completePendingConnect('qqmail')}
        restoreFocus={restoreFocus}
      />
    ) : null}
    <Dialog.Root open={slash.connectDialog === 'manage'} onOpenChange={open => { if (!open) slash.closeConnectDialog() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="sep-composer-connectors-overlay" />
        <Dialog.Content
          className="sep-composer-connectors-dialog"
          aria-describedby={undefined}
          onKeyDown={event => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); slash.closeConnectDialog() }
            else if (event.key === 'Tab') event.stopPropagation()
          }}
          onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}
        >
          <div className="sep-composer-connectors-heading">
            <Dialog.Title>管理连接器</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" aria-label="关闭连接器管理" title="关闭"><X size={18} aria-hidden /></button>
            </Dialog.Close>
          </div>
          {slash.connectDialog === 'manage' ? (
            <Suspense fallback={<p role="status">加载中…</p>}><ConnectorsPage /></Suspense>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>
}

function SlashConnectDialog({ id, onClose, onConnected, restoreFocus }: {
  id: 'github' | 'wangdiantong' | 'yutong' | 'mail-assistant' | 'qqmail'
  onClose: () => void
  onConnected: () => void
  restoreFocus: () => void
}) {
  const connection = useConnectors(id)
  if (id === 'github') {
    return (
      <GitHubConnectDialog
        busy={connection.busy}
        error={connection.error}
        onClose={onClose}
        restoreFocus={restoreFocus}
        onConnect={async credentials => {
          const ok = await connection.connect(credentials)
          if (ok) onConnected()
          return ok
        }}
      />
    )
  }
  if (id === 'wangdiantong') {
    return (
      <WangdiantongConnectDialog
        busy={connection.busy}
        error={connection.error}
        onClose={onClose}
        restoreFocus={restoreFocus}
        onConnect={async credentials => {
          const ok = await connection.connect(credentials)
          if (ok) onConnected()
          return ok
        }}
      />
    )
  }
  if (id === 'yutong') {
    return (
      <YutongConnectDialog
        busy={connection.busy}
        error={connection.error}
        onClose={onClose}
        restoreFocus={restoreFocus}
        onConnect={async credentials => {
          const ok = await connection.connect(credentials)
          if (ok) onConnected()
          return ok
        }}
      />
    )
  }
  if (id === 'mail-assistant') {
    return (
      <MailAssistantConnectDialog
        busy={connection.busy}
        error={connection.error}
        onClose={onClose}
        restoreFocus={restoreFocus}
        onConnect={async credentials => {
          const ok = await connection.connect(credentials)
          if (ok) onConnected()
          return ok
        }}
      />
    )
  }
  return (
    <QQMailConnectDialog
      busy={connection.busy}
      error={connection.error}
      onClose={onClose}
      restoreFocus={restoreFocus}
      onConnect={async credentials => {
        const ok = await connection.connect(credentials)
        if (ok) onConnected()
        return ok
      }}
    />
  )
}

export function ComposerSkillChips({ skillIds = EMPTY_IDS, scopeKey, disabled = false, onRemove }: {
  skillIds?: readonly string[]
  scopeKey?: string
  disabled?: boolean
  onRemove: (id: string) => void
}): React.JSX.Element | null {
  const mediaScope = useContext(MediaPreferenceScopeContext)
  const resolvedScope = scopeKey ?? (mediaScope ? `${mediaScope.enterpriseId}:${mediaScope.memberId}` : undefined)
  const known = useKnownStandaloneSkills(resolvedScope)
  if (!skillIds.length) return null
  return (
    <div className="ent-slash-skill-chips" aria-label="已选技能">
      {skillIds.map(id => {
        const name = known.get(id)?.name ?? id
        return (
          <span key={id} className="ent-slash-skill-chip" title={known.get(id)?.description || name}>
            <Sparkles size={12} aria-hidden />
            <span>{name}</span>
            <button
              type="button"
              disabled={disabled}
              aria-label={`移除技能 ${name}`}
              title={`移除技能 ${name}`}
              onClick={() => onRemove(id)}
            >
              <X size={12} aria-hidden />
            </button>
          </span>
        )
      })}
    </div>
  )
}

const EMPTY_IDS: readonly string[] = []
