<script lang="ts">
  import type { Snippet } from 'svelte'
  import { onBack } from '../lib/back'

  // Slides up from the bottom of a phone's screen, over the page. Tapping
  // outside it, Escape and the phone's back button close it.
  let { label, onclose, children }: { label: string; onclose: () => void; children: Snippet } = $props()

  let dialog: HTMLDialogElement
  $effect(() => {
    const from = document.activeElement
    dialog.showModal()
    const off = onBack(() => onclose())
    return () => {
      off()
      // Taking the dialog off the page doesn't give focus back by itself.
      if (from instanceof HTMLElement) from.focus({ preventScroll: true })
    }
  })
</script>

<!-- The dialog fills the screen, so a tap on it rather than its content is outside the sheet. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<dialog
  bind:this={dialog}
  aria-label={label}
  oncancel={(e) => {
    e.preventDefault()
    onclose()
  }}
  onclick={(e) => e.target === dialog && onclose()}
>
  <div class="sheet">
    {@render children()}
  </div>
</dialog>

<style>
  dialog {
    display: flex;
    align-items: flex-end;
    width: 100%;
    max-width: none;
    height: 100%;
    max-height: none;
    margin: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text);
  }

  dialog::backdrop {
    background: rgb(8 12 11 / 45%);
    animation: fade 180ms ease-out;
  }

  .sheet {
    width: min(560px, 100%);
    max-height: calc(100% - var(--space-8));
    margin: 0 auto;
    padding: var(--space-4);
    padding-bottom: max(var(--space-4), env(safe-area-inset-bottom));
    overflow-y: auto;
    overscroll-behavior: contain;
    border-radius: var(--radius-lg) var(--radius-lg) 0 0;
    background: var(--surface);
    box-shadow: var(--shadow-float);
    animation: rise 180ms ease-out;
  }

  @keyframes rise {
    from {
      transform: translateY(100%);
    }
  }

  @keyframes fade {
    from {
      opacity: 0;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .sheet,
    dialog::backdrop {
      animation: none;
    }
  }
</style>
