import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { act, useEffect, useState } from "react";
import { Window } from "happy-dom";
import { ContentTransition } from "./content-transition";
import MotionPolicy from "../MotionPolicy";

test("content switches preserve controls and cancel superseded motion without a blank frame", async () => {
  const window = new Window({ url: "http://localhost" });
  const globals = {
    window, document: window.document, navigator: window.navigator,
    HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const animations: { frames: Keyframe[]; cancelled: boolean; onfinish: (() => void) | null }[] = [];
  let mounts = 0;
  let unmounts = 0;
  function Controls() {
    const [count, setCount] = useState(0);
    useEffect(() => { mounts++; return () => { unmounts++; }; }, []);
    return <><input aria-label="Search" defaultValue="" /><button onClick={() => setCount(count + 1)}>{count}</button></>;
  }
  const render = async (key: string, label = "Ready") => {
    await act(async () => root.render(
      <MotionPolicy><ContentTransition transitionKey={key}>
        <h2>{label}</h2><Controls />
      </ContentTransition></MotionPolicy>,
    ));
  };
  try {
    await render("entries");
    const panel = container.querySelector<HTMLDivElement>("[data-content-transition]")!;
    panel.animate = ((frames: Keyframe[]) => {
      const animation = { frames, cancelled: false, onfinish: null as (() => void) | null, cancel() { this.cancelled = true; } };
      animations.push(animation);
      return animation;
    }) as unknown as typeof panel.animate;
    const input = container.querySelector("input")!;
    input.value = "Keep my search";
    input.focus();
    await act(async () => container.querySelector("button")!.click());

    await render("exits", "Exit groups");
    assert.equal(container.querySelector("[data-content-transition]"), panel);
    assert.equal(container.querySelector("input"), input);
    assert.equal(document.activeElement, input);
    assert.equal(input.value, "Keep my search");
    assert.equal(container.querySelector("button")!.textContent, "1");
    assert.equal(mounts, 1);
    assert.equal(unmounts, 0);
    assert.equal(container.querySelector("h2")!.textContent, "Exit groups", "new content is available immediately");
    assert.equal(animations.length, 1);
    assert.ok(animations[0].frames.every(frame => frame.opacity === undefined));

    await render("exits", "Fresh data");
    assert.equal(animations.length, 1, "background data refresh does not replay motion");
    await render("entries");
    assert.equal(animations[0].cancelled, true, "rapid switches cancel previous motion");
    assert.equal(animations.length, 2);
    animations[1].onfinish!();
    assert.equal(animations[1].cancelled, true, "finished motion releases its transform");

    await act(async () => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new window.Event("visibilitychange") as unknown as Event);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await render("ports");
    assert.equal(animations.length, 2, "hidden tab pauses motion while keeping controls mounted");
    assert.equal(container.querySelector("input"), input);
    assert.equal(unmounts, 0);
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("shared tab motion stays opaque and query state is excluded from transition keys", () => {
  const css = readFileSync("client/src/index.css", "utf8");
  const keyframes = css.slice(css.indexOf("@keyframes justforward-tab-enter"), css.indexOf("@keyframes justforward-card-enter"));
  assert.match(keyframes, /translateY\(4px\)/);
  assert.doesNotMatch(keyframes, /opacity/);
  assert.match(css, /\.tab-content-enter:not\(\[hidden\]\),\s*\.tab-content-enter\[data-state="active"\]\s*\{\s*animation: justforward-tab-enter 180ms/);
  for (const [page, key] of [["Rules", "ruleContentTransitionKey"]]) {
    const source = readFileSync(`client/src/pages/${page}.tsx`, "utf8");
    const declaration = source.match(new RegExp(`const ${key} = ([^;]+);`))?.[1];
    assert.ok(declaration, page);
    assert.doesNotMatch(declaration, /loading|isLoading|isError|empty|\.length/, page);
  }
});
