import { useEffect } from 'react'

/**
 * Keyboard + screen-reader behaviour shared by every modal (ADR 0024). The modals are separate components that all
 * render a `.modal-backdrop > .modal`, so instead of editing each one this observes the DOM once:
 *  - `role="dialog"`, `aria-modal`, `aria-labelledby` (first `.modal-head` / `h3`)
 *  - focus moves into the dialog when it opens and returns to the opener when it closes
 *  - Tab / Shift+Tab stay inside the topmost dialog
 *  - Escape closes the topmost dialog: its close / cancel button, else a click on the backdrop
 * The command palette handles its own Escape and is left alone.
 */
const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

const visible = (el: HTMLElement) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)
const focusables = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible)

let seq = 0

function enhance(backdrop: HTMLElement) {
  const modal = backdrop.querySelector<HTMLElement>('.modal')
  if (!modal || modal.dataset.a11y) return
  modal.dataset.a11y = '1'
  modal.setAttribute('role', 'dialog')
  modal.setAttribute('aria-modal', 'true')
  const head = modal.querySelector<HTMLElement>('.modal-head, h3')
  if (head) {
    head.id ||= `modal-title-${++seq}`
    modal.setAttribute('aria-labelledby', head.id)
  }
  // keep a focus target even when the dialog has no control (it is still reachable for Escape / Tab trap)
  modal.tabIndex = -1
  const target = modal.querySelector<HTMLElement>('input:not([type="hidden"]), textarea, select') ?? focusables(modal)[0] ?? modal
  target.focus({ preventScroll: true })
}

/** Close button of a dialog, by role: explicit close, else a cancel-like button. */
function closer(modal: HTMLElement): HTMLElement | undefined {
  const buttons = [...modal.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
  const pick = (re: RegExp) => buttons.find((b) => re.test((b.getAttribute('aria-label') || b.textContent || '').trim().toLowerCase()))
  return pick(/^(close|esc)$/) ?? pick(/^(cancel|no|not now|discard|reject)\b/)
}

export function useModalA11y() {
  useEffect(() => {
    const openers: HTMLElement[] = []
    const sync = () => {
      const all = [...document.querySelectorAll<HTMLElement>('.modal-backdrop:not(.palette-backdrop)')]
      all.forEach((b) => {
        if (!b.querySelector<HTMLElement>('.modal')?.dataset.a11y) {
          const prev = document.activeElement
          if (prev instanceof HTMLElement && prev !== document.body) openers.push(prev)
          enhance(b)
        }
      })
    }
    const obs = new MutationObserver(() => {
      sync()
      // a dialog went away: give focus back to what opened it
      const now = document.querySelectorAll('.modal-backdrop:not(.palette-backdrop)').length
      if (now < prevCount) {
        const opener = openers.pop()
        if (opener && document.contains(opener)) opener.focus({ preventScroll: true })
      }
      prevCount = now
    })
    let prevCount = 0
    sync()
    prevCount = document.querySelectorAll('.modal-backdrop:not(.palette-backdrop)').length
    obs.observe(document.body, { childList: true, subtree: true })

    const onKey = (e: KeyboardEvent) => {
      const all = document.querySelectorAll<HTMLElement>('.modal-backdrop:not(.palette-backdrop)')
      const backdrop = all[all.length - 1]
      const modal = backdrop?.querySelector<HTMLElement>('.modal')
      if (!backdrop || !modal) return
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return
        e.preventDefault()
        const btn = closer(modal)
        if (btn) btn.click()
        else backdrop.click()
        return
      }
      if (e.key === 'Tab') {
        const list = focusables(modal)
        if (!list.length) {
          e.preventDefault()
          return
        }
        const first = list[0]
        const last = list[list.length - 1]
        const active = document.activeElement
        if (!modal.contains(active)) {
          e.preventDefault()
          first.focus()
        } else if (e.shiftKey && (active === first || active === modal)) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && active === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      obs.disconnect()
      document.removeEventListener('keydown', onKey)
    }
  }, [])
}
