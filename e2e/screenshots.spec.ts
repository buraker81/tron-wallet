import { test, expect, type Page } from '@playwright/test'

// README screenshots from the mock renderer (fake data, no keys): `npm run screenshots` writes docs/screenshots/.
// Skipped in the normal e2e run.
test.skip(!process.env.SHOTS, 'set SHOTS=1 (npm run screenshots)')
test.describe.configure({ mode: 'serial' })

const DIR = 'docs/screenshots'
const GROUP_KEYS = ['send', 'stake', 'tools', 'records', 'security']

async function open(page: Page, url = '/') {
  await page.goto(url)
  await expect(page.locator('nav[aria-label="tab groups"]')).toBeVisible()
  await page.waitForTimeout(1200) // balances, prices and charts settle
}
async function tab(page: Page, group: string, name: string) {
  await page.locator('nav[aria-label="tab groups"] button').nth(GROUP_KEYS.indexOf(group)).click()
  // a tab can carry a badge (sign-tx: pending count)
  await page.getByRole('button', { name: new RegExp(`^${name}( \\d+)?$`) }).first().click()
  await page.waitForTimeout(900)
}
async function unlock(page: Page) {
  await page.getByRole('button', { name: 'unlock', exact: true }).click()
  await page.locator('input[type="password"]').fill('mock password')
  await page.locator('input[type="password"]').press('Enter')
  await expect(page.getByText('vault open')).toBeVisible()
}
const shot = (page: Page, name: string) => page.screenshot({ path: `${DIR}/${name}.png` })

test('overview and send', async ({ page }, info) => {
  await open(page)
  await page.locator('.form input[placeholder="T..."]').fill('TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA')
  await page.locator('.form input[placeholder="0.0"]').fill('25')
  await page.waitForTimeout(1200) // fee estimate
  await shot(page, `overview-${info.project.name}`)
})

test('pre-sign review', async ({ page }, info) => {
  test.skip(info.project.name !== 'dark')
  await open(page)
  await page.locator('.form input[placeholder="T..."]').fill('TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA')
  await page.locator('.form input[placeholder="0.0"]').fill('25')
  await page.getByRole('button', { name: 'Send TRX' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.waitForTimeout(1200)
  await shot(page, 'review')
})

test('address groups', async ({ page }, info) => {
  test.skip(info.project.name !== 'dark')
  test.setTimeout(120_000)
  await open(page)
  await unlock(page)
  await page.getByRole('button', { name: 'distribute to group…' }).click()
  await page.getByLabel('group name').fill('airdrop')
  await page.getByLabel('how many').fill('12')
  await shot(page, 'groups-new')
  await page.getByRole('button', { name: 'create 12 addresses' }).click()
  await expect(page.getByText('created 12 addresses in airdrop.')).toBeVisible()
  await page.getByLabel('trx min').fill('2')
  await page.getByLabel('trx max').fill('4')
  await page.waitForTimeout(1500)
  await page.getByText(/^trx first/).scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  await shot(page, 'groups-distribute')
  const n = (await page.getByRole('button', { name: /^review \d+ transfers$/ }).textContent())!.match(/\d+/)![0]
  await page.getByRole('button', { name: `review ${n} transfers` }).click()
  await page.getByRole('dialog').getByRole('button', { name: `send ${n} transfers` }).click()
  await expect(page.getByText(`${n} / ${n} sent`)).toBeVisible({ timeout: 30_000 })
  await page.getByRole('button', { name: 'members' }).click()
  await page.getByRole('button', { name: 'export csv…' }).click()
  await page.waitForTimeout(600)
  await shot(page, 'groups-members')
  await page.getByRole('button', { name: 'sweep', exact: true }).click()
  await page.getByRole('button', { name: 'lend energy' }).click()
  await page.waitForTimeout(1500)
  await page.getByText(/^lent energy:/).scrollIntoViewIfNeeded()
  await page.locator('.fleet-table').evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await page.waitForTimeout(300)
  await shot(page, 'groups-sweep')
})

test('records and tools', async ({ page }, info) => {
  test.skip(info.project.name !== 'dark')
  await open(page)
  await tab(page, 'records', 'history')
  await page.waitForTimeout(1500)
  await shot(page, 'history')
  await tab(page, 'records', 'insights')
  await page.waitForTimeout(1500)
  await shot(page, 'insights')
  await tab(page, 'stake', 'vote')
  await shot(page, 'vote')
  await tab(page, 'security', 'permissions')
  await shot(page, 'permissions')
  await tab(page, 'security', 'checkup')
  await page.waitForTimeout(1200)
  await shot(page, 'checkup')
  await tab(page, 'tools', 'sign-tx')
  await shot(page, 'sign-tx')
  await page.keyboard.press('ControlOrMeta+k')
  await page.keyboard.type('sweep')
  await page.waitForTimeout(400)
  await shot(page, 'palette')
})
