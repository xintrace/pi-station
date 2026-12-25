import test from "node:test";
import assert from "node:assert/strict";
import {
  pruneDraftMap,
  readParkedDraft,
  saveInputDrafts,
  loadInputDrafts,
  writeParkedDraft,
} from "../src/stationPrefs.ts";

test("draft store: pruneDraftMap 去掉空值、超长草稿并限制条数", () => {
  const pruned = pruneDraftMap({
    a: "hello",
    b: "   ",
    c: "x".repeat(20001),
    d: "  hi  ",
  });
  assert.deepEqual(pruned, { a: "hello", d: "  hi  " });

  const many = {};
  for (let i = 0; i < 60; i++) many[`k${i}`] = `v${i}`;
  const capped = pruneDraftMap(many, 50);
  assert.equal(Object.keys(capped).length, 50);
  assert.equal(capped.k10, "v10");
  assert.ok(!("k0" in capped));
});

test("draft store: localStorage 读写与按 cwd 停放草稿", () => {
  const store = new Map();
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  });
  try {
    saveInputDrafts({ s1: "草稿内容", s2: "另一条" });
    assert.deepEqual(loadInputDrafts(), { s1: "草稿内容", s2: "另一条" });
    saveInputDrafts({ s1: "   " });
    assert.deepEqual(loadInputDrafts(), {});

    writeParkedDraft("/work/app", "未发出去的新会话草稿");
    assert.equal(readParkedDraft("/work/app"), "未发出去的新会话草稿");
    assert.equal(readParkedDraft("/work/other"), "");
    writeParkedDraft("/work/app", "   ");
    assert.equal(readParkedDraft("/work/app"), "");
  } finally {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else delete globalThis.localStorage;
  }
});
