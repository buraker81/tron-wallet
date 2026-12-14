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

// ---- W26: onboarding, modal keyboard behaviour, keyboard-only navigation (ADR 0024) ----

test('onboarding shows in the empty mock, can be dismissed and re-opened from settings', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto('/?mock=empty')
  const panel = page.getByRole('region', { name: 'get started' })
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('create a vault')
  await expect(panel).toContainText('trongrid api key')
  await panel.getByRole('button', { name: 'dismiss' }).click()
  await expect(panel).toBeHidden()
  // dismissal leaves an empty state that says what to do next
  await expect(page.getByText('no addresses yet')).toBeVisible()
  await page.reload()
  await expect(page.getByText('no addresses yet')).toBeVisible()
  await expect(panel).toBeHidden()
  await page.getByRole('button', { name: 'settings', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'show get started' }).click()
  await expect(panel).toBeVisible()
  // the vault step opens the create dialog; Escape closes it
  await panel.getByRole('button', { name: 'create vault' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('onboarding is not shown when the wallet has keys', async ({ page }) => {
  await open(page)
  await expect(page.getByRole('region', { name: 'get started' })).toHaveCount(0)
})

test('escape closes modals and gives focus back', async ({ page }) => {
  await open(page)
  for (const name of ['settings', 'nodes', 'tokens', 'contacts']) {
    const opener = page.getByRole('button', { name, exact: true })
    await opener.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('aria-modal', 'true')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(opener).toBeFocused()
  }
})

test('keyboard only: arrow keys move through tab groups and tabs, dialog traps focus', async ({ page }) => {
  await open(page)
  const groups = page.locator('nav[aria-label="tab groups"] button')
  await groups.nth(0).focus()
  await page.keyboard.press('ArrowRight')
  await expect(groups.nth(1)).toBeFocused()
  await expect(groups.nth(1)).toHaveAttribute('aria-current', 'true')
  const tabs = page.locator('nav[aria-label="tabs"] button')
  await tabs.nth(0).focus()
  await page.keyboard.press('End')
  await expect(tabs.last()).toHaveAttribute('aria-current', 'page')
  await page.keyboard.press('Home')
  await expect(tabs.first()).toHaveAttribute('aria-current', 'page')
  // open settings with the keyboard: focus lands inside, Tab never leaves, Escape closes
  await page.getByRole('button', { name: 'settings', exact: true }).focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const inDialog = () => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab')
    expect(await inDialog()).toBe(true)
  }
  await page.keyboard.press('Shift+Tab')
  expect(await inDialog()).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('the log is a polite live region and the palette button has a name', async ({ page }) => {
  await open(page)
  await expect(page.getByRole('log', { name: 'transaction log' })).toHaveAttribute('aria-live', 'polite')
  await expect(page.getByRole('button', { name: 'command palette' })).toBeVisible()
})

test('nfts: add a collection, open an item, metadata needs a click, images stay off by default', async ({ page }) => {
  await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(0).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'nfts' }).click()
  await expect(page.getByText('no nft collections listed')).toBeVisible()
  await page.getByRole('button', { name: 'add a collection' }).click()
  await page.getByPlaceholder('T…').fill('TMstXVToe3fNVbPGr9Ep2Mx99x5aU83aan')
  await page.getByRole('button', { name: 'add', exact: true }).click()
  await page.getByRole('button', { name: 'AINFT #7' }).click()
  await expect(page.getByText('token uri: https://nft.example.com/meta/7.json')).toBeVisible()
  await expect(page.locator('img')).toHaveCount(0)
  await page.getByRole('button', { name: 'load metadata' }).click()
  await expect(page.getByText('Seventh of the series.')).toBeVisible()
  await expect(page.getByText('image not loaded')).toBeVisible()
  await expect(page.locator('img')).toHaveCount(0)
})

test('lookup: decodes a pasted tronscan link, flags poisoning, rejects junk and unknown txs', async ({ page }) => {
  await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(2).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'lookup' }).click()
  const input = page.getByLabel('transaction id or link')
  await input.fill('nope')
  await input.press('Enter')
  await expect(page.getByRole('alert')).toContainText('Not a transaction id')
  await input.fill('0'.repeat(64))
  await input.press('Enter')
  await expect(page.getByRole('alert')).toContainText('not found')
  await input.fill(`https://shasta.tronscan.org/#/transaction/${'b'.repeat(64)}`)
  await input.press('Enter')
  await expect(page.locator('.guard-item .guard-tag', { hasText: 'poisoning' })).toBeVisible()
  await expect(page.getByText('decoded with the contract ABI')).toBeVisible()
  await input.fill('e'.repeat(64))
  await input.press('Enter')
  await expect(page.locator('.guard-item .guard-tag', { hasText: 'approve' })).toBeVisible()
})

