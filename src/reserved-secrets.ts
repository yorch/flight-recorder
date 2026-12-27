/** Platform keys in ./secrets that a run may never declare, load or type into a page (§6.5). */
export const isReservedSecret = (name: string): boolean => /_API_KEY$|^(RUNNER|UI)_TOKEN$/i.test(name);
