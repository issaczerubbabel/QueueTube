// Normal windows and private (incognito) windows each get their own queue and player tab.
// Nothing from a private window is ever written to storage.local (ADR 0003).
import browser from 'webextension-polyfill';

export type Space = 'normal' | 'private';

export const SPACES: readonly Space[] = ['normal', 'private'];

export const spaceOf = (incognito: boolean | undefined): Space => (incognito ? 'private' : 'normal');

let cached: Promise<Space> | null = null;

/**
 * The space of the page this code runs in: an extension page's window (popup, options), or a
 * content script's tab. Content scripts have no `windows` API but always know their own context.
 */
export function currentSpace(): Promise<Space> {
  cached ??= (async () => {
    if (browser.windows?.getCurrent) {
      try {
        return spaceOf((await browser.windows.getCurrent()).incognito);
      } catch {
        // fall through
      }
    }
    return spaceOf(browser.extension?.inIncognitoContext);
  })();
  return cached;
}
