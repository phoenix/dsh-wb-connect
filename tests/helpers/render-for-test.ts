import { create, type ReactTestRenderer } from 'react-test-renderer'

/** The element type `react-test-renderer's` `create()` accepts. */
type TestElement = Parameters<typeof create>[0]

/**
 * Render an element built with `createElement(Component, props)`.
 *
 * Under React 19 those elements' component type is inferred from the host
 * slot props the components accept, whose return widens to
 * `ReactNode | Promise<ReactNode>`; the test renderer's types (still pinned
 * to the React 18 element shape) then reject them. The components are
 * synchronous — this helper re-types the element at the test boundary only.
 * Runtime is untouched (same element object).
 */
export function renderForTest(element: unknown): ReactTestRenderer {
  return create(element as TestElement)
}
