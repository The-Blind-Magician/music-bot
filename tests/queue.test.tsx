import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PlayerQueueEntry } from "../src/contract";

mock.module("../src/client/store", () => ({ useUserName: () => "Listener" }));

const { Queue } = await import("../src/client/queue");
const items: PlayerQueueEntry[] = [
  { id: "one", position: 1, label: "First", url: null, thumbnailUrl: null, invokerUserId: 1 },
  { id: "two", position: 2, label: "Second", url: null, thumbnailUrl: null, invokerUserId: 1 },
];
const noop = () => {};

describe("queue reorder handles", () => {
  test("renders labelled keyboard-accessible handles", () => {
    const html = renderToStaticMarkup(
      <Queue queue={items} isBusy={false} canJump canRemove canClear canReorder onJump={noop} onRemove={noop} onClear={noop} onReorder={noop} />,
    );
    expect(html).toContain('aria-label="Reorder First, position 1"');
    expect(html).toContain('aria-label="Reorder Second, position 2"');
    expect(html).toContain("mb-row-grip");
    expect(html).not.toContain('disabled=""');
  });

  test("disables reordering without permission or with one track", () => {
    for (const [queue, canReorder] of [[items, false], [[items[0]!], true]] as const) {
      const html = renderToStaticMarkup(
        <Queue queue={[...queue]} isBusy={false} canJump canRemove canClear canReorder={canReorder} onJump={noop} onRemove={noop} onClear={noop} onReorder={noop} />,
      );
      expect(html).toMatch(/class="mb-ctrl mb-row-grip"[^>]*disabled=""/);
    }
  });

  test("keeps the grip focusable while a request is in flight", () => {
    const html = renderToStaticMarkup(
      <Queue queue={items} isBusy canJump canRemove canClear canReorder onJump={noop} onRemove={noop} onClear={noop} onReorder={noop} />,
    );
    expect(html).toMatch(/class="mb-ctrl mb-row-grip"(?![^>]*disabled="")[^>]*aria-disabled="true"/);
  });
});

describe("clear queue button", () => {
  test("renders an enabled button after the track count with a tooltip", () => {
    const html = renderToStaticMarkup(
      <Queue queue={items} isBusy={false} canJump canRemove canClear canReorder onJump={noop} onRemove={noop} onClear={noop} onReorder={noop} />,
    );
    expect(html).toMatch(/2 tracks<\/span><button[^>]*title="Clear Queue"[^>]*aria-label="Clear Queue"/);
    expect(html).not.toMatch(/class="mb-ctrl mb-section-clear"[^>]*disabled=""/);
  });

  test("disables the button when busy, unauthorized, or empty", () => {
    for (const [queue, isBusy, canClear] of [[items, true, true], [items, false, false], [[], false, true]] as const) {
      const html = renderToStaticMarkup(
        <Queue queue={[...queue]} isBusy={isBusy} canJump canRemove canClear={canClear} canReorder onJump={noop} onRemove={noop} onClear={noop} onReorder={noop} />,
      );
      expect(html).toMatch(/class="mb-ctrl mb-section-clear"[^>]*disabled=""/);
    }
  });
});