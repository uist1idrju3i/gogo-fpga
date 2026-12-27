import assert from "node:assert/strict";
import test from "node:test";
import { installAutosaveGuard } from "../../web/lib/autosave-guard.mjs";

function setup() {
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const state = { unsaved: false, flushed: 0 };
  installAutosaveGuard({ window, document, isUnsaved: () => state.unsaved, flush: () => { state.flushed++; } });
  const unload = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { window, document, state, unload };
}

test("leaving asks for confirmation only while changes are unsaved", () => {
  const { state, unload } = setup();
  assert.equal(unload(), false);
  assert.equal(state.flushed, 0);
  state.unsaved = true;
  assert.equal(unload(), true);
  assert.equal(state.flushed, 1);
});

test("hiding or leaving the page flushes the pending save", () => {
  const { window, document, state } = setup();
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(state.flushed, 0);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pagehide"));
  window.dispatchEvent(new Event("pagehide"));
  assert.equal(state.flushed, 3);
});
