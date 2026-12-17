import { test, expect, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

// W53 (ADR 0049): address groups. In the mock, transfers touching a group member move balances and succeed;
// account #1 has a 100 TRX per day spending policy, so runs here stay under it.

async function open(page: Page) {
  await page.goto('/')
  await expect(page.locator('nav[aria-label="tab groups"]')).toBeVisible()
  await page.getByRole('button', { name: 'unlock', exact: true }).click()
  await page.locator('input[type="password"]').fill('mock password')
  await page.locator('input[type="password"]').press('Enter')
  await expect(page.getByText('vault open')).toBeVisible()
}

async function createGroup(page: Page, name: string, count: number) {
  await page.getByRole('button', { name: 'distribute to group…' }).click()
  await expect(page.getByRole('button', { name: /create \d+ addresses/ })).toBeVisible()
  await page.getByLabel('group name').fill(name)
  await page.getByLabel('how many').fill(String(count))
  await expect(page.getByText(`names ${name} 01 … ${name} ${String(count).padStart(2, '0')}`)).toBeVisible()
  await page.getByRole('button', { name: `create ${count} addresses` }).click()
  await expect(page.getByText(`created ${count} addresses in ${name}.`)).toBeVisible()
}

test('create a group: one collapsed sidebar row, distribute panel opens with a default split', async ({ page }) => {
  await open(page)
  await createGroup(page, 'drop', 10)
  // the sidebar shows the group as one collapsed row, not ten
  const header = page.locator('li.group-row', { hasText: 'drop' })
  await expect(header).toBeVisible()
  await expect(header.getByRole('button')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('ul[aria-label="addresses"] > li[data-rowkey]', { hasText: 'drop 01' })).toHaveCount(0)
  // distribute panel: 10 addresses, default split 4 / 4 / 2
  await expect(page.getByRole('button', { name: 'distribute', pressed: true })).toBeVisible()
  await expect(page.getByLabel('usdt only')).toHaveValue('4')
  await expect(page.getByLabel('trx only')).toHaveValue('4')
  await expect(page.getByLabel('both')).toHaveValue('2')
  await expect(page.getByRole('heading', { name: '12 transfers' })).toBeVisible() // 6 trx + 6 usdt
})

test('distribute random amounts, then sweep everything back with gas top-ups', async ({ page }) => {
  test.setTimeout(150_000) // the sweep waits for each top-up and token receipt (3 s polls)
  await open(page)
  await createGroup(page, 'farm', 6)
  // TRX to 3 (≤ 3 × 5 = 15 TRX, under the mock's daily limit), USDT to 4
  await page.getByLabel('usdt only').fill('3')
  await page.getByLabel('trx only').fill('2')
  await page.getByLabel('both').fill('1')
  await page.getByLabel('trx min').fill('2')
  await page.getByLabel('trx max').fill('5')
  await expect(page.getByRole('heading', { name: '7 transfers' })).toBeVisible() // 3 trx + 4 usdt
  const amounts = await page.locator('.fleet-table tbody td:nth-child(2)').allTextContents()
  for (const a of amounts.filter((x) => x.endsWith('TRX'))) expect(Number(a.split(' ')[0])).toBeGreaterThanOrEqual(2)
  for (const a of amounts.filter((x) => x.endsWith('USDT'))) expect(Number(a.split(' ')[0])).toBeLessThanOrEqual(5)
  await page.getByRole('button', { name: 'review 7 transfers' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('group farm: 6 of your own addresses')
  await dialog.getByRole('button', { name: 'send 7 transfers' }).click()
  await expect(page.getByText('7 / 7 sent')).toBeVisible({ timeout: 20_000 })

  // sweep: token-only members need a top-up; the gas payer (#1) is outside the group
  await page.getByRole('button', { name: 'sweep', exact: true }).click()
  await expect(page.getByText('6 addresses to sweep')).toBeVisible()
  // the 4 usdt holders get a top-up unless their random trx already covers the fee
  expect(await page.locator('.fleet-table').getByText(/^top-up /).count()).toBeGreaterThanOrEqual(3)
  // #1's daily limit would block the top-ups: pay gas from #2
  await page.getByLabel(/^gas payer/).selectOption({ index: 1 })
  await page.getByRole('button', { name: 'review sweep of 6 addresses' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'sweep 6 addresses' }).click()
  // every step sent (top-ups wait for the balance, token steps for their receipt)
  await expect
    .poll(async () => {
      const t = (await page.getByText(/^\d+ \/ \d+ sent/).textContent().catch(() => '')) ?? ''
      const [sent, total] = t.split(' / ').map((x) => parseInt(x))
      return sent > 0 && sent === total && !/failed/.test(t)
    }, { timeout: 120_000, intervals: [1000] })
    .toBe(true)

  // members are empty again
  await page.getByRole('button', { name: 'members' }).click()
  await page.getByRole('button', { name: 'refresh balances' }).click()
  // at most one byte of bandwidth (0.001 TRX) stays per member that burned for its TRX transfer (feeRun.sendAllAmount)
  await expect(page.getByText(/6 addresses · 0(\.00\d+)? trx · 0 USDT/)).toBeVisible({ timeout: 10_000 })
})

test('members: rename, move to another group, relabel; groups tab has no axe violations', async ({ page }) => {
  await open(page)
  await createGroup(page, 'alpha', 4)
  await page.getByRole('button', { name: 'members' }).click()
  await page.getByRole('button', { name: 'rename alpha 02' }).click()
  await page.getByLabel('name', { exact: true }).fill('my favourite')
  await page.getByLabel('name', { exact: true }).press('Enter')
  await expect(page.getByRole('button', { name: 'my favourite', exact: true })).toBeVisible()

  await page.getByLabel('select alpha 03').check()
  await page.getByLabel('select alpha 04').check()
  await page.getByRole('button', { name: 'move to group…' }).click()
  await page.getByLabel(/move 2 to group/).fill('beta')
  await page.getByRole('button', { name: 'move', exact: true }).click()
  await expect(page.locator('.fleet-bar select')).toContainText('alpha (2)')
  // a group made by a move starts collapsed in the sidebar too
  await expect(page.locator('li.group-row', { hasText: 'beta' }).getByRole('button')).toHaveAttribute('aria-expanded', 'false')

  await page.getByRole('button', { name: 'rename all…' }).click()
  await page.getByLabel('name prefix').fill('A')
  await page.getByRole('button', { name: 'rename', exact: true }).click()
  await expect(page.getByRole('button', { name: 'A 01', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'A 02', exact: true })).toBeVisible()

  // csv export with a column picker; the choice is remembered
  await page.getByRole('button', { name: 'export csv…' }).click()
  await page.getByRole('checkbox', { name: 'path' }).check()
  await page.getByRole('checkbox', { name: 'trx', exact: true }).uncheck()
  await page.getByRole('radio', { name: /all groups/ }).check()
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /^download \d+ rows$/ }).click()])
  expect(download.suggestedFilename()).toMatch(/^all-groups-shasta-\d{8}-\d{4}\.csv$/)
  const csv = await (await download.createReadStream()).toArray().then((c) => Buffer.concat(c).toString())
  const lines = csv.trim().split('\n')
  expect(lines[0]).toBe('name,address,path,USDT')
  expect(lines).toHaveLength(5) // 2 in alpha + 2 in beta
  expect(csv).toMatch(/^A 01,T\w{33},m\/44'\/195'\/0'\/0\/\d+,/m)
  expect(await page.evaluate(() => localStorage.getItem('fleet-csv-cols'))).toContain('path')

  const r = await new AxeBuilder({ page }).include('main').analyze()
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([])
})

