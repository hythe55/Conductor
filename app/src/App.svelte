<script lang="ts">
  import Home from './views/Home.svelte'
  import Settings from './views/Settings.svelte'
  import Stream from './views/Stream.svelte'
  import { onBack } from './lib/back'
  import type { HostInfo } from './lib/types'

  interface Target {
    url: string
    info: HostInfo
  }

  type View = { name: 'home' } | { name: 'settings' } | { name: 'stream'; target: Target }

  let view = $state<View>({ name: 'home' })

  let left: (() => void) | undefined

  // The back button and gesture lead home from every other screen.
  function go(next: View) {
    view = next
    left = onBack(() => (view = { name: 'home' }))
  }

  function back() {
    left?.()
    view = { name: 'home' }
  }

  // A file dropped anywhere nothing takes it would open in place of the app.
  $effect(() => {
    const refuse = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'none'
    }
    window.addEventListener('dragover', refuse)
    window.addEventListener('drop', refuse)
    return () => {
      window.removeEventListener('dragover', refuse)
      window.removeEventListener('drop', refuse)
    }
  })
</script>

{#if view.name === 'stream'}
  <Stream url={view.target.url} info={view.target.info} onclose={back} />
{:else if view.name === 'settings'}
  <Settings onback={back} />
{:else}
  <Home onconnect={(target) => go({ name: 'stream', target })} onsettings={() => go({ name: 'settings' })} />
{/if}
