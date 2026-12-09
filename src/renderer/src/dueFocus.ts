/** Marks and scrolls to the control a reminder points at (elements carry `data-due`). Polls briefly: the tab and its data may still be loading. */
export function focusDue(due: string): void {
  let tries = 0
  const tick = () => {
    const el = document.querySelector<HTMLElement>(`[data-due="${CSS.escape(due)}"]`)
    if (el) {
      el.classList.add('due-focus')
      el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      setTimeout(() => el.classList.remove('due-focus'), 4000)
      return
    }
    if (++tries < 20) setTimeout(tick, 150)
  }
  tick()
}
