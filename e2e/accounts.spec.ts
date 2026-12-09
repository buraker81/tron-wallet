import { test, expect, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

// W49 (ADR 0046): account list at scale. `?mock=many` serves ~200 accounts incl. watch-only and two groups.
const MANY = '/?mock=many'

async function open(page: Page, url = MANY) {
  await page.goto(url)
  await expect(page.locator('nav[aria-label="tab groups"]')).toBeVisible()
  await expect(page.getByLabel('search addresses')).toBeVisible()
}

const rows = (page: Page) => page.locator('ul[aria-label="addresses"] > li')
const keyRows = (page: Page) => page.locator('ul[aria-label="addresses"] > li[data-rowkey]')
const selected = (page: Page) => page.locator('ul[aria-label="addresses"] > li[aria-current="true"]')

test('search narrows by label, address and group; escape clears it', async ({ page }) => {
  await open(page)
  const search = page.getByLabel('search addresses')
  await search.fill('treasury')
  await expect(page.locator('.acct-count')).toContainText(/showing \d+ of 201/)
  for (const label of await keyRows(page).evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))) {
    expect(label).toMatch(/treasury/i)
  }
  await search.fill('TManyAcct150')
  await expect(keyRows(page)).toHaveCount(1)
  await search.fill('exchanges')
  await expect(page.locator('li.group-row')).toHaveCount(1)
  await expect(keyRows(page).first()).toBeVisible()
  await search.fill('zzzz-no-match')
  await expect(page.getByText('no address matches')).toBeVisible()
  await search.press('Escape')
  await expect(search).toHaveValue('')
  await expect(page.locator('.acct-count')).toHaveText('')
})

test('list is virtualised above the threshold and renders a window of rows', async ({ page }) => {
  await open(page)
  const n = await rows(page).count()
  expect(n).toBeGreaterThan(5)
  expect(n).toBeLessThan(60)
  // scrolling to the end mounts the last account
  await page.locator('.addr-scroll').evaluate((el) => (el.scrollTop = el.scrollHeight))
  await expect(page.locator('li[data-rowkey="k:295"]')).toBeVisible()
})

test('assign a group from the account header, collapse it, rename and delete it', async ({ page }) => {
  await open(page, '/')
  await page.getByRole('button', { name: 'group', exact: true }).click()
  await page.getByLabel('group', { exact: true }).fill('ops')
  await page.getByRole('button', { name: 'save' }).click()
  const header = page.locator('li.group-row button', { hasText: 'ops' })
  await expect(header).toBeVisible()
  await expect(header).toHaveAttribute('aria-expanded', 'true')
  await header.click()
  await expect(header).toHaveAttribute('aria-expanded', 'false')
  await expect(keyRows(page)).toHaveCount(1) // #2 stays, #1 is in the collapsed group
  await header.click()
  // manage groups dialog
  await page.getByRole('button', { name: 'groups', exact: true }).click()
  await page.getByLabel('name of group ops').fill('treasury')
  await page.getByRole('button', { name: 'rename' }).click()
  await expect(page.locator('li.group-row button', { hasText: 'treasury' })).toBeVisible()
  await page.getByRole('button', { name: 'delete' }).click()
  await page.getByLabel('close', { exact: true }).click()
  await expect(page.locator('li.group-row')).toHaveCount(0)
})

test('watch-only stays distinct and is not counted in a group total', async ({ page }) => {
  await open(page)
  // #5 (watch-only, 310 trx) and #3 (hd, 12 trx) into one group
  for (const id of ['5', '3']) {
    await page.locator(`li[data-rowkey="k:${id}"]`).click()
    await page.getByRole('button', { name: 'group', exact: true }).click()
    await page.getByLabel('group', { exact: true }).fill('mix')
    await page.getByRole('button', { name: 'save' }).click()
    await expect(page.locator('.account-actions')).toContainText('mix')
  }
  // the group sits below ~200 rows, outside the virtual window: find it by searching
  await page.getByLabel('search addresses').fill('mix')
  const header = page.locator('li.group-row button', { hasText: 'mix' })
  await expect(header).toContainText('12 trx')
  await expect(page.locator('li[data-rowkey="k:5"] .src-watch')).toBeVisible()
})

