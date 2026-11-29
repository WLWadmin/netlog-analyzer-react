import '@testing-library/jest-dom';

// Jest 27 does not resolve this package-export alias used by Ant Design 6.
jest.mock('@rc-component/picker/locale/en_US', () => (
  jest.requireActual('@rc-component/picker/lib/locale/en_US')
), { virtual: true });
jest.mock('@rc-component/picker/generate/dayjs', () => (
  jest.requireActual('@rc-component/picker/lib/generate/dayjs')
), { virtual: true });

// JSDOM has no layout/scroll implementation. Production uses the browser API;
// component regressions can still assert the target and invocation here.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = jest.fn();
}
if (!('inert' in HTMLElement.prototype)) {
  Object.defineProperty(HTMLElement.prototype, 'inert', {
    configurable: true,
    get() { return this.hasAttribute('inert'); },
    set(value: boolean) { this.toggleAttribute('inert', value); },
  });
}
if (!window.matchMedia) {
  window.matchMedia = query => ({
    matches: false, media: query, onchange: null,
    addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {},
    dispatchEvent: () => false,
  });
}
// Layout-sensitive tests install a callback-driven observer with measurements.
// Other component tests only need the browser API to exist.
if (!window.ResizeObserver) {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
