/* global window, document */
import assert from 'node:assert/strict'
import { log } from 'node:console'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const outDir = process.env.IMAGE_COPY_SCREENSHOT_DIR
if (outDir) mkdirSync(outDir, { recursive: true })

const server = await createServer({ configFile: 'vite.preview.config.ts', logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: false } })
let browser
try {
  await server.listen()
  const origin = server.resolvedUrls.local[0]
  const main = await (await fetch(new URL('main.tsx', origin))).text()
  const entry = main.slice(0, main.indexOf('import App from'))
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 960, height: 680 } })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))

  await page.route(/\/main\.tsx(?:\?.*)?$/, route => route.fulfill({ contentType: 'text/javascript', body: `${entry}
    import '/index.css';
    import '/styles/enterprise.css';
    import '/components/workspace/result-file-card.css';
    import { FeedbackProvider } from '/components/feedback/FeedbackProvider.tsx';
    import { ImagePreviewCopyButton, useImagePreviewCopy } from '/components/ContentCopyMenu.tsx';

    window.copyBehavior = 'ok';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        write: async items => {
          if (window.copyBehavior === 'fail') throw new Error('clipboard denied');
          return items;
        },
      },
    });

    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 400;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#1e3557'; ctx.fillRect(0, 0, 640, 400);
    ctx.fillStyle = '#ffffff'; ctx.font = 'bold 28px sans-serif'; ctx.fillText('销售数据可视化看板', 180, 210);
    const dataUrl = canvas.toDataURL('image/png');

    function Demo() {
      const dialog = React.useRef(null);
      const [dark, setDark] = React.useState(false);
      window.setDark = setDark;
      const { imageProps, copyButtonProps, copyState, menu } = useImagePreviewCopy(dataUrl);
      React.useEffect(() => { dialog.current?.showModal(); }, []);
      return React.createElement('div', { className: 'ent-shell' + (dark ? ' dark' : '') },
        React.createElement('dialog', { ref: dialog, className: 'result-image-dialog', 'aria-label': '图片预览 销售数据可视化看板.png' },
          React.createElement('div', { className: 'result-image-heading' },
            React.createElement('strong', null, '销售数据可视化看板.png'),
            React.createElement('div', { className: 'result-image-actions' },
              React.createElement(ImagePreviewCopyButton, { className: 'ent-icon-btn', copyButtonProps, copyState }),
              React.createElement('button', { type: 'button', className: 'ent-icon-btn', 'aria-label': '关闭图片预览' }, '×'),
            ),
          ),
          React.createElement('img', { ...imageProps, src: dataUrl, alt: '销售数据可视化看板.png' }),
          menu,
        ),
      );
    }

    ReactDOM.createRoot(document.getElementById('root')).render(
      React.createElement(FeedbackProvider, null, React.createElement(Demo)),
    );
  ` }))

  await page.goto(origin)
  const copyBtn = page.getByRole('button', { name: '复制图片', exact: true })
  const closeBtn = page.getByRole('button', { name: '关闭图片预览', exact: true })
  await copyBtn.waitFor({ state: 'visible', timeout: 10000 }).catch(error => {
    throw new Error(`${error.message}; page errors: ${errors.join('; ')}`)
  })
  await page.waitForFunction(() => !document.querySelector('button[aria-label="复制图片"]')?.disabled)

  const closeBefore = await closeBtn.boundingBox()

  // 1. Hover tooltip
  await copyBtn.hover()
  await page.waitForTimeout(160)
  if (outDir) await page.screenshot({ path: join(outDir, 'image-copy-hover.png') })

  // 2. Click copy -> success pill & zero layout shift
  await copyBtn.click()
  await page.getByRole('status').filter({ hasText: '已复制图片' }).waitFor({ state: 'visible' })
  const closeAfter = await closeBtn.boundingBox()
  assert.equal(closeBefore.x, closeAfter.x, 'close button must not shift horizontally')
  assert.equal(closeBefore.y, closeAfter.y, 'close button must not shift vertically')
  await page.waitForTimeout(160)
  if (outDir) await page.screenshot({ path: join(outDir, 'image-copy-success-light.png') })

  // 3. Dark mode copy success
  await page.evaluate(() => window.setDark(true))
  await copyBtn.click()
  await page.getByRole('status').filter({ hasText: '已复制图片' }).waitFor({ state: 'visible' })
  await page.waitForTimeout(160)
  if (outDir) await page.screenshot({ path: join(outDir, 'image-copy-success-dark.png') })

  // 4. Failure feedback inside top-layer dialog
  await page.evaluate(() => { window.copyBehavior = 'fail' })
  await copyBtn.click()
  await page.getByRole('alert').filter({ hasText: '复制失败，请重试' }).waitFor({ state: 'visible' })
  await page.waitForTimeout(160)
  if (outDir) await page.screenshot({ path: join(outDir, 'image-copy-fail-dark.png') })

  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`)
  log('PASS image copy feedback: hover hint, copied badge, zero layout shift, dark mode, failure alert')
} finally {
  if (browser) await browser.close()
  await server.close()
}
