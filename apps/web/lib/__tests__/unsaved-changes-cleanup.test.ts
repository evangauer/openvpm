import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock("react");
  vi.resetModules();
});

it.each([false,true])("cleans the sentinel once without rewinding a completed navigation (navigated=%s)", async (navigated) => {
  // Drive the React effect lifecycle while leaving history.back asynchronous,
  // as in a real browser. Two back calls can leave a newly opened chart.
  let effect: (() => void | (() => void)) | undefined;
  const token = { current: Symbol("test guard") };
  vi.doMock("react", () => ({
    useRef: () => token,
    useEffect: (callback: typeof effect) => {
      effect = callback;
    },
  }));
  const back = vi.fn();
  const history = { state: {} as Record<string, unknown>, pushState: vi.fn((state: Record<string,unknown>)=>{history.state=state;}), back };
  const windowEvents = new EventTarget();
  vi.stubGlobal("window", {
    history,
    location: { href: "http://localhost/patients/synthetic" },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
  });
  vi.stubGlobal("document", new EventTarget());
  const { useUnsavedChangesGuard } =
    await import("../use-unsaved-changes-guard");

  useUnsavedChangesGuard(true);
  const cleanup = effect!();
  expect(history.pushState).toHaveBeenCalledOnce();
  if (navigated) {history.state={nextRouter:true};window.location.href="http://localhost/billing";}
  if (typeof cleanup === "function") cleanup();
  useUnsavedChangesGuard(false);
  effect!();
  expect(back).toHaveBeenCalledTimes(navigated ? 0 : 1);
});