test('checkup: score, findings by severity, fix button opens the permissions tab', async ({ page }) => {
  const errors = await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(4).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'checkup' }).click()
  await expect(page.getByText(/\d+ \/ 100/)).toBeVisible()
  await expect(page.locator('.suggestion').first()).toBeVisible()
  await expect(page.getByText('plain text in keys.json')).toBeVisible()
  await page.getByRole('button', { name: /set up multisig/ }).first().click()
  await expect(page.locator('nav[aria-label="tabs"] button', { hasText: 'permissions' })).toHaveAttribute('aria-current', 'page')
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})

test('contacts import preview shows new / changed / lookalike / invalid rows and applies only ticked ones', async ({ page }) => {
  const errors = await open(page)
  await page.getByRole('button', { name: 'contacts', exact: true }).click()
  await page.getByRole('button', { name: /import csv/ }).click()
  const preview = page.getByLabel('import preview')
  await expect(preview).toBeVisible()
  const status = (s: string) => preview.locator('td', { hasText: new RegExp(`^${s}$`) })
  await expect(status('new')).toHaveCount(2)
  await expect(status('changed')).toHaveCount(1)
  await expect(status('lookalike')).toHaveCount(1)
  await expect(status('invalid')).toHaveCount(1)
  await expect(preview.getByText(/looks like exchange/)).toBeVisible()
  // lookalike rows are not pre-selected (but can be ticked on purpose), invalid rows cannot be ticked
  await expect(page.getByLabel('import row 4')).not.toBeChecked()
  await expect(page.getByLabel('import row 5')).toBeDisabled()
  await expect(page.getByRole('button', { name: 'import 3 selected' })).toBeVisible()
  await page.getByLabel('import row 1').uncheck()
  await page.getByRole('button', { name: 'import 2 selected' }).click()
  await expect(page.getByText('import done: 1 added, 1 updated')).toBeVisible()
  await expect(preview).toHaveCount(0)
  // the changed row got its tags, the unticked genesis row was not added
  await expect(page.getByRole('dialog').locator('td', { hasText: 'exchange, cex' })).toBeVisible()
  await expect(page.getByRole('dialog').locator('td', { hasText: /^genesis$/ })).toHaveCount(0)
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})

// ---- W33: recurring payments (ADR 0031) ----

test('recurring: prepare from an overdue template fills the send form (nothing is signed)', async ({ page }) => {
  const errors = await open(page)
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'recurring' }).click()
  const rent = page.getByTestId('rec-r_rent')
  await expect(rent).toBeVisible()
  await expect(rent.getByTestId('rec-status')).toHaveText('overdue')
  await expect(page.getByTestId('rec-r_vps').getByTestId('rec-status')).toHaveText('soon')
  await rent.getByRole('button', { name: 'prepare' }).click()
  await expect(page.locator('nav[aria-label="tabs"] button[aria-current="page"]')).toHaveText('send-trx')
  await expect(page.locator('.form input[placeholder="T..."]')).toHaveValue('TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL')
  await expect(page.locator('.form input[placeholder="0.0"]')).toHaveValue('250')
  await expect(page.locator('.log .log-row')).toHaveCount(0)
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})

test('recurring: due templates show in the due list; mark paid clears the item', async ({ page }) => {
  await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(3).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'insights' }).click()
  const item = page.locator('.due-item', { hasText: 'rent: pay 250 TRX' })
  await expect(item).toContainText('overdue')
  await item.getByRole('button', { name: 'open' }).click()
  await expect(page.getByTestId('rec-r_rent')).toBeVisible()
  await page.getByTestId('rec-r_rent').getByRole('button', { name: 'mark paid' }).click()
  await expect(page.getByTestId('rec-r_rent').getByTestId('rec-status')).toHaveText('ok')
  await expect(page.getByTestId('rec-r_rent')).toContainText('marked by hand')
})

// ---- W39: invoices (ADR 0037) ----

