// SPDX-License-Identifier: MIT
// Types for `@chronolog/browser/viewer`. The view itself is the bundled `dist/client/viewer.js`.

export interface SharedBrowserHandle {
  update(): void
  fit(): void
  focus(): void
  destroy(): void
  /** Bytes over this tab's direct link to the hoster so far. */
  traffic(): { sent: number; received: number }
}

export interface SharedBrowserOptions {
  session: object
  /** The room's direct links: `attachment.rtc` of a page. Without them only the hoster sees the page. */
  links: object | null
  /** Topic the application binds the reducer to (`@chronolog/browser/domain`). */
  topic?: string
  /** This person's name. */
  label?: string
  /** Name of a member, by device key. */
  nameOf?(device: string): string | null | undefined
  /** False hides everything that would act in the room. */
  canWrite?(): boolean
  /** Whether non-members can read this room, if the session cannot say. */
  isPublic?(): boolean | undefined
  /** How people get the companion program. `https://example.com` in it stands for the site they name. */
  command?: string
  /** Where words typed into the address bar are looked up; `%s` stands for them. */
  search?: string
}

export function mountSharedBrowser(container: HTMLElement | ShadowRoot, options: SharedBrowserOptions): SharedBrowserHandle
