import { describe, expect, it } from 'vitest'

import { css } from '../src/client/CacheRefreshButton.js'

describe('the focus ring color', () => {
  it('is the host’s variable, then the admin’s text color, then the old orange', () => {
    expect(css).toContain('outline:3px solid var(--cache-refresh-focus, var(--theme-text, #b85c00))')
  })
})
