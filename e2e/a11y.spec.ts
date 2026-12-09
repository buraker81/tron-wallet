import { test, expect, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

// W43 (ADR 0040): axe-core over every tab group, tab and modal, in the light and dark project (playwright.config.ts).
// serious / critical violations fail the test; moderate / minor ones are printed (A11Y_REPORT=1) and listed in the ADR.
// A11Y_SOFT=1 collects everything without failing (used to write the ADR).
const GROUPS = 5
const ADDR = 'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA'
const soft = !!process.env.A11Y_SOFT

async function open(page: Page, url = '/') {
  await page.goto(url)
  await expect(page.locator('nav[aria-label="tab groups"]')).toBeVisible()
}

async function scan(page: Page, where: string) {
  await page.waitForTimeout(300)
  const res = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze()
  const hard: string[] = []
  for (const v of res.violations) {
    const line = `${where} | ${v.impact} | ${v.id} | ${v.nodes.length} | ${v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(' ; ')}`
    if (process.env.A11Y_REPORT) console.log('A11Y ' + line)
    if (v.impact === 'serious' || v.impact === 'critical') hard.push(line)
  }
  if (!soft) expect(hard, hard.join('\n')).toEqual([])
}

for (let g = 0; g < GROUPS; g++) {
  test(`axe: tab group ${g + 1}`, async ({ page }, info) => {
    test.setTimeout(120_000)
    await open(page)
    await page.locator('nav[aria-label="tab groups"] button').nth(g).click()
    const tabs = page.locator('nav[aria-label="tabs"] button')
    const n = await tabs.count()
    for (let j = 0; j < n; j++) {
      await tabs.nth(j).click()
      const name = (await tabs.nth(j).innerText()).trim()
      await scan(page, `${info.project.name} tab ${name}`)
    }
  })
}

test('axe: shell with onboarding empty state', async ({ page }, info) => {
  await page.goto('/?mock=empty')
  await expect(page.getByRole('region', { name: 'get started' })).toBeVisible()
  await scan(page, `${info.project.name} empty onboarding`)
  await page.getByRole('region', { name: 'get started' }).getByRole('button', { name: 'create vault' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await scan(page, `${info.project.name} modal vault create`)
})

test('axe: send form with estimate, pasted request and result', async ({ page }, info) => {
  await open(page)
  await page.locator('.form input[placeholder="T..."]').fill(ADDR)
  await page.locator('.form input[placeholder="0.0"]').fill('1')
  await expect(page.locator('.estimate-total')).toBeVisible({ timeout: 5000 })
  await scan(page, `${info.project.name} send with estimate`)
  await page.getByRole('button', { name: 'Send TRX' }).click()
  await page.getByRole('button', { name: 'confirm and sign' }).click()
  await expect(page.locator('.log .log-row').first()).toBeVisible()
  await scan(page, `${info.project.name} send after result`)
})

test('axe: mainnet network', async ({ page }, info) => {
  await open(page)
  await page.locator('nav.seg button', { hasText: 'mainnet' }).click()
  await expect(page.locator('.mainnet-bar')).toBeVisible()
  await scan(page, `${info.project.name} mainnet`)
})

const MODALS: { name: string; open: (p: Page) => Promise<void> }[] = [
  { name: 'settings', open: (p) => p.getByRole('button', { name: 'settings', exact: true }).click() },
  { name: 'tokens', open: (p) => p.getByRole('button', { name: 'tokens', exact: true }).click() },
  { name: 'contacts', open: (p) => p.getByRole('button', { name: 'contacts', exact: true }).click() },
  { name: 'nodes', open: (p) => p.getByRole('button', { name: 'nodes', exact: true }).click() },
  { name: 'receive', open: (p) => p.getByRole('button', { name: /receive/ }).first().click() },
  { name: 'palette', open: (p) => p.keyboard.press('ControlOrMeta+k') },
  {
    name: 'review',
    open: async (p) => {
      await p.locator('.form input[placeholder="T..."]').fill(ADDR)
      await p.locator('.form input[placeholder="0.0"]').fill('1')
      await p.getByRole('button', { name: 'Send TRX' }).click()
      await expect(p.getByRole('button', { name: 'confirm and sign' })).toBeVisible()
    }
  }
]

for (const m of MODALS) {
  test(`axe: modal ${m.name}`, async ({ page }, info) => {
    await open(page)
    await m.open(page)
    await expect(page.locator('.modal, .palette-input').first()).toBeVisible()
    await scan(page, `${info.project.name} modal ${m.name}`)
  })
}

test('axe: insights with the counterparties section loaded', async ({ page }, info) => {
  await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(3).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'insights' }).click()
  await expect(page.locator('section.sec', { has: page.getByRole('heading', { name: 'counterparties' }) }).locator('tbody tr').first()).toBeVisible()
  await scan(page, `${info.project.name} insights counterparties`)
})

test('axe: settings with the diagnostics section loaded', async ({ page }, info) => {
  await open(page)
  await page.getByRole('button', { name: 'settings', exact: true }).click()
  await expect(page.getByRole('region', { name: 'diagnostics' }).getByTestId('diag-lag')).toContainText('max')
  await scan(page, `${info.project.name} settings diagnostics`)
})
