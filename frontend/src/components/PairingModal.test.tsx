// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@qrlwallet/connect-ui", () => {
  class QrlPairingModal extends HTMLElement {
    disconnectedCallback() {
      this.dispatchEvent(new CustomEvent("qrl-cancel"));
    }
  }
  return {
    QrlPairingModal,
    defineQrlPairingModal() {
      if (!customElements.get("qrl-pairing-modal")) {
        customElements.define("qrl-pairing-modal", QrlPairingModal);
      }
    },
  };
});

import { PairingModal } from "./PairingModal";

afterEach(cleanup);

describe("PairingModal lifecycle", () => {
  it("preserves an approved connection when React removes the pairing dialog", () => {
    const onCancel = vi.fn();
    const { rerender } = render(
      <PairingModal
        uri="qrlconnect://test"
        statusDetail="connected"
        onCancel={onCancel}
        onNewConnection={vi.fn()}
      />,
    );

    rerender(<></>);

    expect(onCancel).not.toHaveBeenCalled();
  });

  it("forwards an explicit cancel while the pairing dialog is mounted", () => {
    const onCancel = vi.fn();
    const { container } = render(
      <PairingModal
        uri="qrlconnect://test"
        statusDetail="waiting"
        onCancel={onCancel}
        onNewConnection={vi.fn()}
      />,
    );

    container.querySelector("qrl-pairing-modal")!.dispatchEvent(new CustomEvent("qrl-cancel"));

    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("syncs the active light or dark theme attribute onto the pairing element", () => {
    const { container, rerender } = render(
      <PairingModal
        uri="qrlconnect://test"
        statusDetail=""
        theme="light"
        onCancel={vi.fn()}
        onNewConnection={vi.fn()}
      />,
    );
    const modal = container.querySelector("qrl-pairing-modal");
    expect(modal?.getAttribute("theme")).toBe("light");

    rerender(
      <PairingModal
        uri="qrlconnect://test"
        statusDetail=""
        theme="dark"
        onCancel={vi.fn()}
        onNewConnection={vi.fn()}
      />,
    );
    expect(modal?.getAttribute("theme")).toBe("dark");
  });
});
