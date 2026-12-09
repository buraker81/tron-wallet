import { test, expect, type Page } from '@playwright/test'

const GROUPS = ['send', 'stake', 'tools', 'records', 'security']
const ADDR = 'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA'

async function open(page: Page): Promise<string[]> {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.goto('/')
  await expect(page.locator('nav[aria-label="tab groups"]')).toBeVisible()
  return errors
}

test('app loads and every group and tab renders without errors', async ({ page }) => {
  const errors = await open(page)
  const groups = page.locator('nav[aria-label="tab groups"] button')
  await expect(groups).toHaveCount(GROUPS.length)
  for (let i = 0; i < GROUPS.length; i++) {
    await groups.nth(i).click()
    await expect(groups.nth(i)).toHaveAttribute('aria-current', 'true')
    const tabs = page.locator('nav[aria-label="tabs"] button')
    const n = await tabs.count()
    expect(n).toBeGreaterThan(0)
    for (let j = 0; j < n; j++) {
      await tabs.nth(j).click()
      await expect(tabs.nth(j)).toHaveAttribute('aria-current', 'page')
      await expect(page.locator('.tab-body')).toBeVisible()
    }
  }
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})

test('keyboard shortcut switches group', async ({ page }) => {
  await open(page)
  await page.locator('body').click()
  await page.keyboard.press('ControlOrMeta+2')
  await expect(page.locator('nav[aria-label="tab groups"] button').nth(1)).toHaveAttribute('aria-current', 'true')
})

test('command palette opens, filters and navigates', async ({ page }) => {
  await open(page)
  await page.keyboard.press('ControlOrMeta+k')
  const input = page.locator('.palette-input')
  await expect(input).toBeVisible()
  await input.fill('history')
  await expect(page.locator('.palette-list').getByRole('option').first()).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.locator('nav[aria-label="tabs"] button[aria-current="page"]')).toHaveText('history')
  await expect(input).toBeHidden()
})

test('theme switch in settings flips the theme', async ({ page }) => {
  await open(page)
  const read = () => page.evaluate(() => document.documentElement.outerHTML.slice(0, 200) + document.body.className)
  const before = await read()
  // the theme switch lives in the settings modal (W18)
  await page.getByRole('button', { name: 'settings', exact: true }).click()
  const appearance = page.locator('.set-sec', { has: page.getByRole('heading', { name: 'appearance' }) })
  const off = appearance.locator('button:not(.on)')
  await off.click()
  expect(await read()).not.toBe(before)
})

test('send trx: review, confirm and sign, action log entry', async ({ page }) => {
  await open(page)
  await page.locator('.form input[placeholder="T..."]').fill(ADDR)
  await page.locator('.form input[placeholder="0.0"]').fill('1')
  const send = page.getByRole('button', { name: 'Send TRX' })
  await expect(send).toBeEnabled()
  await send.click()
  const confirm = page.getByRole('button', { name: 'confirm and sign' })
  await expect(confirm).toBeVisible()
  await confirm.click()
  await expect(page.locator('.log .log-row').first()).toContainText(/Send 1 TRX/)
})

test('payment request paste fills the send form', async ({ page }) => {
  await open(page)
  const to = page.locator('.form input[placeholder="T..."]')
  await to.fill(`tron:${ADDR}?amount=2.5`)
  await expect(page.locator('.form input[placeholder="0.0"]')).toHaveValue('2.5')
  await expect(to).toHaveValue(ADDR)
})

test('messages: sign, copy json, verify round trip (mock signatures)', async ({ page }) => {
  await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(2).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'messages' }).click()
  const sign = page.locator('section[aria-label="sign a message"]')
  await sign.locator('textarea').first().fill('login nonce 42')
  await sign.getByRole('button', { name: 'Sign message' }).click()
  const json = await sign.locator('textarea[aria-label="signed message json"]').inputValue()
  const verify = page.locator('section[aria-label="verify a message"]')
  await verify.locator('textarea').first().fill(json)
  await verify.getByRole('button', { name: 'Verify' }).click()
  await expect(verify.getByRole('status')).toContainText('the signature was made by this address')
})

test('messages: a ledger key signs on the device (prompt bar) and the result verifies', async ({ page }) => {
  await open(page)
  await page.evaluate(async () => {
    await (window as any).api.vaultCreate('pw')
    await (window as any).api.ledgerAdd(0, 'cold ledger')
  })
  await page.locator('nav[aria-label="tab groups"] button').nth(2).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'messages' }).click()
  const sign = page.locator('section[aria-label="sign a message"]')
  const v = await sign.locator('option', { hasText: 'cold ledger' }).getAttribute('value')
  await sign.locator('select').selectOption(v!)
  await sign.locator('textarea').first().fill('ledger login nonce 7')
  await sign.getByRole('button', { name: 'Sign message' }).click()
  await expect(page.locator('.ledger-bar')).toContainText('confirm the message on your ledger')
  const json = sign.locator('textarea[aria-label="signed message json"]')
  await expect(json).toBeVisible({ timeout: 8000 })
  await expect(page.locator('.ledger-bar')).toHaveCount(0)
  expect(JSON.parse(await json.inputValue())).toMatchObject({ message: 'ledger login nonce 7', standard: 'TIP-191' })
})

test('inbox shows pending items from the mock', async ({ page }) => {
  await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(2).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'sign-tx' }).click()
  await expect(page.getByRole('button', { name: /sign with my keys/ }).first()).toBeVisible()
})
