// Allow overlapping rollouts to finish, but bound the wait for an abandoned selector lock.
export const UPDATE_LOCK_RETRIES = { retries: 20, factor: 1.3, minTimeout: 200, maxTimeout: 2000 };
