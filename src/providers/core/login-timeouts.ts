/**
 * Deadline for the headless (paste-back) sign-in, in milliseconds. Every headless entry point uses this
 * value: the sign-in happens on another device, so it gets longer than the 2-minute browser callback.
 */
export const HEADLESS_LOGIN_TIMEOUT_MS = 300000;
