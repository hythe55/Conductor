<script lang="ts">
  import { untrack } from 'svelte'
  import { isPaste } from '../lib/input'
  import type { ClientMsg } from '../lib/types'
  import Icon from './Icon.svelte'

  // The phone's own keyboard types into a hidden text box. Whatever changes in
  // the box is replayed on the remote PC: new text as text, removed text as
  // Backspace. That copes with autocorrect and word suggestions, which rewrite
  // text after it's typed. Keys the phone keyboard lacks sit above it.

  interface Props {
    open: boolean
    send: (m: ClientMsg) => void
    /** Called before anything pastes, to send this device's clipboard first. May take a moment. */
    onpaste: () => Promise<void> | undefined
  }

  let { open = $bindable(false), send, onpaste }: Props = $props()

  // Something to delete, so Backspace on an empty box still reaches the remote PC.
  const FILLER = '  '

  let box: HTMLTextAreaElement
  let last = FILLER
  let composing = false
  /**
   * Ctrl, Shift, Alt and Windows keys that are on. `next` holds one down for
   * the next key or click only. `locked` keeps it down until it's tapped again.
   */
  let held = $state.raw<Record<string, 'next' | 'locked'>>({})
  /** The keys and shortcuts there's no room for in the rows. */
  let more = $state(false)
  // Keys from a real keyboard that went down on the remote PC and haven't come up yet.
  const down = new Set<string>()

  /** Opens the phone keyboard. Call it from a tap, or the phone won't show it. */
  export function show() {
    reset()
    box.blur()
    box.focus()
    open = true
  }

  function reset() {
    box.value = FILLER
    last = FILLER
  }

  /** Runs `press` with the keys that are on held down around it. */
  export function withModifiers(press: () => void) {
    // Locked ones are down already.
    const mods = Object.keys(held).filter((m) => held[m] === 'next')
    for (const m of mods) send({ t: 'key', code: m, down: true })
    press()
    for (const m of mods.reverse()) send({ t: 'key', code: m, down: false })
    if (mods.length) held = Object.fromEntries(Object.entries(held).filter(([, how]) => how === 'locked'))
  }

  function press(code: string) {
    send({ t: 'key', code, down: true })
    send({ t: 'key', code, down: false })
  }

  function tap(code: string) {
    const only = Object.keys(held).join()
    if (code === 'KeyV' && only === 'ControlLeft') paste(() => withModifiers(() => press(code)))
    else withModifiers(() => press(code))
  }

  /** Sends this device's clipboard, then runs `keys`, which paste it. */
  function paste(keys: () => void) {
    const sending = onpaste()
    // At once when it can be, so what's typed next stays after it.
    if (sending) void sending.then(keys)
    else keys()
  }

  /** A shortcut from the rows above the keyboard, whatever else is held. */
  function shortcut(codes: string, sendFirst = codes === 'ControlLeft+KeyV') {
    letGo()
    const all = codes.split('+')
    const run = () => {
      for (const code of all) send({ t: 'key', code, down: true })
      for (const code of all.toReversed()) send({ t: 'key', code, down: false })
    }
    if (sendFirst) paste(run)
    else run()
  }

  /** The connection dropped, and the remote PC let go of every key with it. */
  export function forget() {
    stopRepeat()
    held = {}
    down.clear()
  }

  function letGo() {
    for (const [code, how] of Object.entries(held)) if (how === 'locked') send({ t: 'key', code, down: false })
    held = {}
  }

  const PUNCTUATION: Record<string, string> = {
    ' ': 'Space',
    '-': 'Minus',
    '=': 'Equal',
    '[': 'BracketLeft',
    ']': 'BracketRight',
    '\\': 'Backslash',
    ';': 'Semicolon',
    "'": 'Quote',
    ',': 'Comma',
    '.': 'Period',
    '/': 'Slash',
    '`': 'Backquote',
  }

  function codeFor(ch: string): string | null {
    const c = ch.toLowerCase()
    if (c >= 'a' && c <= 'z') return `Key${c.toUpperCase()}`
    if (c >= '0' && c <= '9') return `Digit${c}`
    return PUNCTUATION[c] ?? null
  }

  function type(text: string) {
    let run = ''
    const flush = () => {
      if (run) send({ t: 'text', text: run })
      run = ''
    }
    for (const ch of text) {
      if (ch === '\n' || ch === '\t') {
        flush()
        tap(ch === '\n' ? 'Enter' : 'Tab')
      } else if (Object.keys(held).length) {
        // Ctrl+C and friends need the key itself, not the character.
        const code = codeFor(ch)
        flush()
        if (!code) {
          run = ch
          continue
        }
        if (ch !== ch.toLowerCase() && !held.ShiftLeft) held = { ...held, ShiftLeft: 'next' }
        tap(code)
      } else {
        run += ch
      }
    }
    flush()
  }

  function onInput() {
    const now = box.value
    let same = 0
    while (same < last.length && same < now.length && last[same] === now[same]) same++
    // Don't split an emoji or other character made of two UTF-16 units.
    const unit = last.charCodeAt(same - 1)
    if (same > 0 && unit >= 0xd800 && unit <= 0xdbff) same--
    // One Backspace per character removed.
    for (let n = [...last.slice(same)].length; n > 0; n--) tap('Backspace')
    type(now.slice(same))
    last = now
    if (!composing && (now.length < FILLER.length || now.includes('\n') || now.length > 200)) reset()
  }

  function onKey(e: KeyboardEvent) {
    // Phone keyboards report most keys as "Unidentified" and type through onInput.
    // Keys from a real keyboard that don't type text are sent as they are.
    if (e.isComposing || e.key === 'Unidentified' || !e.code) return
    if (e.type === 'keyup') {
      // Whatever went down comes up, even if Ctrl was let go first.
      if (!down.delete(e.code)) return
    } else {
      const typesText = e.key.length === 1 || e.key === 'Backspace' || e.key === 'Enter'
      if (typesText && !e.ctrlKey && !e.altKey && !e.metaKey) return
      down.add(e.code)
    }
    e.preventDefault()
    const { code, type } = e
    const sending = type === 'keydown' && !e.repeat && isPaste(e) ? onpaste() : undefined
    if (sending) {
      // The keys may be let go before the clipboard is there, so they're pressed afresh.
      down.delete(code)
      void sending.then(() => shortcut('ControlLeft+KeyV', false))
    } else send({ t: 'key', code, down: type === 'keydown' })
  }

  function onBlur() {
    open = false
    more = false
    stopRepeat()
    letGo()
    for (const code of down) send({ t: 'key', code, down: false })
    down.clear()
  }

  // The keyboard can be dismissed with the phone's own controls; notice when it goes.
  $effect(() => {
    const vv = window.visualViewport
    if (!vv || !open) return
    let seen = false
    const onResize = () => {
      const covered = window.innerHeight - vv.height > 100
      if (covered) seen = true
      else if (seen) box.blur()
    }
    vv.addEventListener('resize', onResize)
    return () => vv.removeEventListener('resize', onResize)
  })

  function toggle(code: string) {
    const how = held[code]
    const next = { ...held }
    delete next[code]
    if (!how) next[code] = 'next'
    else if (how === 'next' && code === 'MetaLeft') {
      // On its own, it opens the Start menu.
      press(code)
    } else if (how === 'next') {
      send({ t: 'key', code, down: true })
      next[code] = 'locked'
    } else send({ t: 'key', code, down: false })
    held = next
  }

  // Arrows and Delete repeat while they're held, like on a real keyboard.
  let repeat: number | undefined
  let repeated = false

  function onKeyDown(k: Key) {
    stopRepeat()
    repeated = false
    if (k.kind !== 'repeat') return
    const { code } = k
    repeat = window.setTimeout(() => {
      repeated = true
      repeat = window.setInterval(() => tap(code), 50)
    }, 400)
  }

  function stopRepeat() {
    clearTimeout(repeat)
    clearInterval(repeat)
    repeat = undefined
  }

  $effect(() => () => {
    stopRepeat()
    untrack(letGo)
  })

  interface Key {
    label: string
    name?: string
    /** What it does: hold a key down for the next one, repeat while held, or press several at once. */
    kind?: 'modifier' | 'repeat' | 'shortcut'
    code: string
  }

  const rows: Key[][] = [
    [
      { label: 'Esc', name: 'Escape', code: 'Escape' },
      { label: 'Tab', code: 'Tab' },
      { label: 'Ctrl', kind: 'modifier', code: 'ControlLeft' },
      { label: 'Shift', kind: 'modifier', code: 'ShiftLeft' },
      { label: 'Alt', kind: 'modifier', code: 'AltLeft' },
      { label: 'Win', name: 'Windows key', kind: 'modifier', code: 'MetaLeft' },
    ],
    [
      { label: 'Copy', kind: 'shortcut', code: 'ControlLeft+KeyC' },
      { label: 'Paste', kind: 'shortcut', code: 'ControlLeft+KeyV' },
      { label: '←', name: 'Left arrow', kind: 'repeat', code: 'ArrowLeft' },
      { label: '↑', name: 'Up arrow', kind: 'repeat', code: 'ArrowUp' },
      { label: '↓', name: 'Down arrow', kind: 'repeat', code: 'ArrowDown' },
      { label: '→', name: 'Right arrow', kind: 'repeat', code: 'ArrowRight' },
      { label: 'Del', name: 'Delete', kind: 'repeat', code: 'Delete' },
    ],
  ]

  const ctrl = (label: string, key: string): Key => ({ label, kind: 'shortcut', code: `ControlLeft+${key}` })
  const win = (label: string, key: string): Key => ({ label, kind: 'shortcut', code: `MetaLeft+${key}` })

  const moreKeys: { name: string; keys: Key[] }[] = [
    {
      name: 'Editing',
      keys: [
        ctrl('Cut', 'KeyX'),
        ctrl('Undo', 'KeyZ'),
        ctrl('Redo', 'KeyY'),
        ctrl('Select all', 'KeyA'),
        ctrl('Find', 'KeyF'),
        ctrl('Save', 'KeyS'),
      ],
    },
    {
      name: 'Windows',
      keys: [
        { label: 'Start', kind: 'shortcut', code: 'MetaLeft' },
        { label: 'Last app', kind: 'shortcut', code: 'AltLeft+Tab' },
        win('Task view', 'Tab'),
        win('Desktop', 'KeyD'),
        win('Files', 'KeyE'),
        { label: 'Close app', kind: 'shortcut', code: 'AltLeft+F4' },
        { label: 'Screenshot', kind: 'shortcut', code: 'MetaLeft+ShiftLeft+KeyS' },
        { label: 'Task Manager', kind: 'shortcut', code: 'ControlLeft+ShiftLeft+Escape' },
      ],
    },
    {
      name: 'Keys',
      keys: [
        { label: 'Home', code: 'Home' },
        { label: 'End', code: 'End' },
        { label: 'PgUp', name: 'Page up', kind: 'repeat', code: 'PageUp' },
        { label: 'PgDn', name: 'Page down', kind: 'repeat', code: 'PageDown' },
        { label: 'Ins', name: 'Insert', code: 'Insert' },
        { label: 'PrtSc', name: 'Print screen', code: 'PrintScreen' },
        { label: 'Menu', name: 'Menu key', code: 'ContextMenu' },
        ...Array.from({ length: 12 }, (_, i) => ({ label: `F${i + 1}`, code: `F${i + 1}` })),
      ],
    },
  ]

  function onKeyClick(k: Key) {
    if (k.kind === 'modifier') return toggle(k.code)
    if (k.kind === 'shortcut') return shortcut(k.code)
    // Held down, it has been pressed already.
    if (repeated) repeated = false
    else tap(k.code)
  }
