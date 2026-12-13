// React 19's `act()` checks this flag when the test-renderer module loads.
// It must be set before `react-test-renderer` is imported, i.e. at the very
// top of each spec that drives components — not in a setup file, which runs
// after the spec's own imports. Import this module first in such specs.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
