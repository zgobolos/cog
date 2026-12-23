/**
 * Records hook calls that the example otherwise only logs, so the integration tests can check that a
 * hook ran and which request context it received.
 */
export interface HookCall {
  hook: string;
  context?: Record<string, unknown>;
}

export const hookCalls: HookCall[] = [];

export const recordHook = (hook: string, context?: Record<string, unknown>): void => {
  hookCalls.push({ hook, context });
};

/**
 * Rows the integration tests hide from every caller, like a tenant filter would: the read hooks of
 * SoftDeleteParent (find by id) and SoftDeleteTag (find many) treat these ids as not visible.
 */
export const hiddenIds = new Set<string>();

/**
 * What the junction hooks of SoftDeleteParent.tagList do besides recording their calls
 */
export const junctionProbe = {
  /** Tag ids whose preAddJunction / preRemoveJunction refuses with 403 */
  refusedTagIds: new Set<string>(),
  /** How long preAddJunction holds the transaction open */
  addDelayMs: 0,
};
