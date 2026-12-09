import { test, expect, type Page } from '@playwright/test'

// W43 (ADR 0040): keyboard-only paths. No mouse clicks after the page has loaded.
const ADDR = 'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA'

async function open(page: Page) {
  await page.goto('/')
  await expect(page.locator('nav[aria-label="tab groups"]')).toBeVisible()
}

/** a visible focus indicator: outline or border change on the focused element */
async function hasFocusRing(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null
    if (!el || el === document.body) return false
    const cs = getComputedStyle(el)
    return cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 1
  })
}

test('keyboard only: fill the send form, open the review, cancel, focus returns to the send button', async ({ page }) => {
  await open(page)
  const to = page.locator('.form input[placeholder="T..."]')
  await to.focus()
  await page.keyboard.type(ADDR)
  expect(await hasFocusRing(page)).toBe(true)
  const amount = page.locator('.form input[placeholder="0.0"]')
  // Tab until the amount field (the address input may own helper buttons), bounded
  for (let i = 0; i < 6 && !(await amount.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab')
  await expect(amount).toBeFocused()
  await page.keyboard.type('1')
  const send = page.getByRole('button', { name: 'Send TRX' })
  await expect(send).toBeEnabled()
  for (let i = 0; i < 30 && !(await send.evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press('Tab')
    expect(await hasFocusRing(page)).toBe(true)
  }
  await expect(send).toBeFocused()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAccessibleName(/.+/)
  // focus is inside, Tab cycles inside; reach "cancel" and press it
  const cancel = dialog.getByRole('button', { name: /cancel|reject|no/i }).first()
  for (let i = 0; i < 30 && !(await cancel.evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true)
  }
  await expect(cancel).toBeFocused()
  expect(await hasFocusRing(page)).toBe(true)
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect(send).toBeFocused()
})

test('keyboard only: the review confirms with Enter and the result lands in the live log', async ({ page }) => {
  await open(page)
  await page.locator('.form input[placeholder="T..."]').fill(ADDR)
  await page.locator('.form input[placeholder="0.0"]').fill('1')
  const send = page.getByRole('button', { name: 'Send TRX' })
  await expect(send).toBeEnabled()
  await send.focus()
  await page.keyboard.press('Enter')
  const confirm = page.getByRole('button', { name: 'confirm and sign' })
  await expect(confirm).toBeVisible()
  await confirm.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('log', { name: 'transaction log' }).locator('.log-row').first()).toContainText(/Send 1 TRX/)
})

test('keyboard only: settings open and close, theme toggle announces its state', async ({ page }) => {
  await open(page)
  const opener = page.getByRole('button', { name: 'settings', exact: true })
  await opener.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const dark = dialog.getByRole('button', { name: 'dark', exact: true })
  await dark.focus()
  await expect(dark).toHaveAttribute('aria-pressed', /true|false/)
  await page.keyboard.press('Space')
  await expect(dark).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(opener).toBeFocused()
})

test('keyboard only: command palette opens, filters, selects with arrows, runs and closes', async ({ page }) => {
  await open(page)
  await page.locator('body').press('ControlOrMeta+k')
  const input = page.getByRole('combobox', { name: 'command' })
  await expect(input).toBeFocused()
  await page.keyboard.type('s')
  const first = page.getByRole('listbox', { name: 'commands' }).getByRole('option').first()
  await expect(first).toBeVisible()
  await expect(input).toHaveAttribute('aria-activedescendant', /palette-opt-0/)
  await page.keyboard.press('ArrowDown')
  await expect(input).toHaveAttribute('aria-activedescendant', /palette-opt-1/)
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await expect(input).toHaveCount(0)
  await expect(input).toHaveCount(0)
  // Escape closes the palette without running anything
  await page.keyboard.press('ControlOrMeta+k')
  await expect(input).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(input).toHaveCount(0)
})

test('every interactive element in the shell shows a focus ring', async ({ page }) => {
  await open(page)
  const missing: string[] = []
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab')
    if (await page.evaluate(() => document.activeElement === document.body)) continue // wrapped around
    if (!(await hasFocusRing(page))) {
      missing.push(await page.evaluate(() => {
        const el = document.activeElement as HTMLElement
        return `${el.tagName.toLowerCase()}.${el.className} "${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 30)}"`
      }))
    }
  }
  expect(missing).toEqual([])
})