test('invoices: create, a matching payment arrives and the state becomes paid; a payment of another amount waits for attach', async ({ page }) => {
  const errors = await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(3).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'invoices' }).click()
  // seeded: one invoice with a possible payment of another amount
  await expect(page.getByTestId('inv-inv_a').getByTestId('inv-state')).toHaveText('open')
  await expect(page.getByTestId('inv-inv_b').getByTestId('inv-state')).toHaveText('expired')

  await page.getByRole('button', { name: 'new invoice' }).first().click()
  await page.getByPlaceholder('order 17').fill('web order')
  await page.getByLabel('amount').fill('12.5')
  await page.getByRole('button', { name: 'create invoice' }).click()
  const row = page.locator('[data-testid^="inv-inv_"]', { hasText: 'web order' })
  await expect(row.getByTestId('inv-state')).toHaveText('open')
  await expect(row.getByTestId('inv-uri')).toContainText('amount=12.5')

  // the payment arrives (mock stand-in for a live hit / history row)
  await page.evaluate(() => (window as any).__mockInvoicePay('TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy', '12.5'))
  // the live alert reloads the list and lands in the log
  await expect(row.getByTestId('inv-state')).toHaveText('paid')
  await expect(page.locator('.log .log-row', { hasText: 'invoice "web order": paid 12.5 TRX' })).toHaveCount(1)

  // the seeded 40 TRX invoice only has a 15 TRX payment: listed as a candidate, counted after attach
  const seeded = page.getByTestId('inv-inv_a')
  await expect(seeded.getByTestId('inv-state')).toHaveText('open')
  await seeded.getByRole('button', { name: 'details' }).click()
  await expect(seeded.getByTestId('inv-candidate')).toHaveCount(1)
  await seeded.getByRole('button', { name: 'attach' }).click()
  await expect(seeded.getByTestId('inv-state')).toHaveText('underpaid')
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})

test('spending policy: a send over the daily limit is blocked, a large one needs the typed phrase', async ({ page }) => {
  const errors = await open(page)
  const to = page.locator('.form input[placeholder="T..."]')
  const amount = page.locator('.form input[placeholder="0.0"]')
  await to.fill(ADDR)

  // above the 100 TRX / 24 h limit of the mock account: blocked, the confirm button stays disabled
  await amount.fill('150')
  await page.getByRole('button', { name: 'Send TRX' }).click()
  await expect(page.getByTestId('policy-block')).toContainText(/daily limit of 100 TRX/)
  await expect(page.getByRole('button', { name: 'blocked by policy' })).toBeDisabled()
  await page.getByRole('button', { name: 'cancel', exact: true }).click()

  // above "confirm above 50 TRX" but inside the limit: needs the typed phrase
  await amount.fill('60')
  await page.getByRole('button', { name: 'Send TRX' }).click()
  await expect(page.getByTestId('policy-confirm')).toBeVisible()
  const sign = page.getByRole('button', { name: 'confirm and sign' })
  await expect(sign).toBeDisabled()
  await page.getByLabel('policy confirmation phrase').fill('confirm')
  await expect(sign).toBeEnabled()
  await sign.click()
  await expect(page.locator('.log .log-row').first()).toContainText(/Send 60 TRX/)
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})

test('policies tab: shows the rules, a loosening is scheduled with a countdown and can be cancelled', async ({ page }) => {
  await open(page)
  await page.evaluate(() => (window as any).api.vaultUnlock('pw'))
  await page.locator('nav[aria-label="tab groups"] button').nth(4).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'policies' }).click()
  await expect(page.locator('.policy-lines')).toContainText('max per 24 h 100 TRX')
  await page.getByRole('button', { name: 'edit rules' }).click()
  await page.getByLabel('max per 24 h TRX').fill('500')
  await expect(page.getByText(/this loosens a rule/)).toBeVisible()
  await page.locator('.card.form input[type="password"]').fill('pw')
  await page.getByRole('button', { name: 'save', exact: true }).click()
  const pending = page.getByTestId('policy-pending')
  await expect(pending).toContainText(/applies in 24 h/)
  await expect(page.locator('.policy-lines').first()).toContainText('max per 24 h 100 TRX')
  await pending.getByRole('button', { name: 'cancel scheduled change' }).click()
  await expect(pending).toHaveCount(0)
})

test('accounting export: disabled on a testnet, mainnet previews a year with totals and warnings', async ({ page }) => {
  const errors = await open(page)
  const toHistory = async () => {
    await page.locator('nav[aria-label="tab groups"] button').nth(3).click()
    await page.locator('nav[aria-label="tabs"] button', { hasText: 'history' }).click()
    await page.getByRole('button', { name: 'accounting export' }).click()
  }
  await toHistory()
  await expect(page.locator('.tab-body')).toContainText(/mainnet only/)
  await page.getByRole('button', { name: 'mainnet', exact: true }).click() // the panel stays open
  await expect(page.locator('.tab-body')).toContainText(/not tax advice/)
  await page.locator('.sec select').selectOption('2026')
  await page.getByRole('button', { name: 'preview', exact: true }).click()
  await expect(page.locator('.accounting-preview')).toContainText(/rows/)
  await expect(page.locator('.accounting-preview table')).toContainText('realized gain')
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})