</script>

<textarea
  bind:this={box}
  class="box"
  tabindex="-1"
  aria-label="Type on the remote PC"
  autocomplete="off"
  autocapitalize="off"
  spellcheck="false"
  oninput={onInput}
  onkeydown={onKey}
  onkeyup={onKey}
  oncompositionstart={() => (composing = true)}
  oncompositionend={() => {
    composing = false
    onInput()
  }}
  onblur={onBlur}
></textarea>

{#snippet key(k: Key)}
  <button
    class="key"
    class:locked={held[k.code] === 'locked'}
    tabindex="-1"
    aria-label={held[k.code] === 'locked' ? `${k.name ?? k.label}, locked` : k.name}
    aria-pressed={k.kind === 'modifier' ? !!held[k.code] : undefined}
    onmousedown={(e) => e.preventDefault()}
    onpointerdown={() => onKeyDown(k)}
    onpointerup={stopRepeat}
    onpointercancel={stopRepeat}
    onpointerleave={stopRepeat}
    oncontextmenu={(e) => e.preventDefault()}
    onclick={() => onKeyClick(k)}>{k.label}</button
  >
{/snippet}

{#if open}
  <!-- Taps here must not take focus from the text box, or the phone keyboard closes. -->
  <!-- svelte-ignore a11y_interactive_supports_focus -->
  <div class="keys" role="toolbar" aria-label="More keys" onpointerdown={(e) => e.preventDefault()}>
    {#if more}
      <div class="more">
        {#each moreKeys as group (group.name)}
          <div class="group" role="group" aria-label={group.name}>
            {#each group.keys as k (k.code)}{@render key(k)}{/each}
          </div>
        {/each}
      </div>
    {/if}
    <div class="rows">
      {#each rows as row, i (i)}
        <div class="row">
          {#each row as k (k.code)}{@render key(k)}{/each}
          {#if i === 0}
            <button
              class="key"
              tabindex="-1"
              aria-label="More keys"
              aria-expanded={more}
              onmousedown={(e) => e.preventDefault()}
              onclick={() => (more = !more)}><Icon name="more" /></button
            >
          {/if}
        </div>
      {/each}
    </div>
  </div>
{/if}

<style>
  .box {
    position: absolute;
    top: 0;
    left: 0;
    width: 1px;
    height: 1px;
    padding: 0;
    border: 0;
    /* Smaller text makes iPhones zoom the page when the box gets focus. */
    font-size: 16px;
    opacity: 0;
    resize: none;
    pointer-events: none;
  }

  .keys {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    display: flex;
    flex-direction: column;
    /* The menu handle stays in reach above them. */
    max-height: calc(100% - 32px);
    padding: var(--space-1) max(var(--space-1), env(safe-area-inset-right)) var(--space-1)
      max(var(--space-1), env(safe-area-inset-left));
    background: var(--overlay-solid);
    border-top: 1px solid var(--overlay-border);
    user-select: none;
    -webkit-user-select: none;
    touch-action: manipulation;
  }

  /* Two rows on a phone held upright, side by side where there's width for it. */
  .rows {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
  }

  .row {
    flex: 1 1 340px;
    display: flex;
    gap: var(--space-1);
    min-width: 0;
  }

  .more {
    min-height: 0;
    max-height: 232px;
    overflow-y: auto;
    overscroll-behavior: contain;
    margin-bottom: var(--space-1);
    padding-bottom: var(--space-1);
    border-bottom: 1px solid var(--overlay-border);
  }

  .group {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(84px, 1fr));
    gap: var(--space-1);
  }

  .group + .group {
    margin-top: var(--space-3);
  }

  .key {
    flex: 1 1 0;
    display: grid;
    place-items: center;
    min-width: 0;
    height: var(--touch-target);
    padding: 0 2px;
    border: 0;
    border-radius: var(--radius-sm);
    background: var(--overlay-hover);
    color: var(--overlay-text);
    font: inherit;
    line-height: 1.2;
    cursor: pointer;
  }

  .key:active,
  .key[aria-expanded='true'] {
    background: var(--overlay-border-strong);
  }

  .key[aria-pressed='true'] {
    background: var(--overlay-text);
    color: var(--stream-bg);
  }

  /* Stays down until it's tapped again. */
  .key.locked {
    background: var(--overlay-accent);
    color: var(--overlay-accent-text);
    text-decoration: underline;
    text-underline-offset: 3px;
  }
</style>
