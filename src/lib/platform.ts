export function currentPlatform() {
  return window.__MONI_BOOT__?.platform ?? 'windows';
}

export function isMobilePlatform() {
  return currentPlatform() === 'android' || currentPlatform() === 'ios';
}
