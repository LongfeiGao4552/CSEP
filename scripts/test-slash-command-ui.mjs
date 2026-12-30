/* global window, document */
// Real HomeAssistantCard slash command UI test with controlled IPC; does not contact a platform or run tasks.
import assert from 'node:assert/strict'
import { log } from 'node:console'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const screenshotDir = process.env.SLASH_SCREENSHOT_DIR
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true })

const server = await createServer({ configFile: 'vite.preview.config.ts', logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: false } })
let browser
try {
  await server.listen()
  const origin = server.resolvedUrls.local[0]
  const main = await (await fetch(new URL('main.tsx', origin))).text()
  const entry = main.slice(0, main.indexOf('import App from'))
  const pageErrors = []
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1200, height: 820 } })
  page.on('pageerror', error => pageErrors.push(error.message))

  await page.route(/\/main\.tsx(?:\?.*)?$/, route => route.fulfill({ contentType: 'text/javascript', body: `${entry}
    import '/index.css';
    import '/styles/enterprise.css';
    import '/styles/home-v2.css';
    import { FeedbackProvider } from '/components/feedback/FeedbackProvider.tsx';
    import { MediaPreferenceScopeContext } from '/components/workspace/media-preference-scope.tsx';
    import { HomeAssistantCard } from '/components/enterprise/home/HomeAssistantCard.tsx';
    import { useHomeDraftOwner } from '/features/enterprise/home-draft.ts';
    import { homePreviewEmployees } from '/preview/home-fixtures.ts';

    const skills = [
      { id: 'dingtalk-aicard', name: 'dingtalk-aicard', description: 'Create, edit, and validate DingTalk AI Card (A2UI) JSON files with native DWS commands.', status: 'SUBMITTED', currentRevision: 2, submittedRevision: 2, adoptedRevision: 2, canUse: true, usableRevision: 2 },
      { id: 'dingtalk-aisearch', name: 'dingtalk-aisearch', description: 'AI搜问：人员语义搜索、跨源主题检索与行为回溯。', status: 'SUBMITTED', currentRevision: 1, submittedRevision: 1, adoptedRevision: 1, canUse: true, usableRevision: 1 },
      { id: 'dingtalk-aitable', name: 'dingtalk-aitable', description: '管理和分析钉钉 AI 表格（多维表），包括 Base、数据表、字段、记录与视图。', status: 'SUBMITTED', currentRevision: 3, submittedRevision: 3, adoptedRevision: 3, canUse: true, usableRevision: 3 },
      { id: 'export-orders-xlsx', name: 'export-orders-xlsx', description: '按日期和店铺汇总导出电商订单明细到规范 Excel 工作簿。', status: 'SUBMITTED', currentRevision: 1, submittedRevision: 1, adoptedRevision: 1, canUse: true, usableRevision: 1 },
    ];
    let customMcps = [
      { id: 'team-search', name: '团队知识检索', enabled: false, origin: 'https://mcp.example.com', tools: [{ name: 'search_docs' }, { name: 'get_doc' }] },
      { id: 'erp-sync', name: 'ERP 库存助手', enabled: true, origin: 'https://erp.example.com', tools: [{ name: 'query_stock' }] },
    ];
    window.slashCalls = { submits: [], skillLists: 0, connectorStates: 0 };
    const attachmentItems = new Map();
    window.electronAPI = {
      standaloneSkill: async cmd => {
        if (cmd.action === 'list') {
          window.slashCalls.skillLists++;
          const q = (cmd.q || '').trim().toLowerCase();
          const filtered = q ? skills.filter(item => (item.name + ' ' + item.description).toLowerCase().includes(q)) : skills;
          return { success: true, data: { kind: 'list', data: { items: filtered, total: filtered.length, page: 1, limit: 20 } } };
        }
        return { success: true, data: { kind: 'done' } };
      },
      getConnectorState: async id => {
        window.slashCalls.connectorStates++;
        return { success: true, data: { id, status: (id === 'dingtalk' || id === 'database') ? 'connected' : 'disconnected' } };
      },
      manageCustomMcp: async action => {
        if (action.action === 'toggle') {
          customMcps = customMcps.map(item => item.id === action.id ? { ...item, enabled: action.enabled } : item);
        }
        return { success: true, data: customMcps };
      },
      beginAttachmentImport: async ({ target }) => {
        const id = 'session-1';
        attachmentItems.set(id, []);
        return { success: true, data: { sessionId: id, status: 'open', target, attachments: [] } };
      },
      selectAttachments: async () => ({ success: true, data: [] }),
      listAttachments: async ({ sessionId }) => ({ success: true, data: attachmentItems.get(sessionId) || [] }),
      removeAttachment: async () => ({ success: true }),
      cancelAttachmentImport: async () => ({ success: true }),
      bindAttachmentPaste: () => () => {},
    };

    function Harness() {
      const draft = useHomeDraftOwner();
      const [dark, setDark] = React.useState(false);
      window.setSlashTheme = next => setDark(next);
      const submit = async (id, text, options) => {
        window.slashCalls.submits.push({ id, text, options });
        return true;
      };
      return React.createElement(MediaPreferenceScopeContext.Provider, { value: { enterpriseId: 'ent-1', memberId: 'mem-1' } },
        React.createElement('div', { className: 'ent-shell' + (dark ? ' dark' : ''), style: { minHeight: '100vh', padding: '420px 64px 48px', background: dark ? '#1a1d26' : '#f7f3f4' } },
          React.createElement('main', { className: 'sep-home', style: { maxWidth: '860px', margin: '0 auto', padding: 0, display: 'block' } },
            React.createElement(HomeAssistantCard, { employees: homePreviewEmployees, draft, demo: false, busy: false, onCreate: () => {}, onManageConnectors: () => {}, onSubmit: submit }))));
    }
    ReactDOM.createRoot(document.getElementById('root')).render(
      React.createElement(React.StrictMode, null, React.createElement(FeedbackProvider, null, React.createElement(Harness)))
    );
  ` }))

  await page.goto(origin)
  const input = page.getByRole('textbox', { name: '工作需求' })
  await input.waitFor({ timeout: 10000 })

  // 1. Lazy loading: no skill or connector IPC calls before `/` is opened.
  assert.equal(await page.evaluate(() => window.slashCalls.skillLists), 0, 'skills must load lazily')
  assert.equal(await page.evaluate(() => window.slashCalls.connectorStates), 0, 'connectors must load lazily')

  // 2. Non-triggering safety for URLs, dates, and Chinese slash pairs.
  for (const text of ['https://example.com/path', '2026/12/30', '销售/库存对比']) {
    await input.fill(text)
    assert.equal(await page.getByRole('listbox', { name: '技能、工具与指令' }).count(), 0, `must not open for ${text}`)
  }

  // 3. Typing `/` opens the floating slash menu above the composer.
  await input.fill('')
  await input.type('/')
  const listbox = page.getByRole('listbox', { name: '技能、工具与指令' })
  await listbox.waitFor({ state: 'visible' })
  await listbox.getByText('dingtalk-aicard', { exact: true }).waitFor({ state: 'visible' })
  await listbox.getByText('钉钉', { exact: true }).waitFor({ state: 'visible' })
  await listbox.getByText('引用文件', { exact: true }).waitFor({ state: 'visible' })
  assert.equal(await page.getByRole('button', { name: '技能与工具快捷菜单' }).count(), 0, 'toolbar should not have extra slash trigger button')

  // Verify popup is positioned above the composer card.
  const geometry = await page.evaluate(() => {
    const pop = document.querySelector('.ent-slash-popup').getBoundingClientRect()
    const comp = document.querySelector('.sep-home-composer').getBoundingClientRect()
    return { popBottom: pop.bottom, compTop: comp.top, popWidth: pop.width }
  })
  assert.ok(geometry.popBottom <= geometry.compTop, `expected popup above composer (${JSON.stringify(geometry)})`)

  if (screenshotDir) {
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(screenshotDir, 'slash-light-open.png') })
  }

  // 4. Pinning moves an item to the top of its section and stays open.
  await page.getByRole('button', { name: '置顶 export-orders-xlsx' }).click()
  const firstOptionText = await listbox.locator('[role="option"]').first().textContent()
  assert.match(firstOptionText ?? '', /export-orders-xlsx/, 'pinned skill should float to top')
  assert.equal(await page.getByRole('button', { name: '取消置顶 export-orders-xlsx' }).getAttribute('aria-pressed'), 'true')

  // 5. Keyboard Enter selects the highlighted skill without submitting the form, strips `/`, and displays the skill chip.
  await input.press('Enter')
  assert.equal(await listbox.count(), 0, 'menu should close after selection')
  assert.equal(await input.inputValue(), '', 'slash trigger should be stripped cleanly')
  assert.equal(await page.evaluate(() => window.slashCalls.submits.length), 0, 'Enter in slash menu must not submit')
  await page.getByRole('button', { name: '移除技能 export-orders-xlsx' }).waitFor({ state: 'visible' })

  // 6. Typing search query `/ding` highlights and filters skills + connected DingTalk tool, then Tab switches category.
  await input.type('帮我处理 /ding')
  await listbox.waitFor({ state: 'visible' })
  await listbox.locator('mark.ent-slash-match').first().waitFor({ state: 'visible' })
  await input.press('Tab') // -> 技能
  assert.equal(await page.getByRole('tab', { name: /技能/ }).getAttribute('aria-selected'), 'true')
  await input.press('Tab') // -> 工具
  assert.equal(await page.getByRole('tab', { name: /工具/ }).getAttribute('aria-selected'), 'true')
  await listbox.getByText('钉钉', { exact: true }).waitFor({ state: 'visible' })
  await input.press('Enter')
  assert.equal(await input.inputValue(), '帮我处理 ', 'only /ding should be removed')
  await page.getByRole('button', { name: '移除钉钉连接器' }).waitFor({ state: 'visible' })

  // 7. Typing `/` in Dark theme opens menu & screenshot inspection.
  await page.evaluate(() => window.setSlashTheme(true))
  await input.type('/')
  await listbox.waitFor({ state: 'visible' })
  if (screenshotDir) {
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(screenshotDir, 'slash-dark-open.png') })
  }

  // 8. Escape closes menu cleanly and preserves text; enabling a disabled custom MCP works inline.
  await input.press('Escape')
  assert.equal(await listbox.count(), 0)
  await input.type('mcp')
  await input.fill('/团队')
  await listbox.waitFor({ state: 'visible' })
  await listbox.getByText('团队知识检索').click()
  await page.getByRole('button', { name: '移除团队知识检索连接器' }).waitFor({ state: 'visible' })

  // 9. Submitting forwards selected skill IDs and connector prefix!
  await input.fill('汇总今日订单并生成卡片')
  await page.getByRole('button', { name: '发送需求' }).click()
  const submits = await page.evaluate(() => window.slashCalls.submits)
  assert.equal(submits.length, 1)
  assert.deepEqual(submits[0].options.standaloneSkillIds, ['export-orders-xlsx'])
  assert.match(submits[0].text, /请使用自定义 MCP「团队知识检索」完成以下需求/)

  // 10. Narrow viewport verification
  await page.setViewportSize({ width: 520, height: 760 })
  await page.evaluate(() => window.setSlashTheme(false))
  await input.fill('/')
  await listbox.waitFor({ state: 'visible' })
  const narrowRect = await page.evaluate(() => {
    const pop = document.querySelector('.ent-slash-popup').getBoundingClientRect()
    return { left: pop.left, right: pop.right, width: window.innerWidth }
  })
  assert.ok(narrowRect.left >= 8 && narrowRect.right <= narrowRect.width - 8, `popup must fit narrow viewport: ${JSON.stringify(narrowRect)}`)
  if (screenshotDir) {
    await page.waitForTimeout(180)
    await page.screenshot({ path: join(screenshotDir, 'slash-narrow-light.png') })
  }

  assert.deepEqual(pageErrors, [], `unexpected renderer errors: ${pageErrors.join('; ')}`)
  log('PASS slash command UI: lazy loading, non-trigger safety, pin persistence, keyboard navigation, skill chips, connector/MCP selection, light/dark themes, narrow viewport')
} finally {
  if (browser) await browser.close()
  await server.close()
}
