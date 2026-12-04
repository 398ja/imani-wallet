import type { Page } from '@playwright/test'

/**
 * Sign in through onboarding with a pasted key, exactly as a customer would.
 *
 * Since #325 "Log in" opens a backup (Drive or file), and pasting the key sits
 * behind "Use your backup key instead". The form's submit is also labelled
 * "Log in", so it is clicked only after the start screen has gone.
 */
export async function loginWithKey(page: Page, nsec: string, passphrase: string): Promise<void> {
  await page.getByRole('button', { name: 'Log in' }).click()
  await page.getByRole('button', { name: 'Use your backup key instead' }).click()
  await page.getByPlaceholder('Paste your backup key').fill(nsec)
  await page.getByPlaceholder('Choose a passphrase').fill(passphrase)
  await page.getByPlaceholder('Confirm passphrase').fill(passphrase)
  await page.getByRole('button', { name: 'Log in', exact: true }).click()

  // A fresh test customer has no directory profile, and every account needs
  // one (#325), so the form asks for a handle before letting it in.
  const finish = page.getByRole('button', { name: 'Finish and log in' })
  const home = page
    .waitForURL((url) => !url.pathname.startsWith('/onboarding'), { timeout: 60_000 })
    .then(() => false, () => false)
  const asked = finish.waitFor({ timeout: 60_000 }).then(() => true, () => false)
  if (await Promise.race([home, asked])) {
    await page.getByPlaceholder('your_handle').fill(`perf${Date.now().toString(36)}`)
    await page.getByRole('checkbox').check()
    await finish.click()
  }
}
