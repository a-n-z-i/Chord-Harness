/**
 * 双工运行时的纯调度护栏：按键互斥（标签页写操作协调）与可取消等待。
 * 不依赖浏览器 API，便于 Node 回归直接验证时序。
 */

const abortError = (reason = '操作已取消') => Object.assign(new Error(reason), { code: 'CANCELLED' });

/**
 * 每个 key 一条 FIFO 队列：同一标签页的写操作串行，不同标签页互不阻塞。
 * acquire(key, signal) 返回幂等的 release 函数；排队期间可被 AbortSignal 取消，不会丢下“幽灵锁”。
 */
export class KeyedMutex {
  constructor() {
    this.tails = new Map();
  }

  async acquire(key, signal) {
    if (!key) return () => {};
    if (signal?.aborted) throw abortError();
    let state = this.tails.get(key);
    if (!state) {
      state = { locked: true, waiters: [] };
      this.tails.set(key, state);
      return this.#releaser(key, state);
    }
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, onAbort: null };
      waiter.onAbort = () => {
        const i = state.waiters.indexOf(waiter);
        if (i >= 0) state.waiters.splice(i, 1);
        reject(abortError());
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      waiter.cleanup = () => signal?.removeEventListener('abort', waiter.onAbort);
      state.waiters.push(waiter);
    });
    return this.#releaser(key, state);
  }

  #releaser(key, state) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (state.waiters.length) {
        const next = state.waiters.shift();
        next.cleanup();
        next.resolve();
        return;
      }
      if (this.tails.get(key) === state) this.tails.delete(key);
    };
  }
}

/** 给一个 Promise 加超时/外部取消；底层若支持 signal，应同时把 signal 传下去。 */
export function raceAbort(promise, { signal, timeoutMs = 0, timeoutText, abortText, onTimeout } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => done(reject, abortError(abortText || '操作已取消'));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        done(reject, Object.assign(new Error(timeoutText || `操作超时（${timeoutMs}ms）`), { code: 'TIMEOUT' }));
        try {
          onTimeout?.();
        } catch {
          /* ignore */
        }
      }, timeoutMs);
    }
    Promise.resolve(promise).then(
      (value) => done(resolve, value),
      (error) => done(reject, error),
    );
  });
}
