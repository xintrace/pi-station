// SSE 推送与流式事件合并工具：无启动副作用，便于独立单测。

/**
 * 带背压保护、断连清理与心跳的 SSE 通道。
 * - 单客户端队列超过 maxQueueBytes 时主动断开慢消费者，避免服务端内存无限膨胀；
 * - 客户端 EventSource 断开后会自动重连，并通过快照接口/回放补齐状态。
 */
/**
 * 按客户端维护 `id -> JSON 字符串` 指纹表，计算自上次发送以来变化的摘要与删除 id。
 * 原地更新 prevMap，返回 { upsert, removed }。
 */
export function diffSessionList(prevMap, nextList) {
  const nextIds = new Set();
  const upsert = [];
  for (const item of nextList) {
    if (!item || item.id === undefined) continue;
    nextIds.add(item.id);
    const json = JSON.stringify(item);
    if (prevMap.get(item.id) !== json) upsert.push(item);
    prevMap.set(item.id, json);
  }
  const removed = [];
  for (const id of [...prevMap.keys()]) {
    if (!nextIds.has(id)) {
      removed.push(id);
      prevMap.delete(id);
    }
  }
  return { upsert, removed };
}

export function createSseChannel({
  clients = new Set(),
  maxQueueBytes = 4 * 1024 * 1024,
  heartbeatMs = 15000,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const states = new WeakMap();

  function dropClient(res) {
    clients.delete(res);
    const st = states.get(res);
    if (st) {
      st.queue.length = 0;
      st.bytes = 0;
      st.paused = true;
    }
    try {
      if (!res.writableEnded && !res.destroyed) res.destroy();
    } catch {}
  }

  function flushClient(res) {
    const st = states.get(res);
    if (!st) return;
    if (res.writableEnded || res.destroyed || res.writable === false) {
      dropClient(res);
      return;
    }
    while (!st.paused && st.queue.length > 0) {
      const chunk = st.queue.shift();
      st.bytes -= Buffer.byteLength(chunk);
      let ok = true;
      try {
        ok = res.write(chunk);
      } catch {
        dropClient(res);
        return;
      }
      if (ok === false) {
        st.paused = true;
        res.once("drain", () => {
          st.paused = false;
          flushClient(res);
        });
        break;
      }
    }
  }

  function send(res, frame) {
    if (!clients.has(res)) return;
    if (res.writableEnded || res.destroyed) {
      clients.delete(res);
      return;
    }
    let st = states.get(res);
    if (!st) {
      st = { queue: [], bytes: 0, paused: false };
      states.set(res, st);
    }
    st.queue.push(frame);
    st.bytes += Buffer.byteLength(frame);
    if (st.bytes > maxQueueBytes || (res.writableLength ?? 0) > maxQueueBytes * 2) {
      dropClient(res);
      return;
    }
    flushClient(res);
  }

  function broadcast(frame) {
    for (const res of [...clients]) send(res, frame);
  }

  function register(res, req) {
    clients.add(res);
    states.set(res, { queue: [], bytes: 0, paused: false });
    try {
      res.socket?.setKeepAlive?.(true, 30000);
    } catch {}
    const cleanup = () => {
      clients.delete(res);
      const st = states.get(res);
      if (st) {
        st.queue.length = 0;
        st.bytes = 0;
        st.paused = true;
      }
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
    req?.on?.("close", cleanup);
    return cleanup;
  }

  const timer = heartbeatMs > 0
    ? setIntervalFn(() => {
        for (const res of [...clients]) {
          if (res.writableEnded || res.destroyed) {
            clients.delete(res);
            continue;
          }
          send(res, ": ping\n\n");
        }
      }, heartbeatMs)
    : null;
  timer?.unref?.();

  return {
    clients,
    register,
    send,
    broadcast,
    flushAll() {
      for (const res of clients) flushClient(res);
    },
    stop() {
      if (timer) clearIntervalFn(timer);
    },
  };
}

/**
 * 合并连续的 text_delta / thinking_delta 事件，降低 SSE 帧数与 JSON 序列化开销。
 * 遇到任何非 delta 事件或不同类型的 delta 会立即 flush，严格保证事件先后顺序。
 */
export function createDeltaCoalescer({
  windowMs = 32,
  emit,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) {
  let pending = null;

  function matchDelta(rec) {
    if (rec?.type !== "message_update") return null;
    const ev = rec.assistantMessageEvent;
    if (!ev || (ev.type !== "text_delta" && ev.type !== "thinking_delta")) return null;
    if (typeof ev.delta !== "string" || ev.delta.length === 0) return null;
    return ev;
  }

  function flush() {
    if (!pending) return;
    if (pending.timer) clearTimeoutFn(pending.timer);
    const { rec, delta } = pending;
    pending = null;
    emit({ ...rec, assistantMessageEvent: { ...rec.assistantMessageEvent, delta } });
  }

  function push(rec) {
    const ev = matchDelta(rec);
    if (!ev) {
      flush();
      emit(rec);
      return;
    }
    const identity = `${rec._key ?? ""}\n${rec._sessionFile ?? ""}\n${ev.type}`;
    if (pending && pending.identity === identity) {
      pending.delta += ev.delta;
      pending.rec = rec;
      return;
    }
    flush();
    const timer = setTimeoutFn(flush, windowMs);
    timer?.unref?.();
    pending = { identity, delta: ev.delta, rec, timer };
  }

  function dispose() {
    if (pending?.timer) clearTimeoutFn(pending.timer);
    pending = null;
  }

  return { push, flush, dispose };
}