test('sweep with lent energy (ADR 0050): activate, lend, send, reclaim; beyond the stake members get top-ups', async ({ page }) => {
  test.setTimeout(150_000)
  await open(page)
  await createGroup(page, 'lend', 4)
  // USDT only to all four: they are not activated and hold no TRX
  await page.getByLabel('usdt only').fill('4')
  await page.getByLabel('trx only').fill('0')
  await page.getByLabel('both').fill('0')
  await page.getByRole('button', { name: 'review 4 transfers' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'send 4 transfers' }).click()
  await expect(page.getByText('4 / 4 sent')).toBeVisible({ timeout: 20_000 })

  await page.getByRole('button', { name: 'sweep', exact: true }).click()
  await page.getByRole('button', { name: 'lend energy' }).click()
  await expect(page.getByText(/#1 can lend 1,500 trx of staked energy/)).toBeVisible()
  // the mock's 1,500 trx of stake covers two members (715 lent, ~649 used each); the other two are topped up
  await expect(page.getByText(/covers 2 of 4 members today; the other 2 get TRX top-ups/)).toBeVisible()
  const table = page.locator('.fleet-table')
  await expect(table.getByText('activate (1 trx fee)')).toHaveCount(2)
  await expect(table.getByText(/^lend 714 trx of energy$/)).toHaveCount(2)
  await expect(table.getByText(/^reclaim 714 trx of energy$/)).toHaveCount(2)
  await expect(table.getByText(/^top-up /)).toHaveCount(2)
  await expect(page.getByText(/lent energy: 2 members/)).toBeVisible()

  await page.getByRole('button', { name: 'review sweep of 4 addresses' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('lends staked energy to 2 members')
  await dialog.getByRole('button', { name: 'sweep 4 addresses' }).click()
  await expect
    .poll(async () => {
      const t = (await page.getByText(/^\d+ \/ \d+ sent/).textContent().catch(() => '')) ?? ''
      const [sent, total] = t.split(' / ').map((x) => parseInt(x))
      return sent > 0 && sent === total && !/failed/.test(t)
    }, { timeout: 120_000, intervals: [1000] })
    .toBe(true)
  // nothing is still lent to the group
  await expect(page.getByText(/delegations? from #1 to this group still out/)).toHaveCount(0)
  await page.getByRole('button', { name: 'members' }).click()
  await page.getByRole('button', { name: 'refresh balances' }).click()
  await expect(page.getByText(/4 addresses · [\d.]+ trx · 0 USDT/)).toBeVisible({ timeout: 10_000 })
})

test('auto sweep (ADR 0052): save a 0 trx profile, arm, see the queue, disarm', async ({ page }) => {
  await open(page)
  await createGroup(page, 'deposits', 6)
  await page.getByRole('button', { name: 'auto', exact: true }).click()
  await expect(page.getByText(/While armed, the app sweeps/)).toBeVisible()
  // the destination defaults to the selected account (outside the group)
  await expect(page.getByRole('button', { name: 'arm auto sweep' })).toHaveCount(0)
  await page.getByRole('button', { name: '0 trx (resources)' }).click()
  await expect(page.getByText(/lend the payer's staked energy/)).toBeVisible()
  await page.getByRole('button', { name: 'save profile' }).click()
  await page.getByRole('button', { name: 'arm auto sweep' }).click()
  await expect(page.getByText('status:')).toContainText('armed')
  await expect(page.getByRole('heading', { name: 'addresses' })).toBeVisible()
  await expect(page.getByText('waiting for energy').first()).toBeVisible()
  const results = await new AxeBuilder({ page }).include('.fleet').analyze()
  expect(results.violations).toEqual([])
  await page.getByRole('button', { name: 'disarm' }).click()
  await expect(page.getByText('not armed')).toBeVisible()
  await page.getByRole('button', { name: 'delete profile' }).click()
  await expect(page.getByRole('button', { name: 'save profile' })).toBeVisible()
})
