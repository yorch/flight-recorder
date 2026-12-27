import vm from 'node:vm';

/**
 * RegExp.test for a model-written pattern on a page-controlled string. Catastrophic backtracking blocks
 * the event loop, so no timer could stop it; V8 can interrupt the script it runs in. Throws a SyntaxError
 * for an invalid pattern and an Error when `timeoutMs` passes.
 */
export function testRegex(pattern: string, text: string, timeoutMs = 250): boolean {
  const re = new RegExp(pattern);
  try {
    return vm.runInNewContext('re.test(text)', { re, text }, { timeout: timeoutMs }) as boolean;
  } catch {
    throw new Error(`Regular expression took longer than ${timeoutMs} ms: ${pattern}`);
  }
}