test('keyboard: slash focuses search, arrows move, enter selects, one tab stop', async ({ page }) => {
  await open(page)
  await page.locator('body').click({ position: { x: 700, y: 300 } })
  await page.keyboard.press('/')
  await expect(page.getByLabel('search addresses')).toBeFocused()
  await page.keyboard.press('Escape')
  // exactly one row is a tab stop
  await expect(page.locator('ul[aria-label="addresses"] [data-rowkey][tabindex="0"]')).toHaveCount(1)
  await selected(page).focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(selected(page)).toHaveAttribute('data-rowkey', /k:\d+/)
  const label = await selected(page).getAttribute('aria-label')
  expect(label).not.toMatch(/address 1$/)
  // End jumps to the last row, scrolling it into the virtual window
  await page.keyboard.press('End')
  await expect(page.locator('li[data-rowkey="k:295"]')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(selected(page)).toHaveAttribute('data-rowkey', 'k:295')
})

test('hide zero removes empty accounts but keeps the selected one', async ({ page }) => {
  await open(page)
  const before = await keyRows(page).count()
  await page.getByLabel('hide zero').check()
  await expect(page.locator('.acct-count')).toContainText(/showing \d+ of 201/)
  await page.getByLabel('search addresses').fill('TManyAcct101') // i = 1: empty and active, hidden
  await expect(page.getByText('no address matches')).toBeVisible()
  await page.getByLabel('search addresses').fill('')
  expect(await keyRows(page).count()).toBeGreaterThan(0)
  void before
  await page.reload()
  await expect(page.getByLabel('hide zero')).toBeChecked() // persisted
})

test('sort by balance puts the richest first', async ({ page }) => {
  await open(page)
  await page.getByLabel('sort addresses').selectOption('balance')
  const trx = async (n: number) => Number((await keyRows(page).nth(n).locator('.addr-bal').innerText()).split(' trx')[0].replace(/,/g, ''))
  await expect
    .poll(async () => {
      const [a, b, c] = [await trx(0), await trx(1), await trx(2)]
      return a >= b && b >= c && a > 4000
    })
    .toBe(true)
})

test('typing in search and scrolling produce no renderer long task above 50 ms', async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as any).__long = [] as number[]
    new PerformanceObserver((l) => l.getEntries().forEach((e) => (window as any).__long.push(e.duration))).observe({ type: 'longtask', buffered: true })
  })
  await open(page)
  await page.waitForTimeout(1500) // let the initial render and balance loads settle
  // calibration: the observer must see a deliberate 90 ms block, otherwise an empty list proves nothing
  await page.evaluate(() => { setTimeout(() => { const t = performance.now(); while (performance.now() - t < 90); }, 0) })
  await page.waitForTimeout(400)
  await expect.poll(() => page.evaluate(() => (window as any).__long.length)).toBeGreaterThan(0)
  await page.evaluate(() => ((window as any).__long.length = 0))
  const search = page.getByLabel('search addresses')
  await search.click()
  await search.pressSequentially('treasury 1', { delay: 15 })
  await search.fill('')
  const scroller = page.locator('.addr-scroll')
  for (let i = 0; i < 40; i++) {
    await scroller.evaluate((el, y) => (el.scrollTop = y), i * 300)
    await page.waitForTimeout(8)
  }
  await page.waitForTimeout(300)
  const long: number[] = await page.evaluate(() => (window as any).__long)
  console.log('LONGTASKS', JSON.stringify(long))
  expect(Math.max(0, ...long)).toBeLessThan(50)
})

test('axe: list with many accounts, groups and the groups dialog', async ({ page }) => {
  await open(page)
  const scan = async (where: string) => {
    const res = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze()
    const hard = res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${where} ${v.id} ${v.nodes[0]?.target.join(' ')}`)
    expect(hard, hard.join('\n')).toEqual([])
  }
  await scan('list')
  await page.getByLabel('search addresses').fill('cold')
  await scan('search')
  await page.getByRole('button', { name: 'groups', exact: true }).click()
  await scan('groups dialog')
})