test('rent: testnet shows the comparison without a rent option; mainnet shows rates and a review', async ({ page }) => {
  const errors = await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(1).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'rent' }).click()
  await expect(page.locator('.tab-body')).toContainText(/only available on mainnet/)
  await expect(page.locator('.tab-body')).toContainText('burn')
  await expect(page.getByRole('button', { name: 'rent energy' })).toHaveCount(0)

  await page.getByRole('button', { name: 'mainnet', exact: true }).click()
  await expect(page.locator('.tab-body')).toContainText('TU2MJ5Veik1LRAgjeSzEdvmDYx7mefJZvd')
  await expect(page.locator('.tab-body')).toContainText(/% of the delegated trx per day/)
  await page.getByRole('button', { name: 'rent energy' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('rent energy (justlend dao)')
  await expect(dialog).toContainText(/fee reserve/)
  await expect(dialog).toContainText(/charged per second/)
  await page.getByRole('button', { name: 'cancel', exact: true }).click()
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})

// ---- W41: backup sections ----

test('backup: sections are ticked on export and on restore, node api keys need their own tick', async ({ page }) => {
  const errors = await open(page)
  await page.evaluate(() => (window as any).api.vaultUnlock('pw'))
  await page.getByRole('button', { name: '+ addresses' }).click()
  const dlg = page.getByRole('dialog')
  await dlg.getByRole('button', { name: 'backup', exact: true }).click()
  // export: every section shows its count; keys are a sub-choice of nodes
  await expect(dlg.getByLabel('include invoices')).toBeVisible()
  await expect(dlg).toContainText('include invoices (3)')
  await expect(dlg.getByLabel('include node api keys')).toHaveCount(0)
  await dlg.getByLabel('include custom nodes').check()
  const keys = dlg.getByLabel('include node api keys')
  await expect(keys).not.toBeChecked()
  await expect(dlg).toContainText('contains secrets')
  await dlg.locator('input[type="password"]').nth(0).fill('vault pw')
  await dlg.locator('input[type="password"]').nth(1).fill('a long backup password')
  await dlg.locator('input[type="password"]').nth(2).fill('a long backup password')
  await dlg.getByRole('button', { name: 'export backup' }).click()
  await expect(dlg).toContainText('2 custom nodes')
  // restore: the preview lists sections, only ticked ones are applied
  await dlg.getByRole('button', { name: 'choose file' }).click()
  await dlg.getByLabel('backup password', { exact: true }).fill('a long backup password')
  await dlg.getByRole('button', { name: 'preview' }).click()
  await expect(dlg).toContainText('spending policies')
  await expect(dlg).toContainText('1 loosening(s) wait for the cool-down')
  await expect(dlg).toContainText('1 with api key (secrets)')
  await expect(dlg.getByLabel('restore node api keys')).not.toBeChecked()
  await dlg.getByLabel('restore invoices').uncheck()
  await dlg.getByLabel('restore seeds and keys').uncheck()
  await dlg.locator('input[type="password"]').last().fill('vault pw')
  await dlg.getByRole('button', { name: 'import', exact: true }).click()
  await expect(dlg).toContainText('imported 0 seeds')
  await expect(dlg).toContainText('1 recurring templates')
  await expect(dlg).not.toContainText('invoices,')
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})

// ---- W47: counterparties (ADR 0044) ----

test('counterparties: table in insights, sort and range controls, filter history opens history on the address', async ({ page }) => {
  const errors = await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(3).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'insights' }).click()
  const sec = page.locator('section.sec', { has: page.getByRole('heading', { name: 'counterparties' }) })
  const rows = sec.locator('tbody tr')
  await expect(rows.first()).toBeVisible()
  expect(await rows.count()).toBeGreaterThan(0)
  // the full address is in the tooltip of the short one
  const addr = await rows.first().locator('.mono').first().getAttribute('title')
  expect(addr).toMatch(/^T[1-9A-Za-z]{20,}/)
  await sec.getByRole('button', { name: 'trx', exact: true }).click()
  await expect(sec.getByRole('button', { name: 'trx', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await sec.getByRole('button', { name: '30d' }).click()
  await expect(sec.getByRole('button', { name: '30d' })).toHaveAttribute('aria-pressed', 'true')
  await sec.getByRole('button', { name: 'all', exact: true }).click()
  const first = sec.locator('tbody tr').first()
  await expect(first).toBeVisible()
  const full = await first.locator('.mono').first().getAttribute('title')
  await first.getByRole('button', { name: /filter history/ }).click()
  await expect(page.locator('nav[aria-label="tabs"] button[aria-current="page"]')).toHaveText('history')
  await expect(page.getByLabel('search history')).toHaveValue(full!)
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})

// ---- W48: diagnostics (ADR 0045) ----

test('settings diagnostics: live numbers, copy report without addresses, reset, polling stops on close', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const errors = await open(page)
  await page.evaluate(() => {
    const w = window as any
    w.__diagCalls = 0
    const orig = w.api.diagnostics
    w.api.diagnostics = (...a: unknown[]) => {
      w.__diagCalls++
      return orig(...a)
    }
  })
  await page.getByRole('button', { name: 'settings', exact: true }).click()
  const section = page.getByRole('region', { name: 'diagnostics' })
  await expect(section.getByTestId('diag-lag')).toContainText('max')
  await expect(section.getByRole('table', { name: 'slowest ipc channels' })).toContainText('historyQuery')
  await section.getByRole('button', { name: 'copy report' }).click()
  await expect(section.getByRole('status')).toHaveText('copied')
  const text = await page.evaluate(() => navigator.clipboard.readText())
  expect(text).toContain('tron-wallet diagnostics')
  expect(text).toContain('historyQuery')
  expect(text).toContain('#1: 100000 rows')
  expect(text).not.toMatch(/T[1-9A-HJ-NP-Za-km-z]{33}/)
  expect(text).not.toMatch(/[0-9a-f]{40,}/i)
  // refreshes every 2 s while open
  const calls = () => page.evaluate(() => (window as any).__diagCalls as number)
  const before = await calls()
  await expect.poll(calls, { timeout: 6000 }).toBeGreaterThan(before)
  await section.getByRole('button', { name: 'reset counters' }).click()
  await page.waitForTimeout(300) // the reset reads a fresh snapshot afterwards
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const closed = await calls()
  await page.waitForTimeout(4500)
  expect(await calls()).toBe(closed)
  expect(errors).toEqual([])
})

test('history: deposit fees per sender / asset, sender filter, load all receipts, chart toggle', async ({ page }) => {
  const errors = await open(page)
  await page.locator('nav[aria-label="tab groups"] button').nth(3).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'history' }).click()
  const panel = page.locator('.deposits-panel')
  await expect(panel).toBeVisible()
  const total = panel.locator('.panel-head .big')
  const before = await total.textContent()
  await expect(panel.getByRole('table', { name: 'deposit fees by asset' }).locator('tbody tr', { hasText: 'usdt' }).first()).toBeVisible()
  const senders = panel.getByRole('table', { name: 'deposit fees by sender' })
  await expect(senders.locator('tbody tr')).toHaveCount(16) // the top list + "other senders"
  // addresses keep their case
  await expect(senders.locator('tbody tr').first().getByRole('button')).toHaveText(/^T[A-Z]/)

  // a sender: the tx table lists its deposits and the panel only counts them
  await senders.locator('tbody tr').first().getByRole('button').click()
  await expect(page.getByRole('textbox', { name: 'search history' })).toHaveValue(/^T/)
  await expect(senders.locator('tbody tr')).toHaveCount(1)
  await page.getByRole('textbox', { name: 'search history' }).fill('')
  await page.getByRole('group', { name: 'direction' }).getByRole('button', { name: 'all' }).click()
  await expect(total).toHaveText(before!)

  // receipts still pending: load them all, the total grows and the line goes away
  const pending = panel.locator('.deposits-pending')
  await expect(pending).toContainText('without a receipt yet')
  await pending.getByRole('button', { name: /load all/ }).click()
  await expect(pending).toBeHidden({ timeout: 10_000 })
  await expect(total).not.toHaveText(before!)

  // the per-day chart switches to the fees burned by senders
  await page.getByRole('group', { name: 'fees of' }).getByRole('button', { name: 'burned by senders' }).click()
  await expect(page.getByText('incoming txs, fees their senders burned')).toBeVisible()
  expect(errors.filter((e) => !/Failed to load resource|favicon/i.test(e))).toEqual([])
})
